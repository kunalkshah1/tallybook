import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import {
  applyInvoiceClass,
  fmtAmount,
  fmtPercent,
  fmtQty,
  godowns as loadGodowns,
  gstSplit,
  hasDefaultAllocations,
  invoiceAdditional,
  isInvestmentItem,
  lineAmount,
  loadCapitalGainMeta,
  matchSaleFifo,
  parseAmount,
  parseQty,
  getItemPrice,
  pendingDocs,
  planCapitalGainSale,
  planInvestmentPurchase,
  planItemInvoice,
  posPayments,
  QTY_SCALE,
  saveCapitalGainMatches,
  savePosPayments,
  setVoucherClassUse,
  settlePos,
  stateCode,
  stateCodeOfGstin,
  stateName,
  stockItems as loadItems,
  taxLedgerName,
  units as loadUnits,
  POS_MODES,
  POS_MODE_GROUPS,
  POS_MODE_LABELS,
  type BatchAllocInput,
  type Godown,
  type InvoiceClassLine,
  type PendingDoc,
  type Ledger,
  type PosMode,
  type PosPayment,
  type StockItem,
  type Unit,
} from '@tallybook/core';
import { PickerInput, type Opt } from '../ui/PickerInput.tsx';
import { BatchAllocationDialog } from './Batches.tsx';
import { useStore } from '../store.tsx';
import { GST_RATES_BP, OUTPUT_SUPPLY, INPUT_SUPPLY, PARTY_ROOTS, isUnder, rateLabel } from '../lib.ts';
import type { BodyHandle, BodyProps } from './voucherParts.tsx';

interface Line {
  item: StockItem | null;
  text: string;
  godown: Godown | null;
  godownText: string;
  qty: string;
  rate: string;
  discText?: string;
  amountText?: string;
  manualAmount?: boolean;
  rateBp?: number;
  against?: number;
  tracked?: boolean;
  disc?: number;
  manualRate?: boolean;
  batches?: BatchAllocInput[];
}

interface Pay {
  ledger: Ledger | null;
  text: string;
  amount: string;
  ref: string;
  bank: string;
}

const blank = (g?: Godown): Line => ({ item: null, text: '', godown: g ?? null, godownText: g?.name ?? '', qty: '', rate: '' });
const blankPay = (): Pay => ({ ledger: null, text: '', amount: '', ref: '', bank: '' });
const blankPays = (): Record<PosMode, Pay> => ({ gift: blankPay(), card: blankPay(), cheque: blankPay(), cash: blankPay() });
const num = 'tb-num';
const CLASS_LEDGER: Record<PosMode, 'gift_ledger_id' | 'card_ledger_id' | 'cheque_ledger_id' | 'cash_ledger_id'> = { gift: 'gift_ledger_id', card: 'card_ledger_id', cheque: 'cheque_ledger_id', cash: 'cash_ledger_id' };

export function classLineRate(a: InvoiceClassLine): string {
  if (a.calc === 'percent' || a.calc === 'subtotal') return `${fmtPercent(a.value)} %`;
  if (a.calc === 'qty') return fmtAmount(a.value, false);
  return '';
}

export function signedAmount(n: number): string {
  return n < 0 ? `(-)${fmtAmount(-n, false)}` : fmtAmount(n, false);
}

export const ItemInvoiceBody = forwardRef<BodyHandle, BodyProps>(function ItemInvoiceBody(props, handle) {
  const { type, ledgers, groups, onFinish, onDirty, initial } = props;
  const { books, company, toast, version } = useStore();
  const output = type.parent === 'Sales' || type.parent === 'Credit Note';
  const kind = type.parent as 'Sales' | 'Purchase' | 'Credit Note' | 'Debit Note';
  const cls = props.vclass ?? null;
  const pos = !!props.pos && kind === 'Sales';
  const useDefault = hasDefaultAllocations(cls);
  const posClass = pos && !!cls?.pos_class;

  const [items, setItems] = useState<StockItem[]>([]);
  const [houses, setHouses] = useState<Godown[]>([]);
  const [unitList, setUnitList] = useState<Unit[]>([]);
  useEffect(() => {
    void Promise.all([loadItems(books.db), loadGodowns(books.db), loadUnits(books.db)]).then(([i, g, u]) => {
      setItems(i);
      setHouses(g);
      setUnitList(u);
    });
  }, [books, version]);
  const unitById = useMemo(() => new Map(unitList.map((u) => [u.id, u])), [unitList]);
  const gstOn = !!company?.gst_enabled;
  const parseDiscBp = (s?: string): number => {
    const n = Number((s ?? '').replace(/,/g, '').trim());
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(10000, Math.round(n * 100));
  };
  const effectiveLineAmount = (l: Line): number => {
    if (l.manualAmount && l.amountText) {
      const a = parseAmount(l.amountText);
      if (a !== null && a > 0) return a;
    }
    const q = parseQty(l.qty);
    const r = parseAmount(l.rate);
    if (!q || r === null) return 0;
    return lineAmount(q, r, l.disc ?? 0);
  };
  const effectiveRateBp = (l: Line): number => {
    if (!gstOn || !l.item) return 0;
    if (l.rateBp !== undefined) return l.rateBp;
    if (/exempt|nil|non-gst/i.test(l.item.taxability || '')) return 0;
    return l.item.rate_bp;
  };

  const partyLedgers = useMemo(() => ledgers.filter((l) => isUnder(groups, l, PARTY_ROOTS) || l.name === 'Cash'), [ledgers, groups]);
  const supplyLedgers = useMemo(() => ledgers.filter((l) => isUnder(groups, l, output ? OUTPUT_SUPPLY : INPUT_SUPPLY)), [ledgers, groups, output]);
  const cashLedger = useMemo(() => ledgers.find((l) => l.name === 'Cash') ?? ledgers.find((l) => isUnder(groups, l, ['Cash-in-Hand'])) ?? null, [ledgers, groups]);
  const partyOpts: Opt[] = partyLedgers.map((l) => ({ id: l.id, label: l.name }));
  const supplyOpts: Opt[] = supplyLedgers.map((l) => ({ id: l.id, label: l.name }));
  const itemOpts: Opt[] = items.map((i) => ({ id: i.id, label: i.name }));
  const houseOpts: Opt[] = houses.map((g) => ({ id: g.id, label: g.name }));
  const multiHouse = houses.length > 1;

  const initParty = initial?.party_id ? partyLedgers.find((l) => l.id === initial.party_id) : pos ? cashLedger ?? undefined : undefined;
  const [partyText, setPartyText] = useState(initParty?.name ?? '');
  const [party, setParty] = useState<Ledger | null>(initParty ?? null);
  const [pos2, setPos] = useState(initial?.place_of_supply ?? '');
  const [docs, setDocs] = useState<PendingDoc[]>([]);
  const [trackText, setTrackText] = useState('Not Applicable');
  const canTrack = type.parent === 'Sales' || type.parent === 'Purchase';
  const firstSupply = initial?.items?.[0]?.ledgerId ? supplyLedgers.find((l) => l.id === initial.items![0].ledgerId) : undefined;
  const [slText, setSlText] = useState(firstSupply?.name ?? '');
  const [sl, setSl] = useState<Ledger | null>(firstSupply ?? null);
  const [lines, setLines] = useState<Line[]>([blank()]);
  const [batchFor, setBatchFor] = useState<number | null>(null);
  const [userVals, setUserVals] = useState<Record<number, string>>({});
  const [multi, setMulti] = useState(false);
  const [pays, setPays] = useState<Record<PosMode, Pay>>(blankPays);
  const [chargesText, setChargesText] = useState('');
  const [chargesMode, setChargesMode] = useState<'capitalize' | 'expense'>('capitalize');
  const [chargesLedger, setChargesLedger] = useState<Ledger | null>(null);
  const [chargesLedgerText, setChargesLedgerText] = useState('');
  const [cgPreview, setCgPreview] = useState<{ cost: number; stcg: number; ltcg: number; error: string } | null>(null);
  const outward = kind === 'Sales' || kind === 'Debit Note';
  const chargeOpts: Opt[] = useMemo(() => ledgers.filter((l) => isUnder(groups, l, ['Indirect Expenses', 'Direct Expenses'])).map((l) => ({ id: l.id, label: l.name })), [ledgers, groups]);
  const hasInvSale = kind === 'Sales' && lines.some((l) => l.item && isInvestmentItem(l.item));
  const hasInvBuy = kind === 'Purchase' && lines.some((l) => l.item && isInvestmentItem(l.item));
  const hasGoodsLine = lines.some((l) => l.item && !isInvestmentItem(l.item));
  const needsBatch = (l: Line) => !!company?.batches_enabled && !!l.item?.maintain_batches && !l.tracked;
  const box = useRef<HTMLDivElement>(null);
  const dirty = useRef(false);
  const linesRef = useRef(lines);
  linesRef.current = lines;

  useEffect(() => {
    if (!initial?.items?.length || !items.length) return;
    setLines(
      initial.items.map((it) => {
        const item = items.find((x) => x.id === it.item_id) ?? null;
        const g = houses.find((x) => x.id === it.godown_id) ?? houses[0] ?? null;
        const discBp = it.discount_bp ?? 0;
        const computed = lineAmount(Math.abs(it.qty), it.rate, discBp);
        const exactAmt = it.amount !== undefined && it.amount > 0 ? it.amount : computed;
        const manualAmount = exactAmt !== computed;
        return {
          item,
          text: item?.name ?? '',
          godown: g,
          godownText: g?.name ?? '',
          qty: fmtQty(Math.abs(it.qty), 0),
          rate: fmtAmount(it.rate),
          disc: discBp,
          discText: discBp ? String(discBp / 100) : '',
          amountText: exactAmt ? fmtAmount(exactAmt, false) : '',
          manualAmount,
          tracked: !!it.tracked,
          batches: it.batches,
        };
      })
    );
  }, [initial, items, houses]);

  useEffect(() => {
    if (!cls || !initial?.entries?.length) return;
    const vals: Record<number, string> = {};
    for (const l of cls.lines) {
      if (l.section !== 'additional' || l.calc !== 'user') continue;
      const e = initial.entries.find((x) => x.ledger_id === l.ledger_id);
      if (e) vals[l.id] = fmtAmount(Math.abs(e.amount));
    }
    setUserVals(vals);
  }, [cls, initial]);

  useEffect(() => {
    if (!props.voucherId || (kind !== 'Sales' && kind !== 'Purchase')) return;
    void loadCapitalGainMeta(books.db, props.voucherId).then((m) => {
      if (!m || !m.charges) return;
      setChargesText(fmtAmount(m.charges, false));
      if (m.charges_mode === 'capitalize' || m.charges_mode === 'expense') setChargesMode(m.charges_mode);
      const cl = m.charges_ledger_id ? ledgers.find((x) => x.id === m.charges_ledger_id) ?? null : null;
      setChargesLedger(cl);
      setChargesLedgerText(cl?.name ?? '');
    }).catch(() => undefined);
  }, [books, props.voucherId, kind, ledgers]);

  useEffect(() => {
    if (!pos || !props.voucherId) return;
    void posPayments(books.db, props.voucherId).then((ps) => {
      if (!ps.length) return;
      const next = blankPays();
      for (const p of ps) {
        const l = ledgers.find((x) => x.id === p.ledger_id) ?? null;
        next[p.mode] = { ledger: l, text: l?.name ?? '', amount: fmtAmount(p.mode === 'cash' ? p.tendered || p.amount : p.amount), ref: p.ref_no, bank: p.bank_name };
      }
      setPays(next);
      setMulti(ps.some((p) => p.mode !== 'cash'));
    });
  }, [pos, props.voucherId, books, ledgers]);

  useEffect(() => {
    if (houses.length) setLines((ls) => ls.map((l) => (l.godown ? l : { ...l, godown: houses[0], godownText: houses[0].name })));
  }, [houses]);

  const touch = () => {
    if (!dirty.current) {
      dirty.current = true;
      onDirty();
    }
  };
  const focus = useCallback((sel: string) => {
    setTimeout(() => {
      const el = box.current?.querySelector(`[data-cell="${sel}"]`) as HTMLInputElement | null;
      el?.focus();
      el?.select?.();
    }, 0);
  }, []);
  const update = (i: number, patch: Partial<Line>) => {
    touch();
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  };
  const setPay = (m: PosMode, patch: Partial<Pay>) => {
    touch();
    setPays((p) => ({ ...p, [m]: { ...p[m], ...patch } }));
  };

  const companyState = company ? stateCodeOfGstin(company.gstin) || stateCode(company.state) : '';
  const partyState = party ? stateCodeOfGstin(party.gstin) || stateCode(party.state) : '';
  const posCode = stateCode(pos2) || partyState || companyState;
  const intra = !!companyState && posCode === companyState;

  const userNums = useMemo(() => Object.fromEntries(Object.entries(userVals).map(([k, v]) => [Number(k), parseAmount(v) ?? 0])), [userVals]);

  const preview = useMemo(() => {
    const byName = new Map<string, number>();
    let taxable = 0;
    let qty = 0;
    for (const l of lines) {
      const q = parseQty(l.qty);
      if (!l.item || !q) continue;
      const t = effectiveLineAmount(l);
      if (!t) continue;
      taxable += t;
      qty += q;
      const bp = hasInvSale ? 0 : effectiveRateBp(l);
      if (bp > 0) {
        const s = gstSplit(t, bp, intra);
        const add = (head: 'Central Tax' | 'State Tax' | 'Integrated Tax', amt: number, rate: number) => {
          if (!amt) return;
          const n = taxLedgerName(output ? 'Output' : 'Input', head, rate);
          byName.set(n, (byName.get(n) ?? 0) + amt);
        };
        add('Central Tax', s.cgst, bp / 2);
        add('State Tax', s.sgst, bp / 2);
        add('Integrated Tax', s.igst, bp);
      }
    }
    const tax = [...byName.values()].reduce((a, b) => a + b, 0);
    const extra = cls ? invoiceAdditional(cls, kind, { sales: taxable, tax, qty, user: userNums }) : [];
    const shown = extra.filter((a) => !(a.remove_if_zero && a.amount === 0 && !a.editable));
    const total = taxable + tax + extra.reduce((a, b) => a + b.amount, 0);
    return { taxable, qty, total, taxes: [...byName], extra: shown };
  }, [lines, intra, output, cls, kind, userNums, gstOn, hasInvSale]);

  useEffect(() => {
    if (!hasInvSale) {
      setCgPreview(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      let cost = 0;
      let stcg = 0;
      let ltcg = 0;
      try {
        for (const l of lines) {
          if (!l.item || !isInvestmentItem(l.item)) continue;
          const q = parseQty(l.qty);
          const amt = effectiveLineAmount(l);
          if (!q || !amt) continue;
          const res = await matchSaleFifo(books.db, l.item.id, q, amt, props.date, { excludeVoucherId: props.voucherId });
          cost += res.total_cost_basis;
          stcg += res.stcg;
          ltcg += res.ltcg;
        }
        if (!cancelled) setCgPreview({ cost, stcg, ltcg, error: '' });
      } catch (e) {
        if (!cancelled) setCgPreview({ cost: 0, stcg: 0, ltcg: 0, error: (e as Error).message });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasInvSale, lines, props.date, props.voucherId, books]);

  const classLedger = (m: PosMode) => {
    const id = cls?.[CLASS_LEDGER[m]];
    return id ? ledgers.find((l) => l.id === id) ?? null : null;
  };
  const modes: PosMode[] = !pos ? [] : posClass ? POS_MODES.filter((m) => classLedger(m)) : multi ? POS_MODES : ['cash'];
  const fixedLedger = (m: PosMode): Ledger | null => (posClass ? classLedger(m) : !multi && m === 'cash' ? cashLedger : null);
  const payLedger = (m: PosMode) => fixedLedger(m) ?? pays[m].ledger;
  const payOpts = (m: PosMode): Opt[] => ledgers.filter((l) => isUnder(groups, l, POS_MODE_GROUPS[m])).map((l) => ({ id: l.id, label: l.name }));

  const payState = useMemo(() => {
    const others = modes.filter((m) => m !== 'cash').reduce((s, m) => s + (parseAmount(pays[m].amount) ?? 0), 0);
    const remaining = preview.total - others;
    const tendered = modes.includes('cash') ? parseAmount(pays.cash.amount) ?? 0 : 0;
    const cash = Math.min(tendered, Math.max(0, remaining));
    return { others, remaining, tendered, balance: Math.max(0, tendered - remaining), due: Math.max(0, remaining - cash) };
  }, [modes, pays, preview.total]);

  const userCells = preview.extra.flatMap((a) => (a.editable ? [`u${a.line_id}`] : []));
  const payCells = modes.flatMap((m) => [...(fixedLedger(m) ? [] : [`p-${m}-l`]), ...(m === 'cheque' ? ['p-cheque-b'] : []), ...(m === 'card' || m === 'cheque' ? [`p-${m}-r`] : []), `p-${m}-a`]);
  const tail = [...userCells, ...payCells];
  const nextFrom = (cell: string) => {
    const i = tail.indexOf(cell);
    if (i >= 0 && i < tail.length - 1) return focus(tail[i + 1]);
    if (pos && payState.others > preview.total) return toast('Payment amount exceeds the invoice value', 'err');
    onFinish();
  };
  const prevFrom = (cell: string) => {
    const i = tail.indexOf(cell);
    if (i > 0) return focus(tail[i - 1]);
    focus(`i${linesRef.current.length - 1}-0`);
  };

  const finish = () => {
    if (!party) return toast('Select the party', 'err');
    if (!preview.taxable) return toast('Add at least one item', 'err');
    if (tail.length) return focus(tail[0]);
    onFinish();
  };

  const supplyLedgerId = () => (useDefault ? cls!.lines.find((l) => l.section === 'default')!.ledger_id : sl?.id ?? null);

  useImperativeHandle(
    handle,
    () => ({
      async build() {
        if (!party) {
          toast('Select the party', 'err');
          return null;
        }
        const rows = linesRef.current.filter((l) => l.item && parseQty(l.qty));
        if (!rows.length) {
          toast('Add at least one item', 'err');
          return null;
        }
        const invRows = rows.filter((l) => isInvestmentItem(l.item!));
        const goodsRows = rows.filter((l) => !isInvestmentItem(l.item!));
        if (kind === 'Sales' && invRows.length > 0 && goodsRows.length > 0) {
          toast('Record investment sales (Shares/MF) and goods sales in separate vouchers', 'err');
          return null;
        }
        const ledgerId = supplyLedgerId();
        if (kind === 'Sales' && invRows.length > 0) {
          try {
            const chargeAmt = parseAmount(chargesText) ?? 0;
            const plan = await planCapitalGainSale(books, {
              party_id: party.id,
              date: props.date,
              lines: rows.map((l) => {
                const q = parseQty(l.qty)!;
                const r = parseAmount(l.rate) ?? 0;
                const amt = l.manualAmount && l.amountText ? (parseAmount(l.amountText) ?? undefined) : undefined;
                return {
                  item_id: l.item!.id,
                  godown_id: l.godown?.id ?? 1,
                  inv_ledger_id: l.item!.inv_ledger_id || ledgerId || 0,
                  qty: q,
                  rate: r,
                  amount: amt,
                  discount_bp: l.disc ?? 0,
                };
              }),
              charges: chargeAmt,
              charges_ledger_id: chargeAmt > 0 ? (chargesLedger?.id ?? null) : null,
              exclude_voucher_id: props.voucherId,
            });
            const after = async (voucherId: number) => {
              const fresh = await books.voucher(voucherId);
              if (fresh) {
                await saveCapitalGainMatches(books.db, fresh, plan.matchesByIndex, {
                  charges: plan.charges,
                  charges_ledger_id: chargeAmt > 0 ? (chargesLedger?.id ?? null) : null,
                  cost_basis_total: plan.cost_basis_total,
                  proceeds_total: plan.gross_proceeds,
                  gain_loss_total: plan.gain_loss_total,
                  stcg_total: plan.stcg_total,
                  ltcg_total: plan.ltcg_total,
                });
              }
            };
            return { entries: plan.entries, party_id: party.id, place_of_supply: '', stock: plan.stock, after };
          } catch (e) {
            toast((e as Error).message, 'err');
            return null;
          }
        }
        if (kind === 'Purchase' && invRows.length > 0 && goodsRows.length > 0) {
          toast('Record investment purchases (Shares/MF) and goods purchases in separate vouchers', 'err');
          return null;
        }
        if (kind === 'Purchase' && invRows.length > 0 && (parseAmount(chargesText) ?? 0) > 0) {
          try {
            const chargeAmt = parseAmount(chargesText) ?? 0;
            const plan = await planInvestmentPurchase(books, {
              party_id: party.id,
              lines: rows.map((l) => {
                const q = parseQty(l.qty)!;
                const r = parseAmount(l.rate) ?? 0;
                const amt = l.manualAmount && l.amountText ? (parseAmount(l.amountText) ?? undefined) : undefined;
                return {
                  item_id: l.item!.id,
                  godown_id: l.godown?.id ?? 1,
                  inv_ledger_id: l.item!.inv_ledger_id || ledgerId || 0,
                  qty: q,
                  rate: r,
                  amount: amt,
                  discount_bp: l.disc ?? 0,
                };
              }),
              charges: chargeAmt,
              charges_mode: chargesMode,
              charges_ledger_id: chargesMode === 'expense' ? (chargesLedger?.id ?? null) : null,
            });
            const after = async (voucherId: number) => {
              const fresh = await books.voucher(voucherId);
              if (fresh) {
                await saveCapitalGainMatches(books.db, fresh, [], {
                  charges: plan.charges,
                  charges_mode: plan.charges_mode,
                  charges_ledger_id: plan.charges_mode === 'expense' ? (chargesLedger?.id ?? null) : null,
                  cost_basis_total: plan.charges_mode === 'capitalize' ? plan.total_payable : plan.gross_cost,
                  proceeds_total: 0,
                  gain_loss_total: 0,
                  stcg_total: 0,
                  ltcg_total: 0,
                });
              }
            };
            return { entries: plan.entries, party_id: party.id, place_of_supply: '', stock: plan.stock, after };
          } catch (e) {
            toast((e as Error).message, 'err');
            return null;
          }
        }
        if (!ledgerId) {
          toast(`Select the ${output ? 'sales' : 'purchase'} ledger`, 'err');
          return null;
        }
        try {
          const plan = await planItemInvoice(
            books,
            kind,
            party.id,
            rows.map((l) => {
              const amt = l.manualAmount && l.amountText ? (parseAmount(l.amountText) ?? undefined) : undefined;
              return {
                item_id: l.item!.id,
                godown_id: l.godown?.id ?? 1,
                ledger_id: (kind === 'Purchase' && l.item!.inv_ledger_id) || ledgerId,
                qty: parseQty(l.qty)!,
                rate: parseAmount(l.rate) ?? 0,
                amount: amt,
                discount_bp: l.disc ?? 0,
                rate_bp: gstOn ? effectiveRateBp(l) : 0,
                tracked: !!l.tracked,
              };
            }),
            { placeOfSupply: gstOn ? posCode : '' }
          );
          let entries = plan.entries;
          if (cls) entries = applyInvoiceClass(cls, kind, entries, rows.length, { qty: rows.reduce((s, l) => s + (parseQty(l.qty) ?? 0), 0), user: userNums }).entries;
          let settled: PosPayment[] = [];
          if (pos) {
            const st = settlePos(
              entries,
              party.id,
              modes.map((m) => ({
                mode: m,
                ledger_id: payLedger(m)?.id ?? 0,
                amount: m === 'cash' ? undefined : parseAmount(pays[m].amount) ?? 0,
                tendered: m === 'cash' ? parseAmount(pays.cash.amount) ?? 0 : undefined,
                ref_no: pays[m].ref,
                bank_name: pays[m].bank,
              }))
            );
            entries = st.entries;
            settled = st.payments;
          }
          const track = rows.flatMap((l, index) => (l.against ? [{ index, against: l.against, qty: parseQty(l.qty)! }] : []));
          const missing = rows.findIndex((l) => needsBatch(l) && !l.batches?.length);
          if (missing >= 0) {
            toast(`Allocate batches for ${rows[missing].item!.name}`, 'err');
            return null;
          }
          const batches = rows.flatMap((l, index) => (needsBatch(l) && l.batches?.length && l.batches.reduce((a, b) => a + b.qty, 0) === parseQty(l.qty) ? [{ index, allocs: l.batches }] : []));
          const classId = cls?.id ?? null;
          const after = async (voucherId: number) => {
            await setVoucherClassUse(books.db, voucherId, classId).catch(() => undefined);
            if (pos) await savePosPayments(books.db, voucherId, settled);
          };
          return { entries, party_id: party.id, place_of_supply: plan.place_of_supply, stock: plan.stock, track, batches, after };
        } catch (e) {
          toast((e as Error).message, 'err');
          return null;
        }
      },
      reset() {
        dirty.current = false;
        setParty(pos ? cashLedger : null);
        setPartyText(pos ? cashLedger?.name ?? '' : '');
        setPos('');
        setLines([blank(houses[0])]);
        setUserVals({});
        setPays(blankPays());
        setMulti(false);
        setChargesText('');
        setChargesLedger(null);
        setChargesLedgerText('');
        setCgPreview(null);
        focus('party');
      },
      focusFirst: () => focus('party'),
      removeLine() {
        setLines((ls) => (ls.length > 1 ? ls.slice(0, -1) : ls));
      },
      isDirty: () => dirty.current,
      multiMode() {
        if (!pos) return false;
        if (posClass) {
          toast('Payment modes are set in the voucher class', 'err');
          return;
        }
        setMulti((m) => !m);
        touch();
      },
    }),
    [books, company, focus, houses, kind, output, party, posCode, sl, toast, cls, userNums, pos, posClass, modes, pays, cashLedger, gstOn, chargesText, chargesMode, chargesLedger, props.date, props.voucherId]
  );

  useEffect(() => {
    if (!initial?.items?.length) focus('party');
  }, [focus, initial, pos]);

  const pickItem = (i: number, it: StockItem) => {
    const l = linesRef.current[i];
    const defRate = output ? it.standard_price : (it.standard_cost || it.standard_price);
    const rateStr = l.rate || (defRate ? fmtAmount(defRate, false) : '');
    const qtyStr = l.qty || (pos ? '1' : '');
    const q = parseQty(qtyStr);
    const r = parseAmount(rateStr);
    const amt = q && r !== null ? lineAmount(q, r, l.disc ?? 0) : 0;
    const invLedger = it.inv_ledger_id ? ledgers.find((x) => x.id === it.inv_ledger_id) : undefined;
    if (!sl && invLedger) {
      setSl(invLedger);
      setSlText(invLedger.name);
    }
    update(i, {
      item: it,
      text: it.name,
      rate: rateStr,
      qty: qtyStr,
      amountText: amt ? fmtAmount(amt, false) : '',
      manualAmount: false,
      rateBp: gstOn ? (/exempt|nil|non-gst/i.test(it.taxability || '') ? 0 : it.rate_bp) : 0,
    });
    focus(multiHouse ? `i${i}-g` : `i${i}-1`);
  };

  const label = 'w-44';
  const showGstCol = gstOn && !hasInvSale;
  const gridCols = {
    gridTemplateColumns: [
      '1fr',
      ...(multiHouse ? ['145px'] : []),
      '135px',
      '120px',
      '72px',
      ...(showGstCol ? ['72px'] : []),
      '145px',
    ].join(' '),
  };
  const head = 'border-y border-tb-line py-px font-bold';

  const cellKeys = (cell: string, value: string) => (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      nextFrom(cell);
    } else if (e.key === 'Backspace' && value === '') {
      e.preventDefault();
      e.stopPropagation();
      prevFrom(cell);
    }
  };
  const amountKeys = (cell: string, value: string, set: (v: string) => void) => (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (value.trim()) {
        const a = parseAmount(value);
        if (a === null) return toast('Enter a valid amount', 'err');
        set(fmtAmount(a));
      }
      nextFrom(cell);
    } else if (e.key === 'Backspace' && value === '') {
      e.preventDefault();
      e.stopPropagation();
      prevFrom(cell);
    }
  };

  const payRow = (m: PosMode) => {
    const p = pays[m];
    const fixed = fixedLedger(m);
    const single = !multi && !posClass;
    return (
      <div key={m} className="flex items-center gap-2">
        <span className="w-40">{single ? 'Cash Tendered' : POS_MODE_LABELS[m]}</span>
        <span>:</span>
        {!single && (
          <div className="w-[220px]">
            {fixed ? (
              <span className="px-1 font-bold">{fixed.name}</span>
            ) : (
              <PickerInput
                className="tb-input w-full font-bold"
                value={p.text}
                title="Ledger Accounts"
                options={payOpts(m)}
                inputRef={(el) => el?.setAttribute('data-cell', `p-${m}-l`)}
                onChange={(t) => setPay(m, { text: t, ledger: null })}
                onPick={(o) => {
                  const l = ledgers.find((x) => x.id === o.id)!;
                  setPay(m, { ledger: l, text: l.name });
                  nextFrom(`p-${m}-l`);
                }}
                onEmptyEnter={() => nextFrom(`p-${m}-a`)}
                onNoMatch={() => toast('Select a ledger from the list', 'err')}
                onBackspaceEmpty={() => prevFrom(`p-${m}-l`)}
              />
            )}
          </div>
        )}
        {m === 'cheque' && (
          <>
            <span className="ml-2">Bank Name</span>
            <input className="tb-input w-32" data-cell="p-cheque-b" value={p.bank} onChange={(e) => setPay(m, { bank: e.target.value })} onKeyDown={cellKeys('p-cheque-b', p.bank)} />
          </>
        )}
        {(m === 'card' || m === 'cheque') && (
          <>
            <span className="ml-2">{m === 'card' ? 'Card No.' : 'Cheque No.'}</span>
            <input className="tb-input w-32" data-cell={`p-${m}-r`} value={p.ref} onChange={(e) => setPay(m, { ref: e.target.value })} onKeyDown={cellKeys(`p-${m}-r`, p.ref)} />
          </>
        )}
        {m === 'cash' && !single && <span className="ml-2">Cash Tendered</span>}
        <input
          className={`tb-input ${num} ml-auto w-36 font-bold`}
          data-cell={`p-${m}-a`}
          value={p.amount}
          onChange={(e) => setPay(m, { amount: e.target.value })}
          onKeyDown={amountKeys(`p-${m}-a`, p.amount, (v) => setPay(m, { amount: v }))}
        />
      </div>
    );
  };

  return (
    <div ref={box} className="flex min-h-[420px] flex-col">
      <div className="mt-3 space-y-px">
        <div className="flex items-center">
          <span className={label}>Party A/c name</span>
          <span className="mr-2">:</span>
          <div className="w-[360px]">
            <PickerInput
              className="tb-input w-full font-bold"
              value={partyText}
              title="Ledger Accounts"
              options={partyOpts}
              inputRef={(el) => el?.setAttribute('data-cell', 'party')}
              onChange={(t) => {
                touch();
                setPartyText(t);
                setParty(null);
              }}
              onPick={(o) => {
                const l = ledgers.find((x) => x.id === o.id)!;
                setParty(l);
                setPartyText(l.name);
                const code = stateCodeOfGstin(l.gstin) || stateCode(l.state);
                setPos(code ? stateName(code) : '');
                const afterParty = gstOn && !hasInvSale ? 'pos' : useDefault ? 'i0-0' : 'sl';
                if (canTrack && !initial?.items?.length && !pos) {
                  void pendingDocs(books.db, type.parent as 'Sales' | 'Purchase', 'invoice', l.id, props.date).then((d) => {
                    setDocs(d);
                    setTrackText('Not Applicable');
                    focus(d.length ? 'track' : afterParty);
                  });
                } else focus(afterParty);
              }}
              onNoMatch={() => toast('Select the party from the list', 'err')}
              onCreate={(text) => window.dispatchEvent(new CustomEvent('tb:create-ledger', { detail: { text, rowIndex: -1 } }))}
            />
          </div>
        </div>
        {canTrack && docs.length > 0 && (
          <div className="flex items-center">
            <span className={label}>Tracking No.</span>
            <span className="mr-2">:</span>
            <div className="w-[360px]">
              <PickerInput
                className="tb-input w-full font-bold"
                value={trackText}
                title="Tracking Numbers"
                options={[{ id: 0, label: 'Not Applicable' }, ...docs.map((d) => ({ id: d.voucher_id, label: d.number, sub: `${d.parent} · ${d.date.split('-').reverse().join('-')}` }))]}
                inputRef={(el) => el?.setAttribute('data-cell', 'track')}
                onChange={(t) => setTrackText(t)}
                onPick={(o) => {
                  setTrackText(o.label);
                  const d = docs.find((x) => x.voucher_id === o.id);
                  if (d) {
                    touch();
                    setLines([
                      ...d.lines.map((pl) => {
                        const it = items.find((x) => x.id === pl.item_id) ?? null;
                        const g = houses.find((x) => x.id === pl.godown_id) ?? houses[0] ?? null;
                        const amt = lineAmount(pl.balance, pl.rate);
                        return { item: it, text: it?.name ?? '', godown: g, godownText: g?.name ?? '', qty: fmtQty(pl.balance, 0), rate: fmtAmount(pl.rate), amountText: amt ? fmtAmount(amt, false) : '', against: pl.movement_id, tracked: d.tracks_stock };
                      }),
                      blank(houses[0]),
                    ]);
                  }
                  focus(gstOn && !hasInvSale ? 'pos' : useDefault ? 'i0-0' : 'sl');
                }}
                onNoMatch={() => toast('Choose a tracking number or Not Applicable', 'err')}
                onBackspaceEmpty={() => focus('party')}
              />
            </div>
          </div>
        )}
        {gstOn && !hasInvSale && (
          <div className="flex items-center">
            <span className={label}>Place of supply</span>
            <span className="mr-2">:</span>
            <input
              className="tb-input w-[360px] font-bold"
              data-cell="pos"
              value={pos2}
              onChange={(e) => {
                touch();
                setPos(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  if (pos2 && !stateCode(pos2)) return toast('Enter a valid state name or code', 'err');
                  focus(useDefault ? 'i0-0' : 'sl');
                } else if (e.key === 'Backspace' && pos2 === '') {
                  e.preventDefault();
                  focus('party');
                }
              }}
            />
            <span className="ml-3 text-xs italic text-[#7a7a7a]">{posCode ? (intra ? 'Intra-state: CGST + SGST' : 'Inter-state: IGST') : 'Optional for 0% / Exempt'}</span>
          </div>
        )}
        {!useDefault && (
          <div className="flex items-center">
            <span className={label}>{hasInvSale ? 'Investment ledger' : output ? 'Sales ledger' : 'Purchase ledger'}</span>
            <span className="mr-2">:</span>
            <div className="w-[360px]">
              <PickerInput
                className="tb-input w-full font-bold"
                value={slText}
                title="Ledger Accounts"
                options={supplyOpts}
                inputRef={(el) => el?.setAttribute('data-cell', 'sl')}
                onChange={(t) => {
                  touch();
                  setSlText(t);
                  setSl(null);
                }}
                onPick={(o) => {
                  const l = ledgers.find((x) => x.id === o.id)!;
                  setSl(l);
                  setSlText(l.name);
                  focus('i0-0');
                }}
                onNoMatch={() => toast('Select a ledger from the list', 'err')}
                onBackspaceEmpty={() => focus(gstOn && !hasInvSale ? 'pos' : 'party')}
              />
            </div>
          </div>
        )}
      </div>

      <div className={`mt-3 grid ${head}`} style={gridCols}>
        <span className="pl-1">Name of Item</span>
        {multiHouse && <span>Godown</span>}
        <span className="pr-1 text-right">Quantity</span>
        <span className="pr-1 text-right">Rate</span>
        <span className="pr-1 text-right">Disc %</span>
        {showGstCol && <span className="pr-1 text-right">GST %</span>}
        <span className="pr-1 text-right">Amount</span>
      </div>
      <div className="flex-1 pt-2">
        {lines.map((l, i) => {
          const q = parseQty(l.qty);
          const amt = effectiveLineAmount(l);
          const shownAmt = l.amountText !== undefined ? l.amountText : (amt ? fmtAmount(amt, false) : '');
          const unitSym = l.item?.unit ?? '';
          const altUnit = l.item?.alt_unit_id ? unitById.get(l.item.alt_unit_id) : undefined;
          const altEqv = q && altUnit && l.item?.alt_conversion ? `${((q / l.item.alt_conversion)).toFixed(2)} ${altUnit.symbol}` : '';
          const gstBp = effectiveRateBp(l);
          return (
            <div key={i} className="grid items-center" style={gridCols}>
              <PickerInput
                className="tb-input w-full font-bold"
                value={l.text}
                title="Stock Items"
                options={itemOpts}
                inputRef={(el) => el?.setAttribute('data-cell', `i${i}-0`)}
                onChange={(t) => update(i, { text: t, item: null })}
                onPick={(o) => pickItem(i, items.find((x) => x.id === o.id)!)}
                onEmptyEnter={() => (i >= 1 ? finish() : false)}
                onCreate={(text) => window.dispatchEvent(new CustomEvent('tb:create-stock-item', { detail: { text } }))}
                onNoMatch={(t) => {
                  const code = t.trim().toLowerCase();
                  const hit = code ? items.find((x) => x.alias && x.alias.toLowerCase() === code) : undefined;
                  if (hit) return pickItem(i, hit);
                  toast('Select an item from the list (Alt+C to create)', 'err');
                }}
                onBackspaceEmpty={() => (i === 0 ? focus(useDefault ? (gstOn && !hasInvSale ? 'pos' : 'party') : 'sl') : focus(`i${i - 1}-4`))}
              />
              {multiHouse && (
                <PickerInput
                  className="tb-input w-full"
                  value={l.godownText}
                  title="Godowns"
                  options={houseOpts}
                  inputRef={(el) => el?.setAttribute('data-cell', `i${i}-g`)}
                  onChange={(t) => update(i, { godownText: t, godown: null })}
                  onPick={(o) => {
                    update(i, { godown: houses.find((g) => g.id === o.id)!, godownText: o.label });
                    focus(`i${i}-1`);
                  }}
                  onNoMatch={() => toast('Select a godown', 'err')}
                  onBackspaceEmpty={() => focus(`i${i}-0`)}
                />
              )}
              <div className="flex flex-col items-end">
                <div className="flex w-full items-center gap-0.5">
                  <input
                    className={`tb-input ${num} w-full font-bold`}
                    data-cell={`i${i}-1`}
                    value={l.qty}
                    onChange={(e) => {
                      const nextQty = e.target.value;
                      const pq = parseQty(nextQty);
                      const pr = parseAmount(l.rate);
                      if (l.manualAmount && l.amountText && pq) {
                        const pa = parseAmount(l.amountText);
                        if (pa) {
                          update(i, { qty: nextQty, rate: fmtAmount(Math.round((pa * QTY_SCALE) / pq), false) });
                          return;
                        }
                      }
                      const nextAmt = pq && pr !== null ? lineAmount(pq, pr, l.disc ?? 0) : 0;
                      update(i, { qty: nextQty, manualAmount: false, amountText: nextAmt ? fmtAmount(nextAmt, false) : '' });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        e.stopPropagation();
                        const pq = parseQty(l.qty);
                        if (!pq) return toast('Enter a valid quantity', 'err');
                        const same = l.batches?.reduce((a, b) => a + b.qty, 0) === pq;
                        const pr = parseAmount(l.rate);
                        const nextAmt = !l.manualAmount && pr !== null ? lineAmount(pq, pr, l.disc ?? 0) : undefined;
                        update(i, {
                          qty: fmtQty(pq, 0),
                          ...(same ? {} : { batches: undefined }),
                          ...(nextAmt !== undefined ? { amountText: nextAmt ? fmtAmount(nextAmt, false) : '' } : {}),
                        });
                        const after = () => (needsBatch(l) ? setBatchFor(i) : focus(`i${i}-2`));
                        if (l.item && party && !l.manualRate && !l.manualAmount && !l.against && kind === 'Sales' && !isInvestmentItem(l.item)) {
                          void getItemPrice(books.db, { item_id: l.item.id, date: props.date, qty: pq, party_id: party.id }).then((p) => {
                            if (p.source !== 'none') {
                              const pa = lineAmount(pq, p.rate, p.disc_bp || 0);
                              update(i, { rate: fmtAmount(p.rate), disc: p.disc_bp || 0, discText: p.disc_bp ? String(p.disc_bp / 100) : '', amountText: fmtAmount(pa, false) });
                            }
                            after();
                          });
                        } else after();
                      } else if (e.key === 'Backspace' && l.qty === '') {
                        e.preventDefault();
                        e.stopPropagation();
                        focus(multiHouse ? `i${i}-g` : `i${i}-0`);
                      }
                    }}
                  />
                  {unitSym && <span className="shrink-0 pr-0.5 text-[11px] text-tb-muted">{unitSym}</span>}
                </div>
                {altEqv && <span className="pr-0.5 text-[10px] italic text-tb-muted">({altEqv})</span>}
              </div>
              <div className="flex w-full items-center gap-0.5">
                <input
                  className={`tb-input ${num} w-full font-bold`}
                  data-cell={`i${i}-2`}
                  value={l.rate}
                  onChange={(e) => {
                    const nextRate = e.target.value;
                    const pq = parseQty(l.qty);
                    const pr = parseAmount(nextRate);
                    const nextAmt = pq && pr !== null ? lineAmount(pq, pr, l.disc ?? 0) : 0;
                    update(i, { rate: nextRate, manualRate: true, manualAmount: false, amountText: nextAmt ? fmtAmount(nextAmt, false) : '' });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.stopPropagation();
                      const p = parseAmount(l.rate);
                      if (p === null) return toast('Enter a valid rate', 'err');
                      const pq = parseQty(l.qty);
                      const nextAmt = pq ? lineAmount(pq, p, l.disc ?? 0) : 0;
                      update(i, { rate: fmtAmount(p), manualAmount: false, amountText: nextAmt ? fmtAmount(nextAmt, false) : '' });
                      focus(`i${i}-3`);
                    } else if (e.key === 'Backspace' && l.rate === '') {
                      e.preventDefault();
                      e.stopPropagation();
                      focus(`i${i}-1`);
                    }
                  }}
                />
                {unitSym && <span className="shrink-0 text-[10px] text-tb-muted">/{unitSym}</span>}
              </div>
              <input
                className={`tb-input ${num} w-full`}
                data-cell={`i${i}-3`}
                placeholder="0"
                value={l.discText ?? (l.disc ? String(l.disc / 100) : '')}
                onChange={(e) => {
                  const nextDisc = e.target.value;
                  const bp = parseDiscBp(nextDisc);
                  const pq = parseQty(l.qty);
                  const pr = parseAmount(l.rate);
                  const nextAmt = pq && pr !== null ? lineAmount(pq, pr, bp) : 0;
                  update(i, { discText: nextDisc, disc: bp, manualAmount: false, amountText: nextAmt ? fmtAmount(nextAmt, false) : '' });
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    focus(showGstCol ? `i${i}-t` : `i${i}-4`);
                  } else if (e.key === 'Backspace' && !(l.discText ?? '')) {
                    e.preventDefault();
                    e.stopPropagation();
                    focus(`i${i}-2`);
                  }
                }}
              />
              {showGstCol && (
                <select
                  className="tb-input w-full text-right text-xs"
                  data-cell={`i${i}-t`}
                  value={gstBp}
                  onChange={(e) => {
                    touch();
                    update(i, { rateBp: Number(e.target.value) });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.stopPropagation();
                      focus(`i${i}-4`);
                    }
                  }}
                >
                  {GST_RATES_BP.map((bp) => (
                    <option key={bp} value={bp}>{rateLabel(bp)}</option>
                  ))}
                </select>
              )}
              <input
                className={`tb-input ${num} w-full font-bold`}
                data-cell={`i${i}-4`}
                value={shownAmt}
                onChange={(e) => {
                  const nextAmtText = e.target.value;
                  const pa = parseAmount(nextAmtText);
                  const pq = parseQty(l.qty);
                  const backRate = pa && pq ? fmtAmount(Math.round((pa * QTY_SCALE) / pq), false) : l.rate;
                  update(i, { amountText: nextAmtText, manualAmount: true, rate: pa && pq ? backRate : l.rate, disc: 0, discText: '' });
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    const pa = parseAmount(shownAmt);
                    if (pa === null || pa <= 0) return toast('Enter a valid amount', 'err');
                    const pq = parseQty(l.qty);
                    const backRate = pq ? fmtAmount(Math.round((pa * QTY_SCALE) / pq), false) : l.rate;
                    update(i, { amountText: fmtAmount(pa, false), manualAmount: true, ...(pq ? { rate: backRate } : {}) });
                    if (i === linesRef.current.length - 1) setLines((ls) => [...ls, blank(houses[0])]);
                    focus(`i${i + 1}-0`);
                  } else if (e.key === 'Backspace' && shownAmt === '') {
                    e.preventDefault();
                    e.stopPropagation();
                    focus(showGstCol ? `i${i}-t` : `i${i}-3`);
                  }
                }}
              />
            </div>
          );
        })}
        {preview.extra.length > 0 && <div className="mt-2" />}
        {preview.extra.map((a) => {
          const cell = `u${a.line_id}`;
          const v = userVals[a.line_id] ?? '';
          return (
            <div key={a.line_id} className="grid items-center" style={gridCols}>
              <span className="pl-10 font-bold italic">{a.ledger}</span>
              {multiHouse && <span />}
              <span />
              <span className="pr-1 text-right">{classLineRate(a)}</span>
              <span />
              {showGstCol && <span />}
              {a.editable ? (
                <input
                  className={`tb-input ${num} w-full font-bold`}
                  data-cell={cell}
                  value={v}
                  onChange={(e) => {
                    touch();
                    setUserVals((u) => ({ ...u, [a.line_id]: e.target.value }));
                  }}
                  onKeyDown={amountKeys(cell, v, (x) => setUserVals((u) => ({ ...u, [a.line_id]: x })))}
                />
              ) : (
                <span className="tb-num pr-1 font-bold">{a.amount ? signedAmount(a.amount) : ''}</span>
              )}
            </div>
          );
        })}
      </div>

      {batchFor !== null && lines[batchFor]?.item && (
        <BatchAllocationDialog
          item={lines[batchFor].item!}
          godownId={lines[batchFor].godown?.id ?? 1}
          qty={parseQty(lines[batchFor].qty) ?? 0}
          outward={outward}
          asOf={props.date}
          initial={lines[batchFor].batches}
          onCancel={() => {
            const i = batchFor;
            setBatchFor(null);
            focus(`i${i}-1`);
          }}
          onDone={(allocs) => {
            const i = batchFor;
            update(i, { batches: allocs });
            setBatchFor(null);
            focus(`i${i}-2`);
          }}
        />
      )}
      <div className="flex items-end gap-6">
        {pos ? (
          <div className="flex-1 space-y-px border-t border-tb-line pt-1">
            {modes.map(payRow)}
            <div className="flex items-center gap-2">
              <span className="w-40">Balance</span>
              <span>:</span>
              <span className="tb-num ml-auto w-36 pr-1 font-bold">{payState.tendered ? fmtAmount(payState.balance, false) : ''}</span>
            </div>
            {payState.due > 0 && payState.due !== preview.total && (
              <div className="flex items-center gap-2 italic text-[#7a7a7a]">
                <span className="w-40">Balance on {party?.name ?? 'party'}</span>
                <span>:</span>
                <span className="tb-num ml-auto w-36 pr-1">{fmtAmount(payState.due, false)}</span>
              </div>
            )}
          </div>
        ) : hasInvSale || hasInvBuy ? (
          <div className="flex-1 space-y-1 border-t border-tb-line pt-2 text-xs">
            <div className="font-bold">{hasInvSale ? 'FIFO Capital Gains & Charges' : 'Investment Purchase Charges (Brokerage / Stamp Duty / STT)'}</div>
            <div className="flex flex-wrap items-center gap-2">
              {hasInvBuy && (
                <select
                  className="tb-input text-xs"
                  value={chargesMode}
                  onChange={(e) => {
                    touch();
                    setChargesMode(e.target.value as 'capitalize' | 'expense');
                  }}
                >
                  <option value="capitalize">Capitalize into FIFO cost (Brokerage/Stamp Duty)</option>
                  <option value="expense">Expense separately (STT/Fees)</option>
                </select>
              )}
              {(hasInvSale || chargesMode === 'expense') && (
                <div className="w-52">
                  <PickerInput
                    className="tb-input w-full"
                    value={chargesLedgerText}
                    title="Charges Ledger"
                    options={chargeOpts}
                    onChange={(t) => {
                      setChargesLedgerText(t);
                      setChargesLedger(null);
                    }}
                    onPick={(o) => {
                      const l = ledgers.find((x) => x.id === o.id)!;
                      setChargesLedger(l);
                      setChargesLedgerText(l.name);
                    }}
                    onNoMatch={() => toast('Select a charges ledger', 'err')}
                  />
                </div>
              )}
              <input
                className={`tb-input ${num} w-28`}
                placeholder="Charges 0.00"
                value={chargesText}
                onChange={(e) => {
                  touch();
                  setChargesText(e.target.value);
                }}
              />
            </div>
            {hasInvSale && cgPreview?.error && <div className="text-red-700">{cgPreview.error}</div>}
            {hasInvSale && cgPreview && !cgPreview.error && (
              <div className="flex gap-4 text-[12px] text-tb-muted">
                <span>FIFO Cost: <b className="text-tb-ink">{fmtAmount(cgPreview.cost, false)}</b></span>
                <span>STCG/(L): <b className="text-tb-ink">{signedAmount(cgPreview.stcg)}</b></span>
                <span>LTCG/(L): <b className="text-tb-ink">{signedAmount(cgPreview.ltcg)}</b></span>
              </div>
            )}
            {hasGoodsLine && <div className="text-red-700">Note: Separate goods and investment entries into distinct vouchers.</div>}
          </div>
        ) : (
          <div className="flex-1" />
        )}
        <div className="w-[340px] text-right">
          <div className="flex justify-between"><span>{gstOn && !hasInvSale ? 'Taxable value' : hasInvSale ? 'Gross proceeds' : 'Sub total'}</span><span>{fmtAmount(preview.taxable, false)}</span></div>
          {preview.taxes.map(([n, a]) => (
            <div key={n} className="flex justify-between"><span className="italic text-[#7a7a7a]">{n}</span><span>{fmtAmount(a, false)}</span></div>
          ))}
          {hasInvSale && (parseAmount(chargesText) ?? 0) > 0 && (
            <div className="flex justify-between italic text-[#7a7a7a]"><span>Less: Charges</span><span>{fmtAmount(parseAmount(chargesText) ?? 0, false)}</span></div>
          )}
          {hasInvBuy && (parseAmount(chargesText) ?? 0) > 0 && (
            <div className="flex justify-between italic text-[#7a7a7a]"><span>Add: Charges ({chargesMode === 'capitalize' ? 'capitalized' : 'expensed'})</span><span>{fmtAmount(parseAmount(chargesText) ?? 0, false)}</span></div>
          )}
          <div className="mt-1 flex justify-between border-y border-tb-ink font-bold">
            <span>{hasInvSale ? 'Net receivable' : hasInvBuy && (parseAmount(chargesText) ?? 0) > 0 ? 'Total payable' : 'Total'}</span>
            <span>{fmtAmount(hasInvSale ? Math.max(0, preview.total - (parseAmount(chargesText) ?? 0)) : hasInvBuy ? preview.total + (parseAmount(chargesText) ?? 0) : preview.total, false)}</span>
          </div>
        </div>
      </div>
    </div>
  );
});
