import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Books,
  balanceSheet,
  capitalGainsRegister,
  classifyCapitalGainTerm,
  clearCapitalGainMatches,
  computeFifoLots,
  createGodown,
  createInvestmentSale,
  createItemInvoice,
  createStockCategory,
  createStockGroup,
  createStockItem,
  createUnit,
  deleteGodown,
  deleteStockCategory,
  deleteStockGroup,
  deleteUnit,
  groupSummary,
  loadCapitalGainMeta,
  openHoldingsReport,
  profitAndLoss,
  stockItemVouchers,
  stockSummary,
  units,
  updateStockCategory,
  updateStockGroup,
  updateUnit,
} from '../src/index.ts';
import { nodeDb } from '../src/node-adapter.ts';

async function setup(gstEnabled = 0, fyStart = '2024-04-01') {
  const books = new Books(nodeDb());
  await books.init();
  await books.createCompany({ name: 'Invest Co', fy_start: fyStart, state: '', gst_enabled: gstEnabled, inventory_enabled: 1 });
  const groups = await books.groups();
  const g = (n: string) => groups.find((x) => x.name === n)!.id;
  const ty = (await books.voucherTypes()).reduce((m, t) => m.set(t.name, t.id), new Map<string, number>());
  const mk = async (name: string, group: string, extra: object = {}) => (await books.createLedger({ name, group_id: g(group), ...extra })).id;
  return {
    books,
    ty,
    sales: await mk('Sales', 'Sales Accounts'),
    purch: await mk('Purchases', 'Purchase Accounts'),
    eqInv: await mk('Equity Shares Investment', 'Investments'),
    mfInv: await mk('Mutual Funds Investment', 'Investments'),
    broker: await mk('Zerodha Broker', 'Sundry Debtors'),
    charges: await mk('Brokerage & STT', 'Indirect Expenses'),
    cust: await mk('Local Buyer', 'Sundry Debtors'),
    supp: await mk('Local Vendor', 'Sundry Creditors'),
  };
}

test('UOM, stock group, stock category and godown update/delete guards', async () => {
  const { books } = await setup();
  const u = await createUnit(books.db, { symbol: 'SH', formal_name: 'Shares', decimals: 0, uqc: 'NOS' });
  assert.equal((await units(books.db)).find((x) => x.id === u.id)!.uqc, 'NOS');
  const u2 = await updateUnit(books.db, u.id, { symbol: 'SHR', formal_name: 'Equity Shares', decimals: 0, uqc: 'PCS' });
  assert.equal(u2.symbol, 'SHR');
  assert.equal(u2.uqc, 'PCS');
  await assert.rejects(() => deleteUnit(books.db, 1), /Default unit/);

  const sg = await createStockGroup(books.db, { name: 'Bluechip' });
  const sg2 = await updateStockGroup(books.db, sg.id, { name: 'Large Cap', alias: 'LC' });
  assert.equal(sg2.name, 'Large Cap');

  const cat = await createStockCategory(books.db, { name: 'Equity' });
  const cat2 = await updateStockCategory(books.db, cat.id, { name: 'Listed Equity' });
  assert.equal(cat2.name, 'Listed Equity');

  const item = await createStockItem(books.db, { name: 'INFY', unit_id: u.id, group_id: sg.id, category_id: cat.id, asset_type: 'Equity Share' });
  await assert.rejects(() => deleteUnit(books.db, u.id), /used by stock items/);
  await assert.rejects(() => deleteStockGroup(books.db, sg.id), /stock items/);
  await assert.rejects(() => deleteStockCategory(books.db, cat.id), /stock items/);

  const gd = await createGodown(books.db, { name: 'Demat-1' });
  await assert.rejects(() => deleteGodown(books.db, 1), /Default godown/);
  await deleteGodown(books.db, gd.id);
  assert.ok(item.id > 0);
});

test('purchase and sale work with zero or disabled GST and without place of supply', async () => {
  const { books, ty, sales, purch, cust, supp } = await setup(0);
  const item = await createStockItem(books.db, { name: 'Notebook', rate_bp: 1800 });
  const p = await createItemInvoice(books, {
    kind: 'Purchase',
    type_id: ty.get('Purchase')!,
    date: '2024-04-05',
    party_id: supp,
    lines: [{ item_id: item.id, ledger_id: purch, qty: 10_000, rate: 50_00 }],
  });
  assert.equal(p.entries.find((e) => e.ledger === 'Local Vendor')!.amount, -500_00);
  assert.equal(p.entries.some((e) => /GST/i.test(e.ledger)), false);

  const s = await createItemInvoice(books, {
    kind: 'Sales',
    type_id: ty.get('Sales')!,
    date: '2024-04-06',
    party_id: cust,
    lines: [{ item_id: item.id, ledger_id: sales, qty: 4_000, rate: 80_00 }],
  });
  assert.equal(s.entries.find((e) => e.ledger === 'Local Buyer')!.amount, 320_00);
  assert.equal(s.entries.some((e) => /GST/i.test(e.ledger)), false);

  // Also test GST enabled with Exempt / 0% item and blank state
  const g1 = await setup(1);
  const exempt = await createStockItem(g1.books.db, { name: 'MF Units', rate_bp: 1800, taxability: 'Exempt' });
  const p2 = await createItemInvoice(g1.books, {
    kind: 'Purchase',
    type_id: g1.ty.get('Purchase')!,
    date: '2024-04-10',
    party_id: g1.supp,
    lines: [{ item_id: exempt.id, ledger_id: g1.mfInv, qty: 123_456, rate: 0, amount: 10000_00 }],
  });
  assert.equal(p2.entries.find((e) => e.ledger === 'Local Vendor')!.amount, -10000_00);
  assert.equal(p2.stock[0].amount, 10000_00);
  assert.equal(p2.entries.some((e) => /GST/i.test(e.ledger)), false);
});

test('classifyCapitalGainTerm follows Indian equity and debt MF rules', () => {
  assert.equal(classifyCapitalGainTerm('Equity Share', '2024-01-01', '2024-12-31').term, 'STCG'); // 365 days (leap year 2024!) -> STCG
  assert.equal(classifyCapitalGainTerm('Equity Share', '2024-01-01', '2025-01-01').term, 'LTCG'); // 366 days -> LTCG
  assert.equal(classifyCapitalGainTerm('Equity Mutual Fund', '2024-04-01', '2025-04-02').term, 'LTCG');
  // Debt MF acquired on/after 1 Apr 2023 is always STCG (Sec. 50AA)
  assert.equal(classifyCapitalGainTerm('Debt Mutual Fund', '2023-04-01', '2027-04-10').term, 'STCG');
  // Debt MF acquired before 1 Apr 2023 is LTCG after > 1095 days
  assert.equal(classifyCapitalGainTerm('Debt Mutual Fund', '2022-03-01', '2025-03-10').term, 'LTCG');
  // Custom override
  assert.equal(classifyCapitalGainTerm('Other Capital Asset', '2024-04-01', '2024-08-01', 90).term, 'LTCG');
});

test('FIFO multi-lot equity sale splits STCG & LTCG, posts balanced entries, avoids BS double counting', async () => {
  const { books, ty, eqInv, broker, charges, supp } = await setup(0, '2024-04-01');
  const sh = await createUnit(books.db, { symbol: 'SH', formal_name: 'Shares', decimals: 0 });
  const tcs = await createStockItem(books.db, {
    name: 'TCS Ltd',
    unit_id: sh.id,
    asset_type: 'Equity Share',
    isin: 'INE467B01029',
    costing_method: 'FIFO',
    inv_ledger_id: eqInv,
    // Lot 1 carried from prior FY: 10 shares @ ₹3,000 = ₹30,000 acquired on 2023-04-10 (will be LTCG)
    opening_qty: 10_000,
    opening_value: 30000_00,
    opening_buy_date: '2023-04-10',
  });
  // Corresponding opening balance on Equity Shares Investment ledger (balanced against Capital)
  await books.updateLedger(eqInv, { opening: 30000_00 });

  // Lot 2: Buy 10 shares @ ₹3,800 = ₹38,000 on 2024-04-15 (will be STCG)
  await createItemInvoice(books, {
    kind: 'Purchase',
    type_id: ty.get('Purchase')!,
    date: '2024-04-15',
    party_id: supp,
    lines: [{ item_id: tcs.id, ledger_id: eqInv, qty: 10_000, rate: 3800_00 }],
  });

  // Before sale: TCS must NOT be counted in Trading Closing Stock
  const tradingOnly = await stockSummary(books.db, '2024-04-01', '2025-03-31', { excludeInvestments: true });
  assert.equal(tradingOnly.opening_value, 0);
  assert.equal(tradingOnly.closing_value, 0);
  const allStock = await stockSummary(books.db, '2024-04-01', '2025-03-31');
  assert.equal(allStock.closing_value, 68000_00);

  // Overselling is rejected
  await assert.rejects(
    () =>
      createInvestmentSale(books, {
        type_id: ty.get('Sales')!,
        date: '2024-05-01',
        party_id: broker,
        lines: [{ item_id: tcs.id, qty: 25_000, rate: 4000_00 }],
      }),
    /Insufficient FIFO lots/
  );

  // Sell 15 shares @ ₹4,000 = ₹60,000 on 2024-05-01, Brokerage ₹100
  // Lot 1 consumed: 10 sh @ 3,000 = 30,000 cost vs 40,000 proceeds -> LTCG +₹10,000 (387 days)
  // Lot 2 consumed:  5 sh @ 3,800 = 19,000 cost vs 20,000 proceeds -> STCG  +₹1,000 (16 days)
  const { voucher, plan } = await createInvestmentSale(books, {
    type_id: ty.get('Sales')!,
    date: '2024-05-01',
    party_id: broker,
    lines: [{ item_id: tcs.id, qty: 15_000, rate: 4000_00 }],
    charges: 100_00,
    charges_ledger_id: charges,
  });

  assert.equal(plan.cost_basis_total, 49000_00);
  assert.equal(plan.ltcg_total, 10000_00);
  assert.equal(plan.stcg_total, 1000_00);
  assert.equal(plan.net_proceeds, 59900_00);
  assert.equal(voucher.entries.reduce((s, e) => s + e.amount, 0), 0);
  assert.equal(voucher.entries.find((e) => e.ledger === 'Zerodha Broker')!.amount, 59900_00);
  assert.equal(voucher.entries.find((e) => e.ledger === 'Brokerage & STT')!.amount, 100_00);
  assert.equal(voucher.entries.find((e) => e.ledger === 'Equity Shares Investment')!.amount, -49000_00);
  assert.equal(voucher.entries.find((e) => e.ledger === 'Long Term Capital Gain')!.amount, -10000_00);
  assert.equal(voucher.entries.find((e) => e.ledger === 'Short Term Capital Gain')!.amount, -1000_00);

  // Remaining FIFO lot: 5 shares from Lot 2 @ ₹3,800 = ₹19,000
  const holdings = await openHoldingsReport(books.db, '2024-05-01');
  assert.equal(holdings.rows.length, 1);
  assert.equal(holdings.rows[0].total_qty, 5_000);
  assert.equal(holdings.total_cost, 19000_00);
  assert.equal(holdings.rows[0].lots[0].buy_date, '2024-04-15');
  assert.equal(holdings.rows[0].lots[0].term_if_sold_today, 'STCG');

  // Register matches exact lots
  const reg = await capitalGainsRegister(books.db, '2024-04-01', '2025-03-31');
  assert.equal(reg.rows.length, 2);
  assert.equal(reg.summary.ltcg, 10000_00);
  assert.equal(reg.summary.stcg, 1000_00);
  assert.equal(reg.summary.net_total, 11000_00);

  // P&L and Balance Sheet stay strictly balanced and no empty/double-counted Closing Stock row
  const pl = await profitAndLoss(books.db, '2024-04-01', '2025-03-31');
  assert.equal(pl.net, 10900_00); // 11,000 gains - 100 brokerage
  const bs = await balanceSheet(books.db, '2024-04-01', '2025-03-31');
  assert.equal(bs.totalAssets, bs.totalLiabilities);
  assert.equal(bs.assets.find((r) => r.label === 'Closing Stock'), undefined);

  // Meta reload works for voucher alteration
  const meta = await loadCapitalGainMeta(books.db, voucher.id);
  assert.ok(meta);
  assert.equal(meta.charges, 100_00);
  assert.equal(meta.charges_ledger_id, charges);
  assert.equal(meta.ltcg_total, 10000_00);
  assert.equal(meta.stcg_total, 1000_00);

  // Delete voucher restores open FIFO lots and clears register
  await clearCapitalGainMatches(books.db, voucher.id);
  await books.deleteVoucher(voucher.id);
  const afterDel = await computeFifoLots(books.db, tcs.id, '2024-05-01');
  assert.equal(afterDel.total_qty, 20_000);
  assert.equal(afterDel.total_cost, 68000_00);
  assert.equal((await capitalGainsRegister(books.db, '2024-04-01', '2025-03-31')).rows.length, 0);
});

test('capital loss postings (STCL / LTCL) balance cleanly', async () => {
  const { books, ty, mfInv, broker, supp } = await setup(0, '2024-04-01');
  const unit = await createUnit(books.db, { symbol: 'UNT', formal_name: 'Units', decimals: 3 });
  const eqMf = await createStockItem(books.db, {
    name: 'Nifty 50 Direct',
    unit_id: unit.id,
    asset_type: 'Equity Mutual Fund',
    costing_method: 'FIFO',
    inv_ledger_id: mfInv,
  });

  await createItemInvoice(books, {
    kind: 'Purchase',
    type_id: ty.get('Purchase')!,
    date: '2024-04-05',
    party_id: supp,
    lines: [{ item_id: eqMf.id, ledger_id: mfInv, qty: 100_000, rate: 0, amount: 25000_00 }],
  });
  const { voucher, plan } = await createInvestmentSale(books, {
    type_id: ty.get('Sales')!,
    date: '2024-08-05',
    party_id: broker,
    lines: [{ item_id: eqMf.id, qty: 50_000, rate: 0, amount: 11000_00 }], // cost basis 12,500 -> loss 1,500
  });
  assert.equal(plan.cost_basis_total, 12500_00);
  assert.equal(plan.stcg_total, -1500_00);
  assert.equal(voucher.entries.reduce((s, e) => s + e.amount, 0), 0);
  assert.equal(voucher.entries.find((e) => e.ledger === 'Short Term Capital Loss')!.amount, 1500_00);
  assert.equal(voucher.entries.find((e) => e.ledger === 'Mutual Funds Investment')!.amount, -12500_00);
});

test('end-to-end reconciliation: Trading Goods + Equity + MF across TB, P&L, BS, Stock & Holdings', async () => {
  const { books, ty, sales, purch, eqInv, mfInv, broker, charges, cust, supp } = await setup(0, '2024-04-01');
  const groups = await books.groups();
  const g = (n: string) => groups.find((x) => x.name === n)!.id;
  const capital = (await books.createLedger({ name: 'Owner Capital', group_id: g('Capital Account') })).id;
  const bank = (await books.createLedger({ name: 'HDFC Bank', group_id: g('Bank Accounts') })).id;
  const sh = await createUnit(books.db, { symbol: 'SH', formal_name: 'Shares', decimals: 0 });
  const unt = await createUnit(books.db, { symbol: 'UNT', formal_name: 'Units', decimals: 3 });

  // Capital introduced ₹2,00,000
  await books.createVoucher({
    type_id: ty.get('Receipt')!,
    date: '2024-04-01',
    entries: [{ ledger_id: bank, amount: 200000_00 }, { ledger_id: capital, amount: -200000_00 }],
  });

  // Trading good: buy 100 @ ₹100 = ₹10,000; sell 40 @ ₹150 = ₹6,000 -> GP ₹2,000, Closing Stock ₹6,000
  const widget = await createStockItem(books.db, { name: 'Widget', rate_bp: 0 });
  await createItemInvoice(books, { kind: 'Purchase', type_id: ty.get('Purchase')!, date: '2024-04-02', party_id: supp, lines: [{ item_id: widget.id, ledger_id: purch, qty: 100_000, rate: 100_00 }] });
  await createItemInvoice(books, { kind: 'Sales', type_id: ty.get('Sales')!, date: '2024-04-05', party_id: cust, lines: [{ item_id: widget.id, ledger_id: sales, qty: 40_000, rate: 150_00 }] });

  // Equity share: buy 20 @ ₹1,000 = ₹20,000; sell 5 @ ₹1,400 = ₹7,000 (charges ₹50) -> STCG ₹2,000, cost left ₹15,000
  const hdfc = await createStockItem(books.db, { name: 'HDFCBANK', unit_id: sh.id, asset_type: 'Equity Share', costing_method: 'FIFO', inv_ledger_id: eqInv });
  await createItemInvoice(books, { kind: 'Purchase', type_id: ty.get('Purchase')!, date: '2024-04-06', party_id: broker, lines: [{ item_id: hdfc.id, ledger_id: eqInv, qty: 20_000, rate: 1000_00 }] });
  await createInvestmentSale(books, { type_id: ty.get('Sales')!, date: '2024-05-06', party_id: broker, lines: [{ item_id: hdfc.id, qty: 5_000, rate: 1400_00 }], charges: 50_00, charges_ledger_id: charges });

  // Mutual Fund: buy 100.500 units for exact ₹10,000.00 (no rounding drift)
  const ppfas = await createStockItem(books.db, { name: 'Parag Parikh Flexi Cap', unit_id: unt.id, asset_type: 'Equity Mutual Fund', costing_method: 'FIFO', inv_ledger_id: mfInv });
  await createItemInvoice(books, { kind: 'Purchase', type_id: ty.get('Purchase')!, date: '2024-04-10', party_id: broker, lines: [{ item_id: ppfas.id, ledger_id: mfInv, qty: 100_500, rate: 0, amount: 10000_00 }] });

  // Verify Stock Item Vouchers (Inventory Ledger)
  const hdfcLed = await stockItemVouchers(books.db, hdfc.id, '2024-04-01', '2025-03-31');
  assert.equal(hdfcLed.rows.length, 2);
  assert.equal(hdfcLed.rows[0].amount, 20000_00);
  assert.equal(hdfcLed.rows[1].amount, 7000_00);
  assert.equal(hdfcLed.closing_qty, 15_000);

  // Verify Trial Balance nets to 0 (Dr === Cr)
  const tb = await groupSummary(books.db, '2024-04-01', '2025-03-31', null);
  assert.equal(tb.total.debit, tb.total.credit);
  assert.equal(tb.total.closing, 0);

  // Verify P&L: GP = 2,000; Net = 2,000 + 2,000 (STCG) - 50 (charges) = 3,950
  const pl = await profitAndLoss(books.db, '2024-04-01', '2025-03-31');
  assert.equal(pl.gross, 2000_00);
  assert.equal(pl.net, 3950_00);

  // Verify Balance Sheet balances with NO Difference in Opening Balances
  const bs = await balanceSheet(books.db, '2024-04-01', '2025-03-31');
  assert.equal(bs.totalAssets, bs.totalLiabilities);
  assert.equal(bs.assets.find((r) => r.label === 'Difference in Opening Balances'), undefined);
  assert.equal(bs.liabilities.find((r) => r.label === 'Difference in Opening Balances'), undefined);
  // Closing Stock = Trading Goods ONLY (₹6,000)
  assert.equal(bs.assets.find((r) => r.label === 'Closing Stock')!.amount, 6000_00);
  // Investments GL === FIFO Holdings total cost (₹15,000 + ₹10,000 = ₹25,000)
  const holdings = await openHoldingsReport(books.db, '2025-03-31');
  assert.equal(holdings.total_cost, 25000_00);
  assert.equal(bs.assets.find((r) => r.label === 'Investments')!.amount, holdings.total_cost);
});

test('capitalized vs expensed purchase charges flow into FIFO cost basis accurately', async () => {
  const { books, ty, eqInv, broker, charges, supp } = await setup(0, '2024-04-01');
  const sh = await createUnit(books.db, { symbol: 'SH', formal_name: 'Shares', decimals: 0 });
  const rely = await createStockItem(books.db, { name: 'RELIANCE', unit_id: sh.id, asset_type: 'Equity Share', costing_method: 'FIFO', inv_ledger_id: eqInv });
  const { createInvestmentPurchase } = await import('../src/index.ts');

  // Buy 10 shares @ ₹2,500 = ₹25,000 + ₹250 capitalized brokerage -> cost basis ₹25,250
  const p1 = await createInvestmentPurchase(books, {
    type_id: ty.get('Purchase')!,
    date: '2024-04-05',
    party_id: supp,
    lines: [{ item_id: rely.id, qty: 10_000, rate: 2500_00 }],
    charges: 250_00,
    charges_mode: 'capitalize',
  });
  assert.equal(p1.voucher.entries.reduce((s, e) => s + e.amount, 0), 0);
  assert.equal(p1.voucher.entries.find((e) => e.ledger === 'Equity Shares Investment')!.amount, 25250_00);
  assert.equal((await computeFifoLots(books.db, rely.id, '2024-04-05')).total_cost, 25250_00);

  // Buy 10 shares @ ₹2,600 = ₹26,000 + ₹50 expensed STT -> cost basis stays ₹26,000
  const p2 = await createInvestmentPurchase(books, {
    type_id: ty.get('Purchase')!,
    date: '2024-04-10',
    party_id: supp,
    lines: [{ item_id: rely.id, qty: 10_000, rate: 2600_00 }],
    charges: 50_00,
    charges_mode: 'expense',
    charges_ledger_id: charges,
  });
  assert.equal(p2.voucher.entries.find((e) => e.ledger === 'Equity Shares Investment')!.amount, 26000_00);
  assert.equal(p2.voucher.entries.find((e) => e.ledger === 'Brokerage & STT')!.amount, 50_00);
  assert.equal((await computeFifoLots(books.db, rely.id, '2024-04-10')).total_cost, 51250_00);

  // Sell 10 shares @ ₹3,000 = ₹30,000 -> consumes Lot 1 (cost ₹25,250) -> STCG ₹4,750
  const s = await createInvestmentSale(books, {
    type_id: ty.get('Sales')!,
    date: '2024-05-01',
    party_id: broker,
    lines: [{ item_id: rely.id, qty: 10_000, rate: 3000_00 }],
  });
  assert.equal(s.plan.cost_basis_total, 25250_00);
  assert.equal(s.plan.stcg_total, 4750_00);
});

test('bonus shares, stock splits, dividends, CSV import and P&L investment breakdown', async () => {
  const { books, ty, eqInv, charges } = await setup(0, '2024-04-01');
  const groups = await books.groups();
  const bank = (await books.createLedger({ name: 'ICICI Bank', group_id: groups.find((x) => x.name === 'Bank Accounts')!.id })).id;
  const {
    recordBonusShares,
    recordStockSplit,
    recordDividend,
    dividendReport,
    investmentPeriodSummary,
    previewInvestmentCsv,
    importInvestmentCsv,
  } = await import('../src/index.ts');

  const sh = await createUnit(books.db, { symbol: 'SH', formal_name: 'Shares', decimals: 0 });
  const infy = await createStockItem(books.db, {
    name: 'INFY',
    unit_id: sh.id,
    asset_type: 'Equity Share',
    costing_method: 'FIFO',
    inv_ledger_id: eqInv,
    opening_qty: 10_000,
    opening_value: 10000_00,
    opening_buy_date: '2022-04-01',
  });
  await books.updateLedger(eqInv, { opening: 10000_00 });

  // 1:1 Bonus on 2024-04-15 (+10 shares at ₹0 cost)
  await recordBonusShares(books, { item_id: infy.id, date: '2024-04-15', bonus_qty: 10_000 });
  // 2:1 Stock Split on 2024-05-01 -> 20 shares become 40 shares (Lot 1: 20 sh cost ₹10,000 from 2022-04-01; Bonus: 20 sh cost ₹0 from 2024-04-15)
  await recordStockSplit(books.db, { item_id: infy.id, date: '2024-05-01', ratio_num: 2, ratio_den: 1 });

  const lots = await computeFifoLots(books.db, infy.id, '2024-05-10');
  assert.equal(lots.total_qty, 40_000);
  assert.equal(lots.total_cost, 10000_00);
  assert.equal(lots.open_lots[0].buy_date, '2022-04-01');
  assert.equal(lots.open_lots[0].remaining_qty, 20_000);
  assert.equal(lots.open_lots[1].buy_date, '2024-04-15');
  assert.equal(lots.open_lots[1].remaining_cost, 0);

  // Dividend ₹1,000 gross, ₹100 TDS
  await recordDividend(books, { item_id: infy.id, bank_ledger_id: bank, date: '2024-06-01', gross_amount: 1000_00, tds_amount: 100_00 });
  const divs = await dividendReport(books.db, '2024-04-01', '2025-03-31');
  assert.equal(divs.total_gross, 1000_00);
  assert.equal(divs.total_tds, 100_00);
  assert.equal(divs.total_net, 900_00);

  // CSV import: buy & sell a new security
  const csv = [
    'date,action,symbol,asset_type,qty,rate,charges,party,ref',
    '2024-06-05,BUY,SBIN,Equity Share,10,800,50,Zerodha,TRD-1',
    '2024-06-20,SELL,SBIN,Equity Share,4,900,20,Zerodha,TRD-2',
  ].join('\n');
  const prev = await previewInvestmentCsv(books, csv);
  assert.equal(prev.errors.length, 0);
  assert.equal(prev.rows.length, 2);
  const imp = await importInvestmentCsv(books, csv, { chargesLedgerId: charges, capitalizeBuyCharges: true });
  assert.equal(imp.imported, 2);
  assert.equal(imp.errors.length, 0);
  // Re-importing same CSV skips duplicates
  const imp2 = await importInvestmentCsv(books, csv, { chargesLedgerId: charges });
  assert.equal(imp2.imported, 0);
  assert.equal(imp2.skipped, 2);

  // Verify detailed P&L investment period summary
  // SBIN buy = 8,000 + 50 capitalized = 8,050; sell 4/10 -> cost basis 3,220 vs proceeds 3,600 -> STCG 380; sale charges 20; dividend 1,000
  const sum = await investmentPeriodSummary(books.db, '2024-04-01', '2025-03-31');
  assert.equal(sum.has_activity, true);
  assert.equal(sum.total_purchases, 8050_00);
  assert.equal(sum.total_sales, 3600_00);
  assert.equal(sum.total_cost_basis, 3220_00);
  assert.equal(sum.total_stcg, 380_00);
  assert.equal(sum.total_dividends, 1000_00);
  assert.equal(sum.total_charges, 20_00);
  assert.equal(sum.net_return, 380_00 + 1000_00 - 20_00);
  void ty;
});
