import { CoreError, one, type Db } from './db.ts';
import type { Books, VoucherRow } from './books.ts';
import { capitalGainsRegister, dividendReport } from './capital-gains.ts';
import { salaryTaxSummary, type SalaryTaxSummary } from './salary.ts';
import { advanceTaxPayments, advanceTaxSchedule, otherIncomeSummary, type AdvanceTaxScheduleRow, type OtherIncomeSummary } from './tax-payments.ts';
import { DEFAULT_TAX_RULES, type TaxRegime, type TaxRules, type TaxSlab } from './incometax.ts';

export const FIXED_DEPOSITS_SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS fixed_deposits (
    id INTEGER PRIMARY KEY,
    bank_name TEXT NOT NULL,
    fd_number TEXT NOT NULL DEFAULT '',
    issuer_kind TEXT NOT NULL DEFAULT 'Bank' CHECK (issuer_kind IN ('Bank','Post Office','Corporate/NBFC')),
    principal INTEGER NOT NULL,
    rate_bp INTEGER NOT NULL,
    compounding TEXT NOT NULL DEFAULT 'Quarterly' CHECK (compounding IN ('Monthly','Quarterly','Half-Yearly','Yearly','Simple')),
    payout TEXT NOT NULL DEFAULT 'Cumulative' CHECK (payout IN ('Cumulative','Monthly','Quarterly','Yearly')),
    start_date TEXT NOT NULL,
    maturity_date TEXT NOT NULL,
    maturity_value INTEGER NOT NULL DEFAULT 0,
    ledger_id INTEGER,
    status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Matured','Closed')),
    premature_close_date TEXT NOT NULL DEFAULT '',
    tds_deducted INTEGER NOT NULL DEFAULT 0,
    pan_furnished INTEGER NOT NULL DEFAULT 1,
    nominee TEXT NOT NULL DEFAULT '',
    auto_renew INTEGER NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS idx_fd_bank ON fixed_deposits(bank_name)',
  'CREATE INDEX IF NOT EXISTS idx_fd_maturity ON fixed_deposits(maturity_date)',
];

export async function ensureFixedDeposits(db: Db): Promise<void> {
  await db.batch(FIXED_DEPOSITS_SCHEMA.map((sql) => ({ sql })));
}

export type IssuerKind = 'Bank' | 'Post Office' | 'Corporate/NBFC';
export type CompoundingKind = 'Monthly' | 'Quarterly' | 'Half-Yearly' | 'Yearly' | 'Simple';
export type PayoutKind = 'Cumulative' | 'Monthly' | 'Quarterly' | 'Yearly';
export type FdStatus = 'Active' | 'Matured' | 'Closed';

export const ISSUER_KINDS: IssuerKind[] = ['Bank', 'Post Office', 'Corporate/NBFC'];
export const COMPOUNDING_KINDS: CompoundingKind[] = ['Quarterly', 'Monthly', 'Half-Yearly', 'Yearly', 'Simple'];
export const PAYOUT_KINDS: PayoutKind[] = ['Cumulative', 'Quarterly', 'Monthly', 'Yearly'];

export interface FixedDeposit {
  id: number;
  bank_name: string;
  fd_number: string;
  issuer_kind: IssuerKind;
  principal: number;
  rate_bp: number;
  compounding: CompoundingKind;
  payout: PayoutKind;
  start_date: string;
  maturity_date: string;
  maturity_value: number;
  ledger_id: number | null;
  status: FdStatus;
  premature_close_date: string;
  tds_deducted: number;
  pan_furnished: number;
  nominee: string;
  auto_renew: number;
  notes: string;
}

export type FixedDepositInput = Partial<Omit<FixedDeposit, 'id'>> & {
  bank_name: string;
  principal: number;
  rate_bp: number;
  start_date: string;
  maturity_date: string;
};

const COMP_FREQ: Record<CompoundingKind, number> = {
  Monthly: 12,
  Quarterly: 4,
  'Half-Yearly': 2,
  Yearly: 1,
  Simple: 0,
};

export function fdDaysBetween(fromIso: string, toIso: string): number {
  if (!fromIso || !toIso) return 0;
  const ms = Date.parse(toIso) - Date.parse(fromIso);
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, Math.round(ms / 86400000));
}

function growthAtDays(principal: number, rateBp: number, days: number, compounding: CompoundingKind, payout: PayoutKind): number {
  if (days <= 0 || principal <= 0 || rateBp <= 0) return principal;
  const r = rateBp / 10000;
  const years = days / 365;
  const freq = payout === 'Cumulative' ? COMP_FREQ[compounding] : 0;
  if (freq <= 0) {
    // Simple interest (or periodic payout non-cumulative FD)
    return principal + Math.round(principal * r * years);
  }
  return Math.round(principal * Math.pow(1 + r / freq, freq * years));
}

export function calcFdMaturity(
  principal: number,
  rateBp: number,
  startDate: string,
  maturityDate: string,
  compounding: CompoundingKind = 'Quarterly',
  payout: PayoutKind = 'Cumulative'
): { days: number; maturity_value: number; total_interest: number } {
  const days = fdDaysBetween(startDate, maturityDate);
  const maturity_value = growthAtDays(principal, rateBp, days, compounding, payout);
  return { days, maturity_value, total_interest: Math.max(0, maturity_value - principal) };
}

export interface FdAccrual {
  fd_id: number;
  days_total: number;
  days_in_period: number;
  days_to_maturity: number;
  fy_accrued_interest: number;
  accrued_till_date: number;
  remaining_interest: number;
  total_interest: number;
  effective_end: string;
}

export function calcFdAccruedForPeriod(fd: FixedDeposit, from: string, to: string): FdAccrual {
  const effective_end = fd.premature_close_date && fd.premature_close_date < fd.maturity_date ? fd.premature_close_date : fd.maturity_date;
  const days_total = fdDaysBetween(fd.start_date, effective_end);
  const autoTotal = Math.max(0, growthAtDays(fd.principal, fd.rate_bp, days_total, fd.compounding, fd.payout) - fd.principal);
  const total_interest = fd.maturity_value > fd.principal && !fd.premature_close_date ? fd.maturity_value - fd.principal : autoTotal;

  // Overlap of [fd.start_date, effective_end] with [from, to]
  const ovStart = fd.start_date > from ? fd.start_date : from;
  const ovEnd = effective_end < to ? effective_end : to;

  let fy_accrued_interest = 0;
  let days_in_period = 0;
  if (ovEnd >= ovStart && fd.start_date <= to && effective_end >= from) {
    // Use inclusive day count only when start == from boundary; standard elapsed days from start_date
    const d1 = fdDaysBetween(fd.start_date, ovStart === fd.start_date ? fd.start_date : prevDayIso(ovStart));
    const d2 = fdDaysBetween(fd.start_date, ovEnd);
    days_in_period = Math.max(0, d2 - d1);
    const v1 = growthAtDays(fd.principal, fd.rate_bp, d1, fd.compounding, fd.payout);
    const v2 = growthAtDays(fd.principal, fd.rate_bp, d2, fd.compounding, fd.payout);
    fy_accrued_interest = Math.max(0, v2 - v1);
  }

  const tillEnd = effective_end < to ? effective_end : to;
  const dTill = tillEnd >= fd.start_date ? fdDaysBetween(fd.start_date, tillEnd) : 0;
  const accrued_till_date = Math.max(0, growthAtDays(fd.principal, fd.rate_bp, dTill, fd.compounding, fd.payout) - fd.principal);
  const remaining_interest = Math.max(0, total_interest - accrued_till_date);
  const days_to_maturity = effective_end > to ? fdDaysBetween(to, effective_end) : 0;

  return {
    fd_id: fd.id,
    days_total,
    days_in_period,
    days_to_maturity,
    fy_accrued_interest,
    accrued_till_date,
    remaining_interest,
    total_interest,
    effective_end,
  };
}

function prevDayIso(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t - 86400000).toISOString().slice(0, 10);
}

// ── CRUD ─────────────────────────────────────────────────────────────────────

const clean = (s: unknown, max = 120) => String(s ?? '').trim().slice(0, max);

export async function fixedDeposits(db: Db): Promise<FixedDeposit[]> {
  await ensureFixedDeposits(db);
  return db.select<FixedDeposit>('SELECT * FROM fixed_deposits ORDER BY bank_name COLLATE NOCASE, maturity_date, id');
}

export async function fixedDeposit(db: Db, id: number): Promise<FixedDeposit | null> {
  await ensureFixedDeposits(db);
  return (await one<FixedDeposit>(db, 'SELECT * FROM fixed_deposits WHERE id = ?', [id])) ?? null;
}

export async function createFixedDeposit(db: Db, input: FixedDepositInput): Promise<FixedDeposit> {
  await ensureFixedDeposits(db);
  const bank = clean(input.bank_name, 100);
  if (!bank) throw new CoreError('invalid', 'Bank / issuer name is required');
  if (!(input.principal > 0)) throw new CoreError('invalid', 'Principal amount must be positive');
  if (!(input.rate_bp >= 0 && input.rate_bp <= 3000)) throw new CoreError('invalid', 'Interest rate must be between 0% and 30%');
  if (!input.start_date || !input.maturity_date || input.maturity_date <= input.start_date) {
    throw new CoreError('invalid', 'Maturity date must be after start date');
  }
  const compounding: CompoundingKind = input.compounding ?? 'Quarterly';
  const payout: PayoutKind = input.payout ?? 'Cumulative';
  const auto = calcFdMaturity(input.principal, input.rate_bp, input.start_date, input.maturity_date, compounding, payout);
  const matVal = input.maturity_value && input.maturity_value >= input.principal ? Math.round(input.maturity_value) : auto.maturity_value;
  const id = ((await one<{ m: number }>(db, 'SELECT COALESCE(MAX(id), 0) AS m FROM fixed_deposits'))!.m) + 1;
  await db.batch([{
    sql: `INSERT INTO fixed_deposits (id, bank_name, fd_number, issuer_kind, principal, rate_bp, compounding, payout, start_date, maturity_date, maturity_value, ledger_id, status, premature_close_date, tds_deducted, pan_furnished, nominee, auto_renew, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [
      id, bank, clean(input.fd_number, 60), input.issuer_kind ?? 'Bank', Math.round(input.principal), Math.round(input.rate_bp),
      compounding, payout, input.start_date, input.maturity_date, matVal, input.ledger_id ?? null,
      input.status ?? 'Active', clean(input.premature_close_date, 10), Math.max(0, Math.round(input.tds_deducted ?? 0)),
      input.pan_furnished === 0 ? 0 : 1, clean(input.nominee, 80), input.auto_renew ? 1 : 0, clean(input.notes, 300),
    ],
  }]);
  return (await fixedDeposit(db, id))!;
}

export async function updateFixedDeposit(db: Db, id: number, input: Partial<FixedDepositInput>): Promise<FixedDeposit> {
  const cur = await fixedDeposit(db, id);
  if (!cur) throw new CoreError('not_found', 'Fixed deposit not found');
  const m = { ...cur, ...input };
  const bank = clean(m.bank_name, 100);
  if (!bank) throw new CoreError('invalid', 'Bank / issuer name is required');
  if (!(m.principal > 0)) throw new CoreError('invalid', 'Principal amount must be positive');
  if (m.maturity_date <= m.start_date) throw new CoreError('invalid', 'Maturity date must be after start date');
  const auto = calcFdMaturity(m.principal, m.rate_bp, m.start_date, m.maturity_date, m.compounding, m.payout);
  const matVal = input.maturity_value !== undefined
    ? (input.maturity_value >= m.principal ? Math.round(input.maturity_value) : auto.maturity_value)
    : auto.maturity_value;
  await db.batch([{
    sql: `UPDATE fixed_deposits SET bank_name=?, fd_number=?, issuer_kind=?, principal=?, rate_bp=?, compounding=?, payout=?, start_date=?, maturity_date=?, maturity_value=?, ledger_id=?, status=?, premature_close_date=?, tds_deducted=?, pan_furnished=?, nominee=?, auto_renew=?, notes=? WHERE id=?`,
    params: [
      bank, clean(m.fd_number, 60), m.issuer_kind, Math.round(m.principal), Math.round(m.rate_bp),
      m.compounding, m.payout, m.start_date, m.maturity_date, matVal, m.ledger_id ?? null,
      m.status, clean(m.premature_close_date, 10), Math.max(0, Math.round(m.tds_deducted ?? 0)),
      m.pan_furnished ? 1 : 0, clean(m.nominee, 80), m.auto_renew ? 1 : 0, clean(m.notes, 300), id,
    ],
  }]);
  return (await fixedDeposit(db, id))!;
}

export async function deleteFixedDeposit(db: Db, id: number): Promise<void> {
  await ensureFixedDeposits(db);
  await db.batch([{ sql: 'DELETE FROM fixed_deposits WHERE id = ?', params: [id] }]);
}

/**
 * Posts a balanced Journal voucher for FY accrued FD interest (and optional TDS receivable):
 *   Dr Accrued Interest / FD Ledger = netInterest
 *   Dr TDS Receivable (if > 0)      = tdsAmount
 *   Cr Interest Income - FD         = grossInterest
 */
export async function postFdInterestAccrual(
  books: Books,
  fdId: number,
  date: string,
  opts: { gross_interest: number; tds_amount?: number; asset_ledger_id?: number; income_ledger_id?: number }
): Promise<VoucherRow> {
  const fd = await fixedDeposit(books.db, fdId);
  if (!fd) throw new CoreError('not_found', 'Fixed deposit not found');
  const gross = Math.round(opts.gross_interest);
  const tds = Math.max(0, Math.round(opts.tds_amount ?? 0));
  if (gross <= 0) throw new CoreError('invalid', 'Accrued interest must be positive');
  if (tds >= gross) throw new CoreError('invalid', 'TDS must be less than gross interest');
  const net = gross - tds;

  const existing = await books.ledgers();
  const groups = await books.groups();
  const getOrCreate = async (name: string, groupName: string): Promise<number> => {
    const hit = existing.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (hit) return hit.id;
    const gid = groups.find((g) => g.name === groupName)!.id;
    return (await books.createLedger({ name, group_id: gid })).id;
  };
  const assetLedgerId = opts.asset_ledger_id ?? fd.ledger_id ?? (await getOrCreate(`FD Accrued Interest - ${fd.bank_name}`, 'Deposits (Asset)'));
  const incomeLedgerId = opts.income_ledger_id ?? (await getOrCreate('Interest Income - Fixed Deposits', 'Indirect Incomes'));
  const tdsLedgerId = tds > 0 ? (await getOrCreate('TDS Receivable', 'Loans & Advances (Asset)')) : 0;

  const jv = (await books.voucherTypes()).find((t) => t.parent === 'Journal')!;
  const entries = [{ ledger_id: assetLedgerId, amount: net }];
  if (tds > 0) entries.push({ ledger_id: tdsLedgerId, amount: tds });
  entries.push({ ledger_id: incomeLedgerId, amount: -gross });

  const v = await books.createVoucher({
    type_id: jv.id,
    date,
    narration: `FD interest accrual - ${fd.bank_name}${fd.fd_number ? ` (${fd.fd_number})` : ''}`,
    entries,
  });
  if (tds > 0) {
    await updateFixedDeposit(books.db, fd.id, { tds_deducted: fd.tds_deducted + tds });
  }
  return v;
}

// ── Bank-wise FD & Sec. 194A TDS Report ──────────────────────────────────────

export interface FdTdsRule {
  threshold: number;
  rate_bp: number;
  section: string;
}

/**
 * Indian TDS rules on FD interest (Finance Act 2025 & Income-tax Act 2025):
 * - Bank / Post Office:
 *   - FY 2025-26 onwards: ₹50,000 non-senior / ₹1,00,000 senior citizen
 *   - Up to FY 2024-25:   ₹40,000 non-senior / ₹50,000 senior citizen
 * - Corporate / NBFC:
 *   - FY 2025-26 onwards: ₹10,000
 *   - Up to FY 2024-25:   ₹5,000
 * - Rate: 10% (with PAN), 20% (without PAN), applied on ENTIRE bank interest once threshold is crossed.
 */
export function fdTdsRule(fyStart: string, issuerKind: IssuerKind, isSenior: boolean, panFurnished = true): FdTdsRule {
  const isNew = fyStart >= '2025-04-01';
  const section = fyStart >= '2026-04-01' ? 'Sec. 393 (IT Act 2025) / 194A' : 'Sec. 194A (IT Act 1961)';
  let threshold: number;
  if (issuerKind === 'Corporate/NBFC') threshold = isNew ? 10000_00 : 5000_00;
  else threshold = isNew ? (isSenior ? 100000_00 : 50000_00) : (isSenior ? 50000_00 : 40000_00);
  return { threshold, rate_bp: panFurnished ? 1000 : 2000, section };
}

export interface BankFdItemRow extends FixedDeposit {
  accrual: FdAccrual;
}

export interface BankFdGroup {
  bank_name: string;
  issuer_kind: IssuerKind;
  deposits: BankFdItemRow[];
  total_principal: number;
  total_maturity_value: number;
  total_fy_accrued: number;
  total_accrued_till_date: number;
  total_tds_deducted: number;
  tds_threshold: number;
  tds_rate_bp: number;
  tds_section: string;
  tds_triggered: boolean;
  estimated_tds: number;
  tds_shortfall: number;
}

export interface BankwiseFdReport {
  from: string;
  to: string;
  is_senior: boolean;
  banks: BankFdGroup[];
  grand_principal: number;
  grand_maturity_value: number;
  grand_fy_accrued: number;
  grand_accrued_till_date: number;
  grand_estimated_tds: number;
  grand_tds_deducted: number;
}

export async function bankwiseFdReport(
  db: Db,
  from: string,
  to: string,
  opts: { isSenior?: boolean } = {}
): Promise<BankwiseFdReport> {
  const isSenior = !!opts.isSenior;
  const all = await fixedDeposits(db);
  const byBank = new Map<string, BankFdItemRow[]>();
  for (const fd of all) {
    const key = `${fd.bank_name.trim().toLowerCase()}|${fd.issuer_kind}`;
    const accrual = calcFdAccruedForPeriod(fd, from, to);
    const list = byBank.get(key) ?? byBank.set(key, []).get(key)!;
    list.push({ ...fd, accrual });
  }

  const banks: BankFdGroup[] = [];
  for (const deposits of byBank.values()) {
    const first = deposits[0];
    const allHavePan = deposits.every((d) => !!d.pan_furnished);
    const rule = fdTdsRule(from, first.issuer_kind, isSenior, allHavePan);
    const total_principal = deposits.reduce((s, d) => s + (d.status !== 'Closed' ? d.principal : 0), 0);
    const total_maturity_value = deposits.reduce((s, d) => s + (d.status !== 'Closed' ? d.maturity_value : 0), 0);
    const total_fy_accrued = deposits.reduce((s, d) => s + d.accrual.fy_accrued_interest, 0);
    const total_accrued_till_date = deposits.reduce((s, d) => s + d.accrual.accrued_till_date, 0);
    const total_tds_deducted = deposits.reduce((s, d) => s + d.tds_deducted, 0);
    const tds_triggered = total_fy_accrued > rule.threshold;
    const estimated_tds = tds_triggered ? Math.round((total_fy_accrued * rule.rate_bp) / 10000) : 0;
    banks.push({
      bank_name: first.bank_name,
      issuer_kind: first.issuer_kind,
      deposits,
      total_principal,
      total_maturity_value,
      total_fy_accrued,
      total_accrued_till_date,
      total_tds_deducted,
      tds_threshold: rule.threshold,
      tds_rate_bp: rule.rate_bp,
      tds_section: rule.section,
      tds_triggered,
      estimated_tds,
      tds_shortfall: Math.max(0, estimated_tds - total_tds_deducted),
    });
  }
  banks.sort((a, b) => a.bank_name.localeCompare(b.bank_name));

  return {
    from,
    to,
    is_senior: isSenior,
    banks,
    grand_principal: banks.reduce((s, b) => s + b.total_principal, 0),
    grand_maturity_value: banks.reduce((s, b) => s + b.total_maturity_value, 0),
    grand_fy_accrued: banks.reduce((s, b) => s + b.total_fy_accrued, 0),
    grand_accrued_till_date: banks.reduce((s, b) => s + b.total_accrued_till_date, 0),
    grand_estimated_tds: banks.reduce((s, b) => s + b.estimated_tds, 0),
    grand_tds_deducted: banks.reduce((s, b) => s + b.total_tds_deducted, 0),
  };
}

// ── Consolidated Indian Tax Report (FD + Equity/MF CG + Dividends) ───────────

function pickTaxRules(fyStart: string, regime: TaxRegime): TaxRules {
  const exact = DEFAULT_TAX_RULES.find((r) => r.fy_start === fyStart && r.regime === regime);
  if (exact) return exact;
  return DEFAULT_TAX_RULES.find((r) => r.regime === regime && r.fy_start === '2026-04-01') ?? DEFAULT_TAX_RULES.find((r) => r.regime === regime)!;
}

function slabTaxAmount(taxable: number, slabs: TaxSlab[]): number {
  let tax = 0;
  for (let i = 0; i < slabs.length; i++) {
    const start = slabs[i].from;
    const end = i + 1 < slabs.length ? slabs[i + 1].from : Infinity;
    if (taxable <= start) break;
    tax += Math.round(((Math.min(taxable, end) - start) * slabs[i].rate_bp) / 10000);
  }
  return tax;
}

export interface TaxRegimeComputation {
  regime: TaxRegime;
  act: string;
  gross_slab_income: number;
  deduction_80ttb: number;
  other_deductions: number;
  net_slab_income: number;
  slab_tax_before_rebate: number;
  rebate_87a: number;
  slab_tax_after_rebate: number;
  tax_stcg_111a: number;
  tax_ltcg_112a: number;
  tax_ltcg_other: number;
  total_tax_before_surcharge: number;
  surcharge: number;
  cess_4pct: number;
  total_tax_liability: number;
  total_tds_credit: number;
  net_tax_payable: number; // positive = payable, negative = refund due
}

export interface ConsolidatedTaxReport {
  from: string;
  to: string;
  age: number;
  is_senior: boolean;
  other_slab_income: number;
  other_deductions: number;
  fd: BankwiseFdReport;
  capital_gains: {
    equity_stcg_111a: number;
    equity_ltcg_112a: number;
    equity_ltcg_112a_exempt: number;
    equity_ltcg_112a_taxable: number;
    debt_mf_stcg_slab: number;
    other_stcg_slab: number;
    other_ltcg_12_5: number;
    carry_forward_stcl: number;
    carry_forward_ltcl: number;
    stcg_rate_bp: number;
    ltcg_rate_bp: number;
    ltcg_exemption_limit: number;
  };
  dividends: {
    gross: number;
    tds: number;
    net: number;
    tds_threshold: number;
  };
  salary: SalaryTaxSummary;
  other_income: OtherIncomeSummary;
  advance_tax_paid: number;
  self_assessment_paid: number;
  advance_tax_schedule: AdvanceTaxScheduleRow[];
  new_regime: TaxRegimeComputation;
  old_regime: TaxRegimeComputation;
  recommended_regime: TaxRegime;
  tax_saved: number;
  law_notes: string[];
}

export const EQUITY_STCG_111A_RATE_BP = 2000;   // 20% from 23 Jul 2024
export const EQUITY_LTCG_112A_RATE_BP = 1250;   // 12.5% from 23 Jul 2024
export const EQUITY_LTCG_112A_EXEMPTION = 125000_00; // ₹1,25,000 per FY
export const OTHER_LTCG_RATE_BP = 1250;         // 12.5% without indexation
export const SEC_80TTB_LIMIT = 50000_00;        // ₹50,000 (Old Regime, age >= 60)
export const SEC_80TTA_LIMIT = 10000_00;        // ₹10,000 (Old Regime, age < 60, savings interest only)

function computeRegime(
  fyStart: string,
  regime: TaxRegime,
  age: number,
  grossSlabIncome: number,
  bankPostOfficeInterest: number,
  savingsInterest: number,
  otherDeductions: number,
  taxStcg111a: number,
  taxLtcg112a: number,
  taxLtcgOther: number,
  totalTds: number
): TaxRegimeComputation {
  const rules = pickTaxRules(fyStart, regime);
  const slabs = age >= 80 && rules.super_senior_slabs.length ? rules.super_senior_slabs : age >= 60 && rules.senior_slabs.length ? rules.senior_slabs : rules.slabs;
  const deduction_80ttb = regime === 'old'
    ? (age >= 60 ? Math.min(bankPostOfficeInterest + savingsInterest, SEC_80TTB_LIMIT) : Math.min(savingsInterest, SEC_80TTA_LIMIT))
    : 0;
  const allowedOtherDed = regime === 'old' ? Math.max(0, otherDeductions) : 0;
  const net_slab_income = Math.max(0, grossSlabIncome - deduction_80ttb - allowedOtherDed);
  const slab_tax_before_rebate = slabTaxAmount(net_slab_income, slabs);

  let rebate_87a = 0;
  if (net_slab_income <= rules.rebate_limit) {
    rebate_87a = Math.min(slab_tax_before_rebate, rules.rebate_max);
  } else if (rules.rebate_marginal) {
    const excess = net_slab_income - rules.rebate_limit;
    if (slab_tax_before_rebate > excess) rebate_87a = slab_tax_before_rebate - excess;
  }
  const slab_tax_after_rebate = Math.max(0, slab_tax_before_rebate - rebate_87a);
  const total_tax_before_surcharge = slab_tax_after_rebate + taxStcg111a + taxLtcg112a + taxLtcgOther;

  let surRate = 0;
  for (const band of rules.surcharge) {
    if (net_slab_income > band.above) surRate = band.rate_bp;
  }
  const surcharge = Math.round((total_tax_before_surcharge * surRate) / 10000);
  const cess_4pct = Math.round(((total_tax_before_surcharge + surcharge) * rules.cess_bp) / 10000);
  const total_tax_liability = total_tax_before_surcharge + surcharge + cess_4pct;

  return {
    regime,
    act: rules.act,
    gross_slab_income: grossSlabIncome,
    deduction_80ttb,
    other_deductions: allowedOtherDed,
    net_slab_income,
    slab_tax_before_rebate,
    rebate_87a,
    slab_tax_after_rebate,
    tax_stcg_111a: taxStcg111a,
    tax_ltcg_112a: taxLtcg112a,
    tax_ltcg_other: taxLtcgOther,
    total_tax_before_surcharge,
    surcharge,
    cess_4pct,
    total_tax_liability,
    total_tds_credit: totalTds,
    net_tax_payable: total_tax_liability - totalTds,
  };
}

export async function consolidatedTaxReport(
  db: Db,
  from: string,
  to: string,
  opts: { age?: number; otherSlabIncome?: number; otherDeductions?: number } = {}
): Promise<ConsolidatedTaxReport> {
  const age = Math.max(0, Math.trunc(opts.age ?? 35));
  const isSenior = age >= 60;
  const otherSlabIncome = Math.max(0, Math.round(opts.otherSlabIncome ?? 0));
  const otherDeductions = Math.max(0, Math.round(opts.otherDeductions ?? 0));

  const [fd, cg, div, salary, otherInc, advPayments] = await Promise.all([
    bankwiseFdReport(db, from, to, { isSenior }),
    capitalGainsRegister(db, from, to),
    dividendReport(db, from, to),
    salaryTaxSummary(db, from, to),
    otherIncomeSummary(db, from, to),
    advanceTaxPayments(db, from, to),
  ]);

  // Bucket realized capital gains by Indian tax head
  let rawEqStcg = 0;
  let rawEqLtcg = 0;
  let rawDebtStcg = 0;
  let rawOtherStcg = 0;
  let rawOtherLtcg = 0;
  for (const r of cg.rows) {
    if (r.asset_type === 'Equity Share' || r.asset_type === 'Equity Mutual Fund') {
      if (r.term === 'STCG') rawEqStcg += r.gain_loss;
      else rawEqLtcg += r.gain_loss;
    } else if (r.asset_type === 'Debt Mutual Fund') {
      if (r.term === 'STCG') rawDebtStcg += r.gain_loss;
      else rawOtherLtcg += r.gain_loss;
    } else {
      if (r.term === 'STCG') rawOtherStcg += r.gain_loss;
      else rawOtherLtcg += r.gain_loss;
    }
  }

  // Indian set-off rules: STCL can offset STCG & LTCG; LTCL can offset LTCG only
  let eqStcg = rawEqStcg;
  let debtStcg = rawDebtStcg;
  let otherStcg = rawOtherStcg;
  let eqLtcg = rawEqLtcg;
  let otherLtcg = rawOtherLtcg;

  // Aggregate ST losses against positive ST gains first, then LTCG
  const totalStNet = eqStcg + debtStcg + otherStcg;
  let carry_forward_stcl = 0;
  if (totalStNet < 0) {
    eqStcg = 0; debtStcg = 0; otherStcg = 0;
    let stLossLeft = -totalStNet;
    if (otherLtcg > 0) { const off = Math.min(otherLtcg, stLossLeft); otherLtcg -= off; stLossLeft -= off; }
    if (eqLtcg > 0) { const off = Math.min(eqLtcg, stLossLeft); eqLtcg -= off; stLossLeft -= off; }
    carry_forward_stcl = stLossLeft;
  } else {
    // Offset negative sub-buckets within positive ST pool (highest-taxed slab first for taxpayer benefit)
    let negSt = 0;
    if (debtStcg < 0) { negSt += -debtStcg; debtStcg = 0; }
    if (otherStcg < 0) { negSt += -otherStcg; otherStcg = 0; }
    if (eqStcg < 0) { negSt += -eqStcg; eqStcg = 0; }
    if (debtStcg > 0 && negSt > 0) { const o = Math.min(debtStcg, negSt); debtStcg -= o; negSt -= o; }
    if (otherStcg > 0 && negSt > 0) { const o = Math.min(otherStcg, negSt); otherStcg -= o; negSt -= o; }
    if (eqStcg > 0 && negSt > 0) { const o = Math.min(eqStcg, negSt); eqStcg -= o; negSt -= o; }
  }

  // Offset LTCL against positive LTCG only
  let carry_forward_ltcl = 0;
  const totalLtNet = eqLtcg + otherLtcg;
  if (totalLtNet < 0) {
    eqLtcg = 0; otherLtcg = 0;
    carry_forward_ltcl = -totalLtNet;
  } else {
    if (otherLtcg < 0) { eqLtcg = Math.max(0, eqLtcg + otherLtcg); otherLtcg = 0; }
    if (eqLtcg < 0) { otherLtcg = Math.max(0, otherLtcg + eqLtcg); eqLtcg = 0; }
  }

  const equity_ltcg_112a_exempt = Math.min(Math.max(0, eqLtcg), EQUITY_LTCG_112A_EXEMPTION);
  const equity_ltcg_112a_taxable = Math.max(0, eqLtcg - equity_ltcg_112a_exempt);
  const tax_stcg_111a = Math.round((eqStcg * EQUITY_STCG_111A_RATE_BP) / 10000);
  const tax_ltcg_112a = Math.round((equity_ltcg_112a_taxable * EQUITY_LTCG_112A_RATE_BP) / 10000);
  const tax_ltcg_other = Math.round((otherLtcg * OTHER_LTCG_RATE_BP) / 10000);

  const bankPostOfficeInterest =
    fd.banks.filter((b) => b.issuer_kind === 'Bank' || b.issuer_kind === 'Post Office').reduce((s, b) => s + b.total_fy_accrued, 0) +
    otherInc.consolidated_fd_interest;
  const combinedDivGross = div.total_gross + otherInc.consolidated_dividend;
  const combinedDivTds = div.total_tds + otherInc.dividend_tds;
  const advance_tax_paid = advPayments.filter((p) => p.quarter !== 'Self-Assessment').reduce((s, p) => s + p.amount, 0);
  const self_assessment_paid = advPayments.filter((p) => p.quarter === 'Self-Assessment').reduce((s, p) => s + p.amount, 0);

  const epfTaxableInt = salary.epf_rule9d.interest.taxable_interest;
  const epfTds = salary.epf_rule9d.interest.tds_amount;
  const baseOtherSlab = otherSlabIncome + fd.grand_fy_accrued + otherInc.total_interest + epfTaxableInt + combinedDivGross + debtStcg + otherStcg;
  const newGrossSlab = salary.new_regime.taxable_salary + baseOtherSlab;
  const oldGrossSlab = salary.old_regime.taxable_salary + baseOtherSlab;
  const totalTdsCredit = fd.grand_tds_deducted + otherInc.interest_tds + epfTds + combinedDivTds + salary.totals.income_tax_tds + advance_tax_paid + self_assessment_paid;

  // Under Old Regime, auto-include PF+other80C (capped ₹1.5L) + Employee NPS 80CCD(1B) (payroll + own, capped ₹50k) + manual otherDeductions
  const oldAutoVia = salary.old_regime.pf_and_other_80c + salary.old_regime.nps_80ccd1b + otherDeductions;

  const new_regime = computeRegime(from, 'new', age, newGrossSlab, bankPostOfficeInterest, otherInc.savings_interest, 0, tax_stcg_111a, tax_ltcg_112a, tax_ltcg_other, totalTdsCredit);
  const old_regime = computeRegime(from, 'old', age, oldGrossSlab, bankPostOfficeInterest, otherInc.savings_interest, oldAutoVia, tax_stcg_111a, tax_ltcg_112a, tax_ltcg_other, totalTdsCredit);
  const recommended_regime: TaxRegime = new_regime.total_tax_liability <= old_regime.total_tax_liability ? 'new' : 'old';
  const rec = recommended_regime === 'new' ? new_regime : old_regime;
  const tdsOnly = fd.grand_tds_deducted + otherInc.interest_tds + epfTds + combinedDivTds + salary.totals.income_tax_tds;
  const advance_tax_schedule = advanceTaxSchedule(from, rec.total_tax_liability - tdsOnly, advPayments);
  const tax_saved = Math.abs(new_regime.total_tax_liability - old_regime.total_tax_liability);

  const isNewTds = from >= '2025-04-01';
  const law_notes = [
    `Salary: Standard Deduction ₹75,000 (New Regime) / ₹50,000 (Old Regime). Employer NPS u/s 80CCD(2) is exempt up to 14% of Basic in New Regime (10% private / 14% govt in Old) when paid over & above cash salary.`,
    `Pluxee/Sodexo Meal Card: ${from >= '2026-04-01' ? 'Rule 15(5)(a), Income-tax Rules, 2026 — up to ₹200/meal (₹8,800/mo, ₹1,05,600/yr) exempt in BOTH New & Old Regimes' : 'Rule 3(7)(iii), Income-tax Rules, 1962 — up to ₹50/meal (₹2,200/mo, ₹26,400/yr) exempt in Old Regime only'}. Non-transferable meal cards only; cash allowances are taxable.`,
    `Old Regime Salary Exemptions: HRA u/s 10(13A), Profession Tax (u/s 16(iii), max ₹2,500/yr), EPF + 80C (max ₹1,50,000), Employee NPS u/s 80CCD(1B) (payroll + own voluntary Tier-I, max ₹50,000 — recorded even under New Regime).`,
    `EPF Interest (Sec. 10(11)/10(12), Rule 9D): Interest on employee EPF+VPF contribution above ₹2,50,000/FY (₹5,00,000/FY where no employer contributes, e.g. GPF) goes into a separate Taxable Contribution Account and is taxed annually at slab rate under Income from Other Sources (BOTH regimes; not eligible for 80TTA/80TTB). TDS @ 10% (PAN) / 20% (no PAN) if taxable interest exceeds ₹5,000/FY. Note: employer EPF+NPS+superannuation > ₹7.5L/FY is separately taxed as a perquisite.`,
    `FD Interest: Taxed annually on accrual basis under Income from Other Sources at slab rate (even for cumulative FDs).`,
    `FD TDS (${from >= '2026-04-01' ? 'Sec. 393 IT Act 2025 / 194A' : 'Sec. 194A'}): Bank/Post Office threshold ${isNewTds ? '₹50,000 (non-senior) / ₹1,00,000 (senior)' : '₹40,000 (non-senior) / ₹50,000 (senior)'} per bank/FY; Corporate/NBFC ${isNewTds ? '₹10,000' : '₹5,000'}. Rate 10% (with PAN) / 20% (no PAN) on full interest once crossed.`,
    `Sec. 80TTA / 80TTB (Old Regime only): Non-seniors get up to ₹10,000 deduction on savings bank interest (80TTA); seniors (age ≥ 60) get up to ₹50,000 on bank/post-office deposit + savings interest (80TTB). Not available under New Regime.`,
    `Equity Shares & Equity MF: STCG (≤12 mo, Sec. 111A) @ 20%; LTCG (>12 mo, Sec. 112A) @ 12.5% above ₹1,25,000 annual exemption.`,
    `Debt MF (Sec. 50AA): Units acquired on/after 1-Apr-2023 are always STCG taxed at slab rate. Earlier acquisitions >36 mo taxed as LTCG @ 12.5%.`,
    `Dividends (Sec. 194/194K): Taxed at slab rate; TDS @ 10% above ${isNewTds ? '₹10,000' : '₹5,000'}/FY.`,
    `Advance Tax (Sec. 208/211): Payable if net tax after TDS ≥ ₹10,000 — cumulative 15% (15 Jun), 45% (15 Sep), 75% (15 Dec), 100% (15 Mar).`,
    `Health & Education Cess: 4% on tax + surcharge. Rebate u/s 87A applies to normal slab income only (not special-rate STCG 111A / LTCG 112A).`,
    `Capital Loss Set-off: STCL offsets STCG & LTCG; LTCL offsets LTCG only. Unused losses carry forward up to 8 Assessment Years.`,
  ];

  return {
    from,
    to,
    age,
    is_senior: isSenior,
    other_slab_income: otherSlabIncome,
    other_deductions: otherDeductions,
    fd,
    capital_gains: {
      equity_stcg_111a: eqStcg,
      equity_ltcg_112a: eqLtcg,
      equity_ltcg_112a_exempt,
      equity_ltcg_112a_taxable,
      debt_mf_stcg_slab: debtStcg,
      other_stcg_slab: otherStcg,
      other_ltcg_12_5: otherLtcg,
      carry_forward_stcl,
      carry_forward_ltcl,
      stcg_rate_bp: EQUITY_STCG_111A_RATE_BP,
      ltcg_rate_bp: EQUITY_LTCG_112A_RATE_BP,
      ltcg_exemption_limit: EQUITY_LTCG_112A_EXEMPTION,
    },
    dividends: {
      gross: combinedDivGross,
      tds: combinedDivTds,
      net: combinedDivGross - combinedDivTds,
      tds_threshold: isNewTds ? 10000_00 : 5000_00,
    },
    salary,
    other_income: otherInc,
    advance_tax_paid,
    self_assessment_paid,
    advance_tax_schedule,
    new_regime,
    old_regime,
    recommended_regime,
    tax_saved,
    law_notes,
  };
}
