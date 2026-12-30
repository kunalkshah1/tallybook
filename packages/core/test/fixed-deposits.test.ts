import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Books,
  bankwiseFdReport,
  calcFdAccruedForPeriod,
  calcFdMaturity,
  consolidatedTaxReport,
  createFixedDeposit,
  createInvestmentSale,
  createItemInvoice,
  createStockItem,
  createUnit,
  fdTdsRule,
  postFdInterestAccrual,
  recordDividend,
} from '../src/index.ts';
import { nodeDb } from '../src/node-adapter.ts';

async function setup(fyStart = '2026-04-01') {
  const books = new Books(nodeDb());
  await books.init();
  await books.createCompany({ name: 'FD Tax Co', fy_start: fyStart, gst_enabled: 0, inventory_enabled: 1 });
  const groups = await books.groups();
  const g = (n: string) => groups.find((x) => x.name === n)!.id;
  const ty = (await books.voucherTypes()).reduce((m, t) => m.set(t.name, t.id), new Map<string, number>());
  return {
    books,
    ty,
    bank: (await books.createLedger({ name: 'HDFC Bank', group_id: g('Bank Accounts') })).id,
    eqInv: (await books.createLedger({ name: 'Equity Shares', group_id: g('Investments') })).id,
    mfInv: (await books.createLedger({ name: 'Debt MF', group_id: g('Investments') })).id,
    broker: (await books.createLedger({ name: 'Zerodha', group_id: g('Sundry Debtors') })).id,
  };
}

test('FD maturity and FY accrual calculations (cumulative vs simple)', () => {
  // ₹10,00,000 @ 7% quarterly cumulative for 1 year (365 days)
  const cum = calcFdMaturity(1000000_00, 700, '2026-04-01', '2027-04-01', 'Quarterly', 'Cumulative');
  assert.equal(cum.days, 365);
  // (1 + 0.07/4)^4 = 1.07185903 -> ₹10,71,859.03
  assert.ok(Math.abs(cum.maturity_value - 1071859_03) <= 100);

  // Simple / non-cumulative: exact ₹70,000
  const simp = calcFdMaturity(1000000_00, 700, '2026-04-01', '2027-04-01', 'Quarterly', 'Quarterly');
  assert.equal(simp.total_interest, 70000_00);

  // Premature closure stops accrual at close date
  const acc = calcFdAccruedForPeriod(
    {
      id: 1, bank_name: 'SBI', fd_number: '1', issuer_kind: 'Bank', principal: 1000000_00, rate_bp: 700,
      compounding: 'Simple', payout: 'Yearly', start_date: '2026-04-01', maturity_date: '2028-04-01',
      maturity_value: 1140000_00, ledger_id: null, status: 'Closed', premature_close_date: '2026-10-01',
      tds_deducted: 0, pan_furnished: 1, nominee: '', auto_renew: 0, notes: '',
    },
    '2026-04-01',
    '2027-03-31'
  );
  assert.equal(acc.days_in_period, 183);
  assert.ok(acc.fy_accrued_interest > 35000_00 && acc.fy_accrued_interest < 35200_00);
});

test('Indian FD TDS rules cover FY 2024-25, FY 2025-26, FY 2026-27, senior, NBFC and no-PAN', () => {
  assert.equal(fdTdsRule('2024-04-01', 'Bank', false, true).threshold, 40000_00);
  assert.equal(fdTdsRule('2024-04-01', 'Bank', true, true).threshold, 50000_00);
  assert.equal(fdTdsRule('2025-04-01', 'Bank', false, true).threshold, 50000_00);
  assert.equal(fdTdsRule('2025-04-01', 'Bank', true, true).threshold, 100000_00);
  assert.equal(fdTdsRule('2026-04-01', 'Post Office', true, true).threshold, 100000_00);
  assert.equal(fdTdsRule('2026-04-01', 'Corporate/NBFC', false, true).threshold, 10000_00);
  assert.equal(fdTdsRule('2026-04-01', 'Bank', false, false).rate_bp, 2000);
  assert.match(fdTdsRule('2026-04-01', 'Bank', false, true).section, /2025/);
});

test('bank-wise FD aggregation, Sec 194A TDS trigger and GL accrual journal', async () => {
  const { books } = await setup('2026-04-01');
  // Two HDFC FDs whose combined FY interest crosses ₹50,000 non-senior limit, stays under ₹1,00,000 senior limit
  const fd1 = await createFixedDeposit(books.db, {
    bank_name: 'HDFC Bank', fd_number: 'FD-1', issuer_kind: 'Bank', principal: 500000_00, rate_bp: 700,
    compounding: 'Simple', payout: 'Yearly', start_date: '2026-04-01', maturity_date: '2027-04-01',
  });
  await createFixedDeposit(books.db, {
    bank_name: 'HDFC Bank', fd_number: 'FD-2', issuer_kind: 'Bank', principal: 500000_00, rate_bp: 700,
    compounding: 'Simple', payout: 'Yearly', start_date: '2026-04-01', maturity_date: '2027-04-01',
  });

  const nonSr = await bankwiseFdReport(books.db, '2026-04-01', '2027-03-31', { isSenior: false });
  assert.equal(nonSr.banks.length, 1);
  assert.equal(nonSr.banks[0].tds_triggered, true);
  assert.ok(nonSr.banks[0].estimated_tds > 6900_00); // 10% on ~₹69,808 (364 days)

  const sr = await bankwiseFdReport(books.db, '2026-04-01', '2027-03-31', { isSenior: true });
  assert.equal(sr.banks[0].tds_triggered, false);
  assert.equal(sr.banks[0].estimated_tds, 0);

  // Post interest accrual Journal with TDS
  const jv = await postFdInterestAccrual(books, fd1.id, '2027-03-31', { gross_interest: 35000_00, tds_amount: 3500_00 });
  assert.equal(jv.entries.reduce((s, e) => s + e.amount, 0), 0);
  assert.equal(jv.entries.find((e) => e.ledger === 'TDS Receivable')!.amount, 3500_00);
  assert.equal(jv.entries.find((e) => e.ledger === 'Interest Income - Fixed Deposits')!.amount, -35000_00);
});

test('consolidated tax report combines FD, Equity 111A/112A, Debt MF 50AA, Dividends, 80TTB and 4% cess', async () => {
  const { books, ty, bank, eqInv, mfInv, broker } = await setup('2026-04-01');
  const sh = await createUnit(books.db, { symbol: 'SH', formal_name: 'Shares', decimals: 0 });
  const unt = await createUnit(books.db, { symbol: 'UNT', formal_name: 'Units', decimals: 3 });

  // Bank FD: ₹10L @ 7% simple (≈ ₹69,808 FY interest, Bank) + Corporate FD ₹2L @ 8% simple (≈ ₹15,956, NBFC - not eligible for 80TTB!)
  await createFixedDeposit(books.db, {
    bank_name: 'SBI', issuer_kind: 'Bank', principal: 1000000_00, rate_bp: 700,
    compounding: 'Simple', payout: 'Yearly', start_date: '2026-04-01', maturity_date: '2027-04-01', tds_deducted: 0,
  });
  await createFixedDeposit(books.db, {
    bank_name: 'Bajaj Finance', issuer_kind: 'Corporate/NBFC', principal: 200000_00, rate_bp: 800,
    compounding: 'Simple', payout: 'Yearly', start_date: '2026-04-01', maturity_date: '2027-04-01', tds_deducted: 1600_00,
  });

  // Equity share: Opening LTCG lot acquired 2024-04-01 (cost ₹1,00,000), sell for ₹3,25,000 -> LTCG ₹2,25,000 -> ₹1,25,000 exempt, ₹1,00,000 taxable @ 12.5% = ₹12,500
  const tcs = await createStockItem(books.db, {
    name: 'TCS', unit_id: sh.id, asset_type: 'Equity Share', costing_method: 'FIFO', inv_ledger_id: eqInv,
    opening_qty: 100_000, opening_value: 100000_00, opening_buy_date: '2024-04-01',
  });
  await createInvestmentSale(books, {
    type_id: ty.get('Sales')!, date: '2026-06-01', party_id: broker,
    lines: [{ item_id: tcs.id, qty: 100_000, rate: 3250_00 }],
  });

  // Equity share STCG: buy ₹50,000, sell ₹1,00,000 -> STCG ₹50,000 @ 20% = ₹10,000
  const infy = await createStockItem(books.db, {
    name: 'INFY', unit_id: sh.id, asset_type: 'Equity Share', costing_method: 'FIFO', inv_ledger_id: eqInv,
  });
  await createItemInvoice(books, {
    kind: 'Purchase', type_id: ty.get('Purchase')!, date: '2026-04-10', party_id: broker,
    lines: [{ item_id: infy.id, ledger_id: eqInv, qty: 50_000, rate: 1000_00 }],
  });
  await createInvestmentSale(books, {
    type_id: ty.get('Sales')!, date: '2026-08-01', party_id: broker,
    lines: [{ item_id: infy.id, qty: 50_000, rate: 2000_00 }],
  });

  // Debt MF (post-2023 Sec. 50AA -> always STCG taxed at slab rate): gain ₹20,000
  const debt = await createStockItem(books.db, {
    name: 'HDFC Liquid', unit_id: unt.id, asset_type: 'Debt Mutual Fund', costing_method: 'FIFO', inv_ledger_id: mfInv,
  });
  await createItemInvoice(books, {
    kind: 'Purchase', type_id: ty.get('Purchase')!, date: '2026-04-05', party_id: broker,
    lines: [{ item_id: debt.id, ledger_id: mfInv, qty: 100_000, rate: 0, amount: 100000_00 }],
  });
  await createInvestmentSale(books, {
    type_id: ty.get('Sales')!, date: '2026-09-01', party_id: broker,
    lines: [{ item_id: debt.id, qty: 100_000, rate: 0, amount: 120000_00 }],
  });

  // Dividend: ₹15,000 gross, ₹1,500 TDS
  await recordDividend(books, { item_id: tcs.id, bank_ledger_id: bank, date: '2026-07-15', gross_amount: 15000_00, tds_amount: 1500_00 });

  const rep = await consolidatedTaxReport(books.db, '2026-04-01', '2027-03-31', { age: 65, otherSlabIncome: 800000_00, otherDeductions: 150000_00 });

  assert.equal(rep.is_senior, true);
  assert.equal(rep.capital_gains.equity_ltcg_112a, 225000_00);
  assert.equal(rep.capital_gains.equity_ltcg_112a_exempt, 125000_00);
  assert.equal(rep.capital_gains.equity_ltcg_112a_taxable, 100000_00);
  assert.equal(rep.capital_gains.equity_stcg_111a, 50000_00);
  assert.equal(rep.capital_gains.debt_mf_stcg_slab, 20000_00);
  assert.equal(rep.dividends.gross, 15000_00);
  assert.equal(rep.dividends.tds, 1500_00);

  // Special-rate taxes: 111A = ₹10,000, 112A = ₹12,500
  assert.equal(rep.new_regime.tax_stcg_111a, 10000_00);
  assert.equal(rep.new_regime.tax_ltcg_112a, 12500_00);
  // Senior citizen 80TTB applies in Old Regime ONLY (capped at ₹50,000)
  assert.equal(rep.new_regime.deduction_80ttb, 0);
  assert.equal(rep.old_regime.deduction_80ttb, 50000_00);
  // TDS credit = ₹1,600 (Bajaj FD) + ₹1,500 (Dividend) = ₹3,100
  assert.equal(rep.new_regime.total_tds_credit, 3100_00);
  // 4% cess is applied on total tax before surcharge
  assert.equal(rep.new_regime.cess_4pct, Math.round((rep.new_regime.total_tax_before_surcharge * 400) / 10000));
});
