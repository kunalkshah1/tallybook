import { useEffect, useState } from 'react';
import {
  COMPOUNDING_KINDS,
  ISSUER_KINDS,
  PAYOUT_KINDS,
  bankwiseFdReport,
  calcFdAccruedForPeriod,
  calcFdMaturity,
  consolidatedTaxReport,
  createFixedDeposit,
  deleteFixedDeposit,
  fixedDeposits,
  fmtAmount,
  fmtDate,
  parseAmount,
  postFdInterestAccrual,
  todayIso,
  updateFixedDeposit,
  type CompoundingKind,
  type FdStatus,
  type FixedDeposit,
  type IssuerKind,
  type Ledger,
  type PayoutKind,
  type TaxRegimeComputation,
} from '@tallybook/core';
import { useScreen } from '../registry.ts';
import { useStore } from '../store.tsx';
import { useDialogs } from '../ui/Dialogs.tsx';
import { Frame, th, useLoad, usePeriodKey } from './Reports.tsx';

export function FixedDepositsScreen() {
  const { books, company, period, bump, toast, version } = useStore();
  const dialogs = useDialogs();
  const p = usePeriodKey();
  const [editId, setEditId] = useState<number | null>(null);
  const [bank, setBank] = useState('');
  const [fdNo, setFdNo] = useState('');
  const [issuer, setIssuer] = useState<IssuerKind>('Bank');
  const [principal, setPrincipal] = useState('');
  const [rate, setRate] = useState('');
  const [compounding, setCompounding] = useState<CompoundingKind>('Quarterly');
  const [payout, setPayout] = useState<PayoutKind>('Cumulative');
  const [startDate, setStartDate] = useState(() => company?.books_from ?? todayIso());
  const [matDate, setMatDate] = useState('');
  const [matOverride, setMatOverride] = useState('');
  const [tdsDed, setTdsDed] = useState('');
  const [panOk, setPanOk] = useState(true);
  const [autoRenew, setAutoRenew] = useState(false);
  const [nominee, setNominee] = useState('');
  const [status, setStatus] = useState<FdStatus>('Active');
  const [closeDate, setCloseDate] = useState('');
  const [notes, setNotes] = useState('');
  const [ledgers, setLedgers] = useState<Ledger[]>([]);
  const [ledgerId, setLedgerId] = useState<number>(0);

  useEffect(() => {
    void books.ledgers().then((ls) => setLedgers(ls.filter((l) => /deposit|invest|bank/i.test(l.group_name))));
  }, [books, version]);

  const list = useLoad(() => fixedDeposits(books.db), [version]);
  useScreen({ title: 'Fixed Deposits Register', keys: { ...p.key }, buttons: [p.button] });

  const pPaise = parseAmount(principal) ?? 0;
  const rBp = Number.isFinite(Number(rate)) && Number(rate) > 0 ? Math.round(Number(rate) * 100) : 0;
  const autoMat = pPaise > 0 && rBp > 0 && startDate && matDate && matDate > startDate
    ? calcFdMaturity(pPaise, rBp, startDate, matDate, compounding, payout)
    : null;

  const reset = () => {
    setEditId(null);
    setBank('');
    setFdNo('');
    setIssuer('Bank');
    setPrincipal('');
    setRate('');
    setCompounding('Quarterly');
    setPayout('Cumulative');
    setStartDate(company?.books_from ?? todayIso());
    setMatDate('');
    setMatOverride('');
    setTdsDed('');
    setPanOk(true);
    setAutoRenew(false);
    setNominee('');
    setStatus('Active');
    setCloseDate('');
    setNotes('');
    setLedgerId(0);
  };

  const loadForEdit = (fd: FixedDeposit) => {
    setEditId(fd.id);
    setBank(fd.bank_name);
    setFdNo(fd.fd_number);
    setIssuer(fd.issuer_kind);
    setPrincipal(fmtAmount(fd.principal, false));
    setRate(String(fd.rate_bp / 100));
    setCompounding(fd.compounding);
    setPayout(fd.payout);
    setStartDate(fd.start_date);
    setMatDate(fd.maturity_date);
    setMatOverride(fmtAmount(fd.maturity_value, false));
    setTdsDed(fd.tds_deducted ? fmtAmount(fd.tds_deducted, false) : '');
    setPanOk(!!fd.pan_furnished);
    setAutoRenew(!!fd.auto_renew);
    setNominee(fd.nominee);
    setStatus(fd.status);
    setCloseDate(fd.premature_close_date);
    setNotes(fd.notes);
    setLedgerId(fd.ledger_id ?? 0);
  };

  const save = async () => {
    try {
      const payload = {
        bank_name: bank,
        fd_number: fdNo,
        issuer_kind: issuer,
        principal: pPaise,
        rate_bp: rBp,
        compounding,
        payout,
        start_date: startDate,
        maturity_date: matDate,
        maturity_value: matOverride.trim() ? (parseAmount(matOverride) ?? undefined) : undefined,
        tds_deducted: tdsDed.trim() ? (parseAmount(tdsDed) ?? 0) : 0,
        pan_furnished: panOk ? 1 : 0,
        auto_renew: autoRenew ? 1 : 0,
        nominee,
        status,
        premature_close_date: closeDate,
        notes,
        ledger_id: ledgerId || null,
      };
      if (editId) await updateFixedDeposit(books.db, editId, payload);
      else await createFixedDeposit(books.db, payload);
      bump();
      reset();
      toast(editId ? 'Fixed deposit updated' : 'Fixed deposit saved', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const remove = async (id: number) => {
    if (!(await dialogs.confirm('Delete this fixed deposit ?', { title: 'Delete', def: false }))) return;
    await deleteFixedDeposit(books.db, id);
    if (editId === id) reset();
    bump();
    toast('Deleted', 'ok');
  };

  const postAccrual = async (fd: FixedDeposit) => {
    const acc = calcFdAccruedForPeriod(fd, period.from, period.to);
    if (acc.fy_accrued_interest <= 0) return toast('No accrued interest in the selected period', 'err');
    const ok = await dialogs.confirm(
      `Post Journal for ${fd.bank_name} FY accrued interest of ₹${fmtAmount(acc.fy_accrued_interest, false)} on ${fmtDate(period.to)}?`,
      { title: 'Post Interest Accrual', yes: 'Post', no: 'Cancel' }
    );
    if (!ok) return;
    try {
      await postFdInterestAccrual(books, fd.id, period.to, { gross_interest: acc.fy_accrued_interest });
      bump();
      toast('Interest accrual Journal posted', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  return (
    <Frame title="Fixed Deposits Register" subtitle={`FY Accrual: ${fmtDate(period.from)} to ${fmtDate(period.to)}`}>
      <div className="mb-4 max-w-5xl border border-tb-line bg-tb-paper p-3 text-[13px]">
        <div className="mb-2 font-bold">{editId ? 'Alter Fixed Deposit' : 'Add Fixed Deposit'}</div>
        <div className="grid grid-cols-4 gap-x-4 gap-y-2">
          <label>Bank / Issuer<input className="tb-input mt-0.5 w-full" placeholder="e.g. HDFC Bank" value={bank} onChange={(e) => setBank(e.target.value)} /></label>
          <label>FD Number<input className="tb-input mt-0.5 w-full" placeholder="Account / receipt no." value={fdNo} onChange={(e) => setFdNo(e.target.value)} /></label>
          <label>Issuer Type
            <select className="tb-input mt-0.5 w-full" value={issuer} onChange={(e) => setIssuer(e.target.value as IssuerKind)}>
              {ISSUER_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </label>
          <label>Principal (₹)<input className="tb-input mt-0.5 w-full text-right" placeholder="5,00,000.00" value={principal} onChange={(e) => setPrincipal(e.target.value)} /></label>
          <label>Interest Rate (% p.a.)<input className="tb-input mt-0.5 w-full text-right" placeholder="7.25" value={rate} onChange={(e) => setRate(e.target.value)} /></label>
          <label>Compounding
            <select className="tb-input mt-0.5 w-full" value={compounding} onChange={(e) => setCompounding(e.target.value as CompoundingKind)}>
              {COMPOUNDING_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </label>
          <label>Payout Type
            <select className="tb-input mt-0.5 w-full" value={payout} onChange={(e) => setPayout(e.target.value as PayoutKind)}>
              {PAYOUT_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </label>
          <label>Status
            <select className="tb-input mt-0.5 w-full" value={status} onChange={(e) => setStatus(e.target.value as FdStatus)}>
              <option value="Active">Active</option>
              <option value="Matured">Matured</option>
              <option value="Closed">Closed</option>
            </select>
          </label>
          <label>Start Date<input type="date" className="tb-input mt-0.5 w-full" value={startDate} onChange={(e) => setStartDate(e.target.value)} /></label>
          <label>Maturity Date<input type="date" className="tb-input mt-0.5 w-full" value={matDate} onChange={(e) => setMatDate(e.target.value)} /></label>
          <label>Maturity Value (optional override)
            <input className="tb-input mt-0.5 w-full text-right" placeholder={autoMat ? fmtAmount(autoMat.maturity_value, false) : 'Auto'} value={matOverride} onChange={(e) => setMatOverride(e.target.value)} />
          </label>
          <label>TDS Deducted in FY (₹)<input className="tb-input mt-0.5 w-full text-right" placeholder="0.00" value={tdsDed} onChange={(e) => setTdsDed(e.target.value)} /></label>
          <label>GL Ledger (optional)
            <select className="tb-input mt-0.5 w-full" value={ledgerId} onChange={(e) => setLedgerId(Number(e.target.value))}>
              <option value={0}>Auto (Deposits Asset)</option>
              {ledgers.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </label>
          <label>Premature Close Date<input type="date" className="tb-input mt-0.5 w-full" value={closeDate} onChange={(e) => setCloseDate(e.target.value)} /></label>
          <label>Nominee<input className="tb-input mt-0.5 w-full" value={nominee} onChange={(e) => setNominee(e.target.value)} /></label>
          <label>Notes<input className="tb-input mt-0.5 w-full" value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
        </div>
        <div className="mt-2 flex items-center gap-5 text-xs">
          <label className="flex items-center gap-1"><input type="checkbox" checked={panOk} onChange={(e) => setPanOk(e.target.checked)} /> PAN furnished (10% TDS; unchecked = 20%)</label>
          <label className="flex items-center gap-1"><input type="checkbox" checked={autoRenew} onChange={(e) => setAutoRenew(e.target.checked)} /> Auto-renew</label>
          {autoMat && (
            <span className="text-tb-muted">
              Calc ({autoMat.days}d): Maturity <b>₹{fmtAmount(autoMat.maturity_value, false)}</b> · Total Interest <b>₹{fmtAmount(autoMat.total_interest, false)}</b>
            </span>
          )}
          <div className="ml-auto flex gap-2">
            {editId && <button className="cursor-pointer border border-tb-ink bg-white px-3 py-1" onClick={reset}>Cancel</button>}
            <button className="cursor-pointer border border-tb-ink bg-tb-top px-4 py-1 text-white" onClick={() => void save()}>{editId ? 'Update FD' : 'Save FD'}</button>
          </div>
        </div>
      </div>

      <table className="w-full text-[13px]">
        <thead>
          <tr>
            <th className={`${th} text-left`}>Bank</th>
            <th className={`${th} text-left`}>FD No.</th>
            <th className={`${th} text-left`}>Period</th>
            <th className={`${th} text-right`}>Principal</th>
            <th className={`${th} text-right`}>Rate</th>
            <th className={`${th} text-right`}>Maturity Value</th>
            <th className={`${th} text-right`}>FY Accrued Int.</th>
            <th className={`${th} text-right`}>TDS Ded.</th>
            <th className={`${th} text-center`}>Status</th>
            <th className={`${th} text-right`}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {(list ?? []).map((fd) => {
            const acc = calcFdAccruedForPeriod(fd, period.from, period.to);
            return (
              <tr key={fd.id} className="border-b border-tb-line/50">
                <td className="px-2 font-bold">{fd.bank_name} <span className="text-[11px] font-normal text-tb-muted">({fd.issuer_kind})</span></td>
                <td className="px-2">{fd.fd_number || '—'}</td>
                <td className="px-2 text-xs">{fmtDate(fd.start_date)} → {fmtDate(acc.effective_end)}{acc.days_to_maturity > 0 ? ` (${acc.days_to_maturity}d left)` : ''}</td>
                <td className="px-2 text-right tabular-nums">{fmtAmount(fd.principal, false)}</td>
                <td className="px-2 text-right tabular-nums">{(fd.rate_bp / 100).toFixed(2)}%</td>
                <td className="px-2 text-right tabular-nums">{fmtAmount(fd.maturity_value, false)}</td>
                <td className="px-2 text-right tabular-nums font-bold">{fmtAmount(acc.fy_accrued_interest, false)}</td>
                <td className="px-2 text-right tabular-nums">{fmtAmount(fd.tds_deducted, false)}</td>
                <td className="px-2 text-center text-xs">{fd.status}</td>
                <td className="whitespace-nowrap px-2 text-right text-xs">
                  <button className="mr-2 cursor-pointer border-0 bg-transparent text-tb-top underline" onClick={() => loadForEdit(fd)}>Edit</button>
                  <button className="mr-2 cursor-pointer border-0 bg-transparent text-green-800 underline" onClick={() => void postAccrual(fd)}>Post JV</button>
                  <button className="cursor-pointer border-0 bg-transparent text-red-700 underline" onClick={() => void remove(fd.id)}>Del</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {(list ?? []).length === 0 && <div className="py-3 text-tb-muted">No fixed deposits added yet. Use the form above to add bank, post office, or corporate FDs.</div>}
    </Frame>
  );
}

export function BankwiseFdReportScreen() {
  const { books, period } = useStore();
  const p = usePeriodKey();
  const [isSenior, setIsSenior] = useState(false);
  const data = useLoad(() => bankwiseFdReport(books.db, period.from, period.to, { isSenior }), [period, isSenior]);
  useScreen({
    title: 'Bank-wise FD & TDS Report',
    keys: { ...p.key, 'Ctrl+S': () => setIsSenior((s) => !s) },
    buttons: [p.button, { key: 'Ctrl+S', label: isSenior ? 'Senior (60+)' : 'Non-Senior', run: () => setIsSenior((s) => !s) }],
  });
  if (!data) return null;
  const cell = 'px-2 text-right tabular-nums';
  return (
    <Frame title="Bank-wise Fixed Deposits & Sec. 194A TDS Report" subtitle={`${fmtDate(period.from)} to ${fmtDate(period.to)} · ${isSenior ? 'Senior Citizen (60+)' : 'Non-Senior (<60)'}`}>
      <div className="mb-3 flex items-center gap-4 text-xs">
        <label className="flex cursor-pointer items-center gap-1.5 font-bold">
          <input type="checkbox" checked={isSenior} onChange={(e) => setIsSenior(e.target.checked)} />
          Senior Citizen (Age ≥ 60 — ₹1,00,000 bank TDS limit from FY 2025-26)
        </label>
      </div>
      {data.banks.map((b) => (
        <div key={`${b.bank_name}-${b.issuer_kind}`} className="mb-4 border border-tb-line bg-white">
          <div className="flex items-center justify-between border-b border-tb-ink bg-tb-paper px-3 py-1 text-[13px]">
            <div><b>{b.bank_name}</b> <span className="text-xs text-tb-muted">({b.issuer_kind} · {b.tds_section})</span></div>
            <div className="text-xs">
              TDS Limit: <b>₹{fmtAmount(b.tds_threshold, false)}</b> ·{' '}
              <span className={b.tds_triggered ? 'font-bold text-red-700' : 'text-green-800'}>
                {b.tds_triggered ? `TDS Applicable @ ${b.tds_rate_bp / 100}% = ₹${fmtAmount(b.estimated_tds, false)}` : 'Below TDS threshold'}
              </span>
            </div>
          </div>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-tb-line text-tb-muted">
                <th className="px-2 py-1 text-left">FD No.</th>
                <th className="px-2 py-1 text-left">Start → Maturity</th>
                <th className="px-2 py-1 text-right">Principal</th>
                <th className="px-2 py-1 text-right">Rate</th>
                <th className="px-2 py-1 text-right">Maturity Value</th>
                <th className="px-2 py-1 text-right">Accrued Till Date</th>
                <th className="px-2 py-1 text-right">FY Taxable Int.</th>
                <th className="px-2 py-1 text-right">TDS Ded.</th>
              </tr>
            </thead>
            <tbody>
              {b.deposits.map((fd) => (
                <tr key={fd.id} className="border-b border-tb-line/40">
                  <td className="px-2 py-0.5">{fd.fd_number || '—'}</td>
                  <td className="px-2 py-0.5">{fmtDate(fd.start_date)} → {fmtDate(fd.accrual.effective_end)}</td>
                  <td className={cell}>{fmtAmount(fd.principal, false)}</td>
                  <td className={cell}>{(fd.rate_bp / 100).toFixed(2)}%</td>
                  <td className={cell}>{fmtAmount(fd.maturity_value, false)}</td>
                  <td className={cell}>{fmtAmount(fd.accrual.accrued_till_date, false)}</td>
                  <td className={`${cell} font-bold`}>{fmtAmount(fd.accrual.fy_accrued_interest, false)}</td>
                  <td className={cell}>{fmtAmount(fd.tds_deducted, false)}</td>
                </tr>
              ))}
              <tr className="bg-tb-paper/50 font-bold">
                <td className="px-2 py-1" colSpan={2}>{b.bank_name} Subtotal (Est. TDS: ₹{fmtAmount(b.estimated_tds, false)}{b.tds_shortfall > 0 ? ` · Shortfall: ₹${fmtAmount(b.tds_shortfall, false)}` : ''})</td>
                <td className={cell}>{fmtAmount(b.total_principal, false)}</td>
                <td />
                <td className={cell}>{fmtAmount(b.total_maturity_value, false)}</td>
                <td className={cell}>{fmtAmount(b.total_accrued_till_date, false)}</td>
                <td className={cell}>{fmtAmount(b.total_fy_accrued, false)}</td>
                <td className={cell}>{fmtAmount(b.total_tds_deducted, false)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      ))}
      <div className="flex justify-between border-y-[3px] border-double border-tb-ink bg-tb-paper/40 px-3 py-1 text-[13px] font-bold">
        <span>Grand Total — Principal: ₹{fmtAmount(data.grand_principal, false)} | Maturity: ₹{fmtAmount(data.grand_maturity_value, false)}</span>
        <span>FY Taxable Interest: ₹{fmtAmount(data.grand_fy_accrued, false)} | Est. TDS: ₹{fmtAmount(data.grand_estimated_tds, false)} | Deducted: ₹{fmtAmount(data.grand_tds_deducted, false)}</span>
      </div>
      {data.banks.length === 0 && <div className="py-3 text-tb-muted">No fixed deposits recorded. Open Fixed Deposits Register to add deposits.</div>}
    </Frame>
  );
}

function RegimeCol({ c, rec }: { c: TaxRegimeComputation; rec: boolean }) {
  const row = (label: string, val: number, bold = false) => (
    <tr className={bold ? 'border-t border-tb-ink font-bold' : ''}>
      <td className="px-2 py-0.5">{label}</td>
      <td className="px-2 py-0.5 text-right tabular-nums">{val < 0 ? `(${fmtAmount(-val, false)})` : fmtAmount(val, false)}</td>
    </tr>
  );
  return (
    <div className={`border ${rec ? 'border-2 border-green-700 bg-green-50/40' : 'border-tb-line bg-white'}`}>
      <div className="flex items-center justify-between border-b border-tb-ink bg-tb-paper px-2 py-1 font-bold">
        <span>{c.regime === 'new' ? 'New Regime (u/s 202 / 115BAC)' : 'Old Regime (Regular)'}</span>
        {rec && <span className="rounded bg-green-700 px-1.5 py-0.5 text-[10px] text-white">LOWER TAX</span>}
      </div>
      <table className="w-full text-xs">
        <tbody>
          {row('Gross Slab Income (Other + FD + Div + Debt STCG)', c.gross_slab_income)}
          {c.deduction_80ttb > 0 && row('Less: Sec. 80TTB (Senior FD/Savings)', -c.deduction_80ttb)}
          {c.other_deductions > 0 && row('Less: Other Chapter VI-A Deductions', -c.other_deductions)}
          {row('Net Taxable Slab Income', c.net_slab_income, true)}
          {row('Slab Tax (before rebate)', c.slab_tax_before_rebate)}
          {c.rebate_87a > 0 && row('Less: Rebate u/s 87A', -c.rebate_87a)}
          {row('Slab Tax (after rebate)', c.slab_tax_after_rebate, true)}
          {row('Equity STCG Tax u/s 111A (20%)', c.tax_stcg_111a)}
          {row('Equity LTCG Tax u/s 112A (12.5% > ₹1.25L)', c.tax_ltcg_112a)}
          {row('Other / Pre-2023 Debt MF LTCG (12.5%)', c.tax_ltcg_other)}
          {c.surcharge > 0 && row('Surcharge', c.surcharge)}
          {row('Health & Education Cess (4%)', c.cess_4pct)}
          {row('Total Tax Liability', c.total_tax_liability, true)}
          {row('Less: TDS + Advance/SA Tax Credit', -c.total_tds_credit)}
          <tr className="border-y-[3px] border-double border-tb-ink font-bold">
            <td className="px-2 py-1">{c.net_tax_payable >= 0 ? 'Net Tax Payable' : 'Net Refund Due'}</td>
            <td className="px-2 py-1 text-right tabular-nums">{fmtAmount(Math.abs(c.net_tax_payable), false)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

export function ConsolidatedTaxReportScreen() {
  const { books, period } = useStore();
  const p = usePeriodKey();
  const [ageText, setAgeText] = useState('35');
  const [otherIncText, setOtherIncText] = useState('');
  const [otherDedText, setOtherDedText] = useState('');
  const age = Math.max(0, Math.trunc(Number(ageText) || 35));
  const otherSlabIncome = parseAmount(otherIncText) ?? 0;
  const otherDeductions = parseAmount(otherDedText) ?? 0;

  const data = useLoad(
    () => consolidatedTaxReport(books.db, period.from, period.to, { age, otherSlabIncome, otherDeductions }),
    [period, age, otherSlabIncome, otherDeductions]
  );
  useScreen({ title: 'Consolidated Tax Report (FD + MF + Equity)', keys: { ...p.key }, buttons: [p.button] });
  if (!data) return null;
  const cg = data.capital_gains;
  const fmt = (n: number) => (n < 0 ? `(${fmtAmount(-n, false)})` : fmtAmount(n, false));

  return (
    <Frame title="Consolidated Tax Report — Salary, Fixed Deposits, Equity, Mutual Funds & Dividends" subtitle={`${fmtDate(period.from)} to ${fmtDate(period.to)} · IT Act ${data.new_regime.act}`}>
      <div className="mb-3 flex flex-wrap items-center gap-4 border border-tb-line bg-tb-paper px-3 py-2 text-xs">
        <label className="flex items-center gap-1">Age: <input className="tb-input w-14 text-right" value={ageText} onChange={(e) => setAgeText(e.target.value)} /></label>
        <label className="flex items-center gap-1">Extra Non-Salary Income ₹: <input className="tb-input w-32 text-right" placeholder="0.00" value={otherIncText} onChange={(e) => setOtherIncText(e.target.value)} /></label>
        <label className="flex items-center gap-1">Extra Old Regime Ded. ₹: <input className="tb-input w-32 text-right" placeholder="0.00" value={otherDedText} onChange={(e) => setOtherDedText(e.target.value)} /></label>
        <span className="ml-auto font-bold text-green-800">
          Recommended: {data.recommended_regime === 'new' ? 'New Regime' : 'Old Regime'}{data.tax_saved > 0 ? ` (saves ₹${fmtAmount(data.tax_saved, false)})` : ''}
        </span>
      </div>

      <div className="mb-3 grid grid-cols-4 gap-3 text-xs">
        <div className="border border-tb-line bg-white p-2">
          <div className="mb-1 border-b border-tb-ink font-bold">A. Salary, NPS &amp; Pluxee ({data.salary.months_count}m)</div>
          <div className="flex justify-between"><span>Gross Earnings</span><b className="tabular-nums">₹{fmtAmount(data.salary.totals.total_earning, false)}</b></div>
          <div className="flex justify-between"><span>Taxable (New / Old)</span><span className="tabular-nums">₹{fmtAmount(data.salary.new_regime.taxable_salary, false)} / ₹{fmtAmount(data.salary.old_regime.taxable_salary, false)}</span></div>
          <div className="flex justify-between"><span>EPF / 80C (Old)</span><span className="tabular-nums">₹{fmtAmount(data.salary.old_regime.pf_and_other_80c, false)}</span></div>
          <div className="flex justify-between"><span>NPS 80CCD(1B) [P+O] / Er (2)</span><span className="tabular-nums">₹{fmtAmount(data.salary.old_regime.nps_80ccd1b, false)} / ₹{fmtAmount(data.salary.new_regime.employer_nps_80ccd2, false)}</span></div>
          {data.salary.nps_own.total > 0 && (
            <div className="flex justify-between text-tb-muted"><span>↳ Own NPS (record)</span><span className="tabular-nums">₹{fmtAmount(data.salary.nps_own.total, false)}</span></div>
          )}
          <div className="flex justify-between"><span>Pluxee Exempt (New / Old)</span><span className="tabular-nums">₹{fmtAmount(data.salary.new_regime.meal_exempt, false)} / ₹{fmtAmount(data.salary.old_regime.meal_exempt, false)}</span></div>
          <div className="flex justify-between"><span>Salary TDS (u/s 192)</span><span className="tabular-nums">₹{fmtAmount(data.salary.totals.income_tax_tds, false)}</span></div>
        </div>
        <div className="border border-tb-line bg-white p-2">
          <div className="mb-1 border-b border-tb-ink font-bold">B. Interest Income (FD + Savings + EPF)</div>
          <div className="flex justify-between"><span>Individual FD Accrued Int.</span><span className="tabular-nums">₹{fmtAmount(data.fd.grand_fy_accrued, false)}</span></div>
          <div className="flex justify-between"><span>Consolidated FD Int.</span><span className="tabular-nums">₹{fmtAmount(data.other_income.consolidated_fd_interest, false)}</span></div>
          <div className="flex justify-between"><span>Savings Bank Int. (80TTA/TTB)</span><span className="tabular-nums">₹{fmtAmount(data.other_income.savings_interest, false)}</span></div>
          <div className="flex justify-between"><span>EPF Taxable Int. (Rule 9D)</span><span className="tabular-nums">₹{fmtAmount(data.salary.epf_rule9d.interest.taxable_interest, false)}</span></div>
          <div className="flex justify-between"><span>Other Interest</span><span className="tabular-nums">₹{fmtAmount(data.other_income.other_interest, false)}</span></div>
          <div className="flex justify-between border-t border-tb-line font-bold"><span>Total Interest</span><span className="tabular-nums">₹{fmtAmount(data.fd.grand_fy_accrued + data.other_income.total_interest + data.salary.epf_rule9d.interest.taxable_interest, false)}</span></div>
          <div className="flex justify-between text-tb-muted"><span>TDS (FD + Other + EPF)</span><span className="tabular-nums">₹{fmtAmount(data.fd.grand_tds_deducted + data.other_income.interest_tds + data.salary.epf_rule9d.interest.tds_amount, false)}</span></div>
        </div>
        <div className="border border-tb-line bg-white p-2">
          <div className="mb-1 border-b border-tb-ink font-bold">C. Equity &amp; MF Capital Gains</div>
          <div className="flex justify-between"><span>Equity STCG (111A @ 20%)</span><b className="tabular-nums">₹{fmt(cg.equity_stcg_111a)}</b></div>
          <div className="flex justify-between"><span>Equity LTCG (112A @ 12.5%)</span><b className="tabular-nums">₹{fmt(cg.equity_ltcg_112a)}</b></div>
          <div className="flex justify-between text-tb-muted"><span>↳ Exempt (up to ₹1.25L)</span><span className="tabular-nums">₹{fmtAmount(cg.equity_ltcg_112a_exempt, false)}</span></div>
          <div className="flex justify-between"><span>Debt MF STCG (50AA @ Slab)</span><b className="tabular-nums">₹{fmt(cg.debt_mf_stcg_slab)}</b></div>
          {(cg.other_ltcg_12_5 > 0 || cg.other_stcg_slab > 0) && (
            <div className="flex justify-between"><span>Other STCG / LTCG</span><span className="tabular-nums">₹{fmt(cg.other_stcg_slab)} / ₹{fmt(cg.other_ltcg_12_5)}</span></div>
          )}
          {(cg.carry_forward_stcl > 0 || cg.carry_forward_ltcl > 0) && (
            <div className="mt-1 border-t border-tb-line pt-0.5 text-red-700">Carry-Fwd Loss: STCL ₹{fmtAmount(cg.carry_forward_stcl, false)} · LTCL ₹{fmtAmount(cg.carry_forward_ltcl, false)}</div>
          )}
        </div>
        <div className="border border-tb-line bg-white p-2">
          <div className="mb-1 border-b border-tb-ink font-bold">D. Dividend Income (Slab Rate)</div>
          <div className="flex justify-between"><span>Gross Dividends</span><b className="tabular-nums">₹{fmtAmount(data.dividends.gross, false)}</b></div>
          <div className="flex justify-between"><span>TDS Deducted (194/194K)</span><span className="tabular-nums">₹{fmtAmount(data.dividends.tds, false)}</span></div>
          <div className="flex justify-between"><span>Net Received</span><span className="tabular-nums">₹{fmtAmount(data.dividends.net, false)}</span></div>
          <div className="mt-1 border-t border-tb-line pt-0.5 flex justify-between"><span>Advance Tax Paid</span><b className="tabular-nums">₹{fmtAmount(data.advance_tax_paid, false)}</b></div>
          {data.self_assessment_paid > 0 && <div className="flex justify-between"><span>Self-Assessment Tax</span><b className="tabular-nums">₹{fmtAmount(data.self_assessment_paid, false)}</b></div>}
          <div className="mt-1 text-[11px] italic text-tb-muted">Div TDS limit: ₹{fmtAmount(data.dividends.tds_threshold, false)}/FY</div>
        </div>
      </div>

      <div className="mb-3 grid grid-cols-2 gap-4">
        <RegimeCol c={data.new_regime} rec={data.recommended_regime === 'new'} />
        <RegimeCol c={data.old_regime} rec={data.recommended_regime === 'old'} />
      </div>

      {data.advance_tax_schedule.some((s) => s.required_cum > 0 || s.paid_cum > 0) && (
        <div className="mb-3 border border-tb-line bg-white p-2 text-xs">
          <div className="mb-1 font-bold">Sec. 211 Quarterly Advance Tax Schedule ({data.recommended_regime === 'new' ? 'New' : 'Old'} Regime, Net of TDS)</div>
          <table className="w-full">
            <thead>
              <tr className="border-b border-tb-line text-tb-muted">
                <th className="px-2 py-0.5 text-left">Installment</th>
                <th className="px-2 py-0.5 text-left">Due Date</th>
                <th className="px-2 py-0.5 text-right">Cum. %</th>
                <th className="px-2 py-0.5 text-right">Required Cum.</th>
                <th className="px-2 py-0.5 text-right">Paid Cum.</th>
                <th className="px-2 py-0.5 text-right">Shortfall</th>
              </tr>
            </thead>
            <tbody>
              {data.advance_tax_schedule.map((s) => (
                <tr key={s.quarter} className="border-b border-tb-line/40">
                  <td className="px-2 py-0.5 font-bold">{s.quarter}</td>
                  <td className="px-2 py-0.5">{fmtDate(s.due_date)}</td>
                  <td className="px-2 py-0.5 text-right tabular-nums">{s.cum_pct}%</td>
                  <td className="px-2 py-0.5 text-right tabular-nums">₹{fmtAmount(s.required_cum, false)}</td>
                  <td className="px-2 py-0.5 text-right tabular-nums">₹{fmtAmount(s.paid_cum, false)}</td>
                  <td className={`px-2 py-0.5 text-right font-bold tabular-nums ${s.shortfall > 0 ? 'text-red-700' : 'text-green-800'}`}>₹{fmtAmount(s.shortfall, false)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="border border-tb-line bg-tb-paper/50 p-2 text-[11px] text-tb-muted">
        <div className="mb-1 font-bold text-tb-ink">Applicable Indian Income-Tax Law Summary</div>
        <ul className="list-disc space-y-0.5 pl-4">
          {data.law_notes.map((n, i) => <li key={i}>{n}</li>)}
        </ul>
      </div>
    </Frame>
  );
}
