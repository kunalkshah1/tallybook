import { CoreError, one, type Db, type Stmt } from './db.ts';
import type { Books, EntryInput, VoucherRow } from './books.ts';
import {
  EPF_EXEMPT_CONTRIB_LIMIT,
  SEC_80CCD1B_LIMIT,
  epfInterestSummary,
  npsContributions,
  type EpfInterestSummary,
  type NpsContribution,
} from './tax-payments.ts';

export const SALARY_SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS salary_entries (
    id INTEGER PRIMARY KEY,
    month TEXT NOT NULL UNIQUE,
    pay_date TEXT NOT NULL DEFAULT '',
    basic INTEGER NOT NULL DEFAULT 0,
    hra INTEGER NOT NULL DEFAULT 0,
    special_allowance INTEGER NOT NULL DEFAULT 0,
    conveyance_allowance INTEGER NOT NULL DEFAULT 0,
    defrayal_allowance INTEGER NOT NULL DEFAULT 0,
    meal_card INTEGER NOT NULL DEFAULT 0,
    bonus INTEGER NOT NULL DEFAULT 0,
    other_earning INTEGER NOT NULL DEFAULT 0,
    employer_nps INTEGER NOT NULL DEFAULT 0,
    pf_employee INTEGER NOT NULL DEFAULT 0,
    income_tax_tds INTEGER NOT NULL DEFAULT 0,
    profession_tax INTEGER NOT NULL DEFAULT 0,
    meal_deduction INTEGER NOT NULL DEFAULT 0,
    employee_nps_1b INTEGER NOT NULL DEFAULT 0,
    other_deduction INTEGER NOT NULL DEFAULT 0,
    voucher_id INTEGER,
    notes TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS idx_salary_month ON salary_entries(month)',
  `CREATE TABLE IF NOT EXISTS salary_tax_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    annual_rent_paid INTEGER NOT NULL DEFAULT 0,
    is_metro INTEGER NOT NULL DEFAULT 1,
    is_govt_employer INTEGER NOT NULL DEFAULT 0,
    other_80c INTEGER NOT NULL DEFAULT 0,
    meal_exempt_per_month INTEGER NOT NULL DEFAULT 0
  )`,
];

export async function ensureSalary(db: Db): Promise<void> {
  await db.batch(SALARY_SCHEMA.map((sql) => ({ sql })));
}

export interface SalaryEntry {
  id: number;
  month: string; // 'YYYY-MM'
  pay_date: string;
  // Earnings (paise)
  basic: number;
  hra: number;
  special_allowance: number;
  conveyance_allowance: number;
  defrayal_allowance: number;
  meal_card: number;
  bonus: number;
  other_earning: number;
  employer_nps: number; // Employer contribution u/s 80CCD(2) (part of CTC, not cash pay)
  // Deductions (paise)
  pf_employee: number;
  income_tax_tds: number;
  profession_tax: number;
  meal_deduction: number; // Pluxee / Sodexo deduction from cash pay
  employee_nps_1b: number; // Employee NPS u/s 80CCD(1B)
  other_deduction: number;
  voucher_id: number | null;
  notes: string;
}

export type SalaryEntryInput = Partial<Omit<SalaryEntry, 'id' | 'month' | 'voucher_id'>> & { month: string };

export interface SalaryTaxSettings {
  annual_rent_paid: number;
  is_metro: number;
  is_govt_employer: number;
  other_80c: number;
  meal_exempt_per_month: number; // 0 = auto by FY rule (₹8,800/mo from FY 2026-27; ₹2,200/mo earlier)
}

/**
 * Statutory default monthly cap for employer-provided meal cards/vouchers (2 meals × 22 working days):
 * - From FY 2026-27 (Rule 15(5)(a), Income-tax Rules, 2026): ₹200 × 2 × 22 = ₹8,800/mo (₹1,05,600/yr), both New & Old Regime.
 * - Up to FY 2025-26 (Rule 3(7)(iii), Income-tax Rules, 1962): ₹50 × 2 × 22 = ₹2,200/mo (₹26,400/yr), Old Regime only.
 */
export function defaultMealExemptPerMonth(fyStart: string): number {
  return fyStart >= '2026-04-01' ? 8800_00 : 2200_00;
}

export function salaryTotals(e: Pick<SalaryEntry,
  'basic' | 'hra' | 'special_allowance' | 'conveyance_allowance' | 'defrayal_allowance' | 'meal_card' | 'bonus' | 'other_earning' |
  'pf_employee' | 'income_tax_tds' | 'profession_tax' | 'meal_deduction' | 'employee_nps_1b' | 'other_deduction'
>) {
  const total_earning = e.basic + e.hra + e.special_allowance + e.conveyance_allowance + e.defrayal_allowance + e.meal_card + e.bonus + e.other_earning;
  const total_deduction = e.pf_employee + e.income_tax_tds + e.profession_tax + e.meal_deduction + e.employee_nps_1b + e.other_deduction;
  const net_pay = total_earning - total_deduction;
  return { total_earning, total_deduction, net_pay };
}

const cleanInt = (v: unknown) => Math.max(0, Math.round(Number(v) || 0));
const cleanSignedInt = (v: unknown) => Math.round(Number(v) || 0);

export async function getSalaryTaxSettings(db: Db): Promise<SalaryTaxSettings> {
  await ensureSalary(db);
  const row = await one<SalaryTaxSettings>(db, 'SELECT annual_rent_paid, is_metro, is_govt_employer, other_80c, meal_exempt_per_month FROM salary_tax_settings WHERE id = 1');
  return row ?? { annual_rent_paid: 0, is_metro: 1, is_govt_employer: 0, other_80c: 0, meal_exempt_per_month: 0 };
}

export async function saveSalaryTaxSettings(db: Db, input: Partial<SalaryTaxSettings>): Promise<SalaryTaxSettings> {
  const cur = await getSalaryTaxSettings(db);
  const m: SalaryTaxSettings = {
    annual_rent_paid: input.annual_rent_paid !== undefined ? cleanInt(input.annual_rent_paid) : cur.annual_rent_paid,
    is_metro: input.is_metro !== undefined ? (input.is_metro ? 1 : 0) : cur.is_metro,
    is_govt_employer: input.is_govt_employer !== undefined ? (input.is_govt_employer ? 1 : 0) : cur.is_govt_employer,
    other_80c: input.other_80c !== undefined ? cleanInt(input.other_80c) : cur.other_80c,
    meal_exempt_per_month: input.meal_exempt_per_month !== undefined ? cleanInt(input.meal_exempt_per_month) : cur.meal_exempt_per_month,
  };
  await db.batch([{
    sql: `INSERT INTO salary_tax_settings (id, annual_rent_paid, is_metro, is_govt_employer, other_80c, meal_exempt_per_month)
          VALUES (1, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET annual_rent_paid=excluded.annual_rent_paid, is_metro=excluded.is_metro, is_govt_employer=excluded.is_govt_employer, other_80c=excluded.other_80c, meal_exempt_per_month=excluded.meal_exempt_per_month`,
    params: [m.annual_rent_paid, m.is_metro, m.is_govt_employer, m.other_80c, m.meal_exempt_per_month],
  }]);
  return m;
}

export async function salaryEntriesForPeriod(db: Db, from: string, to: string): Promise<SalaryEntry[]> {
  await ensureSalary(db);
  const fm = from.slice(0, 7);
  const tm = to.slice(0, 7);
  return db.select<SalaryEntry>('SELECT * FROM salary_entries WHERE month >= ? AND month <= ? ORDER BY month', [fm, tm]);
}

export async function upsertSalaryEntry(db: Db, input: SalaryEntryInput): Promise<SalaryEntry> {
  await ensureSalary(db);
  const month = String(input.month ?? '').trim();
  if (!/^\d{4}-\d{2}$/.test(month)) throw new CoreError('invalid', 'Month must be YYYY-MM');
  const existing = await one<SalaryEntry>(db, 'SELECT * FROM salary_entries WHERE month = ?', [month]);
  const vals = [
    String(input.pay_date ?? existing?.pay_date ?? `${month}-28`).trim().slice(0, 10),
    cleanSignedInt(input.basic ?? existing?.basic),
    cleanSignedInt(input.hra ?? existing?.hra),
    cleanSignedInt(input.special_allowance ?? existing?.special_allowance),
    cleanSignedInt(input.conveyance_allowance ?? existing?.conveyance_allowance),
    cleanSignedInt(input.defrayal_allowance ?? existing?.defrayal_allowance),
    cleanSignedInt(input.meal_card ?? existing?.meal_card),
    cleanSignedInt(input.bonus ?? existing?.bonus),
    cleanSignedInt(input.other_earning ?? existing?.other_earning),
    cleanSignedInt(input.employer_nps ?? existing?.employer_nps),
    cleanSignedInt(input.pf_employee ?? existing?.pf_employee),
    cleanSignedInt(input.income_tax_tds ?? existing?.income_tax_tds),
    cleanSignedInt(input.profession_tax ?? existing?.profession_tax),
    cleanSignedInt(input.meal_deduction ?? existing?.meal_deduction),
    cleanSignedInt(input.employee_nps_1b ?? existing?.employee_nps_1b),
    cleanSignedInt(input.other_deduction ?? existing?.other_deduction),
    String(input.notes ?? existing?.notes ?? '').trim().slice(0, 300),
  ];
  if (existing) {
    await db.batch([{
      sql: `UPDATE salary_entries SET pay_date=?, basic=?, hra=?, special_allowance=?, conveyance_allowance=?, defrayal_allowance=?, meal_card=?, bonus=?, other_earning=?, employer_nps=?, pf_employee=?, income_tax_tds=?, profession_tax=?, meal_deduction=?, employee_nps_1b=?, other_deduction=?, notes=? WHERE id=?`,
      params: [...vals, existing.id],
    }]);
    return (await one<SalaryEntry>(db, 'SELECT * FROM salary_entries WHERE id = ?', [existing.id]))!;
  }
  const id = ((await one<{ m: number }>(db, 'SELECT COALESCE(MAX(id), 0) AS m FROM salary_entries'))!.m) + 1;
  await db.batch([{
    sql: `INSERT INTO salary_entries (id, month, pay_date, basic, hra, special_allowance, conveyance_allowance, defrayal_allowance, meal_card, bonus, other_earning, employer_nps, pf_employee, income_tax_tds, profession_tax, meal_deduction, employee_nps_1b, other_deduction, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [id, month, ...vals],
  }]);
  return (await one<SalaryEntry>(db, 'SELECT * FROM salary_entries WHERE id = ?', [id]))!;
}

export async function fillSalaryMonths(db: Db, months: string[], template: Omit<SalaryEntryInput, 'month'>, overwrite = false): Promise<number> {
  await ensureSalary(db);
  let count = 0;
  for (const m of months) {
    const exists = await one(db, 'SELECT 1 FROM salary_entries WHERE month = ?', [m]);
    if (exists && !overwrite) continue;
    await upsertSalaryEntry(db, { ...template, month: m, pay_date: `${m}-28` });
    count += 1;
  }
  return count;
}

export async function deleteSalaryEntry(books: Books, month: string): Promise<void> {
  await ensureSalary(books.db);
  const row = await one<{ id: number; voucher_id: number | null }>(books.db, 'SELECT id, voucher_id FROM salary_entries WHERE month = ?', [month]);
  if (!row) return;
  await books.db.batch([{ sql: 'DELETE FROM salary_entries WHERE id = ?', params: [row.id] }]);
  if (row.voucher_id) await books.deleteVoucher(row.voucher_id).catch(() => undefined);
}

/**
 * Posts a balanced personal salary Receipt/Journal voucher so salary flows into TB/P&L/BS:
 *   Dr Bank/Cash = net_pay
 *   Dr Pluxee / Sodexo Meal Card = meal_deduction (loaded to card)
 *   Dr EPF Balance = pf_employee
 *   Dr TDS Receivable (Salary) = income_tax_tds
 *   Dr Professional Tax = profession_tax
 *   Dr NPS Account = employee_nps_1b
 *   Dr Other Deduction = other_deduction
 *   Cr Salary Income = total_earning
 */
export async function postSalaryVoucher(
  books: Books,
  month: string,
  opts: { bank_ledger_id: number; date?: string }
): Promise<VoucherRow> {
  await ensureSalary(books.db);
  const e = await one<SalaryEntry>(books.db, 'SELECT * FROM salary_entries WHERE month = ?', [month]);
  if (!e) throw new CoreError('not_found', `No salary entry found for ${month}`);
  const { total_earning, net_pay } = salaryTotals(e);
  if (total_earning <= 0) throw new CoreError('invalid', 'Total earnings must be positive');
  if (net_pay < 0) throw new CoreError('invalid', 'Total deductions exceed total earnings');

  const existing = await books.ledgers();
  const groups = await books.groups();
  const getOrCreate = async (name: string, groupName: string): Promise<number> => {
    const hit = existing.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (hit) return hit.id;
    const gid = groups.find((g) => g.name === groupName)!.id;
    return (await books.createLedger({ name, group_id: gid })).id;
  };

  const entries: EntryInput[] = [];
  if (net_pay !== 0) entries.push({ ledger_id: opts.bank_ledger_id, amount: net_pay });
  if (e.meal_deduction !== 0) entries.push({ ledger_id: await getOrCreate('Pluxee Meal Card', 'Current Assets'), amount: e.meal_deduction });
  if (e.pf_employee !== 0) entries.push({ ledger_id: await getOrCreate('Provident Fund (EPF)', 'Investments'), amount: e.pf_employee });
  if (e.income_tax_tds !== 0) entries.push({ ledger_id: await getOrCreate('TDS Receivable', 'Loans & Advances (Asset)'), amount: e.income_tax_tds });
  if (e.profession_tax !== 0) entries.push({ ledger_id: await getOrCreate('Profession Tax', 'Indirect Expenses'), amount: e.profession_tax });
  if (e.employee_nps_1b !== 0) entries.push({ ledger_id: await getOrCreate('NPS Tier-I Account', 'Investments'), amount: e.employee_nps_1b });
  if (e.other_deduction !== 0) entries.push({ ledger_id: await getOrCreate('Salary Deductions', 'Indirect Expenses'), amount: e.other_deduction });
  entries.push({ ledger_id: await getOrCreate('Salary Income', 'Indirect Incomes'), amount: -total_earning });

  const vType = (await books.voucherTypes()).find((t) => t.parent === 'Journal')!;
  const stmts: Stmt[] = [];
  if (e.voucher_id) {
    await books.deleteVoucher(e.voucher_id).catch(() => undefined);
  }
  const v = await books.createVoucher({
    type_id: vType.id,
    date: opts.date || e.pay_date || `${month}-28`,
    narration: `Salary for ${month} (Gross ₹${(total_earning / 100).toFixed(2)}, Net ₹${(net_pay / 100).toFixed(2)})`,
    entries,
  });
  stmts.push({ sql: 'UPDATE salary_entries SET voucher_id = ? WHERE id = ?', params: [v.id, e.id] });
  await books.db.batch(stmts);
  return v;
}

// ── Annual Salary & Indian Tax Breakdown ─────────────────────────────────────

export interface SalaryTaxSummary {
  months_count: number;
  entries: SalaryEntry[];
  settings: SalaryTaxSettings;
  totals: {
    basic: number;
    hra: number;
    special_allowance: number;
    conveyance_allowance: number;
    defrayal_allowance: number;
    meal_card: number;
    bonus: number;
    other_earning: number;
    total_earning: number;
    employer_nps: number;
    pf_employee: number;
    income_tax_tds: number;
    profession_tax: number;
    meal_deduction: number;
    employee_nps_1b: number;
    other_deduction: number;
    total_deduction: number;
    net_pay: number;
  };
  // New Regime (u/s 202 / 115BAC)
  new_regime: {
    gross_salary: number;
    meal_exempt: number;         // Rule 15(5)(a), IT Rules 2026: up to ₹8,800/mo (₹1,05,600/yr) from FY 2026-27
    std_deduction: number;
    employer_nps_80ccd2: number; // allowed up to 14% of Basic in New Regime from FY 2024-25!
    taxable_salary: number;
  };
  effective_meal_exempt_per_month: number;
  nps_own: {
    total: number;
    entries: NpsContribution[];
  };
  epf_rule9d: {
    employee_contrib: number;
    threshold: number;
    excess_contrib: number;
    threshold_crossed: boolean;
    interest: EpfInterestSummary;
  };
  // Old Regime
  old_regime: {
    gross_salary: number;
    hra_exempt: number;
    meal_exempt: number;
    std_deduction: number;
    profession_tax_ded: number;
    employer_nps_80ccd2: number; // up to 10% private / 14% govt of Basic
    pf_and_other_80c: number;    // capped at ₹1,50,000
    nps_80ccd1b: number;         // capped at ₹50,000
    taxable_salary: number;
    total_via_deductions: number;
  };
}

export async function salaryTaxSummary(db: Db, from: string, to: string): Promise<SalaryTaxSummary> {
  const [entries, settings, npsOwnEntries, epfInt] = await Promise.all([
    salaryEntriesForPeriod(db, from, to),
    getSalaryTaxSettings(db),
    npsContributions(db, from, to),
    epfInterestSummary(db, from, to),
  ]);
  const t = {
    basic: 0, hra: 0, special_allowance: 0, conveyance_allowance: 0, defrayal_allowance: 0, meal_card: 0, bonus: 0, other_earning: 0, total_earning: 0,
    employer_nps: 0, pf_employee: 0, income_tax_tds: 0, profession_tax: 0, meal_deduction: 0, employee_nps_1b: 0, other_deduction: 0, total_deduction: 0, net_pay: 0,
  };
  for (const e of entries) {
    t.basic += e.basic;
    t.hra += e.hra;
    t.special_allowance += e.special_allowance;
    t.conveyance_allowance += e.conveyance_allowance;
    t.defrayal_allowance += e.defrayal_allowance;
    t.meal_card += e.meal_card;
    t.bonus += e.bonus;
    t.other_earning += e.other_earning;
    t.employer_nps += e.employer_nps;
    t.pf_employee += e.pf_employee;
    t.income_tax_tds += e.income_tax_tds;
    t.profession_tax += e.profession_tax;
    t.meal_deduction += e.meal_deduction;
    t.employee_nps_1b += e.employee_nps_1b;
    t.other_deduction += e.other_deduction;
    const tot = salaryTotals(e);
    t.total_earning += tot.total_earning;
    t.total_deduction += tot.total_deduction;
    t.net_pay += tot.net_pay;
  }

  // Gross taxable salary excludes Employer NPS (which is exempt u/s 80CCD(2) if added to gross, so we don't double-add it)
  // Meal card perk is already included in total_earning once (meal_deduction just moves it to Pluxee card)
  const gross_salary = t.total_earning;
  const hasSalary = gross_salary > 0;

  // Pluxee / Sodexo meal card exemption:
  // - FY 2026-27+ (Rule 15(5)(a), IT Rules 2026): ₹200/meal × 2 × 22 = ₹8,800/mo (₹1,05,600/yr), BOTH New & Old Regime
  // - FY ≤ 2025-26 (Rule 3(7)(iii), IT Rules 1962): ₹50/meal × 2 × 22 = ₹2,200/mo (₹26,400/yr), Old Regime only
  const autoMealRate = defaultMealExemptPerMonth(from);
  const effective_meal_exempt_per_month = settings.meal_exempt_per_month > 0 ? settings.meal_exempt_per_month : autoMealRate;
  const mealValue = Math.max(0, t.meal_card > 0 ? t.meal_card : t.meal_deduction);
  const mealCap = entries.length * effective_meal_exempt_per_month;
  const meal_exempt = Math.min(mealValue, mealCap);

  // New Regime: Meal voucher exemption (from FY 2026-27) + Standard deduction ₹75,000
  // (Employer NPS u/s 80CCD(2) up to 14% of Basic is exempt over & above payslip earnings)
  const newMealExempt = from >= '2026-04-01' ? meal_exempt : 0;
  const newStd = hasSalary ? Math.min(Math.max(0, gross_salary - newMealExempt), 75000_00) : 0;
  const newNpsCap = Math.round((t.basic * 1400) / 10000);
  const newEmployerNps = Math.min(t.employer_nps, newNpsCap);
  const newTaxable = Math.max(0, gross_salary - newMealExempt - newStd);

  // Old Regime exemptions & deductions:
  // HRA u/s 10(13A): min(HRA received, Rent paid - 10% Basic, 50%/40% Basic)
  const rentExcess = Math.max(0, settings.annual_rent_paid - Math.round(t.basic * 0.1));
  const basicPct = Math.round(t.basic * (settings.is_metro ? 0.5 : 0.4));
  const hra_exempt = settings.annual_rent_paid > 0 && t.hra > 0 ? Math.min(t.hra, rentExcess, basicPct) : 0;

  const oldStd = hasSalary ? Math.min(Math.max(0, gross_salary - hra_exempt - meal_exempt), 50000_00) : 0;
  const profession_tax_ded = Math.min(t.profession_tax, 2500_00);
  const oldNpsCap = Math.round((t.basic * (settings.is_govt_employer ? 1400 : 1000)) / 10000);
  const oldEmployerNps = Math.min(t.employer_nps, oldNpsCap);
  const ownNpsTotal = npsOwnEntries.reduce((s, r) => s + r.amount, 0);
  const pf_and_other_80c = Math.min(t.pf_employee + settings.other_80c, 150000_00);
  const nps_80ccd1b = Math.min(t.employee_nps_1b + ownNpsTotal, SEC_80CCD1B_LIMIT);
  const taxable_salary = Math.max(0, gross_salary - hra_exempt - meal_exempt - oldStd - profession_tax_ded);
  const total_via_deductions = pf_and_other_80c + nps_80ccd1b;

  const epfExcess = Math.max(0, t.pf_employee - EPF_EXEMPT_CONTRIB_LIMIT);

  return {
    months_count: entries.length,
    entries,
    settings,
    effective_meal_exempt_per_month,
    nps_own: {
      total: ownNpsTotal,
      entries: npsOwnEntries,
    },
    epf_rule9d: {
      employee_contrib: t.pf_employee,
      threshold: EPF_EXEMPT_CONTRIB_LIMIT,
      excess_contrib: epfExcess,
      threshold_crossed: t.pf_employee > EPF_EXEMPT_CONTRIB_LIMIT,
      interest: epfInt,
    },
    totals: t,
    new_regime: {
      gross_salary,
      meal_exempt: newMealExempt,
      std_deduction: newStd,
      employer_nps_80ccd2: newEmployerNps,
      taxable_salary: newTaxable,
    },
    old_regime: {
      gross_salary,
      hra_exempt,
      meal_exempt,
      std_deduction: oldStd,
      profession_tax_ded,
      employer_nps_80ccd2: oldEmployerNps,
      pf_and_other_80c,
      nps_80ccd1b,
      taxable_salary,
      total_via_deductions,
    },
  };
}
