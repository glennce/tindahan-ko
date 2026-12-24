import { useState, useEffect, useRef } from 'react';
import { apiFetch } from '../api';
import { TrendingUp, Activity, Package, CreditCard, Receipt, Download, AlertTriangle, ClipboardCheck, Wallet } from 'lucide-react';
import { formatStock, pctChange, downloadCsv, today, firstOfMonth, manilaIsoDate } from '../utils';
import StatCard from '../components/StatCard';
import { useToast } from '../context/ToastContext';

const TABS = [
  { key: 'eod', label: 'End of Day', icon: ClipboardCheck },
  { key: 'sales', label: 'Sales', icon: TrendingUp },
  { key: 'profit', label: 'Profit', icon: Activity },
  { key: 'losses', label: 'Losses', icon: AlertTriangle },
  { key: 'inventory', label: 'Inventory', icon: Package },
  { key: 'product', label: 'Products', icon: Package },
  { key: 'utang', label: 'Utang', icon: CreditCard },
];

/* Export combined low-stock + out-of-stock items as a PDF, grouped by category */
/* Restock suggestion: 1-week cover. The Sold column shows the exact Products
   page number (qty sold in the selected range, e.g. "8 sold" for Sep 6–11).
   needed = max(weekly sales - stock on hand, threshold gap, 0), rounded up to packs. */
function suggestOrder(p, days, soldMap) {
  const sold = p.id != null && soldMap[Number(p.id)] !== undefined
    ? Number(soldMap[Number(p.id)])
    : Number(p.qty_sold || 0);
  const weeks = Math.max(Number(days) / 7, 1 / 7);
  const weekly = sold / weeks;
  const stock = Number(p.stock_quantity || 0);
  const threshold = Number(p.low_stock_threshold ?? 0);
  const needed = Math.max(Math.ceil(weekly - stock - 1e-9), Math.ceil(threshold - stock - 1e-9), 0);
  const perPack = Number(p.units_per_pack) || 0;
  const packs = perPack > 0 ? Math.ceil((needed - 1e-9) / perPack) : needed;
  // Whole packs only — round UP to full packs. Label shows actual order
  // (e.g. need 15 pcs, pack = 10 → "2 packs (20 pcs)").
  const totalPcs = perPack > 0 ? packs * perPack : needed;
  const soldLabel = `${sold} sold`;
  const buyLabel =
    needed <= 0
      ? '—'
      : perPack > 0
        ? `${packs} pack${packs === 1 ? '' : 's'} (${totalPcs} pcs)`
        : `${needed} pcs`;
  return { soldLabel, buyLabel, needed, packs, perPack, totalPcs };
}

/* Export all-products forecast (To Buy next 7d) as a PDF, grouped by category.
   Same style as the Inventory Restock List. Items are the merged all-products
   list: qty_sold/revenue cover the selected range, weekly_avg/forecast_qty/
   buy_label come from /api/reports/forecast. */
async function exportForecastPdf(items, meta, start, end, category) {
  const [{ jsPDF }, { default: autoTable }] = await Promise.all([
    import('jspdf'),
    import('jspdf-autotable'),
  ]);
  // Normalize to array: supports single string (back-compat) or array of categories.
  // Only the selected categories are exported.
  const selectedCats = Array.isArray(category)
    ? category.filter(Boolean)
    : category
      ? [category]
      : [];
  const filteredItems = selectedCats.length > 0
    ? (items || []).filter((p) => selectedCats.includes((p.category || 'Others').trim() || 'Others') || selectedCats.includes(p.category))
    : (items || []);
  const itemsToExport = filteredItems;
  const categoryLabel = selectedCats.length > 0 ? selectedCats.join(', ') : 'All categories';
  const fileSlug = selectedCats.length > 0
    ? selectedCats.map((c) => String(c).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')).filter(Boolean).join('-').slice(0, 60) || 'selected'
    : 'all';
  const doc = new jsPDF();
  const dateStr = today();
  const pageW = doc.internal.pageSize.getWidth();
  const weeks = meta?.weeks ?? 4;
  const bufferPct = meta?.buffer_pct ?? 10;
  const fRange = meta ? `${meta.start} to ${meta.end}` : '';

  doc.setFontSize(16);
  doc.text('Forecast — To Buy Next 7 Days', 14, 16);
  doc.setFontSize(10);
  doc.setTextColor(100);
  doc.text(
    `Generated: ${dateStr} · Last ${weeks}w avg (${fRange}) +${bufferPct}% · Sold range ${start} to ${end} · ${categoryLabel} · ${itemsToExport.length} item(s)`,
    14,
    23
  );
  doc.setTextColor(0);

  if (!itemsToExport || itemsToExport.length === 0) {
    doc.setFontSize(12);
    doc.text(`No products to export${selectedCats.length > 0 ? ` for: ${categoryLabel}` : '.'}`, 14, 36);
    doc.save(`forecast-to-buy-${fileSlug}-${dateStr}.pdf`);
    return;
  }

  const groups = {};
  itemsToExport.forEach((p) => {
    const cat = (p.category || 'Others').trim() || 'Others';
    if (!groups[cat]) groups[cat] = [];
    groups[cat].push(p);
  });
  const sortedCats = Object.keys(groups).sort((a, b) => a.localeCompare(b));
  sortedCats.forEach((cat) => {
    groups[cat].sort((a, b) => Number(b.qty_sold || 0) - Number(a.qty_sold || 0) || String(a.name).localeCompare(String(b.name)));
  });

  let y = 30;
  sortedCats.forEach((cat) => {
    const list = groups[cat];
    if (y > doc.internal.pageSize.getHeight() - 40) {
      doc.addPage();
      y = 16;
    }
    doc.setFontSize(12);
    doc.setFont(undefined, 'bold');
    doc.text(`${cat} (${list.length})`, 14, y);
    doc.setFont(undefined, 'normal');
    y += 2;

    autoTable(doc, {
      startY: y,
      head: [['Buy', 'Product', 'Stock', `Sold (${start} to ${end})`, 'Avg/Wk', 'Forecast', 'To Buy', 'Cost']],
      body: list.map((p) => [
        // Empty string = row to buy (gets a drawn checkbox); null = nothing to buy
        p.buy_label && p.buy_label !== '—' ? '' : null,
        p.name,
        String(p.stock_quantity ?? 0),
        `${Number(p.qty_sold || 0)} sold`,
        p.weekly_avg ?? '—',
        p.forecast_qty ?? '—',
        p.buy_label ?? '—',
        p.buy_label && p.buy_label !== '—' && typeof p.est_cost === 'number' ? `₱${p.est_cost.toFixed(2)}` : '—',
      ]),
      columnStyles: { 0: { cellWidth: 12 } },
      styles: { fontSize: 9, cellPadding: 2 },
      headStyles: { fillColor: [37, 99, 235] },
      margin: { left: 14, right: 14 },
      didDrawCell: (data) => {
        // Interactive checkbox (AcroForm) for every row that has something to
        // buy. Clicking toggles a ✓ in PDF viewers that support forms.
        if (data.section === 'body' && data.column.index === 0 && data.cell.raw === '') {
          const size = 8;
          const cb = new doc.AcroFormCheckBox();
          // Unique field name per row so boxes don't toggle each other
          cb.fieldName = `buy_${cat}_${data.row.index}`;
          // jsPDF defaults to "On" (pre-checked) — start unchecked
          cb.value = 'Off';
          cb.appearanceState = 'Off';
          cb.x = data.cell.x + (data.cell.width - size) / 2;
          cb.y = data.cell.y + (data.cell.height - size) / 2;
          cb.width = size;
          cb.height = size;
          doc.addField(cb);
        }
      },
    });
    y = doc.lastAutoTable.finalY + 10;
  });

  // How much the whole list costs to buy.
  const toBuyRows = itemsToExport.filter((p) => p.buy_label && p.buy_label !== '—');
  const totalCost = itemsToExport.reduce(
    (sum, p) => sum + (typeof p.est_cost === 'number' ? p.est_cost : 0),
    0
  );
  const noCost = toBuyRows.filter((p) => typeof p.est_cost !== 'number').length;
  if (y > doc.internal.pageSize.getHeight() - 30) {
    doc.addPage();
    y = 16;
  }
  doc.setFontSize(11);
  doc.setFont(undefined, 'bold');
  doc.text(`Estimated spend for next 7 days: ₱${totalCost.toFixed(2)}`, 14, y + 4);
  doc.setFont(undefined, 'normal');
  doc.setFontSize(9);
  doc.setTextColor(100);
  doc.text(
    `${toBuyRows.length} product(s) to buy${noCost > 0 ? ` · ${noCost} without a recorded cost` : ''}`,
    14,
    y + 10
  );
  doc.setTextColor(0);

  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFontSize(8);
    doc.setTextColor(130);
    doc.text(`Page ${i} of ${pages} · Tindahan Ko`, pageW - 14, doc.internal.pageSize.getHeight() - 8, { align: 'right' });
  }

  doc.save(`forecast-to-buy-${fileSlug}-${dateStr}.pdf`);
}

/* Export an editable Purchase Sheet (.xlsx) — the list you take to the
   supplier. Same items/grouping as the forecast PDF, but only rows with a
   To Buy suggestion. Est. Cost (₱ of the suggested order) is prefilled and a
   TOTAL row sums it, while the last 3 columns (Qty / Loose pcs / Price) are
   left blank to fill on-site. Inventory → Stock In → Import reads this file
   back and turns it into a bulk stock-in. Returns rows written (0 = nothing
   to buy). */
async function exportPurchaseSheetXlsx(items, category) {
  const XLSX = await import('xlsx');
  const selectedCats = Array.isArray(category)
    ? category.filter(Boolean)
    : category
      ? [category]
      : [];
  const filteredItems = selectedCats.length > 0
    ? (items || []).filter((p) => selectedCats.includes((p.category || 'Others').trim() || 'Others') || selectedCats.includes(p.category))
    : (items || []);
  const fileSlug = selectedCats.length > 0
    ? selectedCats.map((c) => String(c).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')).filter(Boolean).join('-').slice(0, 60) || 'selected'
    : 'all';
  const toBuy = filteredItems.filter((p) => p.buy_label && p.buy_label !== '—');
  if (toBuy.length === 0) return 0;

  const groups = {};
  toBuy.forEach((p) => {
    const cat = (p.category || 'Others').trim() || 'Others';
    if (!groups[cat]) groups[cat] = [];
    groups[cat].push(p);
  });
  const header = ['ID', 'Category', 'Product', 'Stock', 'To Buy (next 7d)', 'Est. Cost ₱', 'Qty to buy', 'Loose pcs', 'Price/pack ₱'];
  const rows = [header];
  Object.keys(groups).sort((a, b) => a.localeCompare(b)).forEach((cat) => {
    groups[cat]
      .sort((a, b) => Number(b.qty_sold || 0) - Number(a.qty_sold || 0) || String(a.name).localeCompare(String(b.name)))
      .forEach((p) => {
        // Est. Cost is prefilled from the product's cost/piece; the last 3
        // columns stay blank — filled at the supplier, read on import.
        rows.push([
          Number(p.id),
          cat,
          p.name,
          Number(p.stock_quantity ?? 0),
          p.buy_label ?? '',
          typeof p.est_cost === 'number' ? Math.round(p.est_cost * 100) / 100 : '',
          '',
          '',
          '',
        ]);
      });
  });
  const totalCost = toBuy.reduce(
    (sum, p) => sum + (typeof p.est_cost === 'number' ? p.est_cost : 0),
    0
  );
  rows.push(['', '', 'TOTAL (next 7d)', '', '', Math.round(totalCost * 100) / 100, '', '', '']);

  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [
    { wch: 7, hidden: true }, // ID — the import matches on it; hidden so it stays out of the way
    { wch: 24 },
    { wch: 30 },
    { wch: 8 },
    { wch: 18 },
    { wch: 12 },
    { wch: 11 },
    { wch: 11 },
    { wch: 15 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Purchase Sheet');
  XLSX.writeFile(wb, `purchase-sheet-${fileSlug}-${today()}.xlsx`);
  return toBuy.length;
}

async function exportRestockPdf(data, start, end) {
  const [{ jsPDF }, { default: autoTable }] = await Promise.all([
    import('jspdf'),
    import('jspdf-autotable'),
  ]);
  const items = [...(data?.low_stock_list || []), ...(data?.out_of_stock_list || [])];
  const doc = new jsPDF();
  const dateStr = today();
  const pageW = doc.internal.pageSize.getWidth();
  const rangeDays = Math.max(
    1,
    Math.round((new Date(end) - new Date(start)) / 86400000) + 1 || 1
  );

  doc.setFontSize(16);
  doc.text('Restock List', 14, 16);
  doc.setFontSize(10);
  doc.setTextColor(100);
  doc.text(`Generated: ${dateStr} · Range ${start} to ${end} · 1-week cover · ${items.length} item(s)`, 14, 23);
  doc.setTextColor(0);

  if (items.length === 0) {
    doc.setFontSize(12);
    doc.text('All stocks are healthy — nothing to restock.', 14, 36);
    doc.save(`restock-by-category-${dateStr}.pdf`);
    return;
  }

  // Use the exact numbers from the Products page (same range) for suggestions.
  let soldMap = {};
  try {
    const r = await apiFetch(`/reports/product-sales?start=${start}&end=${end}`);
    const j = await r.json();
    if (r.ok && Array.isArray(j.top_products)) {
      soldMap = Object.fromEntries(j.top_products.map((t) => [Number(t.id), Number(t.qty_sold || 0)]));
    }
  } catch {
    // fall back to the per-item qty_sold from the inventory payload
  }

  // Group by category, sort categories A–Z and items by stock then name
  const groups = {};
  items.forEach((p) => {
    const cat = (p.category || 'Others').trim() || 'Others';
    if (!groups[cat]) groups[cat] = [];
    groups[cat].push(p);
  });
  const sortedCats = Object.keys(groups).sort((a, b) => a.localeCompare(b));
  sortedCats.forEach((cat) => {
    groups[cat].sort((a, b) => Number(a.stock_quantity) - Number(b.stock_quantity) || String(a.name).localeCompare(String(b.name)));
  });

  let y = 30;
  sortedCats.forEach((cat) => {
    const list = groups[cat];
    // Avoid orphan category header at page bottom
    if (y > doc.internal.pageSize.getHeight() - 40) {
      doc.addPage();
      y = 16;
    }
    doc.setFontSize(12);
    doc.setFont(undefined, 'bold');
    doc.text(`${cat} (${list.length})`, 14, y);
    doc.setFont(undefined, 'normal');
    y += 2;

    autoTable(doc, {
      startY: y,
      head: [['Product', 'Stock', `Sold (${start} to ${end})`, 'To Buy', 'Status']],
      body: list.map((p) => {
        const s = suggestOrder(p, rangeDays, soldMap);
        return [
          p.name,
          String(p.stock_quantity ?? 0),
          s.soldLabel,
          s.buyLabel,
          Number(p.stock_quantity) <= 0 ? 'Out of Stock' : 'Low Stock',
        ];
      }),
      styles: { fontSize: 9, cellPadding: 2 },
      headStyles: { fillColor: [37, 99, 235] },
      margin: { left: 14, right: 14 },
    });
    y = doc.lastAutoTable.finalY + 10;
  });

  // Footer page numbers
  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFontSize(8);
    doc.setTextColor(130);
    doc.text(`Page ${i} of ${pages} · Tindahan Ko`, pageW - 14, doc.internal.pageSize.getHeight() - 8, { align: 'right' });
  }

  doc.save(`restock-by-category-${dateStr}.pdf`);
}

const LOSS_REASONS = {
  unrecorded_sale: 'Unrecorded Sale',
  theft: 'Theft',
  damaged: 'Damaged',
  expired: 'Expired',
  miscount_correction: 'Miscount Correction',
  supplier_shortage: 'Supplier Shortage',
  return_correction: 'Return Correction',
  other: 'Other',
};

const DATE_PRESETS = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'last7', label: 'Last 7 Days' },
  { key: 'last30', label: 'Last 30 Days' },
  { key: 'thisMonth', label: 'This Month' },
  { key: 'lastMonth', label: 'Last Month' },
];

function Reports() {
  const [activeTab, setActiveTab] = useState('sales');
  const [start, setStart] = useState(firstOfMonth());
  const [end, setEnd] = useState(today());
  const [eodDate, setEodDate] = useState(today());
  const [activePreset, setActivePreset] = useState('thisMonth');
  const [data, setData] = useState(null);
  // Monotonic id for the latest report request: a slow response for the
  // previous tab/date must not overwrite the one now on screen (it used to
  // crash End of Day by feeding it the Sales payload).
  const requestRef = useRef(0);

  const applyPreset = (key) => {
    const t = new Date();
    const iso = manilaIsoDate;
    if (key === 'today') {
      const d = iso(t);
      setStart(d); setEnd(d);
    } else if (key === 'yesterday') {
      const d = new Date(t); d.setDate(t.getDate() - 1);
      const s = iso(d);
      setStart(s); setEnd(s);
    } else if (key === 'last7' || key === 'last30') {
      const n = key === 'last7' ? 6 : 29;
      const s = new Date(t); s.setDate(t.getDate() - n);
      setStart(iso(s)); setEnd(iso(t));
    } else if (key === 'thisMonth') {
      setStart(firstOfMonth()); setEnd(iso(t));
    } else if (key === 'lastMonth') {
      setStart(iso(new Date(t.getFullYear(), t.getMonth() - 1, 1)));
      setEnd(iso(new Date(t.getFullYear(), t.getMonth(), 0)));
    }
    setActivePreset(key);
  };

  const loadReport = () => {
    if (activeTab === 'product') return;
    const id = ++requestRef.current;
    setData(null);
    // End of Day is a single date, not a range.
    const qs = activeTab === 'eod' ? `date=${eodDate}` : `start=${start}&end=${end}`;
    apiFetch(`/reports/${activeTab}?${qs}`)
      .then((res) => res.json())
      .then((json) => { if (id === requestRef.current) setData(json); })
      .catch(() => {});
  };

  const selectTab = (key) => {
    // Invalidate whatever is still in flight for the previous tab.
    requestRef.current += 1;
    setData(null);
    setActiveTab(key);
  };

  useEffect(() => {
    loadReport();
  }, [activeTab, start, end, eodDate]);

  const handleExportCsv = () => {
    if (!data || activeTab === 'product') return;
    let rows = [];
    if (activeTab === 'eod') {
      const c = data.cash || {};
      const s = data.sales || {};
      const cap = data.capital || {};
      const p = data.profit || {};
      const inv = data.inventory || {};
      const f = (n) => Number(n ?? 0).toFixed(2);
      rows = [
        ['End of Day', data.date],
        ['SALES', ''],
        ['Orders', s.orders ?? 0],
        ['Units sold', s.units ?? 0],
        ['Total sales', f(s.total)],
        ['Cash sales', f(s.cash)],
        ['GCash sales', f(s.gcash)],
        ['Credit (utang) sales', f(s.credit)],
        ['Cash utang payments', f(s.utang_payments_cash)],
        ['GCash utang payments', f(s.utang_payments_gcash)],
        ['CASH COUNT', ''],
        ['Cash sales', f(c.sales)],
        ['Cash utang payments', f(c.utang_payments)],
        ['Expected cash', f(c.expected)],
        ['Cash expenses', f(c.expenses)],
        ['Actual counted', c.counted == null ? 'Not counted' : f(c.counted)],
        ['Difference (shortage/excess)', c.difference == null ? '—' : f(c.difference)],
        ['CAPITAL', ''],
        ['Capital for items sold', f(cap.sold_cogs)],
        ['Restock purchases', f(cap.restock_purchases)],
        ['PROFIT', ''],
        ['Gross profit', f(p.gross)],
        ['Operating expenses', f(p.operating_expenses)],
        ['Net profit', f(p.net)],
        ['Profit taken home', f(p.taken)],
        ['Available to take', f(p.available)],
        ['INVENTORY DIFFERENCES', ''],
        ['Counts made', inv.counts ?? 0],
        ['Shortage (units)', inv.shortage_units ?? 0],
        ['Shortage value', f(inv.shortage_value)],
        ['Overage (units)', inv.overage_units ?? 0],
        ['Overage value', f(inv.overage_value)],
      ];
    } else if (activeTab === 'sales') {
      rows = [['Date', 'Total'], ...data.trend.map((t) => [t.day, t.total])];
    } else if (activeTab === 'profit') {
      rows = [['Date', 'Profit'], ...data.trend.map((t) => [t.day, t.profit])];
    } else if (activeTab === 'inventory') {
      rows = [['Product', 'Qty Sold'], ...data.top_movers.map((p) => [p.name, p.qty_sold])];
    } else if (activeTab === 'utang') {
      rows = [['Customer', 'Balance'], ...data.top_debtors.map((c) => [c.name, c.balance])];
    } else if (activeTab === 'losses') {
      rows = [
        ['Loss Reason', 'Adjustments', 'Units (signed)', 'Cost Impact (PHP)'],
        ...data.by_reason.map((r) => [LOSS_REASONS[r.reason] || r.reason, r.adjustments, r.units, Number(r.value).toFixed(2)]),
        ['TOTAL LOSS', data.total_counts, '', Number(data.lost_value).toFixed(2)],
      ];
    }
    downloadCsv(activeTab === 'eod' ? `end-of-day-${eodDate}.csv` : `${activeTab}-report-${start}-to-${end}.csv`, rows);
  };

  return (
    <div>
      <div className="flex flex-col lg:flex-row lg:justify-between lg:items-start gap-3 mb-6">
        <div>
          <h1 className="text-2xl font-bold text-on-surface">{activeTab === 'eod' ? 'End of Day' : 'Business Performance'}</h1>
          <p className="text-on-surface-variant">{activeTab === 'eod' ? eodDate : `${start} to ${end}`}</p>
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          {activeTab === 'eod' ? (
            <input type="date" value={eodDate} onChange={(e) => setEodDate(e.target.value)}
              className="border border-outline-variant rounded-lg px-2 py-2 text-sm" />
          ) : (
            <>
          <div className="flex flex-wrap gap-1">
            {DATE_PRESETS.map((p) => (
              <button
                key={p.key}
                onClick={() => applyPreset(p.key)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium border ${
                  activePreset === p.key
                    ? 'bg-primary text-white border-primary'
                    : 'border-outline-variant text-on-surface-variant hover:bg-surface-container-low'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
          <input type="date" value={start} onChange={(e) => { setStart(e.target.value); setActivePreset(null); }}
            className="border border-outline-variant rounded-lg px-2 py-2 text-sm" />
          <span className="text-on-surface-variant">to</span>
          <input type="date" value={end} onChange={(e) => { setEnd(e.target.value); setActivePreset(null); }}
            className="border border-outline-variant rounded-lg px-2 py-2 text-sm" />
            </>
          )}
          <button
            onClick={handleExportCsv}
            className="border border-outline-variant text-primary text-sm font-medium px-3 py-1.5 rounded-lg flex items-center gap-1"
          >
            <Download size={16} /> Export CSV
          </button>
        </div>
      </div>

      <div className="flex flex-col lg:flex-row gap-4">
        {/* Tab sidebar */}
        <div className="flex lg:flex-col gap-1 overflow-x-auto lg:w-40 shrink-0">
          {TABS.map((tab) => (
            <button
              key={tab.key}
              onClick={() => selectTab(tab.key)}
              className={`flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium whitespace-nowrap ${
                activeTab === tab.key
                  ? 'bg-primary-container text-on-primary'
                  : 'text-on-surface-variant hover:bg-surface-container-low'
              }`}
            >
              <tab.icon size={16} /> {tab.label}
            </button>
          ))}
        </div>

        {/* Report content */}
        <div className="flex-1 min-w-0">
          {activeTab === 'product' ? (
            <ProductReport start={start} end={end} onDatesChange={(s, e) => { setStart(s); setEnd(e); }} />
          ) : !data ? (
            <p className="text-on-surface-variant text-sm">Loading...</p>
          ) : data.error ? (
            <p className="text-error text-sm">{data.error}</p>
          ) : (
            <>
              {activeTab === 'eod' && <EndOfDayReport data={data} />}
              {activeTab === 'sales' && <SalesReport data={data} />}
              {activeTab === 'profit' && <ProfitReport data={data} />}
              {activeTab === 'losses' && <ShrinkageReport data={data} />}
              {activeTab === 'inventory' && <InventoryReport data={data} start={start} end={end} />}
              {activeTab === 'utang' && <UtangReport data={data} />}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function BarChart({ items, valueKey, labelFormatter }) {
  const max = Math.max(...items.map((i) => Number(i[valueKey])), 1);
  return (
    <div className="flex items-end gap-1 h-40">
      {items.map((item, idx) => (
        <div key={idx} className="flex-1 flex flex-col justify-end items-center h-full">
          <div
            className="w-full bg-primary rounded-t min-h-[2px]"
            style={{ height: `${(Number(item[valueKey]) / max) * 100}%` }}
            title={`₱${Number(item[valueKey]).toFixed(2)}${labelFormatter ? ' — ' + labelFormatter(item) : ''}`}
          />
        </div>
      ))}
    </div>
  );
}

/* End of Day — the owner's closing routine in one screen for a single date:
   sales recorded, cash counted vs expected (shortage/excess), inventory
   differences, capital set aside for restock, and the profit really earned. */
function EndOfDayReport({ data }) {
  const f = (n) => `₱${Number(n ?? 0).toFixed(2)}`;
  // Defaults keep a partial/older payload from blanking the whole page.
  const {
    shift = {}, cash = {}, sales = {}, capital = {}, profit = {},
    expenses = {}, profit_taken = {}, inventory = {},
  } = data;

  const diff = cash.difference;
  const diffState = diff == null ? 'pending' : Number(diff) === 0 ? 'match' : Number(diff) > 0 ? 'over' : 'short';
  const diffLabel = { match: 'Match', over: 'Excess', short: 'Shortage', pending: 'Not counted yet' }[diffState];
  const diffClass = {
    match: 'bg-secondary-container text-secondary',
    over: 'bg-error-container text-error',
    short: 'bg-error-container text-error',
    pending: 'bg-surface-container-low text-on-surface-variant',
  }[diffState];

  const Row = ({ label, value, tone = '', strong = false, indent = false }) => (
    <div className={`flex justify-between gap-3 ${strong ? 'font-bold text-on-surface text-base pt-2 border-t border-outline-variant' : 'text-on-surface-variant'} ${indent ? 'pl-3' : ''}`}>
      <span>{label}</span><span className={tone}>{value}</span>
    </div>
  );

  const countable = inventory.counts > 0;

  return (
    <div className="space-y-4">
      {/* KPI row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard label="Total Sales" value={f(sales.total)} icon={TrendingUp} />
        <StatCard label="Net Profit (after expenses)" value={f(profit.net)} icon={Activity} />
        <StatCard
          label={diffState === 'pending' ? 'Cash Difference' : diffState === 'over' ? 'Cash Excess' : 'Cash Shortage'}
          value={diff == null ? '—' : f(Math.abs(diff))}
          icon={Receipt}
        />
        <StatCard label="Capital Set Aside" value={f(capital.sold_cogs)} icon={Package} />
      </div>

      {/* Cash count status banner */}
      <div className={`rounded-xl p-4 border ${shift.counted ? 'bg-surface border-outline-variant' : 'bg-orange-50 border-orange-200'}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className={`font-semibold ${shift.counted ? 'text-on-surface' : 'text-orange-800'}`}>
              {shift.counted ? 'Cash counted' : 'Cash not counted yet'}
            </p>
            <p className={`text-sm ${shift.counted ? 'text-on-surface-variant' : 'text-orange-700'}`}>
              {shift.counted
                ? `Counted ${f(cash.counted)} vs Expected ${f(cash.expected)} — closed ${shift.closed_at ? new Date(shift.closed_at).toLocaleString() : ''}`
                : `Expected in the drawer: ${f(cash.expected)} — count it in the Cash Drawer to see the difference.`}
            </p>
            {shift.notes && <p className="text-xs text-on-surface-variant mt-1">Notes: {shift.notes}</p>}
          </div>
          <span className={`px-3 py-1.5 rounded-full text-sm font-bold whitespace-nowrap ${diffClass}`}>
            {diffState === 'pending' ? diffLabel : `${diffLabel} ${f(Math.abs(diff))}`}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Cash reconciliation */}
        <div className="bg-surface border border-outline-variant rounded-xl p-4 sm:p-6">
          <div className="flex items-center gap-2 mb-4">
            <div className="w-8 h-8 rounded-full bg-primary-container flex items-center justify-center"><Wallet className="text-on-primary" size={16} /></div>
            <h2 className="font-semibold text-on-surface">Cash Reconciliation</h2>
          </div>
          <div className="space-y-2 text-sm">
            <Row label="Cash sales (today)" value={`+ ${f(cash.sales)}`} tone="text-secondary" />
            <Row label="Utang payments in cash" value={`+ ${f(cash.utang_payments)}`} tone="text-secondary" />
            <Row label="Expected in drawer" value={f(cash.expected)} strong />
            <Row label="Cash expenses paid from drawer" value={`- ${f(cash.expenses)}`} tone="text-error" />
            <Row label="Actual cash counted" value={cash.counted == null ? 'Not counted yet' : f(cash.counted)} strong />
            <Row
              label="Difference"
              value={diff == null
                ? '—'
                : Number(diff) > 0
                  ? `+${f(diff)}`
                  : Number(diff) < 0
                    ? `-${f(Math.abs(diff))}`
                    : f(0)}
              tone={diffState === 'match' ? 'text-secondary' : diffState === 'pending' ? 'text-on-surface-variant' : 'text-error'}
              strong
            />
          </div>
          <p className="text-xs text-on-surface-variant mt-3">
            {diffState === 'short' && 'Shortage — money missing from the drawer. Check unrecorded sales, wrong change, or expenses paid without recording.'}
            {diffState === 'over' && 'Excess — more cash than the system expects. Usually an unrecorded sale or a payment not entered.'}
            {diffState === 'match' && 'Actual cash matches the sales recorded in the system.'}
            {diffState === 'pending' && 'The count is saved in the Cash Drawer once you enter the actual amount.'}
          </p>
        </div>

        {/* Sales breakdown */}
        <div className="bg-surface border border-outline-variant rounded-xl p-4 sm:p-6">
          <div className="flex items-center gap-2 mb-4">
            <div className="w-8 h-8 rounded-full bg-secondary-container flex items-center justify-center"><TrendingUp className="text-secondary" size={16} /></div>
            <h2 className="font-semibold text-on-surface">Sales Recorded</h2>
          </div>
          <div className="space-y-2 text-sm">
            <Row label="Orders" value={sales.orders} />
            <Row label="Units sold" value={sales.units} />
            <Row label="Cash sales" value={f(sales.cash)} tone="text-secondary" />
            <Row label="GCash sales" value={f(sales.gcash)} tone="text-secondary" />
            <Row label="Sold on credit (utang)" value={f(sales.credit)} tone="text-on-surface-variant" />
            <Row label="Utang collected — cash" value={`+ ${f(sales.utang_payments_cash)}`} tone="text-secondary" />
            <Row label="Utang collected — GCash" value={`+ ${f(sales.utang_payments_gcash)}`} tone="text-secondary" />
            <Row label="Total sales (all)" value={f(sales.total)} strong />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Capital */}
        <div className="bg-surface border border-outline-variant rounded-xl p-4 sm:p-6">
          <div className="flex items-center gap-2 mb-1">
            <div className="w-8 h-8 rounded-full bg-primary-container flex items-center justify-center"><Package className="text-on-primary" size={16} /></div>
            <h2 className="font-semibold text-on-surface">Capital &amp; Restocking</h2>
          </div>
          <p className="text-xs text-on-surface-variant mb-4">
            Set aside the capital of everything you sold — that is the money to buy stock again for tomorrow.
          </p>
          <div className="space-y-2 text-sm">
            <Row label="Capital of items sold (set aside)" value={f(capital.sold_cogs)} tone="text-error" />
            <Row label="Restock purchases today" value={f(capital.restock_purchases)} tone="text-error" />
            <Row label="Operating expenses" value={f(profit.operating_expenses)} tone="text-error" />
            <Row label="Total money out" value={f(capital.total_out)} strong />
          </div>
        </div>

        {/* Profit */}
        <div className="bg-surface border border-outline-variant rounded-xl p-4 sm:p-6">
          <div className="flex items-center gap-2 mb-4">
            <div className="w-8 h-8 rounded-full bg-secondary-container flex items-center justify-center"><Activity className="text-secondary" size={16} /></div>
            <h2 className="font-semibold text-on-surface">Profit Earned</h2>
          </div>
          <div className="space-y-2 text-sm">
            <Row label="Gross profit (sales - cost)" value={f(profit.gross)} tone="text-secondary" />
            <Row label="Operating expenses" value={`- ${f(profit.operating_expenses)}`} tone="text-error" />
            <Row label="Net profit" value={f(profit.net)} strong />
            <Row label="Profit taken home" value={`- ${f(profit_taken.total)}`} tone="text-error" />
            <Row label="Available to take" value={f(profit.available)} tone="text-primary" strong />
          </div>
          <p className="text-xs text-on-surface-variant mt-3">
            Margin: {Number(profit.margin_pct || 0).toFixed(1)}% of sales.
            {expenses.restock > 0 && <> Restock purchases ({f(expenses.restock)}) are not expenses — that cost comes back as capital in stock.</>}
          </p>
        </div>
      </div>

      {/* Inventory differences */}
      <div className="bg-surface border border-outline-variant rounded-xl overflow-hidden">
        <div className="p-4 border-b border-outline-variant flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-full bg-error-container flex items-center justify-center"><AlertTriangle className="text-error" size={16} /></div>
            <div>
              <h2 className="font-semibold text-on-surface">Inventory Differences</h2>
              <p className="text-xs text-on-surface-variant">System qty vs your physical count, e.g. system 15 vs counted 10.</p>
            </div>
          </div>
          <div className="flex gap-4 text-sm">
            <span className="text-error">Shortage: {inventory.shortage_units} pcs · {f(inventory.shortage_value)}</span>
            <span className="text-secondary">Overage: {inventory.overage_units} pcs · {f(inventory.overage_value)}</span>
          </div>
        </div>
        {countable ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm min-w-[640px]">
              <thead className="bg-surface-container-low text-on-surface-variant">
                <tr>
                  <th className="px-4 py-3">Time</th>
                  <th className="px-4 py-3">Product</th>
                  <th className="px-4 py-3 text-right">System</th>
                  <th className="px-4 py-3 text-right">Counted</th>
                  <th className="px-4 py-3 text-right">Difference</th>
                  <th className="px-4 py-3">Reason</th>
                  <th className="px-4 py-3 text-right">Value</th>
                </tr>
              </thead>
              <tbody>
                {(inventory.items || []).map((it) => (
                  <tr key={it.id} className="border-t border-outline-variant">
                    <td className="px-4 py-3 text-on-surface-variant whitespace-nowrap">{new Date(it.created_at).toLocaleString()}</td>
                    <td className="px-4 py-3 text-on-surface">{it.product_name}</td>
                    <td className="px-4 py-3 text-right text-on-surface-variant">{Number(it.system_qty)}</td>
                    <td className="px-4 py-3 text-right text-on-surface">{Number(it.counted_qty)}</td>
                    <td className={`px-4 py-3 text-right font-medium ${Number(it.difference) < 0 ? 'text-error' : 'text-secondary'}`}>
                      {Number(it.difference) > 0 ? '+' : ''}{Number(it.difference)}
                    </td>
                    <td className="px-4 py-3 text-on-surface-variant">{LOSS_REASONS[it.reason] || it.reason}</td>
                    <td className={`px-4 py-3 text-right font-medium ${Number(it.cost_impact) < 0 ? 'text-error' : 'text-secondary'}`}>
                      {Number(it.cost_impact) > 0 ? '+' : ''}{f(it.cost_impact)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="px-4 py-6 text-sm text-on-surface-variant">No stock counts recorded for this day — physical count matches the system.</p>
        )}
      </div>
    </div>
  );
}

function SalesReport({ data }) {
  const [showAllCategories, setShowAllCategories] = useState(false);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <StatCard label="Total Sales" value={`₱${data.total_sales.toFixed(2)}`}
          change={pctChange(data.total_sales, data.prev_total_sales)} icon={TrendingUp} />
        <StatCard label="Transactions" value={data.transaction_count} icon={Activity} />
      </div>
      <div className="bg-surface border border-outline-variant rounded-xl p-4">
        <h2 className="font-semibold text-on-surface mb-4">Sales Trend</h2>
        {data.trend.length === 0 ? (
          <p className="text-on-surface-variant text-sm">No sales in this range.</p>
        ) : (
          <BarChart items={data.trend} valueKey="total" labelFormatter={(t) => t.day} />
        )}
      </div>
      <div className="bg-surface border border-outline-variant rounded-xl p-4">
        <h2 className="font-semibold text-on-surface mb-3">Sales by Category</h2>
        {(showAllCategories ? data.categories : data.categories.slice(0, 5)).map((c) => {
          const maxRev = Math.max(...data.categories.map((x) => Number(x.revenue)), 1);
          return (
            <div key={c.category} className="mb-3">
              <div className="flex justify-between text-sm mb-1">
                <span className="text-on-surface">{c.category}</span>
                <span className="text-on-surface-variant">₱{Number(c.revenue).toFixed(2)}</span>
              </div>
              <div className="w-full h-2 bg-surface-container-high rounded-full overflow-hidden">
                <div className="h-full bg-primary rounded-full" style={{ width: `${(c.revenue / maxRev) * 100}%` }} />
              </div>
            </div>
          );
        })}
        {data.categories.length > 5 && (
          <button
            onClick={() => setShowAllCategories((v) => !v)}
            className="text-primary text-sm font-medium mt-2"
          >
            {showAllCategories ? 'Show less' : `Show ${data.categories.length - 5} more`}
          </button>
        )}
      </div>
    </div>
  );
}

function ProfitReport({ data }) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard label="Gross Profit" value={`₱${data.gross_profit.toFixed(2)}`}
          change={pctChange(data.gross_profit, data.prev_gross_profit)} icon={TrendingUp} />
        <StatCard label="Store Expenses" value={`₱${data.total_expenses.toFixed(2)}`} icon={Receipt} />
        <StatCard label="Net Profit" value={`₱${data.net_profit.toFixed(2)}`} icon={Activity} />
        <StatCard label="Profit Taken Home" value={`₱${Number(data.profit_taken ?? 0).toFixed(2)}`} icon={Activity} />
      </div>
      {(data.inventory_purchases ?? 0) > 0 && (
        <p className="text-xs text-on-surface-variant">
          Inventory purchases (restock): ₱{data.inventory_purchases.toFixed(2)} — excluded from Net Profit because their cost is already deducted per unit sold inside Gross Profit.
        </p>
      )}
      <p className="text-xs text-on-surface-variant">Profit Taken Home deducts drawer cash but is NOT an expense — Net Profit = Gross − real store expenses only.</p>
      <div className="bg-surface border border-outline-variant rounded-xl p-4">
        <h2 className="font-semibold text-on-surface mb-4">Profit Trend</h2>
        {data.trend.length === 0 ? (
          <p className="text-on-surface-variant text-sm">No data in this range.</p>
        ) : (
          <BarChart items={data.trend} valueKey="profit" labelFormatter={(t) => t.day} />
        )}
      </div>
    </div>
  );
}

function ShrinkageReport({ data }) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard label="Loss Value" value={`₱${Number(data.lost_value).toFixed(2)}`}
          change={pctChange(data.lost_value, data.prev_lost_value)} icon={AlertTriangle} goodDown />
        <StatCard label="Units Lost" value={data.units_lost} icon={Package} />
        <StatCard label="Audit Counts" value={`${data.total_counts} (${data.shortage_counts} short · ${data.overage_counts} over)`} icon={Activity} />
        <StatCard label="Overage Value" value={`₱${Number(data.overage_value).toFixed(2)}`} icon={Package} />
      </div>
      <p className="text-xs text-on-surface-variant">Cost impact from physical count variances (stock audits). Lower is better — investigate theft and unrecorded sales.</p>

      <div className="bg-surface border border-outline-variant rounded-xl p-4">
        <h2 className="font-semibold text-on-surface mb-3">Losses by Reason</h2>
        {data.by_reason.length === 0 ? (
          <p className="text-on-surface-variant text-sm">No stock audits in this range.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm min-w-[520px]">
              <thead className="bg-surface-container-low text-on-surface-variant">
                <tr>
                  <th className="px-4 py-2">Reason</th>
                  <th className="px-4 py-2">Adjustments</th>
                  <th className="px-4 py-2">Units</th>
                  <th className="px-4 py-2">Cost Impact</th>
                </tr>
              </thead>
              <tbody>
                {data.by_reason.map((r) => (
                  <tr key={r.reason} className="border-t border-outline-variant">
                    <td className="px-4 py-2 text-on-surface">{LOSS_REASONS[r.reason] || r.reason}</td>
                    <td className="px-4 py-2 text-on-surface-variant">{r.adjustments}</td>
                    <td className="px-4 py-2 text-on-surface-variant">{Number(r.units) > 0 ? `+${Number(r.units)}` : Number(r.units)}</td>
                    <td className={`px-4 py-2 font-medium ${Number(r.value) < 0 ? 'text-error' : 'text-secondary'}`}>
                      ₱{Number(r.value).toFixed(2)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="bg-surface border border-outline-variant rounded-xl p-4">
        <h2 className="font-semibold text-on-surface mb-3">Most Affected Products</h2>
        {data.top_items.length === 0 ? (
          <p className="text-on-surface-variant text-sm">No losses recorded.</p>
        ) : data.top_items.map((p) => (
          <div key={p.product_id} className="flex justify-between text-sm py-2 border-t border-outline-variant">
            <span className="text-on-surface">{p.product_name}</span>
            <span className="text-error font-medium">
              {Math.abs(p.units_lost)} pc{Math.abs(p.units_lost) === 1 ? '' : 's'} · ₱{Number(p.value).toFixed(2)}
            </span>
          </div>
        ))}
      </div>

      <div className="bg-surface border border-outline-variant rounded-xl p-4">
        <h2 className="font-semibold text-on-surface mb-3">Recent Audit Adjustments</h2>
        {data.recent.length === 0 ? (
          <p className="text-on-surface-variant text-sm">No adjustments in this range.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm min-w-[600px]">
              <thead className="bg-surface-container-low text-on-surface-variant">
                <tr>
                  <th className="px-4 py-2">Date</th>
                  <th className="px-4 py-2">Product</th>
                  <th className="px-4 py-2">Counted</th>
                  <th className="px-4 py-2">Variance</th>
                  <th className="px-4 py-2">Reason</th>
                  <th className="px-4 py-2">Recorded By</th>
                </tr>
              </thead>
              <tbody>
                {data.recent.map((a) => (
                  <tr key={a.id} className="border-t border-outline-variant">
                    <td className="px-4 py-2 text-on-surface-variant">{a.date}</td>
                    <td className="px-4 py-2 text-on-surface">{a.product_name}</td>
                    <td className="px-4 py-2 text-on-surface-variant">
                      {a.system_qty} → {a.counted_qty}
                    </td>
                    <td className={`px-4 py-2 font-medium ${a.difference < 0 ? 'text-error' : 'text-secondary'}`}>
                      {a.difference > 0 ? `+${a.difference}` : a.difference}
                    </td>
                    <td className="px-4 py-2 text-on-surface-variant">{LOSS_REASONS[a.reason] || a.reason}</td>
                    <td className="px-4 py-2 text-on-surface-variant">{a.created_by_name || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function InventoryReport({ data, start, end }) {
  const handleExportLowStock = () => {
    exportRestockPdf(data, start, end);
  };

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-start">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 flex-1">
          <StatCard label="Total Stock Value (Cost)" value={`₱${data.total_stock_value.toFixed(2)}`} icon={Package} />
          <div className="bg-surface border border-outline-variant rounded-xl p-4 flex flex-wrap gap-4">
            <div><p className="text-secondary font-bold text-xl">{data.available}</p><p className="text-xs text-on-surface-variant">Available</p></div>
            <div><p className="text-orange-500 font-bold text-xl">{data.low_stock}</p><p className="text-xs text-on-surface-variant">Low Stock</p></div>
            <div><p className="text-error font-bold text-xl">{data.out_of_stock}</p><p className="text-xs text-on-surface-variant">Out of Stock</p></div>
          </div>
        </div>
      </div>

      {(data.low_stock > 0 || data.out_of_stock > 0) && (
        <div className="bg-surface border border-outline-variant rounded-xl p-4">
          <div className="flex justify-between items-center mb-3">
            <h2 className="font-semibold text-on-surface">Restock List</h2>
            <button
              onClick={handleExportLowStock}
              className="border border-outline-variant text-primary text-sm font-medium px-3 py-1.5 rounded-lg flex items-center gap-1"
            >
              <Download size={16} /> Export Restock List
            </button>
          </div>
          <div className="space-y-2 max-h-64 overflow-y-auto">
            {data.out_of_stock_list.map((p) => (
              <div key={p.id} className="flex justify-between text-sm py-1.5 border-t border-outline-variant">
                <span className="text-on-surface">{p.name}</span>
                <span className="text-error font-medium">Out of Stock</span>
              </div>
            ))}
            {data.low_stock_list.map((p) => (
              <div key={p.id} className="flex justify-between text-sm py-1.5 border-t border-outline-variant">
                <span className="text-on-surface">{p.name}</span>
                <span className="text-orange-600 font-medium">{formatStock(p)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-surface border border-outline-variant rounded-xl p-4">
          <h2 className="font-semibold text-on-surface mb-3">Top Movers</h2>
          {data.top_movers.map((p) => (
            <div key={p.id} className="flex justify-between text-sm py-2 border-t border-outline-variant">
              <span className="text-on-surface">{p.name}</span>
              <span className="text-primary font-medium">{p.qty_sold} sold</span>
            </div>
          ))}
        </div>
        <div className="bg-surface border border-outline-variant rounded-xl p-4">
          <h2 className="font-semibold text-on-surface mb-3">Slow Movers</h2>
          {data.slow_movers.length === 0 ? (
            <p className="text-on-surface-variant text-sm">Everything sold at least once.</p>
          ) : data.slow_movers.map((p) => (
            <div key={p.id} className="flex justify-between text-sm py-2 border-t border-outline-variant">
              <span className="text-on-surface">{p.name}</span>
              <span className="text-on-surface-variant">{p.stock_quantity} pcs untouched</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function UtangReport({ data }) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <StatCard label="Total Outstanding" value={`₱${data.total_outstanding.toFixed(2)}`} icon={CreditCard} />
        <StatCard label="Charged This Period" value={`₱${data.charged_this_period.toFixed(2)}`} icon={TrendingUp} />
        <StatCard label="Paid This Period" value={`₱${data.paid_this_period.toFixed(2)}`} icon={Activity} />
      </div>
      <div className="bg-surface border border-outline-variant rounded-xl p-4">
        <h2 className="font-semibold text-on-surface mb-3">Top Debtors</h2>
        {data.top_debtors.length === 0 ? (
          <p className="text-on-surface-variant text-sm">No outstanding balances.</p>
        ) : data.top_debtors.map((c) => (
          <div key={c.id} className="flex justify-between text-sm py-2 border-t border-outline-variant">
            <span className="text-on-surface">{c.name}</span>
            <span className="text-error font-medium">₱{Number(c.balance).toFixed(2)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ProductReport({ start, end, onDatesChange }) {
  const [products, setProducts] = useState([]);
  const [selectedCategories, setSelectedCategories] = useState([]);
  const [catOpen, setCatOpen] = useState(false);
  const [granularity, setGranularity] = useState('day');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [productSearch, setProductSearch] = useState('');
  const [forecastWeeks, setForecastWeeks] = useState(4);
  const [bufferPct, setBufferPct] = useState(10);
  const [forecastMap, setForecastMap] = useState({});
  const [forecastList, setForecastList] = useState([]);
  const [forecastMeta, setForecastMeta] = useState(null);
  const { showToast } = useToast();

  useEffect(() => {
    apiFetch('/products').then((r) => r.json()).then(setProducts).catch(() => {});
  }, []);

  const categories = [...new Set(products.map((p) => p.category).filter(Boolean))].sort();

  const toggleCategory = (c) => {
    setSelectedCategories((prev) =>
      prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c]
    );
  };

  // Fallback stock lookup from /products so Available still works
  // even if the report API (old deployed server) doesn't return stock_quantity yet.
  // Also provides units_per_pack / unit_label for pack formatting.
  const stockMap = Object.fromEntries(products.map((p) => [Number(p.id), p]));
  const getAvailable = (p) => {
    if (p.stock_quantity !== undefined && p.stock_quantity !== null) return Number(p.stock_quantity);
    const full = stockMap[Number(p.id)];
    if (full?.stock_quantity !== undefined && full?.stock_quantity !== null) return Number(full.stock_quantity);
    return 0;
  };
  const getFullProduct = (p) => {
    const full = stockMap[Number(p.id)] || {};
    return {
      ...full,
      ...p,
      stock_quantity: getAvailable(p),
      units_per_pack: p.units_per_pack ?? full.units_per_pack,
      unit_label: p.unit_label ?? full.unit_label,
    };
  };

  // ₱ cost of a row's To Buy suggestion = whole-pack pcs × cost per piece.
  // /reports/forecast already returns est_cost; the fallback keeps the total
  // right against an older server by deriving it from the product's cost_price.
  // null = the product has no recorded cost yet (excluded from the total).
  const getEstCost = (p) => {
    if (typeof p.est_cost === 'number') return p.est_cost;
    const pcs = Number(p.suggested_total_pcs ?? 0);
    if (pcs <= 0) return 0;
    const cost = Number(stockMap[Number(p.id)]?.cost_price ?? p.cost_price ?? 0);
    return cost > 0 ? Math.round(pcs * cost * 100) / 100 : null;
  };
  // Same rows with est_cost resolved on every item — what the exports read.
  const withCost = (list) => (list || []).map((p) => ({ ...p, est_cost: getEstCost(p) }));
  // ₱ total of a list's To Buy suggestions (rows without a recorded cost
  // count as 0 — see noCostCount for how many are missing).
  const sumEstCost = (list) =>
    (list || []).reduce((sum, p) => {
      const c = getEstCost(p);
      return sum + (typeof c === 'number' ? c : 0);
    }, 0);
  const noCostCount = (list) => (list || []).filter((p) => getEstCost(p) == null).length;

  const handleGranularityChange = (newGran) => {
    setGranularity(newGran);
    // Auto-adjust top date range to match granularity — day=today, week=current week, month=current month
    const t = new Date();
    const iso = manilaIsoDate;
    if (newGran === 'day') {
      const d = iso(t);
      onDatesChange(d, d);
    } else if (newGran === 'week') {
      const day = t.getDay(); // 0 Sun - 6 Sat
      const diffToMonday = day === 0 ? -6 : 1 - day;
      const monday = new Date(t);
      monday.setDate(t.getDate() + diffToMonday);
      const sunday = new Date(monday);
      sunday.setDate(monday.getDate() + 6);
      onDatesChange(iso(monday), iso(sunday));
    } else if (newGran === 'month') {
      const first = new Date(t.getFullYear(), t.getMonth(), 1);
      const last = new Date(t.getFullYear(), t.getMonth() + 1, 0);
      onDatesChange(iso(first), iso(last));
    }
  };

  const [error, setError] = useState(null);
  const load = () => {
    setLoading(true);
    setData(null);
    setError(null);
    const params = new URLSearchParams({ start, end, granularity });
    if (selectedCategories.length > 0) params.set('categories', selectedCategories.join(','));
    apiFetch(`/reports/product-sales?${params}`).then(async (r) => {
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Failed to load');
      setData(d);
      setLoading(false);
    }).catch((e) => {
      setError(e.message);
      setLoading(false);
    });
  };

  useEffect(() => { load(); }, [start, end, granularity, selectedCategories.join(',')]);

  useEffect(() => {
    const params = new URLSearchParams({ weeks: forecastWeeks, buffer_pct: bufferPct });
    if (selectedCategories.length > 0) params.set('categories', selectedCategories.join(','));
    apiFetch(`/reports/forecast?${params}`).then(async (r) => {
      const d = await r.json();
      if (!r.ok) return;
      setForecastMeta({ weeks: d.weeks, buffer_pct: d.buffer_pct, start: d.start, end: d.end });
      setForecastMap(Object.fromEntries((d.items || []).map((it) => [Number(it.id), it])));
      setForecastList(d.items || []);
    }).catch(() => {});
  }, [forecastWeeks, bufferPct, selectedCategories.join(',')]);

  const categorySlug = selectedCategories.length > 0
    ? selectedCategories.map((c) => String(c).toLowerCase().replace(/[^a-z0-9]+/g, '-')).join('-').slice(0, 60)
    : 'all';
  const handleExport = () => {
    if (!data || !data.trend) return;
    const rows = [['Period', 'Qty Sold', 'Revenue', 'Transactions'], ...data.trend.map((t) => [t.period, t.qty_sold, t.revenue.toFixed(2), t.transactions])];
    downloadCsv(`product-${categorySlug}-${granularity}-${start}-to-${end}.csv`, rows);
  };

  const handleExportProducts = (productsToExport) => {
    if (!productsToExport || productsToExport.length === 0) return;
    const rows = [
      ['Product', 'Category', 'Qty Sold', 'Revenue', 'Available', `Avg/Wk (${forecastMeta?.weeks ?? forecastWeeks}w)`, 'Forecast Need', 'To Buy (next 7d)', 'Est. Cost (next 7d)'],
      ...productsToExport.map((p) => {
        const f = forecastMap[Number(p.id)];
        const cost = getEstCost(p);
        const costCell = p.buy_label && p.buy_label !== '—' && typeof cost === 'number' ? cost.toFixed(2) : '';
        return [p.name, p.category || '', p.qty_sold, Number(p.revenue).toFixed(2), getAvailable(p), f?.weekly_avg ?? '', f?.forecast_qty ?? '', f?.buy_label ?? '', costCell];
      }),
    ];
    const buyRows = productsToExport.filter((p) => p.buy_label && p.buy_label !== '—');
    rows.push([
      'TOTAL (next 7d)',
      '',
      '',
      '',
      '',
      '',
      '',
      `${buyRows.length} item(s)`,
      sumEstCost(productsToExport).toFixed(2),
    ]);
    downloadCsv(`products-${categorySlug}-${start}-to-${end}.csv`, rows);
  };
  const getForecast = (p) => forecastMap[Number(p.id)];
  // All-products list: forecast endpoint returns EVERY product (LEFT JOIN),
  // while top_products only has sellers in the selected range (INNER JOIN).
  // Merge so zero-sellers still show with 0 sold + forecast buy suggestion.
  const getAllProducts = () => {
    const sales = data?.top_products || [];
    if (!forecastList || forecastList.length === 0) return sales;
    const salesMap = Object.fromEntries(sales.map((p) => [Number(p.id), p]));
    const merged = forecastList.map((f) => ({
      ...f,
      qty_sold: salesMap[Number(f.id)]?.qty_sold ?? 0,
      revenue: salesMap[Number(f.id)]?.revenue ?? 0,
    }));
    const forecastIds = new Set(forecastList.map((f) => Number(f.id)));
    sales.forEach((p) => {
      if (!forecastIds.has(Number(p.id))) merged.push({ ...p, buy_label: '—' });
    });
    merged.sort((a, b) => Number(b.qty_sold || 0) - Number(a.qty_sold || 0) || String(a.name).localeCompare(String(b.name)));
    return merged;
  };

  return (
    <div className="space-y-4">
      <div className="bg-surface border border-outline-variant rounded-xl p-4">
        <h2 className="font-semibold text-on-surface mb-3">Product Sales — Day / Week / Month</h2>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          <div className="relative">
            <label className="text-xs text-on-surface-variant">Categories — only selected are exported to PDF</label>
            <button
              type="button"
              onClick={() => setCatOpen((v) => !v)}
              className="w-full border border-outline-variant rounded-lg px-3 py-2 mt-1 text-sm text-left flex justify-between items-center bg-surface"
            >
              <span className="truncate">
                {selectedCategories.length === 0
                  ? 'All categories'
                  : `${selectedCategories.length} selected: ${selectedCategories.join(', ')}`}
              </span>
              <span className="text-on-surface-variant ml-2">{catOpen ? '▲' : '▼'}</span>
            </button>
            {catOpen && (
              <div className="absolute z-20 mt-1 w-full bg-surface border border-outline-variant rounded-lg shadow-lg max-h-64 overflow-y-auto p-2">
                <div className="flex justify-between items-center px-1 pb-2">
                  <button
                    type="button"
                    onClick={() => setSelectedCategories(categories)}
                    className="text-primary text-xs font-medium"
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedCategories([])}
                    className="text-on-surface-variant text-xs font-medium"
                  >
                    Clear
                  </button>
                </div>
                {categories.length === 0 && (
                  <p className="text-xs text-on-surface-variant px-1 py-2">No categories found.</p>
                )}
                {categories.map((c) => (
                  <label key={c} className="flex items-center gap-2 px-1 py-1.5 text-sm cursor-pointer hover:bg-surface-container-low rounded">
                    <input
                      type="checkbox"
                      checked={selectedCategories.includes(c)}
                      onChange={() => toggleCategory(c)}
                      className="accent-blue-600"
                    />
                    <span className="text-on-surface truncate">{c}</span>
                  </label>
                ))}
                <button
                  type="button"
                  onClick={() => setCatOpen(false)}
                  className="w-full mt-1 bg-primary text-white text-sm font-medium rounded-lg px-3 py-1.5"
                >
                  Done ({selectedCategories.length === 0 ? 'All' : selectedCategories.length})
                </button>
              </div>
            )}
          </div>
          <div>
            <label className="text-xs text-on-surface-variant">Granularity</label>
            <select value={granularity} onChange={(e) => handleGranularityChange(e.target.value)} className="w-full border border-outline-variant rounded-lg px-3 py-2 mt-1">
              <option value="day">Day</option>
              <option value="week">Week</option>
              <option value="month">Month</option>
            </select>
          </div>
          <div className="flex items-end">
            <button onClick={handleExport} className="w-full border border-outline-variant text-primary text-sm font-medium px-3 py-2 rounded-lg flex items-center justify-center gap-1">
              <Download size={16} /> Export CSV
            </button>
          </div>
        </div>
        {selectedCategories.length > 0 && (
          <p className="text-xs text-on-surface-variant mt-2">Showing: <span className="font-medium text-on-surface">{selectedCategories.join(', ')}</span> — {granularity} breakdown for {start} to {end} — only these categories will be exported to PDF below</p>
        )}
      </div>

      {error ? (
        <p className="text-error text-sm">Error: {error}</p>
      ) : loading ? (
        <p className="text-on-surface-variant text-sm">Loading...</p>
      ) : !data || !data.trend ? (
        <p className="text-on-surface-variant text-sm">No data.</p>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <StatCard label="Total Qty Sold" value={data.total_qty} icon={Package} />
            <StatCard label="Total Revenue" value={`₱${Number(data.total_revenue).toFixed(2)}`} icon={TrendingUp} />
            <StatCard label="Transactions" value={data.total_transactions} icon={Activity} />
          </div>

          <div className="bg-surface border border-outline-variant rounded-xl p-4">
            <h3 className="font-semibold text-on-surface mb-3">Trend — Qty Sold per {granularity}</h3>
            {data.trend.length === 0 ? (
              <p className="text-on-surface-variant text-sm">No sales for this product in range.</p>
            ) : (
              <BarChart items={data.trend} valueKey="qty_sold" labelFormatter={(t) => `${t.period}: ${t.qty_sold} pcs`} />
            )}
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-sm min-w-[500px]">
                <thead className="bg-surface-container-low text-on-surface-variant">
                  <tr>
                    <th className="px-4 py-2">Period</th>
                    <th className="px-4 py-2">Qty Sold</th>
                    <th className="px-4 py-2">Revenue</th>
                    <th className="px-4 py-2">Transactions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.trend.map((t) => (
                    <tr key={t.period} className="border-t border-outline-variant">
                      <td className="px-4 py-2 text-on-surface">{t.period}</td>
                      <td className="px-4 py-2 font-medium text-on-surface">{t.qty_sold} pcs</td>
                      <td className="px-4 py-2 text-on-surface-variant">₱{Number(t.revenue).toFixed(2)}</td>
                      <td className="px-4 py-2 text-on-surface-variant">{t.transactions}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {data.top_products && (
            <div className="bg-surface border border-outline-variant rounded-xl p-4">
              <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-2 mb-3">
                <h3 className="font-semibold text-on-surface">{selectedCategories.length > 0 ? `Products in ${selectedCategories.join(', ')} — ${getAllProducts().length} products` : `All Products — ${getAllProducts().length} products`}</h3>
                <div className="flex items-center gap-3">
                  <button onClick={() => setShowAll(!showAll)} className="text-primary text-sm font-medium">
                    {showAll ? 'Show Top 10' : `Show All (${getAllProducts().length})`}
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 mb-3 text-sm">
                <span className="text-on-surface-variant text-xs">Next-week forecast based on last</span>
                <select value={forecastWeeks} onChange={(e) => setForecastWeeks(Number(e.target.value))} className="border border-outline-variant rounded-lg px-2 py-1 text-sm">
                  <option value={2}>2 weeks avg</option>
                  <option value={4}>4 weeks avg</option>
                  <option value={8}>8 weeks avg</option>
                </select>
                <select value={bufferPct} onChange={(e) => setBufferPct(Number(e.target.value))} className="border border-outline-variant rounded-lg px-2 py-1 text-sm">
                  <option value={0}>+0% buffer</option>
                  <option value={10}>+10% buffer</option>
                  <option value={20}>+20% buffer</option>
                </select>
                {forecastMeta && (
                  <span className="text-on-surface-variant text-xs">({forecastMeta.start} to {forecastMeta.end})</span>
                )}
              </div>
              <input type="text" placeholder="Search products..." value={productSearch} onChange={(e) => setProductSearch(e.target.value)} className="w-full border border-outline-variant rounded-lg px-3 py-2 mb-3 text-sm" />
              {(() => {
                const all = getAllProducts();
                const filtered = all.filter((p) => p.name.toLowerCase().includes(productSearch.toLowerCase()) || (p.category||'').toLowerCase().includes(productSearch.toLowerCase()));
                const display = showAll ? filtered : filtered.slice(0, 10);
                // Fills the Purchase Sheet the supplier trip uses; import lives in Inventory → Stock In.
                const handlePurchaseSheet = async () => {
                  const onlySelected = selectedCategories.length > 0
                    ? filtered.filter((p) => selectedCategories.includes(p.category))
                    : filtered;
                  try {
                    const count = await exportPurchaseSheetXlsx(withCost(onlySelected), selectedCategories);
                    if (count === 0) showToast('Nothing to buy — no To Buy suggestions in this range', 'error');
                  } catch (err) {
                    showToast(err.message || 'Purchase Sheet export failed', 'error');
                  }
                };
                if (filtered.length === 0) return <p className="text-on-surface-variant text-sm">No products found.</p>;
                const buyRows = filtered.filter((p) => p.buy_label && p.buy_label !== '—');
                const totalEst = sumEstCost(filtered);
                const unknownCost = noCostCount(filtered);
                return (
                  <>
                    {!showAll && filtered.length > 10 && <p className="text-xs text-on-surface-variant mb-2">Showing top 10 of {filtered.length} — click Show All to see all</p>}
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-3 bg-surface-container-low border border-outline-variant rounded-lg px-3 py-2">
                      <span className="text-sm text-on-surface">
                        Est. spend for next 7 days:{' '}
                        <span className="font-semibold text-primary">₱{totalEst.toFixed(2)}</span>
                      </span>
                      <span className="text-xs text-on-surface-variant">
                        {buyRows.length} product{buyRows.length === 1 ? '' : 's'} to buy
                        {unknownCost > 0 && ` · ${unknownCost} without a recorded cost`}
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-sm min-w-[820px]">
                        <thead className="bg-surface-container-low text-on-surface-variant">
                          <tr>
                            <th className="px-4 py-2">Product</th>
                            <th className="px-4 py-2">Qty Sold</th>
                            <th className="px-4 py-2">Revenue</th>
                            <th className="px-4 py-2">Available</th>
                            <th className="px-4 py-2">To Buy (next 7d)</th>
                            <th className="px-4 py-2">Est. Cost</th>
                          </tr>
                        </thead>
                        <tbody>
                          {display.map((p) => {
                            const cost = getEstCost(p);
                            const fc = getForecast(p);
                            const showCost = p.buy_label && p.buy_label !== '—' && typeof cost === 'number';
                            const perPiece = showCost
                              ? (Number(fc?.cost_price) > 0 ? Number(fc.cost_price) : cost / (Number(fc?.suggested_total_pcs) || 1))
                              : null;
                            return (
                              <tr key={p.id} className="border-t border-outline-variant">
                                <td className="px-4 py-2 text-on-surface">
                                  {p.name} <span className="text-on-surface-variant text-xs">{p.category || ''}</span>
                                </td>
                                <td className="px-4 py-2 font-medium text-on-surface">{p.qty_sold} sold</td>
                                <td className="px-4 py-2 text-on-surface-variant">₱{Number(p.revenue).toFixed(2)}</td>
                                <td className="px-4 py-2 text-on-surface-variant">{formatStock(getFullProduct(p))}</td>
                                <td className="px-4 py-2 font-medium text-on-surface" title={fc ? `Avg ${fc.weekly_avg}/wk over ${forecastMeta?.weeks ?? forecastWeeks}w, forecast ${fc.forecast_qty} pcs, stock ${getAvailable(p)} → need ${fc.suggested_qty ?? '?'} pcs · pack = ${fc.units_per_pack ?? fc.pack_size ?? '?'} pcs (whole packs, rounded up)` : 'No forecast yet'}>
                                  {fc?.buy_label ?? '—'}
                                </td>
                                <td className="px-4 py-2 font-medium text-on-surface" title={showCost && perPiece ? `${fc?.suggested_total_pcs ?? '?'} pcs × ₱${perPiece.toFixed(2)}/pc` : 'No cost recorded for this product yet'}>
                                  {showCost ? `₱${cost.toFixed(2)}` : '—'}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 mt-3">
                      <button
                        onClick={() => handleExportProducts(filtered)}
                        className="text-primary text-sm font-medium flex items-center gap-1"
                      >
                        <Download size={14} /> Export products CSV
                      </button>
                      <button
                        onClick={() => {
                          const onlySelected = selectedCategories.length > 0
                            ? filtered.filter((p) => selectedCategories.includes(p.category))
                            : filtered;
                          exportForecastPdf(withCost(onlySelected), forecastMeta, start, end, selectedCategories);
                        }}
                        className="text-primary text-sm font-medium flex items-center gap-1"
                        title={selectedCategories.length > 0 ? `PDF will include only: ${selectedCategories.join(', ')}` : 'PDF will include all categories'}
                      >
                        <Download size={14} /> Export forecast PDF{selectedCategories.length > 0 ? ` (${selectedCategories.length} cat.)` : ''}
                      </button>
                      <button
                        onClick={handlePurchaseSheet}
                        className="text-primary text-sm font-medium flex items-center gap-1"
                        title="Fill Qty / Loose pcs / Price at the supplier, then import it in Inventory → Stock In"
                      >
                        <Download size={14} /> Purchase Sheet (.xlsx){selectedCategories.length > 0 ? ` (${selectedCategories.length} cat.)` : ''}
                      </button>
                    </div>
                    {selectedCategories.length > 0 && (
                      <p className="text-xs text-on-surface-variant mt-1">PDF and Purchase Sheet exports are limited to: {selectedCategories.join(', ')}</p>
                    )}
                  </>
                );
              })()}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default Reports;