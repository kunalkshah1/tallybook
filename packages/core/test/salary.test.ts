import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Books,
  consolidatedTaxReport,
  fillSalaryMonths,
  postSalaryVoucher,
  salaryTaxSummary,
  salaryTotals,
  saveSalaryTaxSettings,
  upsertSalaryEntry,
} from '../src/index.ts';
import { nodeDb } from '../src/node-adapter.ts';

async function setup() {
  const books = new Books(nodeDb());
  await books.init();
  await books.createCompany({ name: 'Salary Tax Co', fy_start: '2026-04-01', gst_enabled: 0, inventory_enabled: 1 });
  const groups = await books.groups();
  const bank = (await books.createLedger({ name: 'ICICI Bank', group_id: groups.find((x) => x.name === 'Bank Accounts')!.id })).id;
  return { books, bank };
}

test('monthly salary breakup totals, fill months and balanced salary JV', async () => {
  const { books, bank } = await setup();
  const tmpl = {
    basic: 80000_00,
    hra: 40000_00,
    special_allowance: 25000_00,
    conveyance_allowance: 1600_00,
    defrayal_allowance: 2000_00,
    meal_card: 2200_00,
    employer_nps: 8000_00, // 10% of basic (exempt CTC)
    pf_employee: 9600_00,
    income_tax_tds: 15000_00,
    profession_tax: 200_00,
    meal_deduction: 2200_00,
    employee_nps_1b: 4000_00,
  };
  const tot = salaryTotals({ ...tmpl, bonus: 0, other_earning: 0, other_deduction: 0 });
  assert.equal(tot.total_earning, 150800_00);
  assert.equal(tot.total_deduction, 31000_00);
  assert.equal(tot.net_pay, 119800_00);

  await upsertSalaryEntry(books.db, { month: '2026-04', ...tmpl });
  const rest = ['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03'];
  assert.equal(await fillSalaryMonths(books.db, rest, tmpl, false), 11);

  const jv = await postSalaryVoucher(books, '2026-04', { bank_ledger_id: bank });
  assert.equal(jv.entries.reduce((s, e) => s + e.amount, 0), 0);
  assert.equal(jv.entries.find((e) => e.ledger === 'ICICI Bank')!.amount, 119800_00);
  assert.equal(jv.entries.find((e) => e.ledger === 'Pluxee Meal Card')!.amount, 2200_00);
  assert.equal(jv.entries.find((e) => e.ledger === 'Salary Income')!.amount, -150800_00);
});

test('salary exemptions (HRA, Pluxee, PT, EPF/80C, NPS 80CCD) flow into Consolidated Tax Report', async () => {
  const { books } = await setup();
  const tmpl = {
    basic: 80000_00,
    hra: 40000_00,
    special_allowance: 25000_00,
    conveyance_allowance: 1600_00,
    defrayal_allowance: 2000_00,
    meal_card: 2200_00,
    employer_nps: 8000_00,
    pf_employee: 9600_00,
    income_tax_tds: 15000_00,
    profession_tax: 200_00,
    meal_deduction: 2200_00,
    employee_nps_1b: 5000_00, // ₹60k/yr -> capped at ₹50k
  };
  const allMonths = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03'];
  await fillSalaryMonths(books.db, allMonths, tmpl, true);
  // Rent = ₹3,60,000/yr; 10% of Basic (₹9,60,000) = ₹96,000 -> Rent - 10% Basic = ₹2,64,000 (< HRA ₹4,80,000 and < 50% Basic ₹4,80,000)
  await saveSalaryTaxSettings(books.db, { annual_rent_paid: 360000_00, is_metro: 1, other_80c: 50000_00, meal_exempt_per_month: 2200_00 });

  const s = await salaryTaxSummary(books.db, '2026-04-01', '2027-03-31');
  assert.equal(s.months_count, 12);
  assert.equal(s.totals.total_earning, 1809600_00);
  assert.equal(s.new_regime.meal_exempt, 26400_00); // explicit override ₹2,200 × 12 allowed in New Regime from FY 2026-27
  assert.equal(s.new_regime.std_deduction, 75000_00);
  assert.equal(s.new_regime.taxable_salary, 1708200_00); // 18,09,600 - 26,400 - 75,000
  assert.equal(s.old_regime.hra_exempt, 264000_00);
  assert.equal(s.old_regime.meal_exempt, 26400_00); // ₹2,200 × 12
  assert.equal(s.old_regime.profession_tax_ded, 2400_00); // ₹200 × 12
  assert.equal(s.old_regime.pf_and_other_80c, 150000_00); // 1,15,200 + 50,000 capped at ₹1.5L
  assert.equal(s.old_regime.nps_80ccd1b, 50000_00); // 60,000 capped at ₹50k
  assert.equal(s.new_regime.employer_nps_80ccd2, 96000_00); // 12 × 8,000 <= 14% of 9,60,000

  const tax = await consolidatedTaxReport(books.db, '2026-04-01', '2027-03-31', { age: 35 });
  assert.equal(tax.new_regime.gross_slab_income, 1708200_00);
  assert.equal(tax.new_regime.total_tds_credit, 180000_00); // 12 × ₹15,000
  assert.equal(tax.old_regime.other_deductions, 200000_00); // ₹1.5L 80C + ₹50k 80CCD(1B)
});

test('Pluxee meal card auto-exempts ₹1,05,600/yr in BOTH regimes from FY 2026-27 (Rule 15(5)(a)) and ₹26,400 Old-only earlier', async () => {
  const { books } = await setup();
  const fy26Months = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03'];
  await fillSalaryMonths(books.db, fy26Months, { basic: 100000_00, meal_card: 14600_00, meal_deduction: 14600_00 }, true);

  const s26 = await salaryTaxSummary(books.db, '2026-04-01', '2027-03-31');
  assert.equal(s26.effective_meal_exempt_per_month, 8800_00);
  assert.equal(s26.new_regime.meal_exempt, 105600_00); // ₹200 × 2 × 22 × 12
  assert.equal(s26.old_regime.meal_exempt, 105600_00);
  assert.equal(s26.new_regime.taxable_salary, 1200000_00 + 175200_00 - 105600_00 - 75000_00);

  // Earlier FY 2025-26 uses Rule 3(7)(iii): ₹2,200/mo, Old Regime only
  const fy25Months = ['2025-04', '2025-05', '2025-06', '2025-07', '2025-08', '2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03'];
  await fillSalaryMonths(books.db, fy25Months, { basic: 100000_00, meal_card: 14600_00, meal_deduction: 14600_00 }, true);
  const s25 = await salaryTaxSummary(books.db, '2025-04-01', '2026-03-31');
  assert.equal(s25.effective_meal_exempt_per_month, 2200_00);
  assert.equal(s25.new_regime.meal_exempt, 0);
  assert.equal(s25.old_regime.meal_exempt, 26400_00);
});

test('negative salary adjustments persist and calculate exact total earning and net pay', async () => {
  const { books, bank } = await setup();
  const saved = await upsertSalaryEntry(books.db, {
    month: '2026-05',
    basic: 245834_00,
    hra: 245834_00,
    special_allowance: -176850_00,
    conveyance_allowance: 49166_00,
    defrayal_allowance: 49166_00,
    meal_card: 14600_00,
    pf_employee: 1800_00,
    income_tax_tds: -500_00, // prior month TDS reversal
    profession_tax: 200_00,
  });
  assert.equal(saved.special_allowance, -176850_00);
  assert.equal(saved.income_tax_tds, -500_00);
  const tot = salaryTotals(saved);
  assert.equal(tot.total_earning, 427750_00);
  assert.equal(tot.total_deduction, 1500_00);
  assert.equal(tot.net_pay, 426250_00);

  const jv = await postSalaryVoucher(books, '2026-05', { bank_ledger_id: bank });
  assert.equal(jv.entries.reduce((s, e) => s + e.amount, 0), 0);
  assert.equal(jv.entries.find((e) => e.ledger === 'TDS Receivable')!.amount, -500_00);
});
