import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Books,
  addAdvanceTaxPayment,
  addEpfInterestEntry,
  addNpsContribution,
  addOtherIncomeEntry,
  advanceTaxPayments,
  advanceTaxSchedule,
  consolidatedTaxReport,
  deleteAdvanceTaxPayment,
  deleteEpfInterestEntry,
  deleteNpsContribution,
  deleteOtherIncomeEntry,
  fillSalaryMonths,
  inferQuarter,
  npsContributions,
  otherIncomeEntries,
  otherIncomeSummary,
  postAdvanceTaxVoucher,
  postEpfInterestVoucher,
  postNpsContributionVoucher,
  postOtherIncomeVoucher,
  salaryTaxSummary,
} from '../src/index.ts';
import { nodeDb } from '../src/node-adapter.ts';

async function setup(fyStart = '2026-04-01') {
  const books = new Books(nodeDb());
  await books.init();
  await books.createCompany({ name: 'Tax Pay Co', fy_start: fyStart, gst_enabled: 0, inventory_enabled: 0 });
  const groups = await books.groups();
  const g = (n: string) => groups.find((x) => x.name === n)!.id;
  return {
    books,
    bank: (await books.createLedger({ name: 'HDFC Bank', group_id: g('Bank Accounts') })).id,
  };
}

test('inferQuarter maps FY dates to Sec. 211 quarters and Self-Assessment', () => {
  assert.equal(inferQuarter('2026-04-01'), 'Q1');
  assert.equal(inferQuarter('2026-06-15'), 'Q1');
  assert.equal(inferQuarter('2026-06-16'), 'Q2');
  assert.equal(inferQuarter('2026-09-15'), 'Q2');
  assert.equal(inferQuarter('2026-09-16'), 'Q3');
  assert.equal(inferQuarter('2026-12-15'), 'Q3');
  assert.equal(inferQuarter('2026-12-16'), 'Q4');
  assert.equal(inferQuarter('2027-01-20'), 'Q4');
  assert.equal(inferQuarter('2027-03-15'), 'Q4');
  assert.equal(inferQuarter('2027-03-16'), 'Self-Assessment');
  assert.equal(inferQuarter('2027-03-31'), 'Self-Assessment');
});

test('advance tax CRUD, balanced payment voucher posting, and delete cleanup', async () => {
  const { books, bank } = await setup();

  const p1 = await addAdvanceTaxPayment(books.db, {
    pay_date: '2026-06-14',
    amount: 25000_00,
    bsr_code: '0510002',
    challan_no: '12345',
    notes: 'Q1 challan',
  });
  assert.equal(p1.quarter, 'Q1');
  assert.equal(p1.fy_start, '2026-04-01');

  const p2 = await addAdvanceTaxPayment(books.db, {
    pay_date: '2027-03-20',
    amount: 10000_00,
  });
  assert.equal(p2.quarter, 'Self-Assessment');

  // Post balanced Payment voucher: Dr Advance Tax Paid, Cr HDFC Bank
  const v = await postAdvanceTaxVoucher(books, p1.id, bank);
  assert.equal(v.entries.reduce((s, e) => s + e.amount, 0), 0);
  assert.equal(v.entries.find((e) => e.ledger === 'Advance Tax Paid')!.amount, 25000_00);
  assert.equal(v.entries.find((e) => e.ledger === 'HDFC Bank')!.amount, -25000_00);
  assert.equal(v.reference, '12345');

  // Delete removes both record and posted voucher
  await deleteAdvanceTaxPayment(books, p1.id);
  const remaining = await advanceTaxPayments(books.db, '2026-04-01', '2027-03-31');
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, p2.id);
  const voucherAfter = await books.voucher(v.id);
  assert.equal(voucherAfter, null);
});

test('other income CRUD, summary, balanced Receipt voucher posting with TDS, and delete', async () => {
  const { books, bank } = await setup();

  const sav = await addOtherIncomeEntry(books.db, {
    entry_date: '2026-09-30',
    kind: 'Savings Interest',
    source: 'ICICI Savings',
    gross_amount: 15000_00,
  });
  const cfd = await addOtherIncomeEntry(books.db, {
    entry_date: '2026-12-31',
    kind: 'Consolidated FD Interest',
    source: 'All Bank FDs (AIS)',
    gross_amount: 45000_00,
    tds_amount: 4500_00,
  });
  const oth = await addOtherIncomeEntry(books.db, {
    entry_date: '2027-01-15',
    kind: 'Other Interest',
    source: 'IT Refund Interest',
    gross_amount: 5000_00,
  });
  const div = await addOtherIncomeEntry(books.db, {
    entry_date: '2027-02-10',
    kind: 'Consolidated Dividend',
    source: 'AIS Dividend Total',
    gross_amount: 20000_00,
    tds_amount: 2000_00,
  });

  // Validation rejects TDS >= gross
  await assert.rejects(() =>
    addOtherIncomeEntry(books.db, { entry_date: '2027-02-10', kind: 'Other Interest', gross_amount: 1000_00, tds_amount: 1000_00 })
  );

  const sum = await otherIncomeSummary(books.db, '2026-04-01', '2027-03-31');
  assert.equal(sum.savings_interest, 15000_00);
  assert.equal(sum.consolidated_fd_interest, 45000_00);
  assert.equal(sum.other_interest, 5000_00);
  assert.equal(sum.total_interest, 65000_00);
  assert.equal(sum.consolidated_dividend, 20000_00);
  assert.equal(sum.interest_tds, 4500_00);
  assert.equal(sum.dividend_tds, 2000_00);

  // Post Receipt voucher for FD interest with TDS
  const vFd = await postOtherIncomeVoucher(books, cfd.id, bank);
  assert.equal(vFd.entries.reduce((s, e) => s + e.amount, 0), 0);
  assert.equal(vFd.entries.find((e) => e.ledger === 'HDFC Bank')!.amount, 40500_00);
  assert.equal(vFd.entries.find((e) => e.ledger === 'TDS Receivable')!.amount, 4500_00);
  assert.equal(vFd.entries.find((e) => e.ledger === 'Interest Income - Consolidated FD Interest')!.amount, -45000_00);

  // Post Receipt voucher for Consolidated Dividend
  const vDiv = await postOtherIncomeVoucher(books, div.id, bank);
  assert.equal(vDiv.entries.reduce((s, e) => s + e.amount, 0), 0);
  assert.equal(vDiv.entries.find((e) => e.ledger === 'Dividend Income')!.amount, -20000_00);

  await deleteOtherIncomeEntry(books, sav.id);
  await deleteOtherIncomeEntry(books, oth.id);
  const left = await otherIncomeEntries(books.db, '2026-04-01', '2027-03-31');
  assert.equal(left.length, 2);
});

test('advanceTaxSchedule computes cumulative 15/45/75/100% and ignores Self-Assessment', () => {
  const rows = advanceTaxSchedule('2026-04-01', 100000_00, [
    { id: 1, pay_date: '2026-06-15', fy_start: '2026-04-01', quarter: 'Q1', amount: 10000_00, bsr_code: '', challan_no: '', voucher_id: null, notes: '' },
    { id: 2, pay_date: '2026-09-15', fy_start: '2026-04-01', quarter: 'Q2', amount: 40000_00, bsr_code: '', challan_no: '', voucher_id: null, notes: '' },
    { id: 3, pay_date: '2027-03-25', fy_start: '2026-04-01', quarter: 'Self-Assessment', amount: 50000_00, bsr_code: '', challan_no: '', voucher_id: null, notes: '' },
  ]);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.cum_pct), [15, 45, 75, 100]);
  assert.deepEqual(rows.map((r) => r.due_date), ['2026-06-15', '2026-09-15', '2026-12-15', '2027-03-15']);
  assert.equal(rows[0].required_cum, 15000_00);
  assert.equal(rows[0].paid_cum, 10000_00);
  assert.equal(rows[0].shortfall, 5000_00);
  assert.equal(rows[1].required_cum, 45000_00);
  assert.equal(rows[1].paid_cum, 50000_00);
  assert.equal(rows[1].shortfall, 0);
  assert.equal(rows[2].required_cum, 75000_00);
  assert.equal(rows[2].paid_cum, 50000_00);
  assert.equal(rows[2].shortfall, 25000_00);
  assert.equal(rows[3].required_cum, 100000_00);
  assert.equal(rows[3].paid_cum, 50000_00);
  assert.equal(rows[3].shortfall, 50000_00);
});

test('consolidatedTaxReport integrates 80TTA vs 80TTB, consolidated dividend, and advance/SA tax credits', async () => {
  const { books } = await setup('2026-04-01');
  await addOtherIncomeEntry(books.db, {
    entry_date: '2026-09-30',
    kind: 'Savings Interest',
    gross_amount: 15000_00,
  });
  await addOtherIncomeEntry(books.db, {
    entry_date: '2026-12-31',
    kind: 'Consolidated FD Interest',
    gross_amount: 60000_00,
    tds_amount: 6000_00,
  });
  await addOtherIncomeEntry(books.db, {
    entry_date: '2027-01-31',
    kind: 'Other Interest',
    gross_amount: 20000_00,
  });
  await addOtherIncomeEntry(books.db, {
    entry_date: '2027-02-15',
    kind: 'Consolidated Dividend',
    gross_amount: 25000_00,
    tds_amount: 2500_00,
  });
  await addAdvanceTaxPayment(books.db, { pay_date: '2026-06-15', amount: 30000_00 });
  await addAdvanceTaxPayment(books.db, { pay_date: '2027-03-20', amount: 15000_00 });

  // Non-senior (age 35): Old Regime gets 80TTA up to ₹10,000 on Savings Interest ONLY
  const nonSr = await consolidatedTaxReport(books.db, '2026-04-01', '2027-03-31', {
    age: 35,
    otherSlabIncome: 1500000_00,
  });
  assert.equal(nonSr.old_regime.deduction_80ttb, 10000_00);
  assert.equal(nonSr.new_regime.deduction_80ttb, 0);
  assert.equal(nonSr.dividends.gross, 25000_00);
  assert.equal(nonSr.dividends.tds, 2500_00);
  assert.equal(nonSr.advance_tax_paid, 30000_00);
  assert.equal(nonSr.self_assessment_paid, 15000_00);
  // Total credits = interest TDS (6k) + div TDS (2.5k) + advance (30k) + SA (15k) = 53,500
  assert.equal(nonSr.new_regime.total_tds_credit, 53500_00);
  assert.equal(nonSr.old_regime.total_tds_credit, 53500_00);

  // Sec. 211 schedule base uses total tax net of TDS ONLY (excluding Advance Tax & Self-Assessment)
  const rec = nonSr.recommended_regime === 'new' ? nonSr.new_regime : nonSr.old_regime;
  const expectedBase = Math.max(0, rec.total_tax_liability - 8500_00);
  assert.equal(nonSr.advance_tax_schedule[3].required_cum, expectedBase);
  assert.equal(nonSr.advance_tax_schedule[3].paid_cum, 30000_00); // SA excluded

  // Senior (age 65): Old Regime gets 80TTB up to ₹50,000 on Savings + Consolidated FD Interest (15k + 60k = 75k -> capped 50k)
  const sr = await consolidatedTaxReport(books.db, '2026-04-01', '2027-03-31', {
    age: 65,
    otherSlabIncome: 1500000_00,
  });
  assert.equal(sr.old_regime.deduction_80ttb, 50000_00);
  assert.equal(sr.new_regime.deduction_80ttb, 0);
});

test('own NPS 80CCD(1B) and taxable EPF interest (Rule 9D) flow into Salary & Consolidated Tax Report', async () => {
  const { books, bank } = await setup('2026-04-01');
  const months = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03'];
  // 12 × ₹25,000 = ₹3,00,000 employee EPF (> ₹2,50,000 Rule 9D threshold -> ₹50,000 excess)
  await fillSalaryMonths(books.db, months, { basic: 100000_00, pf_employee: 25000_00, employee_nps_1b: 2000_00 }, true);

  // Own voluntary NPS ₹50,000 (with payroll ₹24,000 -> combined ₹74,000 capped at ₹50,000 Old Regime; kept for records in New)
  const nps = await addNpsContribution(books.db, {
    contrib_date: '2027-02-20',
    amount: 50000_00,
    pran: '110012345678',
    ref_no: 'NPS-ACK-1',
  });
  const npsJv = await postNpsContributionVoucher(books, nps.id, bank);
  assert.equal(npsJv.entries.reduce((s, e) => s + e.amount, 0), 0);
  assert.equal(npsJv.entries.find((e) => e.ledger === 'NPS Tier-I Account')!.amount, 50000_00);
  assert.equal(npsJv.entries.find((e) => e.ledger === 'HDFC Bank')!.amount, -50000_00);

  // Reject TDS exceeding taxable EPF interest
  await assert.rejects(() =>
    addEpfInterestEntry(books.db, { entry_date: '2027-03-31', taxable_interest: 4000_00, tds_amount: 5000_00 })
  );

  // Taxable EPF Interest ₹12,000 + Exempt ₹20,000 + TDS ₹1,200
  const epf = await addEpfInterestEntry(books.db, {
    entry_date: '2027-03-31',
    taxable_interest: 12000_00,
    exempt_interest: 20000_00,
    tds_amount: 1200_00,
    notes: 'EPFO FY26-27',
  });
  const epfJv = await postEpfInterestVoucher(books, epf.id);
  assert.equal(epfJv.entries.reduce((s, e) => s + e.amount, 0), 0);
  assert.equal(epfJv.entries.find((e) => e.ledger === 'Provident Fund (EPF)')!.amount, 30800_00);
  assert.equal(epfJv.entries.find((e) => e.ledger === 'TDS Receivable')!.amount, 1200_00);
  assert.equal(epfJv.entries.find((e) => e.ledger === 'Interest Income - EPF (Taxable)')!.amount, -12000_00);
  assert.equal(epfJv.entries.find((e) => e.ledger === 'Interest Income - EPF (Exempt)')!.amount, -20000_00);

  const sal = await salaryTaxSummary(books.db, '2026-04-01', '2027-03-31');
  assert.equal(sal.nps_own.total, 50000_00);
  assert.equal(sal.old_regime.nps_80ccd1b, 50000_00);
  assert.equal(sal.epf_rule9d.threshold_crossed, true);
  assert.equal(sal.epf_rule9d.excess_contrib, 50000_00);
  assert.equal(sal.epf_rule9d.interest.taxable_interest, 12000_00);
  assert.equal(sal.epf_rule9d.interest.tds_amount, 1200_00);

  const tax = await consolidatedTaxReport(books.db, '2026-04-01', '2027-03-31', { age: 35 });
  // Taxable EPF interest (₹12,000) flows into BOTH regimes; exempt (₹20,000) does NOT
  assert.equal(tax.new_regime.gross_slab_income, 1200000_00 - 75000_00 + 12000_00);
  assert.equal(tax.old_regime.gross_slab_income, 1200000_00 - 50000_00 + 12000_00);
  // Not eligible for 80TTA
  assert.equal(tax.old_regime.deduction_80ttb, 0);
  // TDS credit includes EPF TDS ₹1,200
  assert.equal(tax.new_regime.total_tds_credit, 1200_00);
  // Old Regime VIA = 80C (₹1,50,000 capped from ₹3L PF) + 80CCD(1B) (₹50,000 capped from ₹74k) = ₹2,00,000
  assert.equal(tax.old_regime.other_deductions, 200000_00);
  assert.equal(tax.new_regime.other_deductions, 0);

  await deleteNpsContribution(books, nps.id);
  await deleteEpfInterestEntry(books, epf.id);
  assert.equal((await npsContributions(books.db, '2026-04-01', '2027-03-31')).length, 0);
});
