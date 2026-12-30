import { useEffect, useMemo, useState } from 'react';
import {
  addEpfInterestEntry,
  addNpsContribution,
  defaultMealExemptPerMonth,
  deleteEpfInterestEntry,
  deleteNpsContribution,
  deleteSalaryEntry,
  fillSalaryMonths,
  fmtAmount,
  fmtDate,
  getSalaryTaxSettings,
  parseAmount,
  postEpfInterestVoucher,
  postNpsContributionVoucher,
  postSalaryVoucher,
  salaryTaxSummary,
  salaryTotals,
  saveSalaryTaxSettings,
  upsertSalaryEntry,
  type Ledger,
  type SalaryEntry,
} from '@tallybook/core';
import { useScreen } from '../registry.ts';
import { useStore } from '../store.tsx';
import { useDialogs } from '../ui/Dialogs.tsx';
import { Frame, th, useLoad, usePeriodKey } from './Reports.tsx';

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fyMonths(fromIso: string, toIso: string): string[] {
  const out: string[] = [];
  let y = Number(fromIso.slice(0, 4));
  let m = Number(fromIso.slice(5, 7));
  const ey = Number(toIso.slice(0, 4));
  const em = Number(toIso.slice(5, 7));
  while ((y < ey || (y === ey && m <= em)) && out.length < 24) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

const fmtMonth = (ym: string) => `${MONTH_LABELS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(2, 4)}`;
const fmtSigned = (p: number) => (p < 0 ? `-${fmtAmount(-p, false)}` : fmtAmount(p, false));
const toStr = (p?: number) => (p ? fmtSigned(p) : '');
const toPaise = (s: string) => {
  const t = s.trim();
  if (!t || t === '-') return 0;
  const neg = t.startsWith('-');
  const abs = parseAmount(neg ? t.slice(1) : t);
  if (abs === null) return 0;
  return neg ? -abs : abs;
};

type Draft = Record<
  | 'basic' | 'hra' | 'special_allowance' | 'conveyance_allowance' | 'defrayal_allowance' | 'meal_card' | 'bonus' | 'other_earning' | 'employer_nps'
  | 'pf_employee' | 'income_tax_tds' | 'profession_tax' | 'meal_deduction' | 'employee_nps_1b' | 'other_deduction' | 'notes',
  string
>;

const emptyDraft = (): Draft => ({
  basic: '', hra: '', special_allowance: '', conveyance_allowance: '', defrayal_allowance: '', meal_card: '', bonus: '', other_earning: '', employer_nps: '',
  pf_employee: '', income_tax_tds: '', profession_tax: '', meal_deduction: '', employee_nps_1b: '', other_deduction: '', notes: '',
});

const entryToDraft = (e: SalaryEntry): Draft => ({
  basic: toStr(e.basic),
  hra: toStr(e.hra),
  special_allowance: toStr(e.special_allowance),
  conveyance_allowance: toStr(e.conveyance_allowance),
  defrayal_allowance: toStr(e.defrayal_allowance),
  meal_card: toStr(e.meal_card),
  bonus: toStr(e.bonus),
  other_earning: toStr(e.other_earning),
  employer_nps: toStr(e.employer_nps),
  pf_employee: toStr(e.pf_employee),
  income_tax_tds: toStr(e.income_tax_tds),
  profession_tax: toStr(e.profession_tax),
  meal_deduction: toStr(e.meal_deduction),
  employee_nps_1b: toStr(e.employee_nps_1b),
  other_deduction: toStr(e.other_deduction),
  notes: e.notes ?? '',
});

const draftToInput = (d: Draft) => ({
  basic: toPaise(d.basic),
  hra: toPaise(d.hra),
  special_allowance: toPaise(d.special_allowance),
  conveyance_allowance: toPaise(d.conveyance_allowance),
  defrayal_allowance: toPaise(d.defrayal_allowance),
  meal_card: toPaise(d.meal_card),
  bonus: toPaise(d.bonus),
  other_earning: toPaise(d.other_earning),
  employer_nps: toPaise(d.employer_nps),
  pf_employee: toPaise(d.pf_employee),
  income_tax_tds: toPaise(d.income_tax_tds),
  profession_tax: toPaise(d.profession_tax),
  meal_deduction: toPaise(d.meal_deduction),
  employee_nps_1b: toPaise(d.employee_nps_1b),
  other_deduction: toPaise(d.other_deduction),
  notes: d.notes,
});

export function SalaryRegisterScreen() {
  const { books, period, bump, toast, version } = useStore();
  const dialogs = useDialogs();
  const p = usePeriodKey();
  const months = useMemo(() => fyMonths(period.from, period.to), [period]);
  const [selected, setSelected] = useState<string>(() => months[0] ?? period.from.slice(0, 7));
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [banks, setBanks] = useState<Ledger[]>([]);
  const [bankId, setBankId] = useState<number>(0);

  // Tax settings state
  const [rentText, setRentText] = useState('');
  const [other80cText, setOther80cText] = useState('');
  const [mealExText, setMealExText] = useState('');
  const [isMetro, setIsMetro] = useState(true);
  const [isGovt, setIsGovt] = useState(false);

  // Own / Voluntary NPS Tier-I (u/s 80CCD(1B)) entry state
  const [npsDate, setNpsDate] = useState(() => period.to);
  const [npsAmt, setNpsAmt] = useState('');
  const [npsPran, setNpsPran] = useState('');
  const [npsRef, setNpsRef] = useState('');
  const [npsNotes, setNpsNotes] = useState('');

  // EPF / PF Interest (Rule 9D) entry state
  const [epfDate, setEpfDate] = useState(() => period.to);
  const [epfTaxable, setEpfTaxable] = useState('');
  const [epfExempt, setEpfExempt] = useState('');
  const [epfTds, setEpfTds] = useState('');
  const [epfNotes, setEpfNotes] = useState('');

  const autoMealCap = defaultMealExemptPerMonth(period.from);
  const summary = useLoad(() => salaryTaxSummary(books.db, period.from, period.to), [period, version]);

  useEffect(() => {
    void Promise.all([books.ledgers(), getSalaryTaxSettings(books.db)]).then(([ls, st]) => {
      const bs = ls.filter((l) => /bank|cash/i.test(l.group_name));
      setBanks(bs);
      if (!bankId && bs[0]) setBankId(bs[0].id);
      setRentText(toStr(st.annual_rent_paid));
      setOther80cText(toStr(st.other_80c));
      setMealExText(st.meal_exempt_per_month > 0 ? fmtAmount(st.meal_exempt_per_month, false) : '');
      setIsMetro(!!st.is_metro);
      setIsGovt(!!st.is_govt_employer);
    });
  }, [books, version]);

  useEffect(() => {
    if (!months.includes(selected) && months[0]) setSelected(months[0]);
  }, [months, selected]);

  const byMonth = useMemo(() => new Map((summary?.entries ?? []).map((e) => [e.month, e])), [summary]);

  useEffect(() => {
    const hit = byMonth.get(selected);
    setDraft(hit ? entryToDraft(hit) : emptyDraft());
  }, [selected, byMonth]);

  useScreen({ title: 'Salary Register (Monthly Breakup)', keys: { ...p.key }, buttons: [p.button] });

  const set = (k: keyof Draft, v: string) => setDraft((d) => ({ ...d, [k]: v }));
  const live = salaryTotals(draftToInput(draft));

  const saveMonth = async () => {
    try {
      await upsertSalaryEntry(books.db, { month: selected, ...draftToInput(draft) });
      bump();
      toast(`Salary saved for ${fmtMonth(selected)}`, 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const copyPrev = () => {
    const idx = months.indexOf(selected);
    if (idx <= 0) return toast('No previous month in this period', 'err');
    const prev = byMonth.get(months[idx - 1]);
    if (!prev) return toast(`No saved entry for ${fmtMonth(months[idx - 1])}`, 'err');
    setDraft(entryToDraft(prev));
    toast(`Copied breakup from ${fmtMonth(months[idx - 1])} — click Save Month`, 'ok');
  };

  const fillRest = async () => {
    const idx = months.indexOf(selected);
    if (idx < 0) return;
    const targets = months.slice(idx);
    if (!targets.length) return;
    const ok = await dialogs.confirm(`Copy current breakup into ${targets.length} month(s) (${fmtMonth(targets[0])} → ${fmtMonth(targets[targets.length - 1])})? Existing months will be skipped.`, { title: 'Fill Months', yes: 'Fill', no: 'Cancel' });
    if (!ok) return;
    await upsertSalaryEntry(books.db, { month: selected, ...draftToInput(draft) });
    const added = await fillSalaryMonths(books.db, targets.slice(1), draftToInput(draft), false);
    bump();
    toast(`Saved ${fmtMonth(selected)} and filled ${added} empty month(s)`, 'ok');
  };

  const postJv = async () => {
    if (!bankId) return toast('Select a bank/cash ledger first', 'err');
    try {
      await upsertSalaryEntry(books.db, { month: selected, ...draftToInput(draft) });
      await postSalaryVoucher(books, selected, { bank_ledger_id: bankId });
      bump();
      toast(`Salary Journal posted for ${fmtMonth(selected)}`, 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const saveSettings = async () => {
    try {
      await saveSalaryTaxSettings(books.db, {
        annual_rent_paid: toPaise(rentText),
        other_80c: toPaise(other80cText),
        meal_exempt_per_month: Math.max(0, toPaise(mealExText)),
        is_metro: isMetro ? 1 : 0,
        is_govt_employer: isGovt ? 1 : 0,
      });
      bump();
      toast('Salary tax settings saved', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const removeMonth = async (m: string) => {
    if (!(await dialogs.confirm(`Delete salary entry for ${fmtMonth(m)} ?`, { title: 'Delete', def: false }))) return;
    await deleteSalaryEntry(books, m);
    bump();
    toast('Deleted', 'ok');
  };

  const saveNps = async () => {
    const a = parseAmount(npsAmt);
    if (!a || a <= 0) return toast('Enter a valid NPS contribution amount', 'err');
    try {
      await addNpsContribution(books.db, { contrib_date: npsDate, amount: a, pran: npsPran, ref_no: npsRef, notes: npsNotes });
      setNpsAmt('');
      setNpsRef('');
      setNpsNotes('');
      bump();
      toast('Own NPS contribution saved', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const postNps = async (id: number) => {
    if (!bankId) return toast('Select a bank/cash ledger first', 'err');
    try {
      await postNpsContributionVoucher(books, id, bankId);
      bump();
      toast('NPS Payment voucher posted', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const removeNps = async (id: number) => {
    if (!(await dialogs.confirm('Delete this NPS contribution ?', { title: 'Delete', def: false }))) return;
    await deleteNpsContribution(books, id);
    bump();
    toast('Deleted', 'ok');
  };

  const saveEpfInt = async () => {
    const tax = epfTaxable.trim() ? (parseAmount(epfTaxable) ?? 0) : 0;
    const ex = epfExempt.trim() ? (parseAmount(epfExempt) ?? 0) : 0;
    const tds = epfTds.trim() ? (parseAmount(epfTds) ?? 0) : 0;
    try {
      await addEpfInterestEntry(books.db, { entry_date: epfDate, taxable_interest: tax, exempt_interest: ex, tds_amount: tds, notes: epfNotes });
      setEpfTaxable('');
      setEpfExempt('');
      setEpfTds('');
      setEpfNotes('');
      bump();
      toast('EPF interest entry saved', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const postEpf = async (id: number) => {
    try {
      await postEpfInterestVoucher(books, id);
      bump();
      toast('EPF Interest Journal posted', 'ok');
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };

  const removeEpf = async (id: number) => {
    if (!(await dialogs.confirm('Delete this EPF interest entry ?', { title: 'Delete', def: false }))) return;
    await deleteEpfInterestEntry(books, id);
    bump();
    toast('Deleted', 'ok');
  };

  const field = (label: string, key: keyof Draft, hint?: string) => (
    <div className="flex items-center justify-between gap-2 py-0.5">
      <label className="text-xs">{label}{hint && <span className="ml-1 text-[10px] italic text-tb-muted">{hint}</span>}</label>
      <input className="tb-input w-28 text-right tabular-nums" placeholder="0.00" value={draft[key]} onChange={(e) => set(key, e.target.value)} />
    </div>
  );

  const curEntry = byMonth.get(selected);

  return (
    <Frame title="Monthly Salary Register (Earnings, Deductions, NPS & Pluxee)" subtitle={`${fmtDate(period.from)} to ${fmtDate(period.to)}`}>
      {/* Month selector pills */}
      <div className="mb-3 flex flex-wrap gap-1">
        {months.map((m) => {
          const has = byMonth.has(m);
          const active = m === selected;
          return (
            <button
              key={m}
              onClick={() => setSelected(m)}
              className={`cursor-pointer border px-2.5 py-1 text-xs ${active ? 'border-tb-ink bg-tb-top font-bold text-white' : has ? 'border-green-700 bg-green-50 font-bold text-green-900' : 'border-tb-line bg-white text-tb-muted'}`}
            >
              {fmtMonth(m)}{has ? ' ✓' : ''}
            </button>
          );
        })}
      </div>

      {/* Payslip-style entry form */}
      <div className="mb-3 max-w-4xl border border-tb-ink bg-tb-paper p-3">
        <div className="mb-2 flex items-center justify-between border-b border-tb-ink pb-1">
          <span className="text-[14px] font-bold">Payslip Entry — {fmtMonth(selected)}{curEntry?.voucher_id ? ' (JV Posted)' : ''}</span>
          <div className="flex gap-2 text-xs">
            <button className="cursor-pointer border border-tb-ink bg-white px-2.5 py-0.5" onClick={copyPrev}>Copy Prev Month</button>
            <button className="cursor-pointer border border-tb-ink bg-white px-2.5 py-0.5" onClick={() => void fillRest()}>Fill Remaining FY</button>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-6">
          <div>
            <div className="mb-1 border-b border-tb-line text-xs font-bold uppercase tracking-wide">Earnings</div>
            {field('BASIC', 'basic')}
            {field('H.R.A', 'hra')}
            {field('SPECIAL ALLOWANCE', 'special_allowance')}
            {field('CONVEYANCE ALLOWANCE', 'conveyance_allowance')}
            {field('DEFRAYAL ALLOWANCE', 'defrayal_allowance')}
            {field('MEAL CARD (Pluxee/Sodexo)', 'meal_card')}
            {field('BONUS / VARIABLE', 'bonus')}
            {field('OTHER EARNING', 'other_earning')}
            <div className="mt-1 flex justify-between border-y border-tb-ink py-1 text-[13px] font-bold">
              <span>TOTAL EARNING</span>
              <span className="tabular-nums">₹{fmtSigned(live.total_earning)}</span>
            </div>
            <div className="mt-2 border-t border-dashed border-tb-line pt-1">
              {field('EMPLOYER NPS (80CCD(2))', 'employer_nps', 'exempt CTC, up to 14% Basic')}
            </div>
          </div>
          <div>
            <div className="mb-1 border-b border-tb-line text-xs font-bold uppercase tracking-wide">Deductions</div>
            {field('P.F. (Employee)', 'pf_employee', '80C')}
            {field('INCOME TAX (TDS)', 'income_tax_tds', 'u/s 192')}
            {field('PROFESSION TAX', 'profession_tax', '16(iii)')}
            {field('MEAL DEDUCTION (Pluxee)', 'meal_deduction')}
            {field('NPS EMPLOYEE (80CCD(1B))', 'employee_nps_1b', 'Old max ₹50k')}
            {field('OTHER DEDUCTION', 'other_deduction')}
            <div className="mt-1 flex justify-between border-y border-tb-ink py-1 text-[13px] font-bold">
              <span>TOTAL DEDUCTION</span>
              <span className="tabular-nums">₹{fmtSigned(live.total_deduction)}</span>
            </div>
            <div className="mt-2 flex justify-between border-y-[3px] border-double border-tb-ink bg-white px-2 py-1 text-[14px] font-bold">
              <span>NET PAY</span>
              <span className="tabular-nums">₹{fmtSigned(live.net_pay)}</span>
            </div>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
          <input className="tb-input w-56" placeholder="Notes (optional)" value={draft.notes} onChange={(e) => set('notes', e.target.value)} />
          <label className="flex items-center gap-1">Bank:
            <select className="tb-input" value={bankId} onChange={(e) => setBankId(Number(e.target.value))}>
              {banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
          <div className="ml-auto flex gap-2">
            <button className="cursor-pointer border border-tb-ink bg-white px-3 py-1" onClick={() => void postJv()}>Post Salary JV</button>
            <button className="cursor-pointer border border-tb-ink bg-tb-top px-4 py-1 font-bold text-white" onClick={() => void saveMonth()}>Save Month</button>
          </div>
        </div>
      </div>

      {/* Annual Tax Settings strip */}
      <div className="mb-3 flex max-w-4xl flex-wrap items-center gap-4 border border-tb-line bg-white px-3 py-2 text-xs">
        <span className="font-bold">Exemption Settings:</span>
        <label className="flex items-center gap-1">Annual Rent Paid ₹<input className="tb-input w-24 text-right" value={rentText} onChange={(e) => setRentText(e.target.value)} /></label>
        <label className="flex items-center gap-1">Other 80C ₹<input className="tb-input w-24 text-right" value={other80cText} onChange={(e) => setOther80cText(e.target.value)} /></label>
        <label className="flex items-center gap-1">
          Pluxee Exempt/mo ₹
          <input
            className="tb-input w-24 text-right"
            placeholder={`Auto ${fmtAmount(autoMealCap, false)}`}
            value={mealExText}
            onChange={(e) => setMealExText(e.target.value)}
          />
          {period.from >= '2026-04-01' && summary?.effective_meal_exempt_per_month === 2200_00 && (
            <button
              type="button"
              className="cursor-pointer border-0 bg-transparent text-tb-accent underline"
              onClick={async () => {
                setMealExText('');
                await saveSalaryTaxSettings(books.db, { meal_exempt_per_month: 0 });
                bump();
                toast('Updated Pluxee cap to Auto (₹8,800/mo, Rule 15(5)(a))', 'ok');
              }}
            >
              Use ₹8,800 (FY 26-27)
            </button>
          )}
        </label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={isMetro} onChange={(e) => setIsMetro(e.target.checked)} /> Metro</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={isGovt} onChange={(e) => setIsGovt(e.target.checked)} /> Govt Employer</label>
        <button className="ml-auto cursor-pointer border border-tb-ink bg-tb-paper px-3 py-0.5 font-bold" onClick={() => void saveSettings()}>Save Settings</button>
      </div>

      {/* 12-Month Summary Table */}
      <table className="w-full text-xs">
        <thead>
          <tr>
            <th className={`${th} text-left`}>Month</th>
            <th className={`${th} text-right`}>Basic</th>
            <th className={`${th} text-right`}>HRA</th>
            <th className={`${th} text-right`}>Allowances</th>
            <th className={`${th} text-right`}>Meal Card</th>
            <th className={`${th} text-right`}>Total Earn</th>
            <th className={`${th} text-right`}>PF</th>
            <th className={`${th} text-right`}>TDS</th>
            <th className={`${th} text-right`}>PT</th>
            <th className={`${th} text-right`}>NPS (Emp/Er)</th>
            <th className={`${th} text-right`}>Net Pay</th>
            <th className={th} />
          </tr>
        </thead>
        <tbody>
          {(summary?.entries ?? []).map((e) => {
            const tot = salaryTotals(e);
            const allow = e.special_allowance + e.conveyance_allowance + e.defrayal_allowance + e.bonus + e.other_earning;
            return (
              <tr key={e.month} className="cursor-pointer border-b border-tb-line/50 hover:bg-tb-sel/40" onClick={() => setSelected(e.month)}>
                <td className="px-2 font-bold">{fmtMonth(e.month)}</td>
                <td className="px-2 text-right tabular-nums">{fmtSigned(e.basic)}</td>
                <td className="px-2 text-right tabular-nums">{fmtSigned(e.hra)}</td>
                <td className="px-2 text-right tabular-nums">{fmtSigned(allow)}</td>
                <td className="px-2 text-right tabular-nums">{fmtSigned(e.meal_card)}</td>
                <td className="px-2 text-right font-bold tabular-nums">{fmtSigned(tot.total_earning)}</td>
                <td className="px-2 text-right tabular-nums">{fmtSigned(e.pf_employee)}</td>
                <td className="px-2 text-right tabular-nums">{fmtSigned(e.income_tax_tds)}</td>
                <td className="px-2 text-right tabular-nums">{fmtSigned(e.profession_tax)}</td>
                <td className="px-2 text-right tabular-nums">{fmtSigned(e.employee_nps_1b)} / {fmtSigned(e.employer_nps)}</td>
                <td className="px-2 text-right font-bold tabular-nums">{fmtSigned(tot.net_pay)}</td>
                <td className="px-2 text-right" onClick={(ev) => ev.stopPropagation()}>
                  <button className="cursor-pointer border-0 bg-transparent text-red-700 underline" onClick={() => void removeMonth(e.month)}>Del</button>
                </td>
              </tr>
            );
          })}
          {summary && (
            <tr className="font-bold">
              <td className="border-y-[3px] border-double border-tb-ink px-2">FY Total ({summary.months_count}m)</td>
              <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtSigned(summary.totals.basic)}</td>
              <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtSigned(summary.totals.hra)}</td>
              <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtSigned(summary.totals.special_allowance + summary.totals.conveyance_allowance + summary.totals.defrayal_allowance + summary.totals.bonus + summary.totals.other_earning)}</td>
              <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtSigned(summary.totals.meal_card)}</td>
              <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtSigned(summary.totals.total_earning)}</td>
              <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtSigned(summary.totals.pf_employee)}</td>
              <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtSigned(summary.totals.income_tax_tds)}</td>
              <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtSigned(summary.totals.profession_tax)}</td>
              <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtSigned(summary.totals.employee_nps_1b)} / {fmtSigned(summary.totals.employer_nps)}</td>
              <td className="border-y-[3px] border-double border-tb-ink px-2 text-right tabular-nums">{fmtSigned(summary.totals.net_pay)}</td>
              <td className="border-y-[3px] border-double border-tb-ink" />
            </tr>
          )}
        </tbody>
      </table>
      {summary && summary.totals.total_earning > 0 && (
        <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 border-t border-tb-line pt-1 text-xs text-tb-muted">
          <span>New Regime Taxable Salary: <b className="text-tb-ink">₹{fmtAmount(summary.new_regime.taxable_salary, false)}</b> (Pluxee Ex ₹{fmtAmount(summary.new_regime.meal_exempt, false)}, Std Ded ₹{fmtAmount(summary.new_regime.std_deduction, false)})</span>
          <span>Old Regime Taxable Salary: <b className="text-tb-ink">₹{fmtAmount(summary.old_regime.taxable_salary, false)}</b> (HRA Ex ₹{fmtAmount(summary.old_regime.hra_exempt, false)}, Pluxee Ex ₹{fmtAmount(summary.old_regime.meal_exempt, false)}, PT ₹{fmtAmount(summary.old_regime.profession_tax_ded, false)})</span>
          <span>Old 80C (PF+Other): <b className="text-tb-ink">₹{fmtAmount(summary.old_regime.pf_and_other_80c, false)}</b> · 80CCD(1B): <b className="text-tb-ink">₹{fmtAmount(summary.old_regime.nps_80ccd1b, false)}</b> (Payroll ₹{fmtAmount(summary.totals.employee_nps_1b, false)} + Own ₹{fmtAmount(summary.nps_own.total, false)})</span>
        </div>
      )}

      {/* Own / Voluntary NPS Tier-I (u/s 80CCD(1B)) & EPF Taxable Interest (Rule 9D) */}
      <div className="mt-4 grid max-w-4xl grid-cols-2 gap-3 text-xs">
        <div className="border border-tb-line bg-tb-paper p-3">
          <div className="mb-1 border-b border-tb-ink font-bold">Own / Voluntary NPS Tier-I (u/s 80CCD(1B), max ₹50,000)</div>
          <p className="mb-2 text-[11px] text-tb-muted">
            Record direct NPS contributions outside payroll. Claimed under <b>Old Regime only</b> (combined with payroll NPS, capped at ₹50,000), and retained for your records even if filing under New Regime.
          </p>
          <div className="grid grid-cols-2 gap-2">
            <label>Date<input type="date" className="tb-input mt-0.5 w-full" value={npsDate} onChange={(e) => setNpsDate(e.target.value)} /></label>
            <label>Amount (₹)<input className="tb-input mt-0.5 w-full text-right" placeholder="50000" value={npsAmt} onChange={(e) => setNpsAmt(e.target.value)} /></label>
            <label>PRAN (optional)<input className="tb-input mt-0.5 w-full" placeholder="12-digit PRAN" value={npsPran} onChange={(e) => setNpsPran(e.target.value)} /></label>
            <label>Ref / Ack No.<input className="tb-input mt-0.5 w-full" placeholder="Optional" value={npsRef} onChange={(e) => setNpsRef(e.target.value)} /></label>
          </div>
          <div className="mt-2 flex items-center gap-2">
            <input className="tb-input flex-1" placeholder="Notes (optional)" value={npsNotes} onChange={(e) => setNpsNotes(e.target.value)} />
            <button className="cursor-pointer border border-tb-ink bg-tb-top px-3 py-1 font-bold text-white" onClick={() => void saveNps()}>Save NPS</button>
          </div>
          {(summary?.nps_own.entries ?? []).length > 0 && (
            <table className="mt-2 w-full bg-white">
              <tbody>
                {summary!.nps_own.entries.map((r) => (
                  <tr key={r.id} className="border-t border-tb-line/50">
                    <td className="px-1.5 py-0.5">{fmtDate(r.contrib_date)}</td>
                    <td className="px-1.5 py-0.5 text-tb-muted">{[r.pran, r.ref_no, r.notes].filter(Boolean).join(' · ') || 'Tier-I'}</td>
                    <td className="px-1.5 py-0.5 text-right font-bold tabular-nums">₹{fmtAmount(r.amount, false)}</td>
                    <td className="px-1.5 py-0.5 text-right whitespace-nowrap">
                      <button className="mr-1.5 cursor-pointer border-0 bg-transparent text-green-800 underline" onClick={() => void postNps(r.id)}>{r.voucher_id ? 'Re-post' : 'Post JV'}</button>
                      <button className="cursor-pointer border-0 bg-transparent text-red-700 underline" onClick={() => void removeNps(r.id)}>Del</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="border border-tb-line bg-tb-paper p-3">
          <div className="mb-1 border-b border-tb-ink font-bold">EPF / PF Interest &amp; Rule 9D Taxable Bucket</div>
          {summary && (
            <div className={`mb-2 border px-2 py-1 text-[11px] ${summary.epf_rule9d.threshold_crossed ? 'border-amber-600 bg-amber-50 text-amber-900' : 'border-tb-line bg-white text-tb-muted'}`}>
              FY Employee PF: <b>₹{fmtAmount(summary.epf_rule9d.employee_contrib, false)}</b> / ₹2,50,000 limit
              {summary.epf_rule9d.threshold_crossed ? (
                <> — <b>Excess ₹{fmtAmount(summary.epf_rule9d.excess_contrib, false)}</b> (interest on excess is <b>taxable annually</b> at slab rate in BOTH regimes!)</>
              ) : (
                <> — within ₹2.5L limit (₹5L if no employer contributes, e.g. GPF). Prior-year excess balance interest remains taxable annually under Rule 9D.</>
              )}
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <label>Date<input type="date" className="tb-input mt-0.5 w-full" value={epfDate} onChange={(e) => setEpfDate(e.target.value)} /></label>
            <label>Taxable EPF Int. (₹)<input className="tb-input mt-0.5 w-full text-right" placeholder="From EPFO / AIS" value={epfTaxable} onChange={(e) => setEpfTaxable(e.target.value)} /></label>
            <label>Exempt EPF Int. (₹)<input className="tb-input mt-0.5 w-full text-right" placeholder="Optional record" value={epfExempt} onChange={(e) => setEpfExempt(e.target.value)} /></label>
            <label>EPF TDS (₹, &gt;₹5k)<input className="tb-input mt-0.5 w-full text-right" placeholder="10% / 20%" value={epfTds} onChange={(e) => setEpfTds(e.target.value)} /></label>
          </div>
          <div className="mt-2 flex items-center gap-2">
            <input className="tb-input flex-1" placeholder="Notes (e.g. FY26 EPFO passbook)" value={epfNotes} onChange={(e) => setEpfNotes(e.target.value)} />
            <button className="cursor-pointer border border-tb-ink bg-tb-top px-3 py-1 font-bold text-white" onClick={() => void saveEpfInt()}>Save EPF Int</button>
          </div>
          {(summary?.epf_rule9d.interest.entries ?? []).length > 0 && (
            <table className="mt-2 w-full bg-white">
              <tbody>
                {summary!.epf_rule9d.interest.entries.map((r) => (
                  <tr key={r.id} className="border-t border-tb-line/50">
                    <td className="px-1.5 py-0.5">{fmtDate(r.entry_date)}</td>
                    <td className="px-1.5 py-0.5 text-right tabular-nums">Tax <b>₹{fmtAmount(r.taxable_interest, false)}</b>{r.exempt_interest > 0 ? ` · Ex ₹${fmtAmount(r.exempt_interest, false)}` : ''}{r.tds_amount > 0 ? ` · TDS ₹${fmtAmount(r.tds_amount, false)}` : ''}</td>
                    <td className="px-1.5 py-0.5 text-right whitespace-nowrap">
                      <button className="mr-1.5 cursor-pointer border-0 bg-transparent text-green-800 underline" onClick={() => void postEpf(r.id)}>{r.voucher_id ? 'Re-post' : 'Post JV'}</button>
                      <button className="cursor-pointer border-0 bg-transparent text-red-700 underline" onClick={() => void removeEpf(r.id)}>Del</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </Frame>
  );
}
