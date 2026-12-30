import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ASSET_TYPES,
  TAXABILITY_KINDS,
  createGodown,
  createStockGroup,
  COSTING_METHODS,
  createStockCategory,
  createStockItem,
  deleteGodown,
  deleteStockCategory,
  deleteStockGroup,
  deleteUnit,
  stockCategories,
  type StockCategory,
  createUnit,
  deleteStockItem,
  fmtAmount,
  fmtDate,
  fmtQty,
  godowns,
  isInvestmentItem,
  parseQty,
  stockGroups,
  stockItem,
  stockItemVouchers,
  stockItems,
  stockSummary,
  units,
  updateStockCategory,
  updateStockGroup,
  updateStockItem,
  updateUnit,
  type Godown,
  type Ledger,
  type StockGroup,
  type StockItem,
  type Unit, THIRD_PARTY_KINDS, updateGodown } from '@tallybook/core';
import { Form, type FieldDef, type FormHandle } from '../ui/Form.tsx';
import type { Opt } from '../ui/PickerInput.tsx';
import { useScreen } from '../registry.ts';
import { useStore } from '../store.tsx';
import { useNav } from '../nav.tsx';
import { BomListScreen } from './Manufacturing.tsx';
import { useDialogs } from '../ui/Dialogs.tsx';
import { SelectList } from './SelectList.tsx';
import { Frame, th, rowCls, useLoad, usePeriodKey, useSel } from './Reports.tsx';
import { VoucherScreen } from './Voucher.tsx';
import { GST_RATES_BP, rateLabel } from '../lib.ts';

function useList<T>(fn: () => Promise<T[]>): T[] {
  const { version } = useStore();
  const [rows, setRows] = useState<T[]>([]);
  useEffect(() => void fn().then(setRows), [version]);
  return rows;
}

function SimpleMaster({
  title,
  fields,
  onSave,
  onDelete,
}: {
  title: string;
  fields: FieldDef[];
  onSave: (v: Record<string, unknown>) => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const { bump, toast } = useStore();
  const nav = useNav();
  const dialogs = useDialogs();
  const form = useRef<FormHandle>(null);
  const save = async () => {
    const v = form.current?.submit();
    if (!v) return;
    try {
      await onSave(v);
      bump();
      toast(`${title.replace(/ (Creation|Alteration)$/, '')} saved`, 'ok');
      nav.pop();
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };
  const remove = async () => {
    if (!onDelete || !(await dialogs.confirm('Delete ?', { title: 'Delete', def: false }))) return;
    try {
      await onDelete();
      bump();
      toast('Deleted', 'ok');
      nav.pop();
    } catch (e) {
      toast((e as Error).message, 'err');
    }
  };
  useScreen({
    title,
    noPeriod: true,
    keys: { 'Ctrl+A': () => void save(), 'Alt+D': onDelete ? () => void remove() : () => false },
    buttons: [{ key: 'Ctrl+A', label: 'Accept', run: () => void save() }, ...(onDelete ? [{ key: 'Alt+D', label: 'Delete', run: () => void remove() }] : [])],
  });
  return (
    <div className="max-w-xl">
      <Form ref={form} fields={fields} onDone={() => void save()} />
    </div>
  );
}

export function UnitForm({ id }: { id?: number } = {}) {
  const { books } = useStore();
  const list = useList<Unit>(() => units(books.db));
  const cur = id ? list.find((u) => u.id === id) : undefined;
  if (id && !cur) return null;
  return (
    <SimpleMaster
      title={id ? 'Unit Alteration' : 'Unit Creation'}
      fields={[
        { key: 'symbol', label: 'Symbol', kind: 'text', required: true, initial: cur?.symbol },
        { key: 'formal', label: 'Formal name', kind: 'text', initial: cur?.formal_name },
        { key: 'uqc', label: 'Unit Quantity Code (UQC)', kind: 'upper', maxLength: 20, initial: cur?.uqc },
        { key: 'dec', label: 'Number of decimal places', kind: 'text', initial: String(cur?.decimals ?? 0) },
      ]}
      onSave={async (v) => {
        const input = { symbol: String(v.symbol), formal_name: String(v.formal), uqc: String(v.uqc ?? ''), decimals: Number(v.dec) || 0 };
        if (id) await updateUnit(books.db, id, input);
        else await createUnit(books.db, input);
      }}
      onDelete={id ? () => deleteUnit(books.db, id) : undefined}
    />
  );
}

export function UnitAlterList() {
  const { books } = useStore();
  const nav = useNav();
  const list = useList<Unit>(() => units(books.db));
  return <SelectList title="Unit Alteration" heading="List of Units" popOnSelect items={list.map((u) => ({ id: u.id, label: u.symbol, sub: u.formal_name || u.uqc }))} onSelect={(i) => nav.push(<UnitForm id={Number(i.id)} />)} onCreate={() => nav.push(<UnitForm />)} />;
}

export function StockGroupForm({ id }: { id?: number } = {}) {
  const { books } = useStore();
  const groups = useList<StockGroup>(() => stockGroups(books.db));
  const cur = id ? groups.find((g) => g.id === id) : undefined;
  if (id && !cur) return null;
  const opts: Opt[] = [{ id: 0, label: 'Primary' }, ...groups.filter((g) => g.id !== id).map((g) => ({ id: g.id, label: g.name }))];
  return (
    <SimpleMaster
      title={id ? 'Stock Group Alteration' : 'Stock Group Creation'}
      fields={[
        { key: 'name', label: 'Name', kind: 'text', required: true, initial: cur?.name },
        { key: 'alias', label: '(alias)', kind: 'text', initial: cur?.alias },
        { key: 'parent', label: 'Under', kind: 'picker', title: 'Stock Groups', options: opts, initial: opts.find((o) => o.id === (cur?.parent_id ?? 0)) ?? opts[0], required: true },
      ]}
      onSave={async (v) => {
        const input = { name: String(v.name), alias: String(v.alias), parent_id: Number(v.parent) || null };
        if (id) await updateStockGroup(books.db, id, input);
        else await createStockGroup(books.db, input);
      }}
      onDelete={id ? () => deleteStockGroup(books.db, id) : undefined}
    />
  );
}

export function StockGroupAlterList() {
  const { books } = useStore();
  const nav = useNav();
  const list = useList<StockGroup>(() => stockGroups(books.db));
  return <SelectList title="Stock Group Alteration" heading="List of Stock Groups" popOnSelect items={list.map((g) => ({ id: g.id, label: g.name }))} onSelect={(i) => nav.push(<StockGroupForm id={Number(i.id)} />)} onCreate={() => nav.push(<StockGroupForm />)} />;
}

export function StockCategoryForm({ id }: { id?: number } = {}) {
  const { books } = useStore();
  const list = useList<StockCategory>(() => stockCategories(books.db));
  const cur = id ? list.find((c) => c.id === id) : undefined;
  if (id && !cur) return null;
  const opts: Opt[] = [{ id: 0, label: 'Primary' }, ...list.filter((c) => c.id !== id).map((c) => ({ id: c.id, label: c.name }))];
  return (
    <SimpleMaster
      title={id ? 'Stock Category Alteration' : 'Stock Category Creation'}
      fields={[
        { key: 'name', label: 'Name', kind: 'text', required: true, initial: cur?.name },
        { key: 'parent', label: 'Under', kind: 'picker', title: 'Stock Categories', options: opts, initial: opts.find((o) => o.id === (cur?.parent_id ?? 0)) ?? opts[0], required: true },
      ]}
      onSave={async (v) => {
        const input = { name: String(v.name), parent_id: Number(v.parent) || null };
        if (id) await updateStockCategory(books.db, id, input);
        else await createStockCategory(books.db, input);
      }}
      onDelete={id ? () => deleteStockCategory(books.db, id) : undefined}
    />
  );
}

export function StockCategoryAlterList() {
  const { books } = useStore();
  const nav = useNav();
  const list = useList<StockCategory>(() => stockCategories(books.db));
  return <SelectList title="Stock Category Alteration" heading="List of Stock Categories" popOnSelect items={list.map((c) => ({ id: c.id, label: c.name }))} onSelect={(i) => nav.push(<StockCategoryForm id={Number(i.id)} />)} onCreate={() => nav.push(<StockCategoryForm />)} />;
}

export function GodownForm({ id }: { id?: number } = {}) {
  const { books, company } = useStore();
  const list = useList<Godown>(() => godowns(books.db));
  const cur = id ? list.find((g) => g.id === id) : undefined;
  if (id && !cur) return null;
  const opts: Opt[] = [{ id: 0, label: 'Primary' }, ...list.filter((g) => g.id !== id).map((g) => ({ id: g.id, label: g.name }))];
  const tpOpts: Opt[] = THIRD_PARTY_KINDS.map((k, i) => ({ id: i, label: k }));
  return (
    <SimpleMaster
      title={id ? 'Godown Alteration' : 'Godown Creation'}
      fields={[
        { key: 'name', label: 'Name', kind: 'text', required: true, initial: cur?.name },
        { key: 'parent', label: 'Under', kind: 'picker', title: 'Godowns', options: opts, initial: opts.find((o) => o.id === (cur?.parent_id ?? 0)) ?? opts[0], required: true },
        ...(company?.job_work_enabled
          ? [{ key: 'third_party', label: 'Job Work stock type', kind: 'picker' as const, title: 'Stock Types', options: tpOpts, initial: tpOpts[cur?.third_party ?? 0] }]
          : []),
      ]}
      onSave={async (v) => {
        const input = { name: String(v.name), parent_id: Number(v.parent) || null, third_party: Number(v.third_party) || 0 };
        if (id) await updateGodown(books.db, id, input);
        else await createGodown(books.db, input);
      }}
      onDelete={id ? () => deleteGodown(books.db, id) : undefined}
    />
  );
}

export function GodownAlterList() {
  const { books } = useStore();
  const nav = useNav();
  const list = useList<Godown>(() => godowns(books.db));
  return <SelectList title="Godown Alteration" heading="List of Godowns" popOnSelect items={list.map((g) => ({ id: g.id, label: g.name }))} onSelect={(i) => nav.push(<GodownForm id={Number(i.id)} />)} onCreate={() => nav.push(<GodownForm />)} />;
}

export function StockItemForm({ id, presetName }: { id?: number; presetName?: string }) {
  const { books, company } = useStore();
  const nav = useNav();
  const allUnits = useList<Unit>(() => units(books.db));
  const groups = useList<StockGroup>(() => stockGroups(books.db));
  const cats = useList<StockCategory>(() => stockCategories(books.db));
  const allLedgers = useList<Ledger>(() => books.ledgers());
  const [cur, setCur] = useState<StockItem | null | undefined>(id ? undefined : null);
  useEffect(() => {
    if (id) void stockItem(books.db, id).then(setCur);
  }, [books, id]);
  if (cur === undefined || !allUnits.length) return null;
  const unitOpts: Opt[] = allUnits.map((u) => ({ id: u.id, label: u.symbol, sub: u.formal_name }));
  const groupOpts: Opt[] = [{ id: 0, label: 'Primary' }, ...groups.map((g) => ({ id: g.id, label: g.name }))];
  const catOpts: Opt[] = [{ id: 0, label: 'Not Applicable' }, ...cats.map((c) => ({ id: c.id, label: c.name }))];
  const altOpts: Opt[] = [{ id: 0, label: 'Not Applicable' }, ...allUnits.map((u) => ({ id: u.id, label: u.symbol, sub: u.formal_name }))];
  const invLedgerOpts: Opt[] = [{ id: 0, label: 'Not Applicable' }, ...allLedgers.filter((l) => /investment/i.test(l.group_name)).map((l) => ({ id: l.id, label: l.name, sub: l.group_name }))];
  const pk = (title: string, key: string, list: string[], val: string | undefined, label: string, extra: Partial<FieldDef> = {}): FieldDef => ({ key, label, kind: 'picker', title, options: list.map((n) => ({ id: n, label: n })), initial: val ? { id: val, label: val } : undefined, ...extra });
  const rateOpts: Opt[] = GST_RATES_BP.map((r) => ({ id: r, label: rateLabel(r) }));
  const fields: FieldDef[] = [
    { key: 'name', label: 'Name', kind: 'text', required: true, initial: cur?.name ?? presetName },
    { key: 'alias', label: '(alias)', kind: 'text', initial: cur?.alias },
    { key: 'part_no', label: 'Part no.', kind: 'text', initial: cur?.part_no },
    { key: 'group', label: 'Under', kind: 'picker', title: 'Stock Groups', options: groupOpts, initial: groupOpts.find((g) => g.id === (cur?.group_id ?? 0)), required: true },
    { key: 'category', label: 'Category', kind: 'picker', title: 'Stock Categories', options: catOpts, initial: catOpts.find((c) => c.id === (cur?.category_id ?? 0)), required: true },
    { key: 'unit', label: 'Units', kind: 'picker', title: 'Units', options: unitOpts, initial: unitOpts.find((u) => u.id === (cur?.unit_id ?? 1)), required: true },
    { key: 'alt_unit', label: 'Alternate units', kind: 'picker', title: 'Units', options: altOpts, initial: altOpts.find((u) => u.id === (cur?.alt_unit_id ?? 0)), required: true },
    { key: 'alt_conv', label: 'Conversion (1 alternate unit = base units)', kind: 'text', initial: cur?.alt_conversion ? fmtQty(cur.alt_conversion) : '', visible: (v) => !!v.alt_unit },
    pk('Asset Type', 'asset_type', [...ASSET_TYPES], cur?.asset_type || 'Goods', 'Asset type', { required: true, heading: 'Classification / Investment' }),
    { key: 'isin', label: 'ISIN / Scrip code', kind: 'upper', maxLength: 30, initial: cur?.isin, visible: (v) => v.asset_type && v.asset_type !== 'Goods' },
    { key: 'inv_ledger_id', label: 'Default investment ledger', kind: 'picker', title: 'Investment Ledgers', options: invLedgerOpts, initial: invLedgerOpts.find((l) => l.id === (cur?.inv_ledger_id ?? 0)) ?? invLedgerOpts[0], visible: (v) => v.asset_type && v.asset_type !== 'Goods' },
    { key: 'lt_holding_days', label: 'LTCG holding days (0 = statutory rule)', kind: 'text', initial: cur?.lt_holding_days ? String(cur.lt_holding_days) : '0', visible: (v) => v.asset_type && v.asset_type !== 'Goods' },
    pk('Costing Methods', 'costing_method', [...COSTING_METHODS], cur?.costing_method || 'Avg Cost', 'Costing method', { required: true }),
    pk('Market Valuation Methods', 'market_method', ['Not Applicable', 'Average Price', 'Last Sale Price', 'Last Purchase Price'], cur?.market_method || 'Not Applicable', 'Market valuation method', { required: true }),
    { key: 'set_bom', label: id ? 'Alter Components (BOM)' : 'Set Components (BOM)', kind: 'toggle', initial: false },
    { key: 'maintain_batches', label: 'Maintain in batches', kind: 'toggle', initial: !!cur?.maintain_batches },
    { key: 'track_expiry', label: 'Track date of manufacturing / expiry', kind: 'toggle', initial: !!cur?.track_expiry, visible: (v) => !!v.maintain_batches },
    { key: 'enable_cost_tracking', label: 'Enable cost tracking', kind: 'toggle', initial: !!cur?.enable_cost_tracking },
    { key: 'reorder', label: 'Reorder level', kind: 'text', initial: cur?.reorder_qty ? fmtQty(cur.reorder_qty) : '' },
    { key: 'min_order', label: 'Minimum order quantity', kind: 'text', initial: cur?.min_order_qty ? fmtQty(cur.min_order_qty) : '' },
    { key: 'std_cost', label: 'Standard cost', kind: 'amount', initial: cur?.standard_cost || undefined },
    { key: 'description', label: 'Description', kind: 'text', initial: cur?.description },
    { key: 'notes', label: 'Notes', kind: 'text', initial: cur?.notes },
    ...(company?.gst_enabled
      ? ([
          { key: 'hsn', label: 'HSN/SAC', kind: 'text', initial: cur?.hsn_sac, heading: 'Statutory details' },
          pk('Taxability', 'taxability', [...TAXABILITY_KINDS], cur?.taxability || 'Taxable', 'GST taxability', { required: true }),
          { key: 'rate', label: 'GST rate', kind: 'picker', title: 'GST Rates', options: rateOpts, initial: rateOpts.find((r) => r.id === (cur?.rate_bp ?? 0)), required: true, visible: (v) => !v.taxability || v.taxability === 'Taxable' },
        ] as FieldDef[])
      : []),
    { key: 'qty', label: 'Quantity', kind: 'text', initial: cur?.opening_qty ? fmtQty(cur.opening_qty) : '', heading: 'Opening balance' },
    { key: 'opening_buy_date', label: 'Acquisition date (for FIFO/LTCG)', kind: 'date', initial: cur?.opening_buy_date || '', visible: (v) => v.asset_type && v.asset_type !== 'Goods' },
    { key: 'rate_each', label: 'Rate', kind: 'amount', initial: cur?.opening_rate || undefined },
    { key: 'value', label: 'Value', kind: 'amount', initial: cur?.opening_value || undefined },
    { key: 'price', label: 'Standard selling price', kind: 'amount', initial: cur?.standard_price || undefined, heading: 'Pricing' },
  ];
  return (
    <SimpleMaster
      title={id ? 'Stock Item Alteration' : 'Stock Item Creation'}
      fields={fields}
      onSave={async (v) => {
        const qty = parseQty(String(v.qty || '0'));
        if (qty === null) throw new Error('Quantity: enter a valid number');
        const rate = Number(v.rate_each) || 0;
        const value = Number(v.value) || Math.round((qty * rate) / 1000);
        const assetType = String(v.asset_type || 'Goods');
        const taxability = String(v.taxability || 'Taxable');
        const isInv = assetType !== 'Goods';
        const input = {
          name: String(v.name),
          alias: String(v.alias),
          group_id: Number(v.group) || null,
          unit_id: Number(v.unit),
          category_id: Number(v.category) || null,
          alt_unit_id: Number(v.alt_unit) || 0,
          alt_conversion: parseQty(String(v.alt_conv || '0')) ?? 0,
          asset_type: assetType,
          isin: isInv ? String(v.isin ?? '') : '',
          inv_ledger_id: isInv ? (Number(v.inv_ledger_id) || 0) : 0,
          lt_holding_days: isInv ? Math.max(0, Math.trunc(Number(v.lt_holding_days) || 0)) : 0,
          costing_method: isInv && !id && String(v.costing_method || 'Avg Cost') === 'Avg Cost' ? 'FIFO' : String(v.costing_method || 'Avg Cost'),
          market_method: String(v.market_method || ''),
          maintain_batches: v.maintain_batches ? 1 : 0,
          track_expiry: v.track_expiry ? 1 : 0,
          enable_cost_tracking: v.enable_cost_tracking ? 1 : 0,
          reorder_qty: parseQty(String(v.reorder || '0')) ?? 0,
          min_order_qty: parseQty(String(v.min_order || '0')) ?? 0,
          standard_cost: Number(v.std_cost) || 0,
          part_no: String(v.part_no ?? ''),
          description: String(v.description ?? ''),
          notes: String(v.notes ?? ''),
          hsn_sac: String(v.hsn ?? ''),
          taxability,
          rate_bp: taxability === 'Taxable' ? Number(v.rate ?? 0) : 0,
          opening_qty: qty,
          opening_buy_date: isInv ? String(v.opening_buy_date ?? '') : '',
          opening_rate: rate,
          opening_value: value,
          standard_price: Number(v.price) || 0,
        };
        const savedId = id ? (await updateStockItem(books.db, id, input), id) : (await createStockItem(books.db, input)).id;
        if (v.set_bom) setTimeout(() => nav.push(<BomListScreen itemId={savedId} />), 0);
      }}
      onDelete={id ? () => deleteStockItem(books.db, id) : undefined}
    />
  );
}

export function PickStockItem({ title, onPick }: { title: string; onPick: (i: StockItem) => void }) {
  const { books } = useStore();
  const nav = useNav();
  const items = useList<StockItem>(() => stockItems(books.db));
  return (
    <SelectList
      title={title}
      heading="List of Stock Items"
      popOnSelect
      items={items.map((i) => ({ id: i.id, label: i.name }))}
      onSelect={(i) => onPick(items.find((x) => x.id === i.id)!)}
      onCreate={() => nav.push(<StockItemForm />)}
    />
  );
}

export function StockSummaryReport() {
  const { books, period } = useStore();
  const nav = useNav();
  const p = usePeriodKey();
  const [filter, setFilter] = useState<'all' | 'goods' | 'inv'>('all');
  const [detailed, setDetailed] = useState(false);
  const allItems = useLoad(() => stockItems(books.db), [period]);
  const data = useLoad(() => stockSummary(books.db, period.from, period.to), [period]);
  const itemById = useMemo(() => new Map((allItems ?? []).map((x) => [x.id, x])), [allItems]);
  const rows = useMemo(() => {
    const base = data?.rows ?? [];
    if (filter === 'all') return base;
    return base.filter((r) => {
      const it = itemById.get(r.item_id);
      const isInv = it ? isInvestmentItem(it) : false;
      return filter === 'inv' ? isInv : !isInv;
    });
  }, [data, filter, itemById]);
  const totalClosing = useMemo(() => rows.reduce((s, r) => s + r.closing_value, 0), [rows]);
  const totalOpening = useMemo(() => rows.reduce((s, r) => s + r.opening_value, 0), [rows]);
  const totalIn = useMemo(() => rows.reduce((s, r) => s + r.in_value, 0), [rows]);
  const totalOut = useMemo(() => rows.reduce((s, r) => s + r.out_value, 0), [rows]);
  const cycleFilter = () => setFilter((f) => (f === 'all' ? 'goods' : f === 'goods' ? 'inv' : 'all'));
  const { sel, setSel, keys } = useSel(rows.length);
  useScreen({
    title: 'Stock Summary',
    keys: {
      ...keys,
      ...p.key,
      'Ctrl+F': cycleFilter,
      'Alt+F1': () => setDetailed((d) => !d),
      Enter: () => rows[sel] && nav.push(<StockItemReport itemId={rows[sel].item_id} />),
    },
    buttons: [
      p.button,
      { key: 'Alt+F1', label: detailed ? 'Condensed' : 'Detailed', run: () => setDetailed((d) => !d) },
      { key: 'Ctrl+F', label: filter === 'all' ? 'Show: All' : filter === 'goods' ? 'Show: Goods' : 'Show: Invest.', run: cycleFilter },
    ],
  });
  if (!data) return null;
  const cell = 'px-2 text-right tabular-nums';
  const subLabel = filter === 'goods' ? 'Trading Goods' : filter === 'inv' ? 'Investments (Shares/MF)' : 'All Items';
  return (
    <Frame title="Stock Summary" subtitle={`${fmtDate(period.from)} to ${fmtDate(period.to)} · ${subLabel}`}>
      <table className="w-full text-[13px]">
        <thead>
          <tr>
            <th className={`${th} text-left`} rowSpan={2}>Particulars</th>
            {detailed && (
              <>
                <th className={`${th} text-center`} colSpan={2}>Opening</th>
                <th className={`${th} text-center`} colSpan={2}>Inwards</th>
                <th className={`${th} text-center`} colSpan={2}>Outwards</th>
              </>
            )}
            <th className={`${th} text-center`} colSpan={3}>Closing Balance</th>
          </tr>
          <tr>
            {detailed && (
              <>
                <th className={`${th} text-right`}>Qty</th>
                <th className={`${th} text-right`}>Value</th>
                <th className={`${th} text-right`}>Qty</th>
                <th className={`${th} text-right`}>Value</th>
                <th className={`${th} text-right`}>Qty</th>
                <th className={`${th} text-right`}>Value</th>
              </>
            )}
            <th className={`${th} text-right`}>Quantity</th>
            <th className={`${th} text-right`}>Rate</th>
            <th className={`${th} text-right`}>Value</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const it = itemById.get(r.item_id);
            const isInv = it ? isInvestmentItem(it) : false;
            return (
              <tr key={r.item_id} className={rowCls(i === sel, 'cursor-pointer font-bold')} onMouseEnter={() => setSel(i)} onClick={() => nav.push(<StockItemReport itemId={r.item_id} />)}>
                <td className="px-2">
                  {r.name}
                  {isInv && <span className="ml-2 text-[11px] font-normal italic text-tb-muted">[{it!.asset_type}]</span>}
                </td>
                {detailed && (
                  <>
                    <td className={cell}>{r.opening_qty ? fmtQty(r.opening_qty, 0, r.unit) : ''}</td>
                    <td className={cell}>{r.opening_value ? fmtAmount(r.opening_value, false) : ''}</td>
                    <td className={cell}>{r.in_qty ? fmtQty(r.in_qty, 0, r.unit) : ''}</td>
                    <td className={cell}>{r.in_value ? fmtAmount(r.in_value, false) : ''}</td>
                    <td className={cell}>{r.out_qty ? fmtQty(r.out_qty, 0, r.unit) : ''}</td>
                    <td className={cell}>{r.out_value ? fmtAmount(r.out_value, false) : ''}</td>
                  </>
                )}
                <td className={cell}>{r.closing_qty ? fmtQty(r.closing_qty, 0, r.unit) : ''}</td>
                <td className={cell}>{r.closing_rate ? fmtAmount(r.closing_rate, false) : ''}</td>
                <td className={cell}>{r.closing_value ? fmtAmount(r.closing_value, false) : ''}</td>
              </tr>
            );
          })}
          <tr className="font-bold">
            <td className="border-y-[3px] border-double border-tb-ink px-2">Grand Total</td>
            {detailed && (
              <>
                <td className="border-y-[3px] border-double border-tb-ink" />
                <td className={`${cell} border-y-[3px] border-double border-tb-ink`}>{fmtAmount(totalOpening, false)}</td>
                <td className="border-y-[3px] border-double border-tb-ink" />
                <td className={`${cell} border-y-[3px] border-double border-tb-ink`}>{fmtAmount(totalIn, false)}</td>
                <td className="border-y-[3px] border-double border-tb-ink" />
                <td className={`${cell} border-y-[3px] border-double border-tb-ink`}>{fmtAmount(totalOut, false)}</td>
              </>
            )}
            <td className="border-y-[3px] border-double border-tb-ink" colSpan={2} />
            <td className={`${cell} border-y-[3px] border-double border-tb-ink`}>{fmtAmount(totalClosing, false)}</td>
          </tr>
        </tbody>
      </table>
      {rows.length === 0 && <div className="py-3 text-tb-muted">No stock items match this filter. Create one from Gateway of Tally &gt; Create &gt; Stock Item.</div>}
      {filter === 'all' && rows.some((r) => { const it = itemById.get(r.item_id); return it && isInvestmentItem(it); }) && (
        <div className="mt-2 text-xs italic text-tb-muted">Note: Items tagged as Shares/Mutual Funds appear under Investments on the Balance Sheet (not Closing Stock). Press Ctrl+F to filter Goods vs Investments.</div>
      )}
    </Frame>
  );
}

export function StockItemReport({ itemId }: { itemId: number }) {
  const { books, period } = useStore();
  const nav = useNav();
  const p = usePeriodKey();
  const item = useLoad(() => stockItem(books.db, itemId), [itemId]);
  const data = useLoad(() => stockItemVouchers(books.db, itemId, period.from, period.to), [itemId, period]);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const { sel, setSel, keys } = useSel(rows.length);
  useScreen({
    title: 'Stock Item Vouchers',
    keys: { ...keys, ...p.key, Enter: () => rows[sel] && nav.push(<VoucherScreen voucherId={rows[sel].voucher_id} />) },
    buttons: [p.button],
  });
  if (!item || !data) return null;
  const cell = 'px-2 text-right tabular-nums';
  let running = data.opening_qty;
  let inQtyTotal = 0;
  let inValTotal = 0;
  let outQtyTotal = 0;
  let outValTotal = 0;
  const enriched = rows.map((r) => {
    running += r.qty;
    if (r.qty > 0) {
      inQtyTotal += r.qty;
      inValTotal += r.amount;
    } else {
      outQtyTotal += -r.qty;
      outValTotal += r.amount;
    }
    return { ...r, closing: running };
  });
  return (
    <Frame title={item.name} subtitle={`Inventory Ledger (${item.unit}): ${fmtDate(period.from)} to ${fmtDate(period.to)}${isInvestmentItem(item) ? ` · ${item.asset_type}` : ''}`}>
      <table className="w-full text-[13px]">
        <thead>
          <tr>
            <th className={`${th} text-left`} rowSpan={2}>Date</th>
            <th className={`${th} text-left`} rowSpan={2}>Particulars</th>
            <th className={`${th} text-left`} rowSpan={2}>Vch Type</th>
            <th className={`${th} text-left`} rowSpan={2}>Vch No.</th>
            <th className={`${th} text-center`} colSpan={2}>Inwards</th>
            <th className={`${th} text-center`} colSpan={2}>Outwards</th>
            <th className={`${th} text-right`} rowSpan={2}>Rate</th>
            <th className={`${th} text-right`} rowSpan={2}>Closing Qty</th>
          </tr>
          <tr>
            <th className={`${th} text-right`}>Qty</th>
            <th className={`${th} text-right`}>Value</th>
            <th className={`${th} text-right`}>Qty</th>
            <th className={`${th} text-right`}>Value</th>
          </tr>
        </thead>
        <tbody>
          <tr className="italic">
            <td className="px-2" colSpan={4}>Opening Balance</td>
            <td className={cell}>{data.opening_qty ? fmtQty(data.opening_qty, 0, item.unit) : ''}</td>
            <td />
            <td colSpan={2} />
            <td />
            <td className={cell}>{data.opening_qty ? fmtQty(data.opening_qty, 0, item.unit) : ''}</td>
          </tr>
          {enriched.map((r, i) => (
            <tr
              key={`${r.voucher_id}-${i}`}
              className={rowCls(i === sel, 'cursor-pointer')}
              onMouseEnter={() => setSel(i)}
              onClick={() => nav.push(<VoucherScreen voucherId={r.voucher_id} />)}
            >
              <td className="px-2">{fmtDate(r.date)}</td>
              <td className="px-2 font-bold">{r.party}</td>
              <td className="px-2">{r.type}</td>
              <td className="px-2">{r.number}</td>
              <td className={cell}>{r.qty > 0 ? fmtQty(r.qty, 0, item.unit) : ''}</td>
              <td className={cell}>{r.qty > 0 ? fmtAmount(r.amount, false) : ''}</td>
              <td className={cell}>{r.qty < 0 ? fmtQty(-r.qty, 0, item.unit) : ''}</td>
              <td className={cell}>{r.qty < 0 ? fmtAmount(r.amount, false) : ''}</td>
              <td className={cell}>{fmtAmount(r.rate, false)}</td>
              <td className={cell}>{fmtQty(r.closing, 0, item.unit)}</td>
            </tr>
          ))}
          <tr className="font-bold">
            <td className="border-y-[3px] border-double border-tb-ink px-2" colSpan={4}>Closing Balance</td>
            <td className={`${cell} border-y-[3px] border-double border-tb-ink`}>{inQtyTotal ? fmtQty(inQtyTotal, 0, item.unit) : ''}</td>
            <td className={`${cell} border-y-[3px] border-double border-tb-ink`}>{inValTotal ? fmtAmount(inValTotal, false) : ''}</td>
            <td className={`${cell} border-y-[3px] border-double border-tb-ink`}>{outQtyTotal ? fmtQty(outQtyTotal, 0, item.unit) : ''}</td>
            <td className={`${cell} border-y-[3px] border-double border-tb-ink`}>{outValTotal ? fmtAmount(outValTotal, false) : ''}</td>
            <td className="border-y-[3px] border-double border-tb-ink" />
            <td className={`${cell} border-y-[3px] border-double border-tb-ink`}>{fmtQty(data.closing_qty, 0, item.unit)}</td>
          </tr>
        </tbody>
      </table>
    </Frame>
  );
}
