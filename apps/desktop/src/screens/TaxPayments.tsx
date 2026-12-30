import { useEffect, useState } from 'react';
import {
  OTHER_INCOME_KINDS,
  TAX_QUARTERS,
  addAdvanceTaxPayment,
  addOtherIncomeEntry,
  advanceTaxPayments,
  advanceTaxSchedule,
  consolidatedTaxReport,
  deleteAdvanceTaxPayment,
  deleteOtherIncomeEntry,
  fmtAmount,
  fmtDate,
  inferQuarter,
  otherIncomeSummary,
  parseAmount,
  postAdvanceTaxVoucher,
  postOtherIncomeVoucher,
  todayIso,
  type Ledger,
  type OtherIncomeKind,
  type TaxQuarter,
} from '@tallybook/core';
import { useScreen } from '../registry.ts';
import { useStore } from '../store.tsx';
import { useDialogs } from '../ui/Dialogs.tsx';
import { Frame, th, useLoad, usePeriodKey } from './Reports.tsx';

export function AdvanceTaxScreen() {
  const { books, company, period, bump, toast, version } = useStore();
  const dialogs = useDialogs();
  const p = usePeriodKey();
  const [date, setDate] = useState(() => company?.books_from ?? todayIso());
  const [quarter, setQuarter] = useState<TaxQuarter>(() => inferQuarter(company?.books_from ?? todayIso()));
  const [amount, setAmount] = useState('');
  const [bsr, setBsr] = useState('');
  const [challan, setChallan] = useState('');
  const [notes, setNotes] = useState('');
  const [banks, setBanks] = useState<Ledger[]>([]);
  const [bankId, setBankId] = useState(0);

  useEffect(() => {
    void books.ledgers().then((ls) => {
      const bs = ls.filter((l) => /bank|cash/i.test(l.group_name));
      setBanks(bs);
      if (!bankId && bs[0]) setBankId(bs[0].id);
    });
  }, [books, version]);

  const rows = useLoad(() => advanceTaxPayments(books.db, period.from, period.to), [period, version]);
  const taxRep = useLoad(() => consolidatedTaxReport(books.db, period.from, period.to), [period, version]);
  useScreen({ title: 'Advance Tax & Self-Assessment', keys: { ...p.key }, buttons: [p.button] });

  const save = async () => {
    const a = parseAmount(amount);
    if (!a || a <= 0) return toast('Enter a valid amount', 'err');
    try {
      await addAdvanceTaxPayment(books.db, { pay_date: date, fy_start: period.from, quarter, amount: a, bsr_code: bsr, challan_no: challan, notes });
      setAmount('');
      setBsr('');
      setChallan('');
      setNotes('');
      bump();
      toast(`${quarter} tax payment saved`, 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const post = async (id: number) => {
    if (!bankId) return toast('Select a bank/cash ledger', 'err');
    try {
      await postAdvanceTaxVoucher(books, id, bankId);
      bump();
      toast('Payment voucher posted', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const remove = async (id: number) => {
    if (!(await dialogs.confirm('Delete this tax payment ?', { title: 'Delete', def: false }))) return;
    await deleteAdvanceTaxPayment(books, id);
    bump();
    toast('Deleted', 'ok');
  };

  const totalPaid = (rows ?? []).reduce((s, r) => s + r.amount, 0);
  const recTax = taxRep ? (taxRep.recommended_regime === 'new' ? taxRep.new_regime : taxRep.old_regime) : null;
  const sched = recTax && rows ? advanceTaxSchedule(period.from, recTax.total_tax_liability - (recTax.total_tds_credit - totalPaid), rows) : [];

  return (
    <Frame title="Advance Tax (Quarterly) & Self-Assessment Tax" subtitle={`${fmtDate(period.from)} to ${fmtDate(period.to)}`}>
      <div className="mb-3 max-w-4xl border border-tb-line bg-tb-paper p-3 text-[13px]">
        <div className="grid grid-cols-3 gap-3">
          <label>Payment Date
            <input type="date" className="tb-input mt-0.5 w-full" value={date} onChange={(e) => { setDate(e.target.value); setQuarter(inferQuarter(e.target.value)); }} />
          </label>
          <label>Quarter / Type
            <select className="tb-input mt-0.5 w-full" value={quarter} onChange={(e) => setQuarter(e.target.value as TaxQuarter)}>
              {TAX_QUARTERS.map((q) => <option key={q} value={q}>{q}</option>)}
            </select>
          </label>
          <label>Amount Paid (₹)<input className="tb-input mt-0.5 w-full text-right" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
          <label>BSR Code<input className="tb-input mt-0.5 w-full" placeholder="7-digit BSR" value={bsr} onChange={(e) => setBsr(e.target.value)} /></label>
          <label>Challan / CIN No.<input className="tb-input mt-0.5 w-full" placeholder="Optional" value={challan} onChange={(e) => setChallan(e.target.value)} /></label>
          <label>Notes<input className="tb-input mt-0.5 w-full" placeholder="Optional" value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
        </div>
        <div className="mt-2 flex items-center gap-3 text-xs">
          <label className="flex items-center gap-1">Bank (for Post JV):
            <select className="tb-input" value={bankId} onChange={(e) => setBankId(Number(e.target.value))}>
              {banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
          <button className="ml-auto cursor-pointer border border-tb-ink bg-tb-top px-4 py-1 font-bold text-white" onClick={() => void save()}>Save Tax Payment</button>
        </div>
      </div>

      {sched.length > 0 && (
        <div className="mb-3 max-w-4xl border border-tb-line bg-white p-2 text-xs">
          <div className="mb-1 font-bold">Sec. 211 Quarterly Advance Tax Schedule (based on lower regime estimate, net of TDS)</div>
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
              {sched.map((s) => (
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

      <table className="w-full text-[13px]">
        <thead>
          <tr>
            <th className={`${th} text-left`}>Date</th>
            <th className={`${th} text-left`}>Quarter</th>
            <th className={`${th} text-left`}>BSR / Challan</th>
            <th className={`${th} text-left`}>Notes</th>
            <th className={`${th} text-right`}>Amount</th>
            <th className={`${th} text-right`}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {(rows ?? []).map((r) => (
            <tr key={r.id} className="border-b border-tb-line/50">
              <td className="px-2">{fmtDate(r.pay_date)}</td>
              <td className="px-2 font-bold">{r.quarter}</td>
              <td className="px-2 text-xs">{[r.bsr_code, r.challan_no].filter(Boolean).join(' / ') || '—'}</td>
              <td className="px-2 text-xs text-tb-muted">{r.notes}</td>
              <td className="px-2 text-right font-bold tabular-nums">₹{fmtAmount(r.amount, false)}</td>
              <td className="px-2 text-right text-xs">
                <button className="mr-2 cursor-pointer border-0 bg-transparent text-green-800 underline" onClick={() => void post(r.id)}>{r.voucher_id ? 'Re-post JV' : 'Post JV'}</button>
                <button className="cursor-pointer border-0 bg-transparent text-red-700 underline" onClick={() => void remove(r.id)}>Del</button>
              </td>
            </tr>
          ))}
          <tr className="font-bold">
            <td className="border-y-[3px] border-double border-tb-ink px-2" colSpan={4}>Total Advance / Self-Assessment Tax Paid</td>
            <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">₹{fmtAmount(totalPaid, false)}</td>
            <td className="border-y-[3px] border-double border-tb-ink" />
          </tr>
        </tbody>
      </table>
    </Frame>
  );
}

export function OtherIncomeScreen() {
  const { books, company, period, bump, toast, version } = useStore();
  const dialogs = useDialogs();
  const p = usePeriodKey();
  const [date, setDate] = useState(() => company?.books_from ?? todayIso());
  const [kind, setKind] = useState<OtherIncomeKind>('Consolidated FD Interest');
  const [source, setSource] = useState('');
  const [gross, setGross] = useState('');
  const [tds, setTds] = useState('');
  const [notes, setNotes] = useState('');
  const [banks, setBanks] = useState<Ledger[]>([]);
  const [bankId, setBankId] = useState(0);

  useEffect(() => {
    void books.ledgers().then((ls) => {
      const bs = ls.filter((l) => /bank|cash/i.test(l.group_name));
      setBanks(bs);
      if (!bankId && bs[0]) setBankId(bs[0].id);
    });
  }, [books, version]);

  const data = useLoad(() => otherIncomeSummary(books.db, period.from, period.to), [period, version]);
  useScreen({ title: 'Consolidated Interest & Dividend Income', keys: { ...p.key }, buttons: [p.button] });

  const save = async () => {
    const g = parseAmount(gross);
    const t = tds.trim() ? (parseAmount(tds) ?? 0) : 0;
    if (!g || g <= 0) return toast('Enter a valid gross amount', 'err');
    try {
      await addOtherIncomeEntry(books.db, { entry_date: date, kind, source, gross_amount: g, tds_amount: t, notes });
      setSource('');
      setGross('');
      setTds('');
      setNotes('');
      bump();
      toast(`${kind} saved`, 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const post = async (id: number) => {
    if (!bankId) return toast('Select a bank/cash ledger', 'err');
    try {
      await postOtherIncomeVoucher(books, id, bankId);
      bump();
      toast('Receipt voucher posted', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const remove = async (id: number) => {
    if (!(await dialogs.confirm('Delete this entry ?', { title: 'Delete', def: false }))) return;
    await deleteOtherIncomeEntry(books, id);
    bump();
    toast('Deleted', 'ok');
  };

  return (
    <Frame title="Consolidated Interest & Dividend Income (Quick Entry)" subtitle={`${fmtDate(period.from)} to ${fmtDate(period.to)}`}>
      <p className="mb-2 text-xs text-tb-muted">
        Use this to quickly record <b>Savings Bank Interest</b> (80TTA / 80TTB eligible), <b>Consolidated FD Interest</b> (until individual FDs are entered), <b>Other Interest</b> (IT refund/bonds), or <b>Consolidated Dividend</b> (from AIS/26AS). All entries flow straight into the <b>Consolidated Tax Report</b>.
      </p>
      <div className="mb-3 max-w-4xl border border-tb-line bg-tb-paper p-3 text-[13px]">
        <div className="grid grid-cols-3 gap-3">
          <label>Date<input type="date" className="tb-input mt-0.5 w-full" value={date} onChange={(e) => setDate(e.target.value)} /></label>
          <label>Income Type
            <select className="tb-input mt-0.5 w-full" value={kind} onChange={(e) => setKind(e.target.value as OtherIncomeKind)}>
              {OTHER_INCOME_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </label>
          <label>Source / Bank / AIS<input className="tb-input mt-0.5 w-full" placeholder="e.g. HDFC / AIS Total" value={source} onChange={(e) => setSource(e.target.value)} /></label>
          <label>Gross Amount (₹)<input className="tb-input mt-0.5 w-full text-right" placeholder="0.00" value={gross} onChange={(e) => setGross(e.target.value)} /></label>
          <label>TDS Deducted (₹)<input className="tb-input mt-0.5 w-full text-right" placeholder="0.00" value={tds} onChange={(e) => setTds(e.target.value)} /></label>
          <label>Notes<input className="tb-input mt-0.5 w-full" placeholder="Optional" value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
        </div>
        <div className="mt-2 flex items-center gap-3 text-xs">
          <label className="flex items-center gap-1">Bank (for Post JV):
            <select className="tb-input" value={bankId} onChange={(e) => setBankId(Number(e.target.value))}>
              {banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
          <button className="ml-auto cursor-pointer border border-tb-ink bg-tb-top px-4 py-1 font-bold text-white" onClick={() => void save()}>Save Entry</button>
        </div>
      </div>

      {data && (
        <div className="mb-3 flex max-w-4xl flex-wrap gap-x-6 gap-y-1 border border-tb-line bg-white px-3 py-1.5 text-xs">
          <span>Savings Int: <b>₹{fmtAmount(data.savings_interest, false)}</b></span>
          <span>Consolidated FD Int: <b>₹{fmtAmount(data.consolidated_fd_interest, false)}</b></span>
          <span>Other Int: <b>₹{fmtAmount(data.other_interest, false)}</b></span>
          <span>Consolidated Dividend: <b>₹{fmtAmount(data.consolidated_dividend, false)}</b></span>
          <span>Total TDS: <b>₹{fmtAmount(data.interest_tds + data.dividend_tds, false)}</b></span>
        </div>
      )}

      <table className="w-full text-[13px]">
        <thead>
          <tr>
            <th className={`${th} text-left`}>Date</th>
            <th className={`${th} text-left`}>Type</th>
            <th className={`${th} text-left`}>Source</th>
            <th className={`${th} text-right`}>Gross</th>
            <th className={`${th} text-right`}>TDS</th>
            <th className={`${th} text-right`}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {(data?.entries ?? []).map((r) => (
            <tr key={r.id} className="border-b border-tb-line/50">
              <td className="px-2">{fmtDate(r.entry_date)}</td>
              <td className="px-2 font-bold">{r.kind}</td>
              <td className="px-2 text-xs">{r.source || r.notes || '—'}</td>
              <td className="px-2 text-right font-bold tabular-nums">₹{fmtAmount(r.gross_amount, false)}</td>
              <td className="px-2 text-right tabular-nums">₹{fmtAmount(r.tds_amount, false)}</td>
              <td className="px-2 text-right text-xs">
                <button className="mr-2 cursor-pointer border-0 bg-transparent text-green-800 underline" onClick={() => void post(r.id)}>{r.voucher_id ? 'Re-post JV' : 'Post JV'}</button>
                <button className="cursor-pointer border-0 bg-transparent text-red-700 underline" onClick={() => void remove(r.id)}>Del</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Frame>
  );
}
