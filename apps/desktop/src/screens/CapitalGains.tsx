import { Fragment, useMemo, useState } from 'react';
import {
  capitalGainsRegister,
  fmtAmount,
  fmtDate,
  fmtQty,
  openHoldingsReport,
  type GainTerm,
} from '@tallybook/core';
import { useScreen } from '../registry.ts';
import { useStore } from '../store.tsx';
import { useNav } from '../nav.tsx';
import { Frame, th, rowCls, useLoad, usePeriodKey, useSel } from './Reports.tsx';
import { VoucherScreen } from './Voucher.tsx';

export function OpenHoldingsReport() {
  const { books, period } = useStore();
  const nav = useNav();
  const p = usePeriodKey();
  const [expanded, setExpanded] = useState<number | null>(null);
  const data = useLoad(() => openHoldingsReport(books.db, period.to), [period]);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const { sel, setSel, keys } = useSel(rows.length);

  useScreen({
    title: 'Holdings / FIFO Lots',
    keys: {
      ...keys,
      ...p.key,
      Enter: () => {
        const r = rows[sel];
        if (!r) return;
        setExpanded((cur) => (cur === r.item_id ? null : r.item_id));
      },
      'Alt+F1': () => {
        const r = rows[sel];
        if (!r) return;
        setExpanded((cur) => (cur === r.item_id ? null : r.item_id));
      },
    },
    buttons: [p.button],
  });

  if (!data) return null;
  const cell = 'px-2 text-right tabular-nums';
  return (
    <Frame title="Holdings / Open FIFO Lots" subtitle={`As on ${fmtDate(period.to)}`}>
      <table className="w-full">
        <thead>
          <tr>
            <th className={`${th} text-left`}>Security / Scheme</th>
            <th className={`${th} text-left`}>Type</th>
            <th className={`${th} text-left`}>ISIN / Code</th>
            <th className={`${th} text-right`}>Quantity</th>
            <th className={`${th} text-right`}>Avg Cost</th>
            <th className={`${th} text-right`}>Cost Basis</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <Fragment key={r.item_id}>
              <tr
                className={rowCls(i === sel, 'cursor-pointer font-bold')}
                onMouseEnter={() => setSel(i)}
                onClick={() => setExpanded((cur) => (cur === r.item_id ? null : r.item_id))}
              >
                <td className="px-2">{expanded === r.item_id ? '▾ ' : '▸ '}{r.name}</td>
                <td className="px-2 font-normal">{r.asset_type}</td>
                <td className="px-2 font-normal text-tb-muted">{r.isin}</td>
                <td className={cell}>{fmtQty(r.total_qty, 0, r.unit)}</td>
                <td className={cell}>{fmtAmount(r.avg_cost_rate, false)}</td>
                <td className={cell}>{fmtAmount(r.total_cost, false)}</td>
              </tr>
              {expanded === r.item_id && (
                <tr key={`${r.item_id}-lots`}>
                  <td colSpan={6} className="bg-tb-paper/60 px-6 py-2">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="border-b border-tb-line text-tb-muted">
                          <th className="py-1 text-left">Buy Date</th>
                          <th className="py-1 text-left">Vch No.</th>
                          <th className="py-1 text-right">Qty Left</th>
                          <th className="py-1 text-right">Buy Rate</th>
                          <th className="py-1 text-right">Cost Basis</th>
                          <th className="py-1 text-right">Days Held</th>
                          <th className="py-1 text-center">Term</th>
                          <th className="py-1 text-right">Days to LTCG</th>
                        </tr>
                      </thead>
                      <tbody>
                        {r.lots.map((l, idx) => (
                          <tr
                            key={idx}
                            className={l.buy_voucher_id ? 'cursor-pointer hover:bg-tb-hi/40' : ''}
                            onClick={() => l.buy_voucher_id && nav.push(<VoucherScreen voucherId={l.buy_voucher_id} />)}
                          >
                            <td className="py-0.5">{l.buy_date ? fmtDate(l.buy_date) : '—'}</td>
                            <td className="py-0.5">{l.buy_number}</td>
                            <td className="py-0.5 text-right tabular-nums">{fmtQty(l.remaining_qty, 0, r.unit)}</td>
                            <td className="py-0.5 text-right tabular-nums">{fmtAmount(l.unit_rate, false)}</td>
                            <td className="py-0.5 text-right tabular-nums">{fmtAmount(l.remaining_cost, false)}</td>
                            <td className="py-0.5 text-right tabular-nums">{l.holding_days}</td>
                            <td className="py-0.5 text-center font-bold">{l.term_if_sold_today}</td>
                            <td className="py-0.5 text-right tabular-nums">
                              {l.days_to_ltcg === null ? 'N/A (STCG)' : l.days_to_ltcg === 0 ? 'LT eligible' : `${l.days_to_ltcg}d`}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
          <tr className="font-bold">
            <td className="border-y-[3px] border-double border-tb-ink px-2" colSpan={5}>Grand Total (FIFO Cost Basis)</td>
            <td className={`${cell} border-y-[3px] border-double border-tb-ink`}>{fmtAmount(data.total_cost, false)}</td>
          </tr>
        </tbody>
      </table>
      {rows.length === 0 && (
        <div className="py-3 text-tb-muted">
          No open investment holdings. Create a Stock Item with Asset type set to Equity Share, Equity Mutual Fund, Debt Mutual Fund, or Other Capital Asset and record a Purchase voucher.
        </div>
      )}
    </Frame>
  );
}

export function CapitalGainsRegisterReport() {
  const { books, period } = useStore();
  const nav = useNav();
  const p = usePeriodKey();
  const [term, setTerm] = useState<GainTerm | undefined>(undefined);
  const data = useLoad(() => capitalGainsRegister(books.db, period.from, period.to, { term }), [period, term]);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const { sel, setSel, keys } = useSel(rows.length);

  const cycleTerm = () => setTerm((t) => (t === undefined ? 'STCG' : t === 'STCG' ? 'LTCG' : undefined));

  useScreen({
    title: 'Capital Gains Register',
    keys: {
      ...keys,
      ...p.key,
      'Ctrl+F': cycleTerm,
      Enter: () => rows[sel] && nav.push(<VoucherScreen voucherId={rows[sel].sale_voucher_id} />),
    },
    buttons: [p.button, { key: 'Ctrl+F', label: term ? `Term: ${term}` : 'Term: All', run: cycleTerm }],
  });

  if (!data) return null;
  const s = data.summary;
  const cell = 'px-2 text-right tabular-nums';
  return (
    <Frame title="Capital Gains Register (FIFO Lot Matching)" subtitle={`${fmtDate(period.from)} to ${fmtDate(period.to)}${term ? ` · ${term} Only` : ''}`}>
      <table className="w-full text-[13px]">
        <thead>
          <tr>
            <th className={`${th} text-left`}>Sell Date</th>
            <th className={`${th} text-left`}>Vch No.</th>
            <th className={`${th} text-left`}>Security</th>
            <th className={`${th} text-left`}>Buy Date</th>
            <th className={`${th} text-left`}>Buy Vch</th>
            <th className={`${th} text-right`}>Days</th>
            <th className={`${th} text-right`}>Qty</th>
            <th className={`${th} text-right`}>Cost Basis</th>
            <th className={`${th} text-right`}>Proceeds</th>
            <th className={`${th} text-right`}>Gain / (Loss)</th>
            <th className={`${th} text-center`}>Term</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr
              key={r.id}
              className={rowCls(i === sel)}
              onMouseEnter={() => setSel(i)}
              onClick={() => nav.push(<VoucherScreen voucherId={r.sale_voucher_id} />)}
            >
              <td className="px-2">{fmtDate(r.sell_date)}</td>
              <td className="px-2">{r.sale_number}</td>
              <td className="px-2 font-bold">{r.item_name}</td>
              <td className="px-2">{r.buy_date ? fmtDate(r.buy_date) : '—'}</td>
              <td className="px-2">{r.buy_number}</td>
              <td className={cell}>{r.holding_days}</td>
              <td className={cell}>{fmtQty(r.qty, 0, r.unit)}</td>
              <td className={cell}>{fmtAmount(r.cost_basis, false)}</td>
              <td className={cell}>{fmtAmount(r.proceeds, false)}</td>
              <td className={`${cell} font-bold`}>{r.gain_loss < 0 ? `(${fmtAmount(-r.gain_loss, false)})` : fmtAmount(r.gain_loss, false)}</td>
              <td className="px-2 text-center font-bold">{r.term}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <div className="py-3 text-tb-muted">No realized capital gain entries in this period.</div>}
      <div className="mt-4 grid max-w-2xl grid-cols-2 gap-x-8 gap-y-1 border-t border-tb-ink pt-2 text-[13px]">
        <div className="flex justify-between"><span>Short Term Capital Gain (STCG)</span><span className="tabular-nums">{fmtAmount(s.stcg, false)}</span></div>
        <div className="flex justify-between"><span>Long Term Capital Gain (LTCG)</span><span className="tabular-nums">{fmtAmount(s.ltcg, false)}</span></div>
        <div className="flex justify-between"><span>Short Term Capital Loss (STCL)</span><span className="tabular-nums">{fmtAmount(s.stcl, false)}</span></div>
        <div className="flex justify-between"><span>Long Term Capital Loss (LTCL)</span><span className="tabular-nums">{fmtAmount(s.ltcl, false)}</span></div>
        <div className="flex justify-between border-t border-tb-line font-bold"><span>Net STCG / (STCL)</span><span className="tabular-nums">{s.net_stcg < 0 ? `(${fmtAmount(-s.net_stcg, false)})` : fmtAmount(s.net_stcg, false)}</span></div>
        <div className="flex justify-between border-t border-tb-line font-bold"><span>Net LTCG / (LTCL)</span><span className="tabular-nums">{s.net_ltcg < 0 ? `(${fmtAmount(-s.net_ltcg, false)})` : fmtAmount(s.net_ltcg, false)}</span></div>
        <div className="col-span-2 mt-1 flex justify-between border-y-[3px] border-double border-tb-ink py-0.5 font-bold">
          <span>Total Net Realized Gain / (Loss)</span>
          <span className="tabular-nums">{s.net_total < 0 ? `(${fmtAmount(-s.net_total, false)})` : fmtAmount(s.net_total, false)}</span>
        </div>
      </div>
    </Frame>
  );
}

import {
  corporateActionsList,
  deleteCorporateAction,
  deleteDividend,
  dividendReport,
  importInvestmentCsv,
  isInvestmentItem,
  parseAmount,
  parseQty,
  previewInvestmentCsv,
  recordBonusShares,
  recordDividend,
  recordStockSplit,
  stockItems as loadStockItems,
  todayIso,
  type InvestmentCsvRow,
  type Ledger,
  type StockItem,
} from '@tallybook/core';
import { useEffect } from 'react';
import { useDialogs } from '../ui/Dialogs.tsx';

export function CorporateActionsScreen() {
  const { books, company, bump, toast, version } = useStore();
  const dialogs = useDialogs();
  const [items, setItems] = useState<StockItem[]>([]);
  const [kind, setKind] = useState<'bonus' | 'split'>('bonus');
  const [itemId, setItemId] = useState<number>(0);
  const [date, setDate] = useState(() => company?.books_from ?? todayIso());
  const [qty, setQty] = useState('');
  const [num, setNum] = useState('5');
  const [den, setDen] = useState('1');
  const [notes, setNotes] = useState('');
  useEffect(() => {
    void loadStockItems(books.db).then((all) => {
      const inv = all.filter(isInvestmentItem);
      setItems(inv);
      if (!itemId && inv[0]) setItemId(inv[0].id);
    });
  }, [books, version]);
  const list = useLoad(() => corporateActionsList(books.db), [version]);
  useScreen({ title: 'Corporate Actions (Bonus / Split)', noPeriod: true, buttons: [] });

  const save = async () => {
    if (!itemId) return toast('Select an investment security', 'err');
    try {
      if (kind === 'bonus') {
        const q = parseQty(qty);
        if (!q) return toast('Enter a valid bonus quantity', 'err');
        await recordBonusShares(books, { item_id: itemId, date, bonus_qty: q, notes });
        toast('Bonus shares recorded (zero-cost FIFO lot)', 'ok');
        setQty('');
      } else {
        await recordStockSplit(books.db, { item_id: itemId, date, ratio_num: Number(num), ratio_den: Number(den), notes });
        toast(`Stock split ${num}:${den} recorded`, 'ok');
      }
      setNotes('');
      bump();
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };
  const remove = async (id: number) => {
    if (!(await dialogs.confirm('Delete corporate action ?', { title: 'Delete', def: false }))) return;
    try {
      await deleteCorporateAction(books, id);
      bump();
      toast('Deleted', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  return (
    <Frame title="Corporate Actions (Bonus Shares & Stock Splits)" plain>
      <div className="mb-4 max-w-3xl space-y-2 border border-tb-line bg-tb-paper p-3 text-[13px]">
        <div className="grid grid-cols-[150px_1fr] items-center gap-2">
          <label>Action type</label>
          <select className="tb-input w-64" value={kind} onChange={(e) => setKind(e.target.value as 'bonus' | 'split')}>
            <option value="bonus">Bonus Shares (0-cost lot on allotment date)</option>
            <option value="split">Stock Split (scales open lots, keeps date &amp; cost)</option>
          </select>
          <label>Security / Scheme</label>
          <select className="tb-input w-64" value={itemId} onChange={(e) => setItemId(Number(e.target.value))}>
            {items.map((it) => <option key={it.id} value={it.id}>{it.name} ({it.unit})</option>)}
          </select>
          <label>{kind === 'bonus' ? 'Allotment date' : 'Split date'}</label>
          <input type="date" className="tb-input w-44" value={date} onChange={(e) => setDate(e.target.value)} />
          {kind === 'bonus' ? (
            <>
              <label>Bonus quantity</label>
              <input className="tb-input w-36 text-right" placeholder="e.g. 10" value={qty} onChange={(e) => setQty(e.target.value)} />
            </>
          ) : (
            <>
              <label>Ratio (new : old)</label>
              <div className="flex items-center gap-2">
                <input className="tb-input w-16 text-right" value={num} onChange={(e) => setNum(e.target.value)} />
                <span>for every</span>
                <input className="tb-input w-16 text-right" value={den} onChange={(e) => setDen(e.target.value)} />
              </div>
            </>
          )}
          <label>Notes</label>
          <input className="tb-input w-80" placeholder="Optional narration" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        <button className="cursor-pointer border border-tb-ink bg-tb-top px-4 py-1 text-white" onClick={() => void save()}>
          Record {kind === 'bonus' ? 'Bonus Issue' : 'Stock Split'}
        </button>
      </div>
      <table className="w-full text-[13px]">
        <thead>
          <tr>
            <th className={`${th} text-left`}>Date</th>
            <th className={`${th} text-left`}>Security</th>
            <th className={`${th} text-left`}>Action</th>
            <th className={`${th} text-right`}>Details</th>
            <th className={`${th} text-left`}>Notes</th>
            <th className={th} />
          </tr>
        </thead>
        <tbody>
          {(list ?? []).map((a) => (
            <tr key={a.id} className="border-b border-tb-line/50">
              <td className="px-2">{fmtDate(a.action_date)}</td>
              <td className="px-2 font-bold">{a.item_name}</td>
              <td className="px-2">{a.kind === 'bonus' ? 'Bonus Issue' : 'Stock Split'}</td>
              <td className="px-2 text-right tabular-nums">{a.kind === 'bonus' ? `+${fmtQty(a.qty_added, 0, a.unit)}` : `${a.ratio_num}:${a.ratio_den}`}</td>
              <td className="px-2 text-tb-muted">{a.notes}</td>
              <td className="px-2 text-right">
                <button className="cursor-pointer border-0 bg-transparent text-xs text-red-700 underline" onClick={() => void remove(a.id)}>Delete</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {(list ?? []).length === 0 && <div className="py-2 text-tb-muted">No bonus issues or stock splits recorded yet.</div>}
    </Frame>
  );
}

export function DividendsScreen() {
  const { books, company, period, bump, toast, version } = useStore();
  const dialogs = useDialogs();
  const p = usePeriodKey();
  const [items, setItems] = useState<StockItem[]>([]);
  const [banks, setBanks] = useState<Ledger[]>([]);
  const [itemId, setItemId] = useState<number>(0);
  const [bankId, setBankId] = useState<number>(0);
  const [date, setDate] = useState(() => company?.books_from ?? todayIso());
  const [gross, setGross] = useState('');
  const [tds, setTds] = useState('');
  const [notes, setNotes] = useState('');
  useEffect(() => {
    void Promise.all([loadStockItems(books.db), books.ledgers()]).then(([all, ls]) => {
      const inv = all.filter(isInvestmentItem);
      const bs = ls.filter((l) => /bank|cash/i.test(l.group_name));
      setItems(inv);
      setBanks(bs);
      if (!itemId && inv[0]) setItemId(inv[0].id);
      if (!bankId && bs[0]) setBankId(bs[0].id);
    });
  }, [books, version]);
  const data = useLoad(() => dividendReport(books.db, period.from, period.to), [period, version]);
  useScreen({ title: 'Dividend Register', keys: { ...p.key }, buttons: [p.button] });

  const save = async () => {
    const g = parseAmount(gross);
    const t = tds.trim() ? (parseAmount(tds) ?? 0) : 0;
    if (!itemId) return toast('Select a security', 'err');
    if (!bankId) return toast('Select a bank/cash ledger', 'err');
    if (!g || g <= 0) return toast('Enter a valid gross dividend amount', 'err');
    try {
      await recordDividend(books, { item_id: itemId, bank_ledger_id: bankId, date, gross_amount: g, tds_amount: t, notes });
      setGross('');
      setTds('');
      setNotes('');
      bump();
      toast('Dividend receipt recorded', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };
  const remove = async (id: number) => {
    if (!(await dialogs.confirm('Delete dividend entry and its voucher ?', { title: 'Delete', def: false }))) return;
    try {
      await deleteDividend(books, id);
      bump();
      toast('Deleted', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  return (
    <Frame title="Dividend Income Register" subtitle={`${fmtDate(period.from)} to ${fmtDate(period.to)}`}>
      <div className="mb-4 max-w-3xl space-y-2 border border-tb-line bg-tb-paper p-3 text-[13px]">
        <div className="grid grid-cols-[150px_1fr] items-center gap-2">
          <label>Security / Scheme</label>
          <select className="tb-input w-64" value={itemId} onChange={(e) => setItemId(Number(e.target.value))}>
            {items.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
          </select>
          <label>Received in Bank/Cash</label>
          <select className="tb-input w-64" value={bankId} onChange={(e) => setBankId(Number(e.target.value))}>
            {banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <label>Date</label>
          <input type="date" className="tb-input w-44" value={date} onChange={(e) => setDate(e.target.value)} />
          <label>Gross dividend</label>
          <input className="tb-input w-36 text-right" placeholder="0.00" value={gross} onChange={(e) => setGross(e.target.value)} />
          <label>TDS deducted (optional)</label>
          <input className="tb-input w-36 text-right" placeholder="0.00" value={tds} onChange={(e) => setTds(e.target.value)} />
          <label>Notes</label>
          <input className="tb-input w-80" placeholder="e.g. Interim dividend FY25" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        <button className="cursor-pointer border border-tb-ink bg-tb-top px-4 py-1 text-white" onClick={() => void save()}>
          Record Dividend Receipt
        </button>
      </div>
      <table className="w-full text-[13px]">
        <thead>
          <tr>
            <th className={`${th} text-left`}>Date</th>
            <th className={`${th} text-left`}>Vch No.</th>
            <th className={`${th} text-left`}>Security</th>
            <th className={`${th} text-right`}>Gross</th>
            <th className={`${th} text-right`}>TDS</th>
            <th className={`${th} text-right`}>Net Received</th>
            <th className={th} />
          </tr>
        </thead>
        <tbody>
          {(data?.rows ?? []).map((r) => (
            <tr key={r.id} className="border-b border-tb-line/50">
              <td className="px-2">{fmtDate(r.ex_date)}</td>
              <td className="px-2">{r.voucher_number}</td>
              <td className="px-2 font-bold">{r.item_name}</td>
              <td className="px-2 text-right tabular-nums">{fmtAmount(r.gross_amount, false)}</td>
              <td className="px-2 text-right tabular-nums">{fmtAmount(r.tds_amount, false)}</td>
              <td className="px-2 text-right tabular-nums font-bold">{fmtAmount(r.net_amount, false)}</td>
              <td className="px-2 text-right">
                <button className="cursor-pointer border-0 bg-transparent text-xs text-red-700 underline" onClick={() => void remove(r.id)}>Delete</button>
              </td>
            </tr>
          ))}
          <tr className="font-bold">
            <td className="border-y-[3px] border-double border-tb-ink px-2" colSpan={3}>Total</td>
            <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtAmount(data?.total_gross ?? 0, false)}</td>
            <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtAmount(data?.total_tds ?? 0, false)}</td>
            <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtAmount(data?.total_net ?? 0, false)}</td>
            <td className="border-y-[3px] border-double border-tb-ink" />
          </tr>
        </tbody>
      </table>
    </Frame>
  );
}

export function ImportInvestmentsScreen() {
  const { books, bump, toast } = useStore();
  const [csv, setCsv] = useState('date,action,symbol,asset_type,qty,rate,charges,party,ref\n');
  const [preview, setPreview] = useState<{ rows: InvestmentCsvRow[]; errors: string[] } | null>(null);
  const [capBuy, setCapBuy] = useState(true);
  useScreen({ title: 'Import Broker / MF CSV', noPeriod: true, buttons: [] });

  const doPreview = async () => {
    setPreview(await previewInvestmentCsv(books, csv));
  };
  const doImport = async () => {
    try {
      const res = await importInvestmentCsv(books, csv, { capitalizeBuyCharges: capBuy });
      bump();
      toast(`Imported ${res.imported} trade(s), skipped ${res.skipped} duplicate(s)${res.errors.length ? `, ${res.errors.length} error(s)` : ''}`, res.errors.length ? 'err' : 'ok');
      setPreview(await previewInvestmentCsv(books, csv));
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  return (
    <Frame title="Import Broker / Mutual Fund CSV" plain>
      <div className="space-y-3 text-[13px]">
        <p className="text-tb-muted">
          Paste tradebook CSV (Zerodha, Groww, CAMS/KFintech or custom) with columns: <code>date, action (BUY/SELL), symbol, asset_type, qty, rate/amount, charges, party, ref</code>.
        </p>
        <input
          type="file"
          accept=".csv,text/csv"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void f.text().then(setCsv);
          }}
        />
        <textarea className="tb-input h-36 w-full font-mono text-xs" value={csv} onChange={(e) => setCsv(e.target.value)} />
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={capBuy} onChange={(e) => setCapBuy(e.target.checked)} />
          Capitalize BUY charges (brokerage/stamp duty) into FIFO lot cost basis
        </label>
        <div className="flex gap-3">
          <button className="cursor-pointer border border-tb-ink bg-white px-4 py-1" onClick={() => void doPreview()}>Preview</button>
          <button className="cursor-pointer border border-tb-ink bg-tb-top px-4 py-1 text-white" onClick={() => void doImport()}>Import Trades</button>
        </div>
        {preview?.errors.map((err, i) => <div key={i} className="text-red-700">{err}</div>)}
        {preview && preview.rows.length > 0 && (
          <table className="w-full text-xs">
            <thead>
              <tr className="border-y border-tb-ink">
                <th className="px-2 py-1 text-left">Row</th>
                <th className="px-2 py-1 text-left">Date</th>
                <th className="px-2 py-1 text-left">Action</th>
                <th className="px-2 py-1 text-left">Symbol</th>
                <th className="px-2 py-1 text-left">Type</th>
                <th className="px-2 py-1 text-right">Qty</th>
                <th className="px-2 py-1 text-right">Amount</th>
                <th className="px-2 py-1 text-right">Charges</th>
                <th className="px-2 py-1 text-left">Status</th>
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((r) => (
                <tr key={r.row} className="border-b border-tb-line/50">
                  <td className="px-2">{r.row}</td>
                  <td className="px-2">{r.date || '—'}</td>
                  <td className="px-2 font-bold">{r.action}</td>
                  <td className="px-2">{r.symbol} {r.exists ? '' : <span className="italic text-tb-muted">(new)</span>}</td>
                  <td className="px-2">{r.asset_type}</td>
                  <td className="px-2 text-right tabular-nums">{fmtQty(r.qty)}</td>
                  <td className="px-2 text-right tabular-nums">{fmtAmount(r.amount, false)}</td>
                  <td className="px-2 text-right tabular-nums">{fmtAmount(r.charges, false)}</td>
                  <td className={`px-2 ${r.error ? 'text-red-700' : r.duplicate ? 'text-tb-muted' : 'text-green-800'}`}>
                    {r.error || (r.duplicate ? 'Duplicate (skipped)' : 'Ready')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Frame>
  );
}
