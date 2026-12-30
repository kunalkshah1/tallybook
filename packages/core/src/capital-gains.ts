import { CoreError, one, type Db, type Stmt } from './db.ts';
import type { Books, EntryInput, StockLineInput, VoucherRow } from './books.ts';
import { QTY_SCALE, createStockItem, createUnit, ensureStockVoucherTypes, isInvestmentItem, lineAmount, stockItem, stockItems, units, type StockItem } from './inventory.ts';
import { ORDER_PARENTS_SQL } from './schema.ts';

export const CAPITAL_GAINS_SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS cg_lot_matches (
    id INTEGER PRIMARY KEY,
    sale_voucher_id INTEGER NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
    sale_movement_id INTEGER REFERENCES stock_movements(id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES stock_items(id),
    buy_voucher_id INTEGER,
    buy_date TEXT NOT NULL DEFAULT '',
    sell_date TEXT NOT NULL,
    holding_days INTEGER NOT NULL DEFAULT 0,
    qty INTEGER NOT NULL,
    cost_basis INTEGER NOT NULL,
    proceeds INTEGER NOT NULL,
    gain_loss INTEGER NOT NULL,
    term TEXT NOT NULL CHECK (term IN ('STCG','LTCG')),
    asset_type TEXT NOT NULL DEFAULT '',
    seq INTEGER NOT NULL DEFAULT 0
  )`,
  'CREATE INDEX IF NOT EXISTS idx_cg_matches_sale ON cg_lot_matches(sale_voucher_id)',
  'CREATE INDEX IF NOT EXISTS idx_cg_matches_item ON cg_lot_matches(item_id)',
  'CREATE INDEX IF NOT EXISTS idx_cg_matches_date ON cg_lot_matches(sell_date)',
  `CREATE TABLE IF NOT EXISTS cg_meta (
    voucher_id INTEGER PRIMARY KEY REFERENCES vouchers(id) ON DELETE CASCADE,
    charges INTEGER NOT NULL DEFAULT 0,
    charges_ledger_id INTEGER,
    cost_basis_total INTEGER NOT NULL DEFAULT 0,
    proceeds_total INTEGER NOT NULL DEFAULT 0,
    gain_loss_total INTEGER NOT NULL DEFAULT 0,
    stcg_total INTEGER NOT NULL DEFAULT 0,
    ltcg_total INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS cg_corporate_actions (
    id INTEGER PRIMARY KEY,
    item_id INTEGER NOT NULL REFERENCES stock_items(id),
    kind TEXT NOT NULL CHECK (kind IN ('bonus','split')),
    action_date TEXT NOT NULL,
    ratio_num INTEGER NOT NULL DEFAULT 1,
    ratio_den INTEGER NOT NULL DEFAULT 1,
    qty_added INTEGER NOT NULL DEFAULT 0,
    voucher_id INTEGER,
    notes TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS idx_cg_ca_item ON cg_corporate_actions(item_id)',
  `CREATE TABLE IF NOT EXISTS cg_dividends (
    id INTEGER PRIMARY KEY,
    voucher_id INTEGER NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES stock_items(id),
    ex_date TEXT NOT NULL,
    gross_amount INTEGER NOT NULL,
    tds_amount INTEGER NOT NULL DEFAULT 0,
    net_amount INTEGER NOT NULL,
    notes TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS idx_cg_div_date ON cg_dividends(ex_date)',
  'CREATE INDEX IF NOT EXISTS idx_cg_div_item ON cg_dividends(item_id)',
];

const cgEnsuring = new WeakMap<Db, Promise<void>>();

export function ensureCapitalGains(db: Db): Promise<void> {
  const prev = cgEnsuring.get(db);
  if (prev) return prev;
  const run = (async () => {
    await db.batch(CAPITAL_GAINS_SCHEMA.map((sql) => ({ sql })));
    const cols = await db.select<{ name: string }>('PRAGMA table_info(cg_meta)').catch(() => []);
    if (cols.length && !cols.some((c) => c.name === 'charges_mode')) {
      await db.batch([{ sql: "ALTER TABLE cg_meta ADD COLUMN charges_mode TEXT NOT NULL DEFAULT 'expense'" }]).catch(() => undefined);
    }
  })();
  cgEnsuring.set(db, run);
  run.catch(() => cgEnsuring.delete(db));
  return run;
}

export type GainTerm = 'STCG' | 'LTCG';

/** Debt Mutual Funds acquired on or after 1 Apr 2023 are always taxed as STCG under Sec. 50AA. */
export const DEBT_MF_50AA_DATE = '2023-04-01';

export function cgDaysBetween(fromIso: string, toIso: string): number {
  if (!fromIso || !toIso) return 0;
  const ms = Date.parse(toIso) - Date.parse(fromIso);
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, Math.round(ms / 86400000));
}

export function defaultLtHoldingDays(assetType: string, buyDate = ''): number | null {
  if (assetType === 'Equity Share' || assetType === 'Equity Mutual Fund') return 365;
  if (assetType === 'Debt Mutual Fund') {
    if (buyDate && buyDate >= DEBT_MF_50AA_DATE) return null; // always short-term
    return 1095;
  }
  return 730; // Other Capital Asset (unlisted shares / general capital asset)
}

export function classifyCapitalGainTerm(assetType: string, buyDate: string, sellDate: string, customLtDays = 0): { holding_days: number; term: GainTerm; lt_threshold: number | null } {
  const holding_days = cgDaysBetween(buyDate, sellDate);
  if (customLtDays > 0) {
    return { holding_days, term: holding_days > customLtDays ? 'LTCG' : 'STCG', lt_threshold: customLtDays };
  }
  const threshold = defaultLtHoldingDays(assetType, buyDate);
  if (threshold === null) return { holding_days, term: 'STCG', lt_threshold: null };
  return { holding_days, term: holding_days > threshold ? 'LTCG' : 'STCG', lt_threshold: threshold };
}

export interface FifoLot {
  buy_voucher_id: number | null;
  buy_number: string;
  buy_date: string;
  orig_qty: number;
  remaining_qty: number;
  orig_cost: number;
  remaining_cost: number;
  unit_rate: number;
}

export interface ItemFifoState {
  item: StockItem;
  open_lots: FifoLot[];
  total_qty: number;
  total_cost: number;
  avg_cost_rate: number;
}

interface RawLotMove {
  voucher_id: number;
  number: string;
  date: string;
  qty: number;
  rate: number;
  amount: number;
  parent: string;
}

export async function computeFifoLots(
  db: Db,
  itemId: number,
  asOf: string,
  opts: { excludeVoucherId?: number } = {}
): Promise<ItemFifoState> {
  const item = await stockItem(db, itemId);
  if (!item) throw new CoreError('not_found', 'Stock item not found');
  const co = await one<{ fy_start: string }>(db, 'SELECT fy_start FROM company WHERE id = 1');
  const openDate = co?.fy_start ?? '';
  const lots: FifoLot[] = [];
  if (item.opening_qty > 0) {
    lots.push({
      buy_voucher_id: null,
      buy_number: 'Opening',
      buy_date: item.opening_buy_date || openDate,
      orig_qty: item.opening_qty,
      remaining_qty: item.opening_qty,
      orig_cost: item.opening_value,
      remaining_cost: item.opening_value,
      unit_rate: item.opening_rate || Math.round((item.opening_value * QTY_SCALE) / item.opening_qty),
    });
  }
  const exClause = opts.excludeVoucherId ? ' AND v.id <> ?' : '';
  const params: (string | number)[] = opts.excludeVoucherId ? [itemId, asOf, opts.excludeVoucherId] : [itemId, asOf];
  const moves = await db.select<RawLotMove>(
    `SELECT v.id AS voucher_id, v.number, v.date, m.qty, m.rate, m.amount, t.parent
     FROM stock_movements m
     JOIN vouchers v ON v.id = m.voucher_id
     JOIN voucher_types t ON t.id = v.type_id
     WHERE m.item_id = ? AND v.cancelled = 0 AND m.tracked = 0 AND v.date <= ? AND t.parent NOT IN ${ORDER_PARENTS_SQL}${exClause}
     ORDER BY v.date, v.id, m.seq, m.id`,
    params
  );
  const hasCa = await one(db, "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'cg_corporate_actions'");
  const splits = hasCa
    ? await db.select<{ action_date: string; ratio_num: number; ratio_den: number; id: number }>(
        "SELECT id, action_date, ratio_num, ratio_den FROM cg_corporate_actions WHERE item_id = ? AND kind = 'split' AND action_date <= ? ORDER BY action_date, id",
        [itemId, asOf]
      )
    : [];
  let splitIdx = 0;
  const applySplitsUpTo = (date: string) => {
    while (splitIdx < splits.length && splits[splitIdx].action_date <= date) {
      const sp = splits[splitIdx++];
      if (sp.ratio_num > 0 && sp.ratio_den > 0) {
        for (const l of lots) {
          if (l.remaining_qty > 0) {
            l.orig_qty = Math.round((l.orig_qty * sp.ratio_num) / sp.ratio_den);
            l.remaining_qty = Math.round((l.remaining_qty * sp.ratio_num) / sp.ratio_den);
            l.unit_rate = l.remaining_qty > 0 ? Math.round((l.remaining_cost * QTY_SCALE) / l.remaining_qty) : 0;
          }
        }
      }
    }
  };
  for (const m of moves) {
    applySplitsUpTo(m.date);
    let q = m.qty;
    let amt = m.amount;
    if (m.parent === 'Physical Stock') {
      const cur = lots.reduce((s, l) => s + l.remaining_qty, 0);
      q = m.qty - cur;
      if (q === 0) continue;
      if (q > 0) {
        const avg = cur > 0 ? lots.reduce((s, l) => s + l.remaining_cost, 0) / cur : 0;
        amt = Math.round(q * avg);
      }
    }
    if (q > 0) {
      lots.push({
        buy_voucher_id: m.voucher_id,
        buy_number: m.number,
        buy_date: m.date,
        orig_qty: q,
        remaining_qty: q,
        orig_cost: amt,
        remaining_cost: amt,
        unit_rate: m.rate || Math.round((amt * QTY_SCALE) / q),
      });
    } else {
      let left = -q;
      for (const l of lots) {
        if (left <= 0) break;
        if (l.remaining_qty <= 0) continue;
        const take = Math.min(left, l.remaining_qty);
        const cost = take === l.remaining_qty ? l.remaining_cost : Math.round((l.remaining_cost * take) / l.remaining_qty);
        l.remaining_qty -= take;
        l.remaining_cost -= cost;
        left -= take;
      }
    }
  }
  applySplitsUpTo(asOf);
  const open_lots = lots.filter((l) => l.remaining_qty > 0);
  const total_qty = open_lots.reduce((s, l) => s + l.remaining_qty, 0);
  const total_cost = open_lots.reduce((s, l) => s + l.remaining_cost, 0);
  return {
    item,
    open_lots,
    total_qty,
    total_cost,
    avg_cost_rate: total_qty > 0 ? Math.round((total_cost * QTY_SCALE) / total_qty) : 0,
  };
}

export interface LotMatch {
  item_id: number;
  item_name: string;
  asset_type: string;
  buy_voucher_id: number | null;
  buy_number: string;
  buy_date: string;
  sell_date: string;
  holding_days: number;
  qty: number;
  cost_basis: number;
  proceeds: number;
  gain_loss: number;
  term: GainTerm;
}

export interface SaleFifoMatchResult {
  item: StockItem;
  matches: LotMatch[];
  total_cost_basis: number;
  total_proceeds: number;
  total_gain_loss: number;
  stcg: number;
  ltcg: number;
}

export async function matchSaleFifo(
  db: Db,
  itemId: number,
  qty: number,
  proceeds: number,
  sellDate: string,
  opts: { excludeVoucherId?: number } = {}
): Promise<SaleFifoMatchResult> {
  if (!(qty > 0)) throw new CoreError('invalid', 'Sale quantity must be positive');
  const state = await computeFifoLots(db, itemId, sellDate, opts);
  if (qty > state.total_qty) {
    throw new CoreError(
      'invalid',
      `Insufficient FIFO lots for ${state.item.name}: trying to sell ${qty / QTY_SCALE} ${state.item.unit} but only ${state.total_qty / QTY_SCALE} ${state.item.unit} held as of ${sellDate}`
    );
  }
  const matches: LotMatch[] = [];
  let leftQty = qty;
  let leftProceeds = proceeds;
  for (const lot of state.open_lots) {
    if (leftQty <= 0) break;
    const take = Math.min(leftQty, lot.remaining_qty);
    const cost_basis = take === lot.remaining_qty ? lot.remaining_cost : Math.round((lot.remaining_cost * take) / lot.remaining_qty);
    const share = take === leftQty ? leftProceeds : Math.round((proceeds * take) / qty);
    const gain_loss = share - cost_basis;
    const { holding_days, term } = classifyCapitalGainTerm(state.item.asset_type || 'Equity Share', lot.buy_date, sellDate, state.item.lt_holding_days || 0);
    matches.push({
      item_id: state.item.id,
      item_name: state.item.name,
      asset_type: state.item.asset_type || 'Equity Share',
      buy_voucher_id: lot.buy_voucher_id,
      buy_number: lot.buy_number,
      buy_date: lot.buy_date,
      sell_date: sellDate,
      holding_days,
      qty: take,
      cost_basis,
      proceeds: share,
      gain_loss,
      term,
    });
    leftQty -= take;
    leftProceeds -= share;
  }
  const total_cost_basis = matches.reduce((s, m) => s + m.cost_basis, 0);
  const stcg = matches.filter((m) => m.term === 'STCG').reduce((s, m) => s + m.gain_loss, 0);
  const ltcg = matches.filter((m) => m.term === 'LTCG').reduce((s, m) => s + m.gain_loss, 0);
  return {
    item: state.item,
    matches,
    total_cost_basis,
    total_proceeds: proceeds,
    total_gain_loss: proceeds - total_cost_basis,
    stcg,
    ltcg,
  };
}

export interface CapitalGainLedgers {
  stcg: number;
  ltcg: number;
  stcl: number;
  ltcl: number;
}

export const CG_LEDGER_NAMES = {
  stcg: 'Short Term Capital Gain',
  ltcg: 'Long Term Capital Gain',
  stcl: 'Short Term Capital Loss',
  ltcl: 'Long Term Capital Loss',
} as const;

export async function ensureCapitalGainLedgers(books: Books): Promise<CapitalGainLedgers> {
  const existing = await books.ledgers();
  const groups = await books.groups();
  const indInc = groups.find((g) => g.name === 'Indirect Incomes')!.id;
  const indExp = groups.find((g) => g.name === 'Indirect Expenses')!.id;
  const getOrCreate = async (name: string, groupId: number): Promise<number> => {
    const hit = existing.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (hit) return hit.id;
    const created = await books.createLedger({ name, group_id: groupId });
    return created.id;
  };
  return {
    stcg: await getOrCreate(CG_LEDGER_NAMES.stcg, indInc),
    ltcg: await getOrCreate(CG_LEDGER_NAMES.ltcg, indInc),
    stcl: await getOrCreate(CG_LEDGER_NAMES.stcl, indExp),
    ltcl: await getOrCreate(CG_LEDGER_NAMES.ltcl, indExp),
  };
}

export interface CapitalGainSaleLine {
  item_id: number;
  godown_id?: number | null;
  inv_ledger_id?: number | null;
  qty: number;
  rate: number;
  amount?: number;
  discount_bp?: number;
}

export interface CapitalGainSalePlan {
  entries: EntryInput[];
  stock: StockLineInput[];
  matchesByIndex: LotMatch[][];
  gross_proceeds: number;
  charges: number;
  net_proceeds: number;
  cost_basis_total: number;
  gain_loss_total: number;
  stcg_total: number;
  ltcg_total: number;
}

/**
 * Plans a Sale/Redemption voucher for Investment items (Shares, Mutual Funds, Capital Assets).
 * Posts exact FIFO lot-level cost basis credit to the Investments ledger(s) and
 * STCG / LTCG (or STCL / LTCL) gain/loss entries, keeping double-entry strictly balanced.
 */
export async function planCapitalGainSale(
  books: Books,
  input: {
    party_id: number;
    date: string;
    lines: CapitalGainSaleLine[];
    charges?: number;
    charges_ledger_id?: number | null;
    gain_ledgers?: Partial<CapitalGainLedgers>;
    exclude_voucher_id?: number;
  }
): Promise<CapitalGainSalePlan> {
  if (!input.lines.length) throw new CoreError('invalid', 'Add at least one security / item line');
  const party = await books.ledger(input.party_id);
  if (!party) throw new CoreError('not_found', 'Party / broker ledger not found');

  const stock: StockLineInput[] = [];
  const matchesByIndex: LotMatch[][] = [];
  const creditByInvLedger = new Map<number, number>();
  let gross_proceeds = 0;
  let cost_basis_total = 0;
  let stcg_total = 0;
  let ltcg_total = 0;

  for (const l of input.lines) {
    const item = await stockItem(books.db, l.item_id);
    if (!item) throw new CoreError('not_found', 'Stock item not found');
    if (!(l.qty > 0)) throw new CoreError('invalid', `Quantity for ${item.name} must be positive`);
    const proceeds = l.amount !== undefined && l.amount > 0 ? l.amount : lineAmount(l.qty, l.rate, l.discount_bp ?? 0);
    if (proceeds <= 0) throw new CoreError('invalid', `Sale amount for ${item.name} must be positive`);
    const rate = l.amount !== undefined && l.amount > 0 && !l.rate ? Math.round((proceeds * QTY_SCALE) / l.qty) : l.rate;
    const invLedgerId = l.inv_ledger_id || item.inv_ledger_id;
    if (!invLedgerId) throw new CoreError('invalid', `Select an Investment ledger for ${item.name}`);

    const fifo = await matchSaleFifo(books.db, item.id, l.qty, proceeds, input.date, { excludeVoucherId: input.exclude_voucher_id });
    matchesByIndex.push(fifo.matches);
    gross_proceeds += proceeds;
    cost_basis_total += fifo.total_cost_basis;
    stcg_total += fifo.stcg;
    ltcg_total += fifo.ltcg;
    creditByInvLedger.set(invLedgerId, (creditByInvLedger.get(invLedgerId) ?? 0) + fifo.total_cost_basis);

    stock.push({
      item_id: item.id,
      godown_id: l.godown_id ?? 1,
      ledger_id: invLedgerId,
      qty: -l.qty,
      rate,
      amount: proceeds,
      discount_bp: l.discount_bp ?? 0,
      tracked: 0,
    });
  }

  const charges = Math.max(0, Math.round(input.charges ?? 0));
  if (charges > 0 && !input.charges_ledger_id) {
    throw new CoreError('invalid', 'Select a charges / brokerage ledger for the charges amount');
  }
  if (charges >= gross_proceeds) throw new CoreError('invalid', 'Charges must be less than gross sale proceeds');
  const net_proceeds = gross_proceeds - charges;

  const entries: EntryInput[] = [];
  entries.push({ ledger_id: input.party_id, amount: net_proceeds });
  if (charges > 0 && input.charges_ledger_id) {
    entries.push({ ledger_id: input.charges_ledger_id, amount: charges });
  }
  for (const [ledgerId, cost] of creditByInvLedger) {
    if (cost > 0) entries.push({ ledger_id: ledgerId, amount: -cost });
  }

  const needsCg = stcg_total !== 0 || ltcg_total !== 0;
  if (needsCg) {
    const autoLedgers = !input.gain_ledgers?.stcg || !input.gain_ledgers?.ltcg || !input.gain_ledgers?.stcl || !input.gain_ledgers?.ltcl
      ? await ensureCapitalGainLedgers(books)
      : null;
    const ledgers: CapitalGainLedgers = {
      stcg: input.gain_ledgers?.stcg ?? autoLedgers!.stcg,
      ltcg: input.gain_ledgers?.ltcg ?? autoLedgers!.ltcg,
      stcl: input.gain_ledgers?.stcl ?? autoLedgers!.stcl,
      ltcl: input.gain_ledgers?.ltcl ?? autoLedgers!.ltcl,
    };
    if (stcg_total > 0) entries.push({ ledger_id: ledgers.stcg, amount: -stcg_total });
    else if (stcg_total < 0) entries.push({ ledger_id: ledgers.stcl, amount: -stcg_total }); // positive Dr
    if (ltcg_total > 0) entries.push({ ledger_id: ledgers.ltcg, amount: -ltcg_total });
    else if (ltcg_total < 0) entries.push({ ledger_id: ledgers.ltcl, amount: -ltcg_total }); // positive Dr
  }

  return {
    entries,
    stock,
    matchesByIndex,
    gross_proceeds,
    charges,
    net_proceeds,
    cost_basis_total,
    gain_loss_total: gross_proceeds - cost_basis_total,
    stcg_total,
    ltcg_total,
  };
}

export async function saveCapitalGainMatches(
  db: Db,
  voucher: VoucherRow,
  matchesByIndex: LotMatch[][],
  meta: { charges?: number; charges_ledger_id?: number | null; charges_mode?: 'capitalize' | 'expense'; cost_basis_total: number; proceeds_total: number; gain_loss_total: number; stcg_total: number; ltcg_total: number }
): Promise<void> {
  await ensureCapitalGains(db);
  const stmts: Stmt[] = [
    { sql: 'DELETE FROM cg_lot_matches WHERE sale_voucher_id = ?', params: [voucher.id] },
    { sql: 'DELETE FROM cg_meta WHERE voucher_id = ?', params: [voucher.id] },
  ];
  let id = ((await one<{ m: number }>(db, 'SELECT COALESCE(MAX(id), 0) AS m FROM cg_lot_matches'))!.m) + 1;
  let seq = 0;
  matchesByIndex.forEach((matches, idx) => {
    const moveId = voucher.stock[idx]?.id ?? null;
    for (const m of matches) {
      stmts.push({
        sql: `INSERT INTO cg_lot_matches (id, sale_voucher_id, sale_movement_id, item_id, buy_voucher_id, buy_date, sell_date, holding_days, qty, cost_basis, proceeds, gain_loss, term, asset_type, seq)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [id++, voucher.id, moveId, m.item_id, m.buy_voucher_id, m.buy_date, m.sell_date, m.holding_days, m.qty, m.cost_basis, m.proceeds, m.gain_loss, m.term, m.asset_type, seq++],
      });
    }
  });
  stmts.push({
    sql: `INSERT INTO cg_meta (voucher_id, charges, charges_ledger_id, cost_basis_total, proceeds_total, gain_loss_total, stcg_total, ltcg_total, charges_mode)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [voucher.id, meta.charges ?? 0, meta.charges_ledger_id ?? null, meta.cost_basis_total, meta.proceeds_total, meta.gain_loss_total, meta.stcg_total, meta.ltcg_total, meta.charges_mode ?? 'expense'],
  });
  await db.batch(stmts);
}

export interface CapitalGainMeta {
  voucher_id: number;
  charges: number;
  charges_ledger_id: number | null;
  charges_mode?: 'capitalize' | 'expense';
  cost_basis_total: number;
  proceeds_total: number;
  gain_loss_total: number;
  stcg_total: number;
  ltcg_total: number;
}

export async function loadCapitalGainMeta(db: Db, voucherId: number): Promise<CapitalGainMeta | null> {
  const has = await one(db, "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'cg_meta'");
  if (!has) return null;
  return (await one<CapitalGainMeta>(db, 'SELECT * FROM cg_meta WHERE voucher_id = ?', [voucherId])) ?? null;
}

export async function clearCapitalGainMatches(db: Db, voucherId: number): Promise<void> {
  const has = await one(db, "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'cg_lot_matches'");
  if (!has) return;
  await db.batch([
    { sql: 'DELETE FROM cg_lot_matches WHERE sale_voucher_id = ?', params: [voucherId] },
    { sql: 'DELETE FROM cg_meta WHERE voucher_id = ?', params: [voucherId] },
  ]);
}

export interface HoldingLotView extends FifoLot {
  holding_days: number;
  term_if_sold_today: GainTerm;
  days_to_ltcg: number | null;
}

export interface HoldingRow {
  item_id: number;
  name: string;
  asset_type: string;
  isin: string;
  unit: string;
  total_qty: number;
  total_cost: number;
  avg_cost_rate: number;
  lots: HoldingLotView[];
}

export async function openHoldingsReport(db: Db, asOf: string, opts: { itemId?: number; onlyInvestments?: boolean } = {}): Promise<{ rows: HoldingRow[]; total_cost: number }> {
  const all = await stockItems(db);
  const items = all.filter((it) => {
    if (opts.itemId && it.id !== opts.itemId) return false;
    if (opts.onlyInvestments !== false && !isInvestmentItem(it)) return false;
    return true;
  });
  const rows: HoldingRow[] = [];
  for (const it of items) {
    const st = await computeFifoLots(db, it.id, asOf);
    if (st.total_qty <= 0 && !opts.itemId) continue;
    const lots: HoldingLotView[] = st.open_lots.map((l) => {
      const cls = classifyCapitalGainTerm(it.asset_type || 'Equity Share', l.buy_date, asOf, it.lt_holding_days || 0);
      const days_to_ltcg = cls.lt_threshold === null ? null : Math.max(0, cls.lt_threshold + 1 - cls.holding_days);
      return { ...l, holding_days: cls.holding_days, term_if_sold_today: cls.term, days_to_ltcg };
    });
    rows.push({
      item_id: it.id,
      name: it.name,
      asset_type: it.asset_type || 'Goods',
      isin: it.isin || '',
      unit: it.unit,
      total_qty: st.total_qty,
      total_cost: st.total_cost,
      avg_cost_rate: st.avg_cost_rate,
      lots,
    });
  }
  return { rows, total_cost: rows.reduce((s, r) => s + r.total_cost, 0) };
}

export interface CapitalGainRegisterRow {
  id: number;
  sale_voucher_id: number;
  sale_number: string;
  buy_voucher_id: number | null;
  buy_number: string;
  item_id: number;
  item_name: string;
  isin: string;
  unit: string;
  asset_type: string;
  buy_date: string;
  sell_date: string;
  holding_days: number;
  qty: number;
  cost_basis: number;
  proceeds: number;
  gain_loss: number;
  term: GainTerm;
}

export interface CapitalGainSummary {
  stcg: number;
  stcl: number;
  net_stcg: number;
  ltcg: number;
  ltcl: number;
  net_ltcg: number;
  net_total: number;
  total_proceeds: number;
  total_cost: number;
}

export async function capitalGainsRegister(
  db: Db,
  from: string,
  to: string,
  opts: { itemId?: number; term?: GainTerm } = {}
): Promise<{ rows: CapitalGainRegisterRow[]; summary: CapitalGainSummary }> {
  await ensureCapitalGains(db);
  const filters: string[] = ['m.sell_date >= ?', 'm.sell_date <= ?', 'sv.cancelled = 0'];
  const params: (string | number)[] = [from, to];
  if (opts.itemId) {
    filters.push('m.item_id = ?');
    params.push(opts.itemId);
  }
  if (opts.term) {
    filters.push('m.term = ?');
    params.push(opts.term);
  }
  const rows = await db.select<CapitalGainRegisterRow>(
    `SELECT m.id, m.sale_voucher_id, sv.number AS sale_number, m.buy_voucher_id, COALESCE(bv.number, 'Opening') AS buy_number,
            m.item_id, i.name AS item_name, i.isin, u.symbol AS unit, m.asset_type,
            m.buy_date, m.sell_date, m.holding_days, m.qty, m.cost_basis, m.proceeds, m.gain_loss, m.term
     FROM cg_lot_matches m
     JOIN vouchers sv ON sv.id = m.sale_voucher_id
     LEFT JOIN vouchers bv ON bv.id = m.buy_voucher_id
     JOIN stock_items i ON i.id = m.item_id
     JOIN units u ON u.id = i.unit_id
     WHERE ${filters.join(' AND ')}
     ORDER BY m.sell_date, m.sale_voucher_id, m.seq, m.id`,
    params
  );
  const summary: CapitalGainSummary = { stcg: 0, stcl: 0, net_stcg: 0, ltcg: 0, ltcl: 0, net_ltcg: 0, net_total: 0, total_proceeds: 0, total_cost: 0 };
  for (const r of rows) {
    summary.total_proceeds += r.proceeds;
    summary.total_cost += r.cost_basis;
    if (r.term === 'STCG') {
      if (r.gain_loss >= 0) summary.stcg += r.gain_loss;
      else summary.stcl += -r.gain_loss;
      summary.net_stcg += r.gain_loss;
    } else {
      if (r.gain_loss >= 0) summary.ltcg += r.gain_loss;
      else summary.ltcl += -r.gain_loss;
      summary.net_ltcg += r.gain_loss;
    }
  }
  summary.net_total = summary.net_stcg + summary.net_ltcg;
  return { rows, summary };
}

export async function createInvestmentSale(
  books: Books,
  input: {
    type_id: number;
    date: string;
    party_id: number;
    lines: CapitalGainSaleLine[];
    charges?: number;
    charges_ledger_id?: number | null;
    gain_ledgers?: Partial<CapitalGainLedgers>;
    reference?: string;
    narration?: string;
    number?: string;
  }
): Promise<{ voucher: VoucherRow; plan: CapitalGainSalePlan }> {
  const plan = await planCapitalGainSale(books, input);
  const voucher = await books.createVoucher({
    type_id: input.type_id,
    number: input.number,
    date: input.date,
    reference: input.reference,
    narration: input.narration,
    party_id: input.party_id,
    entries: plan.entries,
    stock: plan.stock,
  });
  await saveCapitalGainMatches(books.db, voucher, plan.matchesByIndex, {
    charges: plan.charges,
    charges_ledger_id: input.charges_ledger_id ?? null,
    cost_basis_total: plan.cost_basis_total,
    proceeds_total: plan.gross_proceeds,
    gain_loss_total: plan.gain_loss_total,
    stcg_total: plan.stcg_total,
    ltcg_total: plan.ltcg_total,
  });
  return { voucher, plan };
}

// ── Investment Purchase with Capitalized / Expensed Charges ──────────────────

export interface InvestmentPurchaseLine {
  item_id: number;
  godown_id?: number | null;
  inv_ledger_id?: number | null;
  qty: number;
  rate: number;
  amount?: number;
  discount_bp?: number;
}

export interface InvestmentPurchasePlan {
  entries: EntryInput[];
  stock: StockLineInput[];
  gross_cost: number;
  charges: number;
  charges_mode: 'capitalize' | 'expense';
  total_payable: number;
}

export async function planInvestmentPurchase(
  books: Books,
  input: {
    party_id: number;
    lines: InvestmentPurchaseLine[];
    charges?: number;
    charges_mode?: 'capitalize' | 'expense';
    charges_ledger_id?: number | null;
  }
): Promise<InvestmentPurchasePlan> {
  if (!input.lines.length) throw new CoreError('invalid', 'Add at least one security / item line');
  const party = await books.ledger(input.party_id);
  if (!party) throw new CoreError('not_found', 'Party / broker ledger not found');
  const charges = Math.max(0, Math.round(input.charges ?? 0));
  const mode: 'capitalize' | 'expense' = input.charges_mode === 'expense' ? 'expense' : 'capitalize';
  if (charges > 0 && mode === 'expense' && !input.charges_ledger_id) {
    throw new CoreError('invalid', 'Select a charges / STT ledger when expensing purchase charges');
  }

  const baseLines: { item: StockItem; invLedgerId: number; godownId: number; qty: number; rate: number; base: number; disc: number }[] = [];
  let gross_cost = 0;
  for (const l of input.lines) {
    const item = await stockItem(books.db, l.item_id);
    if (!item) throw new CoreError('not_found', 'Stock item not found');
    if (!(l.qty > 0)) throw new CoreError('invalid', `Quantity for ${item.name} must be positive`);
    const base = l.amount !== undefined && l.amount > 0 ? l.amount : lineAmount(l.qty, l.rate, l.discount_bp ?? 0);
    if (base <= 0) throw new CoreError('invalid', `Purchase amount for ${item.name} must be positive`);
    const invLedgerId = l.inv_ledger_id || item.inv_ledger_id;
    if (!invLedgerId) throw new CoreError('invalid', `Select an Investment ledger for ${item.name}`);
    baseLines.push({ item, invLedgerId, godownId: l.godown_id ?? 1, qty: l.qty, rate: l.rate, base, disc: l.discount_bp ?? 0 });
    gross_cost += base;
  }

  const stock: StockLineInput[] = [];
  const debitByInvLedger = new Map<number, number>();
  let leftCharges = mode === 'capitalize' ? charges : 0;

  baseLines.forEach((b, i) => {
    const isLast = i === baseLines.length - 1;
    const share = mode === 'capitalize' && charges > 0
      ? (isLast ? leftCharges : Math.round((charges * b.base) / gross_cost))
      : 0;
    leftCharges -= share;
    const lineTotal = b.base + share;
    const effectiveRate = share > 0 || !b.rate ? Math.round((lineTotal * QTY_SCALE) / b.qty) : b.rate;
    debitByInvLedger.set(b.invLedgerId, (debitByInvLedger.get(b.invLedgerId) ?? 0) + lineTotal);
    stock.push({
      item_id: b.item.id,
      godown_id: b.godownId,
      ledger_id: b.invLedgerId,
      qty: b.qty,
      rate: effectiveRate,
      amount: lineTotal,
      discount_bp: b.disc,
      tracked: 0,
    });
  });

  const total_payable = gross_cost + charges;
  const entries: EntryInput[] = [];
  for (const [ledgerId, amt] of debitByInvLedger) entries.push({ ledger_id: ledgerId, amount: amt });
  if (charges > 0 && mode === 'expense' && input.charges_ledger_id) {
    entries.push({ ledger_id: input.charges_ledger_id, amount: charges });
  }
  entries.push({ ledger_id: input.party_id, amount: -total_payable });

  return { entries, stock, gross_cost, charges, charges_mode: mode, total_payable };
}

export async function createInvestmentPurchase(
  books: Books,
  input: {
    type_id: number;
    date: string;
    party_id: number;
    lines: InvestmentPurchaseLine[];
    charges?: number;
    charges_mode?: 'capitalize' | 'expense';
    charges_ledger_id?: number | null;
    reference?: string;
    narration?: string;
    number?: string;
  }
): Promise<{ voucher: VoucherRow; plan: InvestmentPurchasePlan }> {
  const plan = await planInvestmentPurchase(books, input);
  const voucher = await books.createVoucher({
    type_id: input.type_id,
    number: input.number,
    date: input.date,
    reference: input.reference,
    narration: input.narration,
    party_id: input.party_id,
    entries: plan.entries,
    stock: plan.stock,
  });
  await saveCapitalGainMatches(books.db, voucher, [], {
    charges: plan.charges,
    charges_ledger_id: plan.charges_mode === 'expense' ? (input.charges_ledger_id ?? null) : null,
    charges_mode: plan.charges_mode,
    cost_basis_total: plan.charges_mode === 'capitalize' ? plan.total_payable : plan.gross_cost,
    proceeds_total: 0,
    gain_loss_total: 0,
    stcg_total: 0,
    ltcg_total: 0,
  });
  return { voucher, plan };
}

// ── Corporate Actions: Bonus Shares & Stock Splits ───────────────────────────

export interface CorporateActionRow {
  id: number;
  item_id: number;
  item_name: string;
  unit: string;
  kind: 'bonus' | 'split';
  action_date: string;
  ratio_num: number;
  ratio_den: number;
  qty_added: number;
  voucher_id: number | null;
  notes: string;
}

export async function recordBonusShares(
  books: Books,
  input: { item_id: number; date: string; bonus_qty: number; godown_id?: number; notes?: string }
): Promise<CorporateActionRow> {
  await ensureCapitalGains(books.db);
  await ensureStockVoucherTypes(books.db);
  const item = await stockItem(books.db, input.item_id);
  if (!item) throw new CoreError('not_found', 'Stock item not found');
  if (!(input.bonus_qty > 0)) throw new CoreError('invalid', 'Bonus quantity must be positive');
  const sj = (await books.voucherTypes()).find((t) => t.parent === 'Stock Journal');
  if (!sj) throw new CoreError('invalid', 'Stock Journal voucher type not found');

  const v = await books.createVoucher({
    type_id: sj.id,
    date: input.date,
    narration: input.notes?.trim() || `Bonus shares allotment for ${item.name}`,
    stock: [{ item_id: item.id, godown_id: input.godown_id ?? 1, qty: input.bonus_qty, rate: 0, amount: 0, tracked: 0 }],
    entries: [],
  });
  const id = ((await one<{ m: number }>(books.db, 'SELECT COALESCE(MAX(id), 0) AS m FROM cg_corporate_actions'))!.m) + 1;
  await books.db.batch([{
    sql: `INSERT INTO cg_corporate_actions (id, item_id, kind, action_date, ratio_num, ratio_den, qty_added, voucher_id, notes)
          VALUES (?, ?, 'bonus', ?, 1, 1, ?, ?, ?)`,
    params: [id, item.id, input.date, input.bonus_qty, v.id, (input.notes ?? '').trim()],
  }]);
  return { id, item_id: item.id, item_name: item.name, unit: item.unit, kind: 'bonus', action_date: input.date, ratio_num: 1, ratio_den: 1, qty_added: input.bonus_qty, voucher_id: v.id, notes: (input.notes ?? '').trim() };
}

export async function recordStockSplit(
  db: Db,
  input: { item_id: number; date: string; ratio_num: number; ratio_den: number; notes?: string }
): Promise<CorporateActionRow> {
  await ensureCapitalGains(db);
  const item = await stockItem(db, input.item_id);
  if (!item) throw new CoreError('not_found', 'Stock item not found');
  const num = Math.trunc(input.ratio_num);
  const den = Math.trunc(input.ratio_den);
  if (!(num > 0 && den > 0 && num !== den)) throw new CoreError('invalid', 'Split ratio must be two different positive whole numbers (e.g., 5 new for 1 old)');
  const id = ((await one<{ m: number }>(db, 'SELECT COALESCE(MAX(id), 0) AS m FROM cg_corporate_actions'))!.m) + 1;
  await db.batch([{
    sql: `INSERT INTO cg_corporate_actions (id, item_id, kind, action_date, ratio_num, ratio_den, qty_added, voucher_id, notes)
          VALUES (?, ?, 'split', ?, ?, ?, 0, NULL, ?)`,
    params: [id, item.id, input.date, num, den, (input.notes ?? '').trim() || `Stock split ${num}:${den}`],
  }]);
  return { id, item_id: item.id, item_name: item.name, unit: item.unit, kind: 'split', action_date: input.date, ratio_num: num, ratio_den: den, qty_added: 0, voucher_id: null, notes: (input.notes ?? '').trim() || `Stock split ${num}:${den}` };
}

export async function corporateActionsList(db: Db, itemId?: number): Promise<CorporateActionRow[]> {
  await ensureCapitalGains(db);
  const where = itemId ? 'WHERE a.item_id = ?' : '';
  const params = itemId ? [itemId] : [];
  return db.select<CorporateActionRow>(
    `SELECT a.id, a.item_id, i.name AS item_name, u.symbol AS unit, a.kind, a.action_date, a.ratio_num, a.ratio_den, a.qty_added, a.voucher_id, a.notes
     FROM cg_corporate_actions a JOIN stock_items i ON i.id = a.item_id JOIN units u ON u.id = i.unit_id
     ${where} ORDER BY a.action_date DESC, a.id DESC`,
    params
  );
}

export async function deleteCorporateAction(books: Books, id: number): Promise<void> {
  await ensureCapitalGains(books.db);
  const row = await one<{ id: number; voucher_id: number | null }>(books.db, 'SELECT id, voucher_id FROM cg_corporate_actions WHERE id = ?', [id]);
  if (!row) throw new CoreError('not_found', 'Corporate action not found');
  await books.db.batch([{ sql: 'DELETE FROM cg_corporate_actions WHERE id = ?', params: [id] }]);
  if (row.voucher_id) await books.deleteVoucher(row.voucher_id).catch(() => undefined);
}

// ── Dividend Income Tracking ─────────────────────────────────────────────────

export interface DividendRow {
  id: number;
  voucher_id: number;
  voucher_number: string;
  item_id: number;
  item_name: string;
  ex_date: string;
  gross_amount: number;
  tds_amount: number;
  net_amount: number;
  notes: string;
}

export async function recordDividend(
  books: Books,
  input: {
    item_id: number;
    bank_ledger_id: number;
    date: string;
    gross_amount: number;
    tds_amount?: number;
    dividend_ledger_id?: number;
    tds_ledger_id?: number;
    notes?: string;
  }
): Promise<DividendRow> {
  await ensureCapitalGains(books.db);
  const item = await stockItem(books.db, input.item_id);
  if (!item) throw new CoreError('not_found', 'Stock item not found');
  if (!(input.gross_amount > 0)) throw new CoreError('invalid', 'Gross dividend amount must be positive');
  const tds = Math.max(0, Math.round(input.tds_amount ?? 0));
  if (tds >= input.gross_amount) throw new CoreError('invalid', 'TDS must be less than gross dividend');
  const net = input.gross_amount - tds;

  const existing = await books.ledgers();
  const groups = await books.groups();
  const getOrCreate = async (name: string, groupName: string): Promise<number> => {
    const hit = existing.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (hit) return hit.id;
    const gid = groups.find((g) => g.name === groupName)!.id;
    return (await books.createLedger({ name, group_id: gid })).id;
  };
  const divLedgerId = input.dividend_ledger_id ?? (await getOrCreate('Dividend Income', 'Indirect Incomes'));
  const tdsLedgerId = tds > 0 ? (input.tds_ledger_id ?? (await getOrCreate('TDS Receivable', 'Loans & Advances (Asset)'))) : 0;

  const vType = (await books.voucherTypes()).find((t) => t.parent === 'Receipt') ?? (await books.voucherTypes()).find((t) => t.parent === 'Journal')!;
  const entries: EntryInput[] = [{ ledger_id: input.bank_ledger_id, amount: net }];
  if (tds > 0) entries.push({ ledger_id: tdsLedgerId, amount: tds });
  entries.push({ ledger_id: divLedgerId, amount: -input.gross_amount });

  const v = await books.createVoucher({
    type_id: vType.id,
    date: input.date,
    narration: input.notes?.trim() || `Dividend received - ${item.name}`,
    entries,
  });
  const id = ((await one<{ m: number }>(books.db, 'SELECT COALESCE(MAX(id), 0) AS m FROM cg_dividends'))!.m) + 1;
  await books.db.batch([{
    sql: `INSERT INTO cg_dividends (id, voucher_id, item_id, ex_date, gross_amount, tds_amount, net_amount, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [id, v.id, item.id, input.date, input.gross_amount, tds, net, (input.notes ?? '').trim()],
  }]);
  return { id, voucher_id: v.id, voucher_number: v.number, item_id: item.id, item_name: item.name, ex_date: input.date, gross_amount: input.gross_amount, tds_amount: tds, net_amount: net, notes: (input.notes ?? '').trim() };
}

export async function dividendReport(db: Db, from: string, to: string, itemId?: number): Promise<{ rows: DividendRow[]; total_gross: number; total_tds: number; total_net: number }> {
  await ensureCapitalGains(db);
  const where = ['d.ex_date >= ?', 'd.ex_date <= ?', 'v.cancelled = 0'];
  const params: (string | number)[] = [from, to];
  if (itemId) {
    where.push('d.item_id = ?');
    params.push(itemId);
  }
  const rows = await db.select<DividendRow>(
    `SELECT d.id, d.voucher_id, v.number AS voucher_number, d.item_id, i.name AS item_name, d.ex_date, d.gross_amount, d.tds_amount, d.net_amount, d.notes
     FROM cg_dividends d JOIN vouchers v ON v.id = d.voucher_id JOIN stock_items i ON i.id = d.item_id
     WHERE ${where.join(' AND ')} ORDER BY d.ex_date, d.id`,
    params
  );
  return {
    rows,
    total_gross: rows.reduce((s, r) => s + r.gross_amount, 0),
    total_tds: rows.reduce((s, r) => s + r.tds_amount, 0),
    total_net: rows.reduce((s, r) => s + r.net_amount, 0),
  };
}

export async function deleteDividend(books: Books, id: number): Promise<void> {
  await ensureCapitalGains(books.db);
  const row = await one<{ id: number; voucher_id: number }>(books.db, 'SELECT id, voucher_id FROM cg_dividends WHERE id = ?', [id]);
  if (!row) throw new CoreError('not_found', 'Dividend entry not found');
  await books.db.batch([{ sql: 'DELETE FROM cg_dividends WHERE id = ?', params: [id] }]);
  await books.deleteVoucher(row.voucher_id).catch(() => undefined);
}

// ── Period Investment Summary (for Detailed Profit & Loss) ───────────────────

export interface InvestmentPurchaseSummaryRow {
  item_id: number;
  name: string;
  asset_type: string;
  unit: string;
  qty: number;
  amount: number;
}

export interface InvestmentSaleSummaryRow {
  item_id: number;
  name: string;
  asset_type: string;
  unit: string;
  qty: number;
  proceeds: number;
  cost_basis: number;
  stcg: number;
  ltcg: number;
}

export interface InvestmentPeriodSummary {
  purchases: InvestmentPurchaseSummaryRow[];
  sales: InvestmentSaleSummaryRow[];
  opening_holdings: number;
  closing_holdings: number;
  total_purchases: number;
  total_sales: number;
  total_cost_basis: number;
  total_stcg: number;
  total_ltcg: number;
  total_dividends: number;
  total_dividend_tds: number;
  total_charges: number;
  net_return: number;
  has_activity: boolean;
}

export async function investmentPeriodSummary(db: Db, from: string, to: string): Promise<InvestmentPeriodSummary> {
  await ensureCapitalGains(db);
  const items = (await stockItems(db)).filter(isInvestmentItem);
  const itemIds = new Set(items.map((i) => i.id));
  const itemMap = new Map(items.map((i) => [i.id, i]));

  const buyRows = await db.select<{ item_id: number; qty: number; amount: number }>(
    `SELECT m.item_id, m.qty, m.amount
     FROM stock_movements m JOIN vouchers v ON v.id = m.voucher_id JOIN voucher_types t ON t.id = v.type_id
     WHERE v.cancelled = 0 AND m.tracked = 0 AND m.qty > 0 AND v.date >= ? AND v.date <= ? AND t.parent = 'Purchase'`,
    [from, to]
  );
  const pMap = new Map<number, InvestmentPurchaseSummaryRow>();
  for (const b of buyRows) {
    if (!itemIds.has(b.item_id)) continue;
    const it = itemMap.get(b.item_id)!;
    const cur = pMap.get(b.item_id) ?? { item_id: it.id, name: it.name, asset_type: it.asset_type, unit: it.unit, qty: 0, amount: 0 };
    cur.qty += b.qty;
    cur.amount += b.amount;
    pMap.set(b.item_id, cur);
  }
  const purchases = [...pMap.values()].sort((a, b) => a.name.localeCompare(b.name));

  const reg = await capitalGainsRegister(db, from, to);
  const sMap = new Map<number, InvestmentSaleSummaryRow>();
  for (const r of reg.rows) {
    const cur = sMap.get(r.item_id) ?? { item_id: r.item_id, name: r.item_name, asset_type: r.asset_type, unit: r.unit, qty: 0, proceeds: 0, cost_basis: 0, stcg: 0, ltcg: 0 };
    cur.qty += r.qty;
    cur.proceeds += r.proceeds;
    cur.cost_basis += r.cost_basis;
    if (r.term === 'STCG') cur.stcg += r.gain_loss;
    else cur.ltcg += r.gain_loss;
    sMap.set(r.item_id, cur);
  }
  const sales = [...sMap.values()].sort((a, b) => a.name.localeCompare(b.name));

  const divs = await dividendReport(db, from, to);
  const chargeRows = await db.select<{ charges: number; charges_mode: string; parent: string }>(
    `SELECT c.charges, c.charges_mode, t.parent
     FROM cg_meta c JOIN vouchers v ON v.id = c.voucher_id JOIN voucher_types t ON t.id = v.type_id
     WHERE v.cancelled = 0 AND v.date >= ? AND v.date <= ? AND c.charges > 0`,
    [from, to]
  );
  const total_charges = chargeRows.reduce((s, r) => s + (r.parent === 'Sales' || r.charges_mode === 'expense' ? r.charges : 0), 0);
  const total_purchases = purchases.reduce((s, r) => s + r.amount, 0);
  const total_sales = sales.reduce((s, r) => s + r.proceeds, 0);
  const total_cost_basis = sales.reduce((s, r) => s + r.cost_basis, 0);
  const total_stcg = sales.reduce((s, r) => s + r.stcg, 0);
  const total_ltcg = sales.reduce((s, r) => s + r.ltcg, 0);
  const net_return = total_stcg + total_ltcg + divs.total_gross - total_charges;

  // Opening holdings as of day before `from`
  const prevDay = (() => {
    const t = Date.parse(from);
    if (!Number.isFinite(t)) return '';
    return new Date(t - 86400000).toISOString().slice(0, 10);
  })();
  const opening_holdings = prevDay ? (await openHoldingsReport(db, prevDay)).total_cost : 0;
  const closing_holdings = (await openHoldingsReport(db, to)).total_cost;

  return {
    purchases,
    sales,
    opening_holdings,
    closing_holdings,
    total_purchases,
    total_sales,
    total_cost_basis,
    total_stcg,
    total_ltcg,
    total_dividends: divs.total_gross,
    total_dividend_tds: divs.total_tds,
    total_charges,
    net_return,
    has_activity: opening_holdings > 0 || closing_holdings > 0 || purchases.length > 0 || sales.length > 0 || divs.rows.length > 0,
  };
}

// ── Broker / Mutual Fund CSV Import ──────────────────────────────────────────

export interface InvestmentCsvRow {
  row: number;
  date: string;
  action: 'BUY' | 'SELL';
  symbol: string;
  asset_type: string;
  qty: number;
  rate: number;
  amount: number;
  charges: number;
  party: string;
  ref: string;
  exists: boolean;
  duplicate: boolean;
  error: string;
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quote && line[i + 1] === '"') { cur += '"'; i++; }
      else quote = !quote;
    } else if (ch === ',' && !quote) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function normCsvDate(raw: string): string {
  const t = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  const m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(t);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return '';
}

function findCol(headers: string[], aliases: string[]): number {
  const norm = headers.map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
  for (const a of aliases) {
    const i = norm.indexOf(a);
    if (i >= 0) return i;
  }
  return -1;
}

export async function previewInvestmentCsv(books: Books, csv: string): Promise<{ rows: InvestmentCsvRow[]; errors: string[] }> {
  const lines = csv.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return { rows: [], errors: ['CSV must include a header row and at least one trade row'] };
  const headers = splitCsvLine(lines[0]);
  const cDate = findCol(headers, ['date', 'tradedate', 'orderdate', 'transactiondate']);
  const cAct = findCol(headers, ['action', 'tradetype', 'type', 'buysell', 'side']);
  const cSym = findCol(headers, ['symbol', 'tradingsymbol', 'scheme', 'schemename', 'security', 'item', 'name']);
  const cType = findCol(headers, ['assettype', 'category', 'instrument']);
  const cQty = findCol(headers, ['qty', 'quantity', 'units']);
  const cRate = findCol(headers, ['rate', 'price', 'nav']);
  const cAmt = findCol(headers, ['amount', 'value', 'total']);
  const cChg = findCol(headers, ['charges', 'brokerage', 'fee', 'fees']);
  const cParty = findCol(headers, ['party', 'broker', 'platform']);
  const cRef = findCol(headers, ['ref', 'reference', 'tradeid', 'orderid', 'foliono']);

  const missing: string[] = [];
  if (cDate < 0) missing.push('date');
  if (cAct < 0) missing.push('action (BUY/SELL)');
  if (cSym < 0) missing.push('symbol/scheme');
  if (cQty < 0) missing.push('qty/units');
  if (missing.length) return { rows: [], errors: [`Missing required CSV columns: ${missing.join(', ')}`] };

  const existingItems = new Set((await stockItems(books.db)).map((i) => i.name.toLowerCase()));
  const existingRefs = new Set((await books.db.select<{ reference: string }>("SELECT reference FROM vouchers WHERE reference <> '' AND cancelled = 0")).map((r) => r.reference.toLowerCase()));

  const rows: InvestmentCsvRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    const date = normCsvDate(cols[cDate] ?? '');
    const rawAct = (cols[cAct] ?? '').toUpperCase();
    const action: 'BUY' | 'SELL' = /SELL|REDEEM|SWITCH.?OUT/.test(rawAct) ? 'SELL' : 'BUY';
    const symbol = (cols[cSym] ?? '').trim();
    const rawType = cType >= 0 ? (cols[cType] ?? '').trim() : '';
    const asset_type = /debt/i.test(rawType) ? 'Debt Mutual Fund' : /mf|mutual/i.test(rawType) ? 'Equity Mutual Fund' : /other/i.test(rawType) ? 'Other Capital Asset' : 'Equity Share';
    const qtyNum = Number((cols[cQty] ?? '').replace(/,/g, ''));
    const rateNum = cRate >= 0 ? Number((cols[cRate] ?? '').replace(/,/g, '')) : 0;
    const amtNum = cAmt >= 0 ? Number((cols[cAmt] ?? '').replace(/,/g, '')) : 0;
    const chgNum = cChg >= 0 ? Number((cols[cChg] ?? '').replace(/,/g, '')) : 0;
    const qty = Number.isFinite(qtyNum) && qtyNum > 0 ? Math.round(qtyNum * QTY_SCALE) : 0;
    const rate = Number.isFinite(rateNum) && rateNum > 0 ? Math.round(rateNum * 100) : 0;
    const amount = Number.isFinite(amtNum) && amtNum > 0 ? Math.round(amtNum * 100) : lineAmount(qty, rate);
    const charges = Number.isFinite(chgNum) && chgNum > 0 ? Math.round(chgNum * 100) : 0;
    const party = (cParty >= 0 ? cols[cParty] : '') || 'Broker';
    const ref = cRef >= 0 ? (cols[cRef] ?? '').trim() : '';
    const errs: string[] = [];
    if (!date) errs.push('invalid date');
    if (!symbol) errs.push('blank symbol');
    if (!/BUY|SELL|PURCHASE|REDEEM|SWITCH/.test(rawAct)) errs.push(`unknown action "${rawAct}"`);
    if (qty <= 0) errs.push('invalid qty');
    if (amount <= 0) errs.push('invalid amount/rate');
    rows.push({
      row: i + 1,
      date,
      action,
      symbol,
      asset_type,
      qty,
      rate: rate || (qty ? Math.round((amount * QTY_SCALE) / qty) : 0),
      amount,
      charges,
      party,
      ref,
      exists: existingItems.has(symbol.toLowerCase()),
      duplicate: !!ref && existingRefs.has(ref.toLowerCase()),
      error: errs.join('; '),
    });
  }
  return { rows, errors: [] };
}

export async function importInvestmentCsv(
  books: Books,
  csv: string,
  opts: { defaultPartyId?: number; defaultInvLedgerId?: number; chargesLedgerId?: number; capitalizeBuyCharges?: boolean } = {}
): Promise<{ imported: number; skipped: number; createdItems: string[]; errors: string[] }> {
  const prev = await previewInvestmentCsv(books, csv);
  if (prev.errors.length) return { imported: 0, skipped: 0, createdItems: [], errors: prev.errors };

  const valid = prev.rows
    .filter((r) => !r.error && !r.duplicate)
    .sort((a, b) => a.date.localeCompare(b.date) || (a.action === b.action ? a.row - b.row : a.action === 'BUY' ? -1 : 1));
  const skipped = prev.rows.filter((r) => r.duplicate).length;
  const errors = prev.rows.filter((r) => r.error).map((r) => `Row ${r.row}: ${r.error}`);

  const groups = await books.groups();
  const invGroupId = groups.find((g) => g.name === 'Investments')!.id;
  const debtorGroupId = groups.find((g) => g.name === 'Sundry Debtors')!.id;
  const expGroupId = groups.find((g) => g.name === 'Indirect Expenses')!.id;
  const purchaseTypeId = (await books.voucherTypes()).find((t) => t.parent === 'Purchase')!.id;
  const salesTypeId = (await books.voucherTypes()).find((t) => t.parent === 'Sales')!.id;

  const ensureLedger = async (name: string, groupId: number) => {
    const all = await books.ledgers();
    const hit = all.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (hit) return hit.id;
    return (await books.createLedger({ name, group_id: groupId })).id;
  };
  const ensureUnitBySym = async (sym: string, decimals: number) => {
    const all = await units(books.db);
    const hit = all.find((u) => u.symbol.toLowerCase() === sym.toLowerCase());
    if (hit) return hit.id;
    return (await createUnit(books.db, { symbol: sym, formal_name: sym === 'SH' ? 'Shares' : 'Units', decimals })).id;
  };

  const createdItems: string[] = [];
  let imported = 0;
  for (const r of valid) {
    try {
      const partyId = opts.defaultPartyId || (await ensureLedger(r.party, debtorGroupId));
      const allItems = await stockItems(books.db);
      let item = allItems.find((i) => i.name.toLowerCase() === r.symbol.toLowerCase());
      if (!item) {
        const isMf = /Mutual Fund/.test(r.asset_type);
        const unitId = await ensureUnitBySym(isMf ? 'UNT' : 'SH', isMf ? 3 : 0);
        const invLedgerId = opts.defaultInvLedgerId || (await ensureLedger(isMf ? 'Mutual Funds Investment' : 'Equity Shares Investment', invGroupId));
        item = await createStockItem(books.db, {
          name: r.symbol,
          unit_id: unitId,
          asset_type: r.asset_type,
          costing_method: 'FIFO',
          inv_ledger_id: invLedgerId,
          taxability: 'Exempt',
        });
        createdItems.push(r.symbol);
      }
      const invLedgerId = item.inv_ledger_id || opts.defaultInvLedgerId || (await ensureLedger('Equity Shares Investment', invGroupId));
      const chargesLedgerId = r.charges > 0 ? (opts.chargesLedgerId || (await ensureLedger('Brokerage & Charges', expGroupId))) : null;
      if (r.action === 'BUY') {
        await createInvestmentPurchase(books, {
          type_id: purchaseTypeId,
          date: r.date,
          party_id: partyId,
          lines: [{ item_id: item.id, inv_ledger_id: invLedgerId, qty: r.qty, rate: r.rate, amount: r.amount }],
          charges: r.charges,
          charges_mode: opts.capitalizeBuyCharges === false ? 'expense' : 'capitalize',
          charges_ledger_id: chargesLedgerId,
          reference: r.ref,
          narration: `Imported BUY ${r.symbol}`,
        });
      } else {
        await createInvestmentSale(books, {
          type_id: salesTypeId,
          date: r.date,
          party_id: partyId,
          lines: [{ item_id: item.id, inv_ledger_id: invLedgerId, qty: r.qty, rate: r.rate, amount: r.amount }],
          charges: r.charges,
          charges_ledger_id: chargesLedgerId,
          reference: r.ref,
          narration: `Imported SELL ${r.symbol}`,
        });
      }
      imported += 1;
    } catch (e) {
      errors.push(`Row ${r.row} (${r.symbol}): ${(e as Error).message}`);
    }
  }
  return { imported, skipped, createdItems, errors };
}
