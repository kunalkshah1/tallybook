import { CoreError, one, type Db } from './db.ts';
import type { Books, VoucherRow } from './books.ts';

export const TAX_PAYMENTS_SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS advance_tax_payments (
    id INTEGER PRIMARY KEY,
    pay_date TEXT NOT NULL,
    fy_start TEXT NOT NULL,
    quarter TEXT NOT NULL CHECK (quarter IN ('Q1','Q2','Q3','Q4','Self-Assessment')),
    amount INTEGER NOT NULL,
    bsr_code TEXT NOT NULL DEFAULT '',
    challan_no TEXT NOT NULL DEFAULT '',
    voucher_id INTEGER,
    notes TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS idx_adv_tax_date ON advance_tax_payments(pay_date)',
  `CREATE TABLE IF NOT EXISTS other_income_entries (
    id INTEGER PRIMARY KEY,
    entry_date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('Savings Interest','Consolidated FD Interest','Other Interest','Consolidated Dividend')),
    source TEXT NOT NULL DEFAULT '',
    gross_amount INTEGER NOT NULL,
    tds_amount INTEGER NOT NULL DEFAULT 0,
    voucher_id INTEGER,
    notes TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS idx_other_inc_date ON other_income_entries(entry_date)',
  `CREATE TABLE IF NOT EXISTS nps_contributions (
    id INTEGER PRIMARY KEY,
    contrib_date TEXT NOT NULL,
    amount INTEGER NOT NULL,
    pran TEXT NOT NULL DEFAULT '',
    ref_no TEXT NOT NULL DEFAULT '',
    voucher_id INTEGER,
    notes TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS idx_nps_contrib_date ON nps_contributions(contrib_date)',
  `CREATE TABLE IF NOT EXISTS epf_interest_entries (
    id INTEGER PRIMARY KEY,
    entry_date TEXT NOT NULL,
    taxable_interest INTEGER NOT NULL DEFAULT 0,
    exempt_interest INTEGER NOT NULL DEFAULT 0,
    tds_amount INTEGER NOT NULL DEFAULT 0,
    voucher_id INTEGER,
    notes TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS idx_epf_int_date ON epf_interest_entries(entry_date)',
];

const ensuring = new WeakMap<Db, Promise<void>>();
export function ensureTaxPayments(db: Db): Promise<void> {
  const prev = ensuring.get(db);
  if (prev) return prev;
  const run = db.batch(TAX_PAYMENTS_SCHEMA.map((sql) => ({ sql })));
  ensuring.set(db, run);
  run.catch(() => ensuring.delete(db));
  return run;
}

export type TaxQuarter = 'Q1' | 'Q2' | 'Q3' | 'Q4' | 'Self-Assessment';
export const TAX_QUARTERS: TaxQuarter[] = ['Q1', 'Q2', 'Q3', 'Q4', 'Self-Assessment'];

export type OtherIncomeKind = 'Savings Interest' | 'Consolidated FD Interest' | 'Other Interest' | 'Consolidated Dividend';
export const OTHER_INCOME_KINDS: OtherIncomeKind[] = ['Savings Interest', 'Consolidated FD Interest', 'Other Interest', 'Consolidated Dividend'];

export interface AdvanceTaxPayment {
  id: number;
  pay_date: string;
  fy_start: string;
  quarter: TaxQuarter;
  amount: number;
  bsr_code: string;
  challan_no: string;
  voucher_id: number | null;
  notes: string;
}

export interface OtherIncomeEntry {
  id: number;
  entry_date: string;
  kind: OtherIncomeKind;
  source: string;
  gross_amount: number;
  tds_amount: number;
  voucher_id: number | null;
  notes: string;
}

export function inferQuarter(dateIso: string): TaxQuarter {
  const mm = Number(dateIso.slice(5, 7));
  const dd = Number(dateIso.slice(8, 10));
  const md = mm * 100 + dd;
  if (md >= 401 && md <= 615) return 'Q1';
  if (md >= 616 && md <= 915) return 'Q2';
  if (md >= 916 && md <= 1215) return 'Q3';
  if (md >= 1216 || md <= 315) return 'Q4';
  return 'Self-Assessment';
}

export async function advanceTaxPayments(db: Db, from: string, to: string): Promise<AdvanceTaxPayment[]> {
  await ensureTaxPayments(db);
  return db.select<AdvanceTaxPayment>(
    'SELECT * FROM advance_tax_payments WHERE pay_date >= ? AND pay_date <= ? ORDER BY pay_date, id',
    [from, to]
  );
}

export async function addAdvanceTaxPayment(
  db: Db,
  input: { pay_date: string; fy_start?: string; quarter?: TaxQuarter; amount: number; bsr_code?: string; challan_no?: string; notes?: string }
): Promise<AdvanceTaxPayment> {
  await ensureTaxPayments(db);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.pay_date)) throw new CoreError('invalid', 'Enter a valid payment date');
  const amt = Math.round(input.amount);
  if (!(amt > 0)) throw new CoreError('invalid', 'Advance tax amount must be positive');
  const id = ((await one<{ m: number }>(db, 'SELECT COALESCE(MAX(id), 0) AS m FROM advance_tax_payments'))!.m) + 1;
  const yr = Number(input.pay_date.slice(0, 4));
  const mm = Number(input.pay_date.slice(5, 7));
  const fyStart = input.fy_start || `${mm >= 4 ? yr : yr - 1}-04-01`;
  const quarter = input.quarter ?? inferQuarter(input.pay_date);
  await db.batch([{
    sql: `INSERT INTO advance_tax_payments (id, pay_date, fy_start, quarter, amount, bsr_code, challan_no, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [id, input.pay_date, fyStart, quarter, amt, (input.bsr_code ?? '').trim(), (input.challan_no ?? '').trim(), (input.notes ?? '').trim()],
  }]);
  return (await one<AdvanceTaxPayment>(db, 'SELECT * FROM advance_tax_payments WHERE id = ?', [id]))!;
}

export async function deleteAdvanceTaxPayment(books: Books, id: number): Promise<void> {
  await ensureTaxPayments(books.db);
  const row = await one<{ id: number; voucher_id: number | null }>(books.db, 'SELECT id, voucher_id FROM advance_tax_payments WHERE id = ?', [id]);
  if (!row) return;
  await books.db.batch([{ sql: 'DELETE FROM advance_tax_payments WHERE id = ?', params: [id] }]);
  if (row.voucher_id) await books.deleteVoucher(row.voucher_id).catch(() => undefined);
}

export async function postAdvanceTaxVoucher(books: Books, id: number, bankLedgerId: number): Promise<VoucherRow> {
  await ensureTaxPayments(books.db);
  const row = await one<AdvanceTaxPayment>(books.db, 'SELECT * FROM advance_tax_payments WHERE id = ?', [id]);
  if (!row) throw new CoreError('not_found', 'Advance tax payment not found');
  const existing = await books.ledgers();
  const groups = await books.groups();
  const hit = existing.find((l) => l.name.toLowerCase() === 'advance tax paid');
  const advLedgerId = hit ? hit.id : (await books.createLedger({ name: 'Advance Tax Paid', group_id: groups.find((g) => g.name === 'Loans & Advances (Asset)')!.id })).id;
  const pmtType = (await books.voucherTypes()).find((t) => t.parent === 'Payment')!;
  if (row.voucher_id) await books.deleteVoucher(row.voucher_id).catch(() => undefined);
  const v = await books.createVoucher({
    type_id: pmtType.id,
    date: row.pay_date,
    reference: row.challan_no,
    narration: `${row.quarter} Tax Paid${row.bsr_code ? ` (BSR ${row.bsr_code})` : ''}`,
    entries: [
      { ledger_id: advLedgerId, amount: row.amount },
      { ledger_id: bankLedgerId, amount: -row.amount },
    ],
  });
  await books.db.batch([{ sql: 'UPDATE advance_tax_payments SET voucher_id = ? WHERE id = ?', params: [v.id, id] }]);
  return v;
}

export async function otherIncomeEntries(db: Db, from: string, to: string): Promise<OtherIncomeEntry[]> {
  await ensureTaxPayments(db);
  return db.select<OtherIncomeEntry>(
    'SELECT * FROM other_income_entries WHERE entry_date >= ? AND entry_date <= ? ORDER BY entry_date, id',
    [from, to]
  );
}

export async function addOtherIncomeEntry(
  db: Db,
  input: { entry_date: string; kind: OtherIncomeKind; source?: string; gross_amount: number; tds_amount?: number; notes?: string }
): Promise<OtherIncomeEntry> {
  await ensureTaxPayments(db);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.entry_date)) throw new CoreError('invalid', 'Enter a valid date');
  const gross = Math.round(input.gross_amount);
  const tds = Math.max(0, Math.round(input.tds_amount ?? 0));
  if (!(gross > 0)) throw new CoreError('invalid', 'Gross amount must be positive');
  if (tds >= gross) throw new CoreError('invalid', 'TDS must be less than gross amount');
  const id = ((await one<{ m: number }>(db, 'SELECT COALESCE(MAX(id), 0) AS m FROM other_income_entries'))!.m) + 1;
  await db.batch([{
    sql: `INSERT INTO other_income_entries (id, entry_date, kind, source, gross_amount, tds_amount, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    params: [id, input.entry_date, input.kind, (input.source ?? '').trim(), gross, tds, (input.notes ?? '').trim()],
  }]);
  return (await one<OtherIncomeEntry>(db, 'SELECT * FROM other_income_entries WHERE id = ?', [id]))!;
}

export async function deleteOtherIncomeEntry(books: Books, id: number): Promise<void> {
  await ensureTaxPayments(books.db);
  const row = await one<{ id: number; voucher_id: number | null }>(books.db, 'SELECT id, voucher_id FROM other_income_entries WHERE id = ?', [id]);
  if (!row) return;
  await books.db.batch([{ sql: 'DELETE FROM other_income_entries WHERE id = ?', params: [id] }]);
  if (row.voucher_id) await books.deleteVoucher(row.voucher_id).catch(() => undefined);
}

export async function postOtherIncomeVoucher(books: Books, id: number, bankLedgerId: number): Promise<VoucherRow> {
  await ensureTaxPayments(books.db);
  const row = await one<OtherIncomeEntry>(books.db, 'SELECT * FROM other_income_entries WHERE id = ?', [id]);
  if (!row) throw new CoreError('not_found', 'Entry not found');
  const existing = await books.ledgers();
  const groups = await books.groups();
  const getOrCreate = async (name: string, groupName: string) => {
    const hit = existing.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (hit) return hit.id;
    return (await books.createLedger({ name, group_id: groups.find((g) => g.name === groupName)!.id })).id;
  };
  const incName = row.kind === 'Consolidated Dividend' ? 'Dividend Income' : `Interest Income - ${row.kind}`;
  const incLedgerId = await getOrCreate(incName, 'Indirect Incomes');
  const entries = [{ ledger_id: bankLedgerId, amount: row.gross_amount - row.tds_amount }];
  if (row.tds_amount > 0) entries.push({ ledger_id: await getOrCreate('TDS Receivable', 'Loans & Advances (Asset)'), amount: row.tds_amount });
  entries.push({ ledger_id: incLedgerId, amount: -row.gross_amount });

  const rcpt = (await books.voucherTypes()).find((t) => t.parent === 'Receipt')!;
  if (row.voucher_id) await books.deleteVoucher(row.voucher_id).catch(() => undefined);
  const v = await books.createVoucher({
    type_id: rcpt.id,
    date: row.entry_date,
    narration: `${row.kind}${row.source ? ` - ${row.source}` : ''}`,
    entries,
  });
  await books.db.batch([{ sql: 'UPDATE other_income_entries SET voucher_id = ? WHERE id = ?', params: [v.id, id] }]);
  return v;
}

export interface AdvanceTaxScheduleRow {
  quarter: 'Q1' | 'Q2' | 'Q3' | 'Q4';
  due_date: string;
  cum_pct: number;
  required_cum: number;
  paid_cum: number;
  shortfall: number;
}

export function advanceTaxSchedule(fyStart: string, netLiabilityAfterTds: number, payments: AdvanceTaxPayment[]): AdvanceTaxScheduleRow[] {
  const y = Number(fyStart.slice(0, 4));
  const specs: { q: 'Q1' | 'Q2' | 'Q3' | 'Q4'; due: string; pct: number }[] = [
    { q: 'Q1', due: `${y}-06-15`, pct: 15 },
    { q: 'Q2', due: `${y}-09-15`, pct: 45 },
    { q: 'Q3', due: `${y}-12-15`, pct: 75 },
    { q: 'Q4', due: `${y + 1}-03-15`, pct: 100 },
  ];
  const base = Math.max(0, netLiabilityAfterTds);
  const order = { Q1: 1, Q2: 2, Q3: 3, Q4: 4, 'Self-Assessment': 5 };
  return specs.map((s) => {
    const required_cum = Math.round((base * s.pct) / 100);
    const paid_cum = payments
      .filter((p) => p.quarter !== 'Self-Assessment' && order[p.quarter] <= order[s.q])
      .reduce((sum, p) => sum + p.amount, 0);
    return {
      quarter: s.q,
      due_date: s.due,
      cum_pct: s.pct,
      required_cum,
      paid_cum,
      shortfall: Math.max(0, required_cum - paid_cum),
    };
  });
}

export interface OtherIncomeSummary {
  savings_interest: number;
  consolidated_fd_interest: number;
  other_interest: number;
  consolidated_dividend: number;
  interest_tds: number;
  dividend_tds: number;
  total_interest: number;
  entries: OtherIncomeEntry[];
}

export async function otherIncomeSummary(db: Db, from: string, to: string): Promise<OtherIncomeSummary> {
  const entries = await otherIncomeEntries(db, from, to);
  const out: OtherIncomeSummary = {
    savings_interest: 0, consolidated_fd_interest: 0, other_interest: 0, consolidated_dividend: 0,
    interest_tds: 0, dividend_tds: 0, total_interest: 0, entries,
  };
  for (const e of entries) {
    if (e.kind === 'Savings Interest') { out.savings_interest += e.gross_amount; out.interest_tds += e.tds_amount; }
    else if (e.kind === 'Consolidated FD Interest') { out.consolidated_fd_interest += e.gross_amount; out.interest_tds += e.tds_amount; }
    else if (e.kind === 'Other Interest') { out.other_interest += e.gross_amount; out.interest_tds += e.tds_amount; }
    else { out.consolidated_dividend += e.gross_amount; out.dividend_tds += e.tds_amount; }
  }
  out.total_interest = out.savings_interest + out.consolidated_fd_interest + out.other_interest;
  return out;
}

// ── Own / Voluntary NPS Tier-I Contributions (u/s 80CCD(1B)) ─────────────────

export const SEC_80CCD1B_LIMIT = 50000_00; // ₹50,000/FY (Old Regime only; records kept for both regimes)

export interface NpsContribution {
  id: number;
  contrib_date: string;
  amount: number;
  pran: string;
  ref_no: string;
  voucher_id: number | null;
  notes: string;
}

export async function npsContributions(db: Db, from: string, to: string): Promise<NpsContribution[]> {
  await ensureTaxPayments(db);
  return db.select<NpsContribution>(
    'SELECT * FROM nps_contributions WHERE contrib_date >= ? AND contrib_date <= ? ORDER BY contrib_date, id',
    [from, to]
  );
}

export async function addNpsContribution(
  db: Db,
  input: { contrib_date: string; amount: number; pran?: string; ref_no?: string; notes?: string }
): Promise<NpsContribution> {
  await ensureTaxPayments(db);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.contrib_date)) throw new CoreError('invalid', 'Enter a valid contribution date');
  const amt = Math.round(input.amount);
  if (!(amt > 0)) throw new CoreError('invalid', 'NPS contribution amount must be positive');
  const id = ((await one<{ m: number }>(db, 'SELECT COALESCE(MAX(id), 0) AS m FROM nps_contributions'))!.m) + 1;
  await db.batch([{
    sql: `INSERT INTO nps_contributions (id, contrib_date, amount, pran, ref_no, notes)
          VALUES (?, ?, ?, ?, ?, ?)`,
    params: [id, input.contrib_date, amt, (input.pran ?? '').trim(), (input.ref_no ?? '').trim(), (input.notes ?? '').trim()],
  }]);
  return (await one<NpsContribution>(db, 'SELECT * FROM nps_contributions WHERE id = ?', [id]))!;
}

export async function deleteNpsContribution(books: Books, id: number): Promise<void> {
  await ensureTaxPayments(books.db);
  const row = await one<{ id: number; voucher_id: number | null }>(books.db, 'SELECT id, voucher_id FROM nps_contributions WHERE id = ?', [id]);
  if (!row) return;
  await books.db.batch([{ sql: 'DELETE FROM nps_contributions WHERE id = ?', params: [id] }]);
  if (row.voucher_id) await books.deleteVoucher(row.voucher_id).catch(() => undefined);
}

export async function postNpsContributionVoucher(books: Books, id: number, bankLedgerId: number): Promise<VoucherRow> {
  await ensureTaxPayments(books.db);
  const row = await one<NpsContribution>(books.db, 'SELECT * FROM nps_contributions WHERE id = ?', [id]);
  if (!row) throw new CoreError('not_found', 'NPS contribution not found');
  const existing = await books.ledgers();
  const groups = await books.groups();
  const hit = existing.find((l) => l.name.toLowerCase() === 'nps tier-i account');
  const npsLedgerId = hit ? hit.id : (await books.createLedger({ name: 'NPS Tier-I Account', group_id: groups.find((g) => g.name === 'Investments')!.id })).id;
  const pmtType = (await books.voucherTypes()).find((t) => t.parent === 'Payment')!;
  if (row.voucher_id) await books.deleteVoucher(row.voucher_id).catch(() => undefined);
  const v = await books.createVoucher({
    type_id: pmtType.id,
    date: row.contrib_date,
    reference: row.ref_no,
    narration: `Own NPS Tier-I Contribution (u/s 80CCD(1B))${row.pran ? ` — PRAN ${row.pran}` : ''}`,
    entries: [
      { ledger_id: npsLedgerId, amount: row.amount },
      { ledger_id: bankLedgerId, amount: -row.amount },
    ],
  });
  await books.db.batch([{ sql: 'UPDATE nps_contributions SET voucher_id = ? WHERE id = ?', params: [v.id, id] }]);
  return v;
}

// ── EPF / PF Interest & Rule 9D Taxable Account Tracking ─────────────────────

export const EPF_EXEMPT_CONTRIB_LIMIT = 250000_00;        // ₹2,50,000/FY (with employer contribution)
export const EPF_EXEMPT_CONTRIB_NO_EMPLOYER = 500000_00;  // ₹5,00,000/FY (no employer contribution, e.g. GPF)
export const EPF_TDS_THRESHOLD = 5000_00;                 // ₹5,000/FY taxable interest triggers TDS @ 10% (PAN) / 20% (no PAN)

export interface EpfInterestEntry {
  id: number;
  entry_date: string;
  taxable_interest: number;
  exempt_interest: number;
  tds_amount: number;
  voucher_id: number | null;
  notes: string;
}

export async function epfInterestEntries(db: Db, from: string, to: string): Promise<EpfInterestEntry[]> {
  await ensureTaxPayments(db);
  return db.select<EpfInterestEntry>(
    'SELECT * FROM epf_interest_entries WHERE entry_date >= ? AND entry_date <= ? ORDER BY entry_date, id',
    [from, to]
  );
}

export async function addEpfInterestEntry(
  db: Db,
  input: { entry_date: string; taxable_interest: number; exempt_interest?: number; tds_amount?: number; notes?: string }
): Promise<EpfInterestEntry> {
  await ensureTaxPayments(db);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.entry_date)) throw new CoreError('invalid', 'Enter a valid date');
  const taxable = Math.max(0, Math.round(input.taxable_interest));
  const exempt = Math.max(0, Math.round(input.exempt_interest ?? 0));
  const tds = Math.max(0, Math.round(input.tds_amount ?? 0));
  if (taxable + exempt <= 0) throw new CoreError('invalid', 'Enter taxable or exempt EPF interest amount');
  if (tds > taxable) throw new CoreError('invalid', 'TDS cannot exceed taxable EPF interest');
  const id = ((await one<{ m: number }>(db, 'SELECT COALESCE(MAX(id), 0) AS m FROM epf_interest_entries'))!.m) + 1;
  await db.batch([{
    sql: `INSERT INTO epf_interest_entries (id, entry_date, taxable_interest, exempt_interest, tds_amount, notes)
          VALUES (?, ?, ?, ?, ?, ?)`,
    params: [id, input.entry_date, taxable, exempt, tds, (input.notes ?? '').trim()],
  }]);
  return (await one<EpfInterestEntry>(db, 'SELECT * FROM epf_interest_entries WHERE id = ?', [id]))!;
}

export async function deleteEpfInterestEntry(books: Books, id: number): Promise<void> {
  await ensureTaxPayments(books.db);
  const row = await one<{ id: number; voucher_id: number | null }>(books.db, 'SELECT id, voucher_id FROM epf_interest_entries WHERE id = ?', [id]);
  if (!row) return;
  await books.db.batch([{ sql: 'DELETE FROM epf_interest_entries WHERE id = ?', params: [id] }]);
  if (row.voucher_id) await books.deleteVoucher(row.voucher_id).catch(() => undefined);
}

export async function postEpfInterestVoucher(books: Books, id: number): Promise<VoucherRow> {
  await ensureTaxPayments(books.db);
  const row = await one<EpfInterestEntry>(books.db, 'SELECT * FROM epf_interest_entries WHERE id = ?', [id]);
  if (!row) throw new CoreError('not_found', 'EPF interest entry not found');
  const existing = await books.ledgers();
  const groups = await books.groups();
  const getOrCreate = async (name: string, groupName: string) => {
    const hit = existing.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (hit) return hit.id;
    return (await books.createLedger({ name, group_id: groups.find((g) => g.name === groupName)!.id })).id;
  };
  const epfAsset = await getOrCreate('Provident Fund (EPF)', 'Investments');
  const netCredit = row.taxable_interest + row.exempt_interest - row.tds_amount;
  const entries = [];
  if (netCredit > 0) entries.push({ ledger_id: epfAsset, amount: netCredit });
  if (row.tds_amount > 0) entries.push({ ledger_id: await getOrCreate('TDS Receivable', 'Loans & Advances (Asset)'), amount: row.tds_amount });
  if (row.taxable_interest > 0) entries.push({ ledger_id: await getOrCreate('Interest Income - EPF (Taxable)', 'Indirect Incomes'), amount: -row.taxable_interest });
  if (row.exempt_interest > 0) entries.push({ ledger_id: await getOrCreate('Interest Income - EPF (Exempt)', 'Indirect Incomes'), amount: -row.exempt_interest });

  const jvType = (await books.voucherTypes()).find((t) => t.parent === 'Journal')!;
  if (row.voucher_id) await books.deleteVoucher(row.voucher_id).catch(() => undefined);
  const v = await books.createVoucher({
    type_id: jvType.id,
    date: row.entry_date,
    narration: `EPF Interest (Rule 9D)${row.notes ? ` — ${row.notes}` : ''}`,
    entries,
  });
  await books.db.batch([{ sql: 'UPDATE epf_interest_entries SET voucher_id = ? WHERE id = ?', params: [v.id, id] }]);
  return v;
}

export interface EpfInterestSummary {
  taxable_interest: number;
  exempt_interest: number;
  tds_amount: number;
  entries: EpfInterestEntry[];
}

export async function epfInterestSummary(db: Db, from: string, to: string): Promise<EpfInterestSummary> {
  const entries = await epfInterestEntries(db, from, to);
  let taxable_interest = 0;
  let exempt_interest = 0;
  let tds_amount = 0;
  for (const e of entries) {
    taxable_interest += e.taxable_interest;
    exempt_interest += e.exempt_interest;
    tds_amount += e.tds_amount;
  }
  return { taxable_interest, exempt_interest, tds_amount, entries };
}
