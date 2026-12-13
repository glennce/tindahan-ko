import { apiFetch } from '../api';
import { useState, useEffect, useRef } from 'react';
import ProductModal from '../components/ProductModal';
import RepackModal from '../components/RepackModal';
import { useToast } from '../context/ToastContext';
import ConfirmModal from '../components/ConfirmModal';
import { formatStock } from '../utils';
import { Eye, Upload } from 'lucide-react';

const API = '/products';

const AUDIT_REASONS = [
  { value: 'unrecorded_sale', label: 'Sold but not recorded' },
  { value: 'theft', label: 'Theft / missing' },
  { value: 'damaged', label: 'Damaged' },
  { value: 'expired', label: 'Expired' },
  { value: 'miscount_correction', label: 'Miscount correction' },
  { value: 'supplier_shortage', label: 'Supplier shortage' },
  { value: 'return_correction', label: 'Return correction' },
  { value: 'other', label: 'Other' },
];

function reasonLabel(v) {
  return (AUDIT_REASONS.find((r) => r.value === v) || {}).label || v;
}

function Inventory() {
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState(null);
  const [search, setSearch] = useState('');
  const [activeCategory, setActiveCategory] = useState('All');
  const [repackOpen, setRepackOpen] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState(null);
  const { showToast } = useToast();
  const [page, setPage] = useState(1);
  const PER_PAGE = 20;
  const [view, setView] = useState('products');
  const [adjustments, setAdjustments] = useState([]);
  const [auditSummary, setAuditSummary] = useState(null);
  const [quickCounts, setQuickCounts] = useState({});
  const [quickReason, setQuickReason] = useState('unrecorded_sale');
  const [quickNotes, setQuickNotes] = useState('');
  const [bulkSaving, setBulkSaving] = useState(false);
  const [auditSearch, setAuditSearch] = useState('');
  const [auditProductSearch, setAuditProductSearch] = useState('');
  const [auditProductCategory, setAuditProductCategory] = useState('All');
  const [auditPage, setAuditPage] = useState(1);
  const AUDIT_PER_PAGE = 20;
  // Bulk Stock In (audit-style): one row per product, one save for all
  const [stockinRows, setStockinRows] = useState({});
  const [stockinSearch, setStockinSearch] = useState('');
  const [stockinCategory, setStockinCategory] = useState('All');
  const [stockinSaving, setStockinSaving] = useState(false);
  const [stockinPayMethod, setStockinPayMethod] = useState('cash');
  const [stockinPreviewOpen, setStockinPreviewOpen] = useState(false);
  const [stockinImporting, setStockinImporting] = useState(false);
  const stockinFileRef = useRef(null);
  const [restockLogs, setRestockLogs] = useState([]);
  const [restockSearch, setRestockSearch] = useState('');
  const [restockPage, setRestockPage] = useState(1);
  const RESTOCK_PER_PAGE = 20;
  const [selectedRestock, setSelectedRestock] = useState(null);
  const [stockinPage, setStockinPage] = useState(1);
  const STOCKIN_PER_PAGE = 20;
  const [auditCountPage, setAuditCountPage] = useState(1);
  const AUDIT_COUNT_PER_PAGE = 20;
  // Combined history (stock-in + audit)
  const [historyType, setHistoryType] = useState('all');
  const [historySearch, setHistorySearch] = useState('');
  const [historyPage, setHistoryPage] = useState(1);
  const HISTORY_PER_PAGE = 20;

  const fetchProducts = () => {
    setLoading(true);
    apiFetch(API)
      .then((res) => res.json())
      .then((data) => {
        setProducts(data);
        setLoading(false);
      })
      .catch((err) => {
        setError(err.message);
        setLoading(false);
      });
  };

  const categories = ['All', ...new Set(products.map((p) => p.category).filter(Boolean))];

  // Combo / prepared product (e.g. brewed coffee): its own stock_quantity is
  // unused — real stock lives in the components (see product_components).
  const isCombo = (p) => Array.isArray(p.components) && p.components.length > 0;
  const comboLabel = (p) =>
    `Made to order — ${p.components.map((c) => `${Number(c.quantity)}× ${c.name}`).join(' + ')}`;
  const QUICK_COUNT = 6; // "All" + 5 real categories shown as pills
  const quickCategories = categories.slice(0, QUICK_COUNT);
  const moreCategories = categories.slice(QUICK_COUNT);
  const activeInMore = moreCategories.includes(activeCategory);

  const filteredProducts = products.filter((p) => {
    const matchesSearch =
      p.name.toLowerCase().includes(search.toLowerCase()) ||
      (p.sku || '').toLowerCase().includes(search.toLowerCase()) ||
      (p.category || '').toLowerCase().includes(search.toLowerCase());
    const matchesCategory = activeCategory === 'All' || p.category === activeCategory;
    return matchesSearch && matchesCategory;
  });
  
    const totalPages = Math.max(Math.ceil(filteredProducts.length / PER_PAGE), 1);
    const paginatedProducts = filteredProducts.slice((page - 1) * PER_PAGE, page * PER_PAGE);

  const fetchAudits = () => {
    apiFetch('/stock-adjustments').then((res) => res.json()).then((d) => Array.isArray(d) && setAdjustments(d)).catch(() => {});
    apiFetch('/stock-adjustments/summary').then((res) => res.json()).then(setAuditSummary).catch(() => {});
    apiFetch('/restock-logs').then((res) => res.json()).then((d) => Array.isArray(d) && setRestockLogs(d)).catch(() => {});
  };

  // One button updates every entered shelf count at once
  const quickPendingCount = Object.values(quickCounts).filter((v) => v !== '' && v != null).length;
  const handleBulkSave = async () => {
    const entries = Object.entries(quickCounts).filter(([, v]) => v !== '' && v != null);
    if (entries.length === 0) { showToast('Enter at least one shelf count', 'error'); return; }
    const byId = Object.fromEntries(products.map((p) => [String(p.id), p]));
    const invalid = entries.filter(([, v]) => { const n = Number(v); return !Number.isFinite(n) || n < 0; });
    if (invalid.length > 0) {
      showToast(`Invalid count for: ${invalid.map(([id]) => byId[id]?.name || `#${id}`).join(', ')}`, 'error');
      return;
    }
    setBulkSaving(true);
    try {
      const res = await apiFetch('/stock-adjustments/bulk', {
        method: 'POST',
        body: JSON.stringify({
          items: entries.map(([id, v]) => ({ product_id: Number(id), counted_qty: Number(v) })),
          reason: quickReason,
          notes: quickNotes,
        }),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || 'Bulk update failed');
      const savedIds = new Set((result.saved || []).map((s) => String(s.product_id)));
      const skippedIds = new Set((result.skipped || []).map((s) => String(s.product_id)));
      setQuickCounts((prev) => {
        const next = { ...prev };
        for (const id of [...savedIds, ...skippedIds]) delete next[id];
        return next;
      });
      fetchProducts();
      fetchAudits();
      const skipped = (result.skipped || []).length;
      showToast(
        skipped > 0
          ? `Updated ${savedIds.size} product${savedIds.size === 1 ? '' : 's'} (${skipped} unchanged — skipped)`
          : `Updated ${savedIds.size} product${savedIds.size === 1 ? '' : 's'} — stocks corrected`
      );
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setBulkSaving(false);
    }
  };

  useEffect(() => {
    fetchProducts();
    fetchAudits();
  }, []);

  useEffect(() => {
    setPage(1);
  }, [search, activeCategory]);

  useEffect(() => {
    setAuditPage(1);
  }, [auditSearch]);

  useEffect(() => {
    setRestockPage(1);
  }, [restockSearch]);

  useEffect(() => {
    setStockinPage(1);
  }, [stockinSearch, stockinCategory]);

  useEffect(() => {
    setAuditCountPage(1);
  }, [auditProductSearch, auditProductCategory]);

  useEffect(() => {
    setHistoryPage(1);
  }, [historyType, historySearch]);

  const openAddModal = () => {
    setEditingProduct(null);
    setModalOpen(true);
  };

  const openEditModal = (product) => {
    setEditingProduct(product);
    setModalOpen(true);
  };

  const handleSave = async (formData) => {
    const isEditing = Boolean(editingProduct);
    const url = isEditing ? `${API}/${editingProduct.id}` : API;
    const method = isEditing ? 'PUT' : 'POST';

    try {
      const res = await apiFetch(url, {
        method,
        body: JSON.stringify(formData),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Save failed');
      }
      setModalOpen(false);
      fetchProducts();
      showToast(isEditing ? 'Product updated' : 'Product added'); // refresh the list with the latest data from the server
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  const setStockinField = (id, field, value) => {
    setStockinRows((prev) => ({ ...prev, [id]: { packs: '', loose: '', costPack: '', ...(prev[id] || {}), [field]: value } }));
  };

  const stockinPiecesFor = (p, row) => {
    if (!row) return 0;
    const packs = Number(row.packs) || 0;
    const loose = Number(String(row.loose).replace(/[^0-9]/g, '')) || 0;
    if (packs < 0 || loose < 0) return -1;
    return p.units_per_pack ? packs * p.units_per_pack + loose : packs + loose;
  };

  const stockinCostPerPieceFor = (p, row) => {
    if (!row?.costPack) return null;
    const packPrice = Number(row.costPack);
    if (!Number.isFinite(packPrice) || packPrice < 0) return -1;
    if (p.units_per_pack) return Math.round((packPrice / p.units_per_pack) * 10000) / 10000;
    return packPrice;
  };

  // One button adds stock to every filled-in row at once
  const stockinPendingCount = Object.entries(stockinRows).filter(([id, row]) => {
    if (!row) return false;
    const p = products.find((x) => String(x.id) === String(id));
    if (!p) return false;
    return stockinPiecesFor(p, row) > 0;
  }).length;

  // Drawer deduction preview: qty × (new cost if typed, else current cost)
  const stockinTotalCost = Object.entries(stockinRows).reduce((sum, [id, row]) => {
    const p = products.find((x) => String(x.id) === String(id));
    if (!p || !row) return sum;
    const pieces = stockinPiecesFor(p, row);
    if (!(pieces > 0)) return sum;
    const newCost = stockinCostPerPieceFor(p, row);
    const effective = newCost != null && newCost !== -1 ? newCost : Number(p.cost_price || 0);
    return sum + pieces * effective;
  }, 0);

  // Full preview list: every filled-in row across all pages/search, not just this page
  const stockinPreviewItems = Object.entries(stockinRows)
    .map(([id, row]) => {
      const p = products.find((x) => String(x.id) === String(id));
      if (!p || !row) return null;
      const pieces = stockinPiecesFor(p, row);
      if (!(pieces > 0)) return null;
      const typedCost = stockinCostPerPieceFor(p, row);
      const effectiveCost = typedCost != null && typedCost !== -1 ? typedCost : Number(p.cost_price || 0);
      return {
        id: String(id),
        product: p,
        packs: Number(row.packs) || 0,
        loose: Number(String(row.loose).replace(/[^0-9]/g, '')) || 0,
        pieces,
        oldQty: Number(p.stock_quantity),
        newQty: Number(p.stock_quantity) + pieces,
        costPerPiece: effectiveCost,
        costChanged: typedCost != null && typedCost !== -1,
        lineCost: pieces * effectiveCost,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.product.name.localeCompare(b.product.name));

  const handleBulkStockIn = async () => {
    const byId = Object.fromEntries(products.map((p) => [String(p.id), p]));
    const items = [];
    for (const [id, row] of Object.entries(stockinRows)) {
      const p = byId[id];
      if (!p || !row) continue;
      const pieces = stockinPiecesFor(p, row);
      if (pieces <= 0) continue;
      const costPerPiece = stockinCostPerPieceFor(p, row);
      if (pieces < 0 || costPerPiece === -1) {
        showToast(`Invalid entry for: ${p.name}`, 'error');
        return;
      }
      items.push({ product_id: Number(id), quantity: pieces, cost_price: costPerPiece });
    }
    if (items.length === 0) { showToast('Enter at least one stock-in quantity', 'error'); return; }
    setStockinSaving(true);
    try {
      const res = await apiFetch(`${API}/restock/bulk`, {
        method: 'POST',
        body: JSON.stringify({ items, payment_method: stockinPayMethod }),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || 'Stock-in failed');
      const savedIds = new Set((result.saved || []).map((s) => String(s.id)));
      setStockinRows((prev) => {
        const next = { ...prev };
        for (const id of savedIds) delete next[id];
        return next;
      });
      fetchProducts();
      fetchAudits();
      const deducted = Number(result.total_cost || 0);
      showToast(
        deducted > 0
          ? `Stocked in ${savedIds.size} product${savedIds.size === 1 ? '' : 's'} — ₱${deducted.toFixed(2)} deducted from ${stockinPayMethod === 'gcash' ? 'GCash' : 'Cash Drawer'}`
          : `Stocked in ${savedIds.size} product${savedIds.size === 1 ? '' : 's'}`
      );
      setStockinPreviewOpen(false);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setStockinSaving(false);
    }
  };

  const removePreviewItem = (id) => {
    setStockinRows((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  // Import a Purchase Sheet (Reports → Purchase Sheet .xlsx) filled at the
  // supplier: matches rows by hidden ID column (product name as fallback),
  // fills the stock-in rows, then the normal Review / Confirm applies them
  // in one shot (stock + cost + Cash Drawer expense).
  const handleStockinImport = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow re-selecting the same file later
    if (!file) return;
    setStockinImporting(true);
    try {
      const XLSX = await import('xlsx');
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const grid = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: '' });
      if (grid.length === 0) throw new Error('The sheet is empty');

      // Header row = the one holding Product + Qty (tolerates title rows above it).
      const norm = (v) => String(v ?? '').trim().toLowerCase();
      const headerIdx = grid.findIndex((row) =>
        row.some((c) => ['product', 'product name', 'name'].includes(norm(c))) &&
        row.some((c) => norm(c).includes('qty'))
      );
      if (headerIdx === -1) throw new Error('No Product/Qty columns found — this does not look like a Purchase Sheet');
      const header = grid[headerIdx].map(norm);
      const col = (...names) => names.reduce((found, n) => (found !== -1 ? found : header.indexOf(n)), -1);
      const iId = col('id');
      const iName = col('product', 'product name', 'name');
      const iPacks = col('qty to buy', 'qty to buy (packs)', 'qty (packs)', 'packs', 'qty');
      const iLoose = col('loose pcs', 'loose pieces', 'loose');
      const iPrice = col('price/pack ₱', 'price/pack', 'price per pack ₱', 'price per pack', 'cost/pack ₱', 'cost/pack', 'price', 'cost');
      if (iName === -1 || (iPacks === -1 && iLoose === -1)) {
        throw new Error('Missing Product or Qty column — this does not look like a Purchase Sheet');
      }

      const num = (v) => {
        const n = Number(String(v ?? '').replace(/[^0-9.]/g, ''));
        return Number.isFinite(n) ? n : 0;
      };
      const byId = new Map(products.map((p) => [String(p.id), p]));
      const byName = new Map(products.map((p) => [p.name.trim().toLowerCase(), p]));

      const next = {};
      const skipped = [];
      let filled = 0;
      for (const row of grid.slice(headerIdx + 1)) {
        const packs = iPacks === -1 ? 0 : num(row[iPacks]);
        const loose = iLoose === -1 ? 0 : num(row[iLoose]);
        if (packs <= 0 && loose <= 0) continue; // blank = not bought this trip
        const name = String(row[iName] ?? '').trim();
        const idVal = iId === -1 ? '' : String(row[iId] ?? '').trim();
        const p = (idVal && byId.get(idVal)) || byName.get(name.toLowerCase());
        if (!p || isCombo(p)) {
          if (name || idVal) skipped.push(name || `#${idVal}`);
          continue;
        }
        const priceStr = iPrice === -1 ? '' : String(row[iPrice] ?? '').replace(/[^0-9.]/g, '');
        filled++;
        next[String(p.id)] = {
          packs: packs > 0 ? String(packs) : '',
          loose: loose > 0 ? String(loose) : '',
          costPack: priceStr !== '' && Number.isFinite(Number(priceStr)) ? priceStr : '',
        };
      }
      if (filled === 0) {
        throw new Error(
          skipped.length > 0
            ? `None of the products matched (${skipped.slice(0, 3).join(', ')})`
            : 'No quantities found — fill Qty to buy / Loose pcs in the sheet first'
        );
      }
      setStockinRows((prev) => ({ ...prev, ...next }));
      setStockinSearch('');
      setStockinCategory('All');
      setStockinPage(1);
      setStockinPreviewOpen(true);
      showToast(`Imported ${filled} product${filled === 1 ? '' : 's'} from ${file.name} — check the list, then Confirm`);
      if (skipped.length > 0) {
        showToast(
          `Skipped ${skipped.length}: ${skipped.slice(0, 4).join(', ')}${skipped.length > 4 ? ` +${skipped.length - 4} more` : ''}`,
          'error'
        );
      }
    } catch (err) {
      showToast(err.message || 'Import failed', 'error');
    } finally {
      setStockinImporting(false);
    }
  };

  const handleRepack = async (data) => {
    try {
      const res = await apiFetch(`${API}/repack`, {
        method: 'POST',
        body: JSON.stringify(data),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || 'Repack failed');
      fetchProducts();
      const destName = result.log.dest_name;
      const costNote = result.log.dest_cost != null ? ` · ${destName} cost now ₱${Number(result.log.dest_cost).toFixed(2)}/pc` : '';
      showToast(`Repacked ${result.log.source_qty} ${result.log.source_name} → ${result.log.dest_qty} ${destName}${costNote}`);
      return true;
    } catch (err) {
      showToast(err.message, 'error');
      throw err;
    }
  };

  const requestDelete = (id) => {
    setPendingDeleteId(id);
  };

  const confirmDelete = async () => {
    const id = pendingDeleteId;
    setPendingDeleteId(null);
    try {
      const res = await apiFetch(`${API}/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Delete failed');
      fetchProducts();
      showToast('Product deleted');
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  if (loading) return <p className="text-on-surface-variant">Loading products...</p>;
  if (error) return <p className="text-error">Error: {error}</p>;

  function getStatus(product) {
    if (isCombo(product)) return { label: 'Made to order', className: 'bg-purple-100 text-purple-700' };
    if (product.stock_quantity <= 0) return { label: 'Out of Stock', className: 'bg-error-container text-error' };
    if (product.stock_quantity <= product.low_stock_threshold) return { label: 'Low Stock', className: 'bg-orange-100 text-orange-700' };
    return { label: 'Available', className: 'bg-secondary-container text-secondary' };
  } 

  const filteredAudits = adjustments.filter((a) =>
    !auditSearch || (a.product_name || '').toLowerCase().includes(auditSearch.toLowerCase()) || (a.reason || '').toLowerCase().includes(auditSearch.toLowerCase())
  );
  const auditTotalPages = Math.max(Math.ceil(filteredAudits.length / AUDIT_PER_PAGE), 1);
  const paginatedAudits = filteredAudits.slice((auditPage - 1) * AUDIT_PER_PAGE, auditPage * AUDIT_PER_PAGE);
  // Quick-count list: same products, grouped by category for fast shelf updates
  const quickList = products.filter((p) => {
    const q = auditProductSearch.trim().toLowerCase();
    const matchesSearch = !q ||
      p.name.toLowerCase().includes(q) ||
      (p.sku || '').toLowerCase().includes(q) ||
      (p.category || '').toLowerCase().includes(q);
    const matchesCategory = auditProductCategory === 'All' || (p.category || '') === auditProductCategory;
    return matchesSearch && matchesCategory;
  });
  const quickGroups = [...categories.filter((c) => c !== 'All'), ''];
  // Quick-count list is paginated (same 20/page pattern as Products) so long
  // catalogs stay usable; category headers are kept for items on this page.
  const auditCountTotalPages = Math.max(Math.ceil(quickList.length / AUDIT_COUNT_PER_PAGE), 1);
  const safeAuditCountPage = Math.min(auditCountPage, auditCountTotalPages);
  const paginatedQuickList = quickList.slice((safeAuditCountPage - 1) * AUDIT_COUNT_PER_PAGE, safeAuditCountPage * AUDIT_COUNT_PER_PAGE);
  const quickVisibleGroups = quickGroups
    .map((c) => ({ name: c || 'Uncategorized', items: paginatedQuickList.filter((p) => (p.category || '') === c) }))
    .filter((g) => g.items.length > 0);
  // Bulk stock-in list: same products, same grouping as audit
  const stockinList = products.filter((p) => {
    if (isCombo(p)) return false; // combos have no stock of their own — stock their ingredients
    const q = stockinSearch.trim().toLowerCase();
    const matchesSearch = !q ||
      p.name.toLowerCase().includes(q) ||
      (p.sku || '').toLowerCase().includes(q) ||
      (p.category || '').toLowerCase().includes(q);
    const matchesCategory = stockinCategory === 'All' || (p.category || '') === stockinCategory;
    return matchesSearch && matchesCategory;
  });
  // Paginate the stock-in entry list (20/page, same as Products); category headers kept for this page.
  const stockinTotalPages = Math.max(Math.ceil(stockinList.length / STOCKIN_PER_PAGE), 1);
  const safeStockinPage = Math.min(stockinPage, stockinTotalPages);
  const paginatedStockinList = stockinList.slice((safeStockinPage - 1) * STOCKIN_PER_PAGE, safeStockinPage * STOCKIN_PER_PAGE);
  const stockinVisibleGroups = quickGroups
    .map((c) => ({ name: c || 'Uncategorized', items: paginatedStockinList.filter((p) => (p.category || '') === c) }))
    .filter((g) => g.items.length > 0);
  // Restock history: one entry per Confirm (batch), like a sales transaction.
  // Legacy single-row logs are wrapped as one-item batches so old + new read the same.
  const restockBatches = restockLogs.flatMap((e) => {
    if (Array.isArray(e.items)) return [e];
    return [{
      batch_id: `single-${e.id}`,
      created_at: e.created_at,
      created_by_name: e.created_by_name,
      item_count: 1,
      total_qty: Number(e.qty_added || 0),
      items: [e],
    }];
  });
  const filteredRestocks = restockBatches.filter((b) => {
    const q = restockSearch.trim().toLowerCase();
    if (!q) return true;
    return (b.items || []).some((it) => (it.product_name || '').toLowerCase().includes(q));
  });
  const restockTotalPages = Math.max(Math.ceil(filteredRestocks.length / RESTOCK_PER_PAGE), 1);
  const paginatedRestocks = filteredRestocks.slice((restockPage - 1) * RESTOCK_PER_PAGE, restockPage * RESTOCK_PER_PAGE);
  // Combined history: stock-in batches + audit rows, newest first
  const combinedHistory = [
    ...restockBatches.map((b) => ({
      kind: 'stockin',
      id: `stockin-${b.batch_id}`,
      created_at: b.created_at,
      created_by_name: b.created_by_name,
      productText: (b.items || []).map((it) => it.product_name).join(', '),
      detailText: `${b.item_count} product${b.item_count === 1 ? '' : 's'} · +${b.total_qty}`,
      changeText: `+${b.total_qty}`,
      changeClass: 'text-secondary',
      extra: `Stock In · ${b.item_count} product${b.item_count === 1 ? '' : 's'}`,
      ref: b,
    })),
    ...adjustments.map((a) => ({
      kind: 'audit',
      id: `audit-${a.id}`,
      created_at: a.created_at,
      created_by_name: a.created_by_name,
      productText: a.product_name || '',
      detailText: `${a.system_qty} → ${a.counted_qty} · ${reasonLabel(a.reason)}${a.notes ? ` · ${a.notes}` : ''}`,
      changeText: `${Number(a.difference) > 0 ? `+${a.difference}` : a.difference}`,
      changeClass: Number(a.difference) < 0 ? 'text-error' : 'text-secondary',
      extra: `Stock Audit · ${reasonLabel(a.reason)}`,
      ref: a,
    })),
  ].sort((x, y) => new Date(y.created_at) - new Date(x.created_at));
  const filteredHistory = combinedHistory.filter((h) => {
    if (historyType !== 'all' && h.kind !== historyType) return false;
    const q = historySearch.trim().toLowerCase();
    if (!q) return true;
    return (h.productText || '').toLowerCase().includes(q) || (h.detailText || '').toLowerCase().includes(q);
  });
  const historyTotalPages = Math.max(Math.ceil(filteredHistory.length / HISTORY_PER_PAGE), 1);
  const safeHistoryPage = Math.min(historyPage, historyTotalPages);
  const paginatedHistory = filteredHistory.slice((safeHistoryPage - 1) * HISTORY_PER_PAGE, safeHistoryPage * HISTORY_PER_PAGE);

  return (
    <div>
      <div className="flex flex-col lg:flex-row justify-between lg:items-center gap-3 mb-4">
        <div>
          <h1 className="text-2xl lg:text-3xl font-bold text-on-surface">Inventory</h1>
          <p className="text-on-surface-variant">Manage your product catalog and stock levels.</p>
        </div>
        {view === 'products' && (
        <div className="w-full mb-4 lg:mb-0">
          <input
            type="text"
            placeholder="Search products, SKU, or categories..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full border border-outline-variant rounded-lg px-4 py-2 mb-3"
          />
          <div className="flex gap-2 flex-wrap items-center">
            {quickCategories.map((cat) => (
              <button
                key={cat}
                onClick={() => setActiveCategory(cat)}
                className={`px-3 py-1.5 rounded-full text-sm font-medium whitespace-nowrap ${
                  activeCategory === cat
                    ? 'bg-primary text-on-primary'
                    : 'bg-surface-container-low text-on-surface-variant'
                }`}
              >
                {cat}
              </button>
            ))}
            {moreCategories.length > 0 && (
              <select
                value={activeInMore ? activeCategory : ''}
                onChange={(e) => setActiveCategory(e.target.value)}
                className={`px-3 py-1.5 rounded-full text-sm font-medium border-none cursor-pointer ${
                  activeInMore
                    ? 'bg-primary text-on-primary'
                    : 'bg-surface-container-low text-on-surface-variant'
                }`}
              >
                <option value="" disabled>{activeInMore ? activeCategory : 'More'}</option>
                {moreCategories.map((cat) => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </select>
            )}
          </div>
        </div>
        )}
        <div className="flex gap-2">
          <button
            onClick={() => setRepackOpen(true)}
            className="border border-primary text-primary font-medium px-4 py-2 rounded-lg"
          >
            Repack
          </button>
          <button
            onClick={openAddModal}
            className="bg-primary text-on-primary font-medium px-4 py-2 rounded-lg"
          >
            + Add Product
          </button>
        </div>
      </div>

      <div className="flex gap-1 mb-6 overflow-x-auto">
        {[{ key: 'products', label: 'Products' }, { key: 'stockin', label: 'Stock In' }, { key: 'audit', label: 'Stock Audit' }, { key: 'history', label: 'History' }].map((t) => (
          <button
            key={t.key}
            onClick={() => setView(t.key)}
            className={`px-3 py-2 rounded-lg text-sm font-medium whitespace-nowrap ${view === t.key ? 'bg-primary-container text-on-primary' : 'text-on-surface-variant hover:bg-surface-container-low'}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {view === 'stockin' && (
        <div className="space-y-4">
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-4">
            <h2 className="font-semibold text-blue-800 text-sm mb-1">Restock many products at once</h2>
            <p className="text-blue-700 text-xs">Fill in packs / loose pieces / cost per pack for every delivery below, then hit one button. The total purchase cost is auto-deducted from your Cash Drawer (Cash or GCash) as a Restock expense. Leave Cost/pack blank to use the current cost — e.g. Camel ₱145/pack — or type a new one if the supplier raised it to ₱147. Buying at the supplier? Download the <strong>Purchase Sheet (.xlsx)</strong> from Reports → Products, fill Qty / Price there, then import it below.</p>
          </div>

          <div className="bg-surface border border-outline-variant rounded-xl p-4 lg:p-6">
            <div className="flex flex-wrap items-start justify-between gap-2 mb-3">
              <div>
                <h2 className="font-semibold text-on-surface mb-1">Bulk stock in</h2>
                <p className="text-xs text-on-surface-variant">Enter what arrived and hit Save — stocks add up instantly.</p>
              </div>
              <button
                type="button"
                onClick={() => stockinFileRef.current?.click()}
                disabled={stockinImporting}
                className="shrink-0 border border-outline-variant text-primary text-sm font-medium px-3 py-2 rounded-lg flex items-center gap-1 disabled:opacity-50"
                title="Import a Purchase Sheet downloaded from Reports and filled at the supplier"
              >
                <Upload size={14} /> {stockinImporting ? 'Reading sheet…' : 'Import sheet'}
              </button>
              <input
                ref={stockinFileRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                className="hidden"
                onChange={handleStockinImport}
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-3">
              <input
                type="text"
                placeholder="Search name, SKU, or category..."
                value={stockinSearch}
                onChange={(e) => setStockinSearch(e.target.value)}
                className="border border-outline-variant rounded-lg px-3 py-2 text-sm"
              />
              <select value={stockinCategory} onChange={(e) => setStockinCategory(e.target.value)} className="border border-outline-variant rounded-lg px-3 py-2 text-sm">
                {categories.map((c) => (
                  <option key={c} value={c}>{c === 'All' ? 'All categories' : c}</option>
                ))}
              </select>
            </div>
            {stockinVisibleGroups.length === 0 && (
              <p className="text-sm text-on-surface-variant text-center py-4">No products match — clear the search or pick another category.</p>
            )}
            {stockinVisibleGroups.map((g) => (
              <div key={g.name} className="mb-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-on-surface-variant mb-1">{g.name} ({g.items.length})</h3>
                <div className="space-y-1.5">
                  {g.items.map((p) => {
                    const row = stockinRows[p.id] || { packs: '', loose: '', costPack: '' };
                    const pieces = stockinPiecesFor(p, row);
                    const costPerPiece = stockinCostPerPieceFor(p, row);
                    const hasEntry = pieces > 0;
                    return (
                      <div key={p.id} className={`border rounded-lg px-3 py-2 ${hasEntry ? 'border-primary bg-primary-container/20' : 'border-outline-variant'}`}>
                        <div className="flex items-center gap-2">
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-on-surface truncate">{p.name}</p>
                            <p className="text-xs text-on-surface-variant">Now: {formatStock(p)}
                              {hasEntry && (
                                <span className="font-medium text-secondary"> → +{pieces} = {Number(p.stock_quantity) + pieces}</span>
                              )}
                            </p>
                          </div>
                          {p.units_per_pack ? (
                            <span className="text-[11px] text-on-surface-variant whitespace-nowrap">{p.units_per_pack} {p.unit_label}s/pack</span>
                          ) : null}
                        </div>
                        <div className="grid grid-cols-3 gap-2 mt-2">
                          <div>
                            <label className="text-[11px] font-medium text-on-surface-variant">{p.units_per_pack ? 'Per Pack' : 'Packs / Qty'}</label>
                            <input
                              type="number" min="0" value={row.packs}
                              onChange={(e) => setStockinField(p.id, 'packs', e.target.value)}
                              placeholder="0"
                              className="w-full border border-outline-variant rounded-lg px-2 py-2 text-base sm:text-sm text-right"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] font-medium text-on-surface-variant">{p.units_per_pack ? `Loose ${p.unit_label}s` : 'Loose pcs'}</label>
                            <input
                              type="text" inputMode="numeric" value={row.loose}
                              onChange={(e) => setStockinField(p.id, 'loose', e.target.value.replace(/[^0-9]/g, ''))}
                              placeholder="0"
                              className="w-full border border-outline-variant rounded-lg px-2 py-2 text-base sm:text-sm text-right"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] font-medium text-on-surface-variant">{p.units_per_pack ? 'Cost/pack ₱' : 'Cost ₱'}</label>
                            <input
                              type="number" min="0" step="0.01" value={row.costPack}
                              onChange={(e) => setStockinField(p.id, 'costPack', e.target.value)}
                              placeholder={p.units_per_pack ? `₱${(Number(p.cost_price) * p.units_per_pack).toFixed(2)}` : `₱${p.cost_price}`}
                              className="w-full border border-outline-variant rounded-lg px-2 py-2 text-base sm:text-sm text-right"
                            />
                          </div>
                        </div>
                        {row.costPack && costPerPiece > 0 && (
                          <p className="text-[11px] text-on-surface-variant mt-1">
                            = ₱{Number(costPerPiece).toFixed(2)} per {p.units_per_pack ? (p.unit_label || 'pc') : 'pc'}. Leave blank to keep current cost.
                          </p>
                        )}
                        {!row.costPack && (
                          <p className="text-[11px] text-on-surface-variant mt-1">Leave cost blank to keep current cost.</p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
            <div className="flex justify-between items-center mt-2 mb-1 text-sm text-on-surface-variant">
              <span>
                Showing {stockinList.length === 0 ? 0 : (safeStockinPage - 1) * STOCKIN_PER_PAGE + 1}–{Math.min(safeStockinPage * STOCKIN_PER_PAGE, stockinList.length)} of {stockinList.length}
              </span>
              <div className="flex gap-1 items-center">
                <button
                  disabled={safeStockinPage <= 1}
                  onClick={() => setStockinPage((p) => p - 1)}
                  className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="px-2 py-1">{safeStockinPage} / {stockinTotalPages}</span>
                <button
                  disabled={safeStockinPage >= stockinTotalPages}
                  onClick={() => setStockinPage((p) => p + 1)}
                  className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
            <div className="bg-surface-container-low rounded-xl p-3 mt-2 mb-1">
              <div className="flex flex-col sm:flex-row sm:items-center gap-2 justify-between">
                <div className="text-sm">
                  <span className="text-on-surface-variant">Drawer deduction: </span>
                  <span className="font-bold text-error">₱{stockinTotalCost.toFixed(2)}</span>
                  <span className="block text-xs font-normal text-on-surface-variant">qty × {`new cost (if typed) else current cost`} · recorded as Restock expense</span>
                </div>
                <div className="flex gap-2 items-center">
                  <span className="text-xs text-on-surface-variant">Deduct from:</span>
                  {['cash', 'gcash'].map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setStockinPayMethod(m)}
                      className={`px-3 py-1.5 rounded-lg text-sm font-medium capitalize border ${stockinPayMethod === m ? 'bg-primary text-on-primary border-primary' : 'bg-surface text-on-surface-variant border-outline-variant'}`}
                    >
                      {m === 'cash' ? 'Cash' : 'GCash'}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <button
              onClick={() => setStockinPreviewOpen(true)} disabled={stockinSaving || stockinPendingCount === 0}
              className="w-full bg-primary text-on-primary font-semibold py-3 rounded-lg disabled:opacity-50 mt-1"
            >
              {stockinPendingCount > 0 ? `Review Stock In (${stockinPendingCount}) — ₱${stockinTotalCost.toFixed(2)}` : 'Review Stock In'}
            </button>

            {stockinPreviewOpen && (
              <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => !stockinSaving && setStockinPreviewOpen(false)}>
                <div
                  className="bg-surface rounded-xl w-full max-w-lg shadow-lg overflow-hidden flex flex-col max-h-[90vh]"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex justify-between items-center px-4 py-3 border-b border-outline-variant">
                    <div>
                      <h2 className="font-semibold text-on-surface">Review Stock In ({stockinPreviewItems.length})</h2>
                      <p className="text-xs text-on-surface-variant">Check that all products are here before confirming.</p>
                    </div>
                    <button onClick={() => setStockinPreviewOpen(false)} disabled={stockinSaving} className="text-on-surface-variant text-xl px-2">
                      {'\u2715'}
                    </button>
                  </div>
                  <div className="flex-1 overflow-y-auto p-4">
                    {stockinPreviewItems.length === 0 ? (
                      <p className="text-sm text-on-surface-variant text-center py-6">Nothing to preview — entries were removed or invalid.</p>
                    ) : (
                      <div className="space-y-2">
                        {stockinPreviewItems.map((it) => (
                          <div key={it.id} className="border border-outline-variant rounded-lg px-3 py-2">
                            <div className="flex justify-between items-start gap-2">
                              <div className="min-w-0">
                                <p className="text-sm font-medium text-on-surface truncate">{it.product.name}</p>
                                <p className="text-xs text-on-surface-variant">
                                  {it.product.units_per_pack
                                    ? `${it.packs} pack${it.packs === 1 ? '' : 's'}${it.loose > 0 ? ` + ${it.loose} loose` : ''} = +${it.pieces} ${it.product.unit_label || 'pcs'}`
                                    : `+${it.pieces} pcs`}
                                  {' · '}Stock: {it.oldQty} → <span className="font-medium text-secondary">{it.newQty}</span>
                                </p>
                                <p className="text-xs text-on-surface-variant">
                                  ₱{Number(it.costPerPiece).toFixed(2)}/{it.product.units_per_pack ? (it.product.unit_label || 'pc') : 'pc'}
                                  {it.costChanged ? ' (new cost)' : ' (current cost)'}
                                  {' · '}Line: <span className="font-medium text-on-surface">₱{it.lineCost.toFixed(2)}</span>
                                </p>
                              </div>
                              <button
                                onClick={() => removePreviewItem(it.id)}
                                disabled={stockinSaving}
                                className="text-error text-xs font-medium px-2 py-1 rounded hover:bg-error-container/30 disabled:opacity-40 shrink-0"
                                title="Remove from this restock"
                              >
                                Remove
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="bg-surface-container-low rounded-xl p-3 mt-3">
                      <div className="flex justify-between text-sm">
                        <span className="text-on-surface-variant">Total products</span>
                        <span className="font-bold text-on-surface">{stockinPreviewItems.length}</span>
                      </div>
                      <div className="flex justify-between text-sm mt-1">
                        <span className="text-on-surface-variant">Total pieces added</span>
                        <span className="font-bold text-secondary">+{stockinPreviewItems.reduce((s, it) => s + it.pieces, 0)}</span>
                      </div>
                      <div className="flex justify-between text-sm mt-1">
                        <span className="text-on-surface-variant">Drawer deduction</span>
                        <span className="font-bold text-error">₱{stockinTotalCost.toFixed(2)}</span>
                      </div>
                      <div className="flex gap-2 items-center mt-2">
                        <span className="text-xs text-on-surface-variant">Deduct from:</span>
                        {['cash', 'gcash'].map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setStockinPayMethod(m)}
                            disabled={stockinSaving}
                            className={`px-3 py-1.5 rounded-lg text-sm font-medium capitalize border ${stockinPayMethod === m ? 'bg-primary text-on-primary border-primary' : 'bg-surface text-on-surface-variant border-outline-variant'}`}
                          >
                            {m === 'cash' ? 'Cash' : 'GCash'}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="p-4 border-t border-outline-variant flex gap-2">
                    <button
                      onClick={() => setStockinPreviewOpen(false)}
                      disabled={stockinSaving}
                      className="flex-1 border border-outline-variant text-on-surface font-medium py-2.5 rounded-lg text-sm"
                    >
                      Back to Edit
                    </button>
                    <button
                      onClick={handleBulkStockIn}
                      disabled={stockinSaving || stockinPreviewItems.length === 0}
                      className="flex-1 bg-primary text-on-primary font-medium py-2.5 rounded-lg text-sm disabled:opacity-50"
                    >
                      {stockinSaving ? 'Saving...' : `Confirm Stock In (${stockinPreviewItems.length})`}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="bg-surface border border-outline-variant rounded-xl overflow-hidden">
            <div className="p-4 border-b border-outline-variant flex flex-col sm:flex-row sm:justify-between gap-2">
              <div>
                <h2 className="font-semibold text-on-surface">Restock history</h2>
                <p className="text-xs text-on-surface-variant">One entry per Confirm — like a transaction. Click the eye to see every product restocked.</p>
              </div>
              <input type="text" placeholder="Search product in restock..." value={restockSearch} onChange={(e) => setRestockSearch(e.target.value)} className="border border-outline-variant rounded-lg px-3 py-1.5 text-sm" />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm min-w-[720px]">
                <thead className="bg-surface-container-low text-on-surface-variant">
                  <tr><th className="px-4 py-3">Date</th><th className="px-4 py-3">Products restocked</th><th className="px-4 py-3">Total added</th><th className="px-4 py-3">By</th><th className="px-4 py-3 text-right">Details</th></tr>
                </thead>
                <tbody>
                  {paginatedRestocks.map((b) => {
                    const preview = (b.items || []).slice(0, 2).map((it) => it.product_name).join(', ');
                    const extra = (b.item_count || 0) - Math.min(2, (b.items || []).length);
                    return (
                      <tr key={b.batch_id} className="border-t border-outline-variant hover:bg-surface-container-low">
                        <td className="px-4 py-3 text-on-surface-variant whitespace-nowrap">{new Date(b.created_at).toLocaleString()}</td>
                        <td className="px-4 py-3 text-on-surface">
                          <span className="font-medium">{b.item_count} product{b.item_count === 1 ? '' : 's'}</span>
                          {preview && <span className="block text-xs font-normal text-on-surface-variant truncate max-w-[320px]">{preview}{extra > 0 ? ` +${extra} more` : ''}</span>}
                        </td>
                        <td className="px-4 py-3 font-bold text-secondary">+{b.total_qty}</td>
                        <td className="px-4 py-3 text-on-surface-variant">{b.created_by_name || '—'}</td>
                        <td className="px-4 py-3 text-right">
                          <button
                            onClick={() => setSelectedRestock(b)}
                            className="p-1.5 text-primary hover:bg-primary-container hover:text-on-primary rounded-md transition-colors"
                            title="View restocked products"
                          >
                            <Eye size={18} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredRestocks.length === 0 && <tr><td colSpan={5} className="px-4 py-6 text-center text-on-surface-variant">No restocks yet. Stock in products above and every delivery will be logged here.</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap justify-between items-center gap-2 px-4 py-3 text-sm text-on-surface-variant border-t border-outline-variant">
              <span>
                Showing {filteredRestocks.length === 0 ? 0 : (restockPage - 1) * RESTOCK_PER_PAGE + 1}–{Math.min(restockPage * RESTOCK_PER_PAGE, filteredRestocks.length)} of {filteredRestocks.length}
              </span>
              <div className="flex gap-1 items-center">
                <button
                  disabled={restockPage <= 1}
                  onClick={() => setRestockPage((p) => p - 1)}
                  className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="px-2 py-1">{restockPage} / {restockTotalPages}</span>
                <button
                  disabled={restockPage >= restockTotalPages}
                  onClick={() => setRestockPage((p) => p + 1)}
                  className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          </div>

          {selectedRestock && (
            <>
              <div className="fixed inset-0 bg-black/40 z-50" onClick={() => setSelectedRestock(null)} />
              <div className="fixed inset-y-0 right-0 w-full max-w-md bg-surface shadow-2xl z-50 flex flex-col border-l border-outline-variant">
                <div className="flex justify-between items-center px-4 py-3 border-b border-outline-variant">
                  <h2 className="font-semibold text-on-surface">Restock Details</h2>
                  <button onClick={() => setSelectedRestock(null)} className="text-on-surface-variant text-xl">
                    {'\u2715'}
                  </button>
                </div>
                <div className="flex-1 overflow-y-auto p-4">
                  <p className="text-on-surface-variant text-sm mb-3">
                    {new Date(selectedRestock.created_at).toLocaleString()} · {selectedRestock.created_by_name || '—'} · {selectedRestock.item_count} product{selectedRestock.item_count === 1 ? '' : 's'}
                  </p>
                  <div className="space-y-2 mb-3">
                    {(selectedRestock.items || []).map((it) => {
                      const lineCost = Number(it.qty_added || 0) * Number(it.new_cost ?? it.old_cost ?? 0);
                      return (
                      <div key={it.id} className="border-t border-outline-variant pt-2">
                        <div className="flex justify-between text-sm">
                          <span className="text-on-surface font-medium">{it.product_name}</span>
                          <span className="font-bold text-secondary">+{it.qty_added}</span>
                        </div>
                        <div className="flex justify-between text-xs text-on-surface-variant mt-0.5">
                          <span>Stock: {it.old_qty} → {it.new_qty}</span>
                          <span>
                            {(it.old_cost != null || it.new_cost != null)
                              ? `₱${Number(it.old_cost ?? 0).toFixed(2)} → ₱${Number(it.new_cost ?? 0).toFixed(2)}`
                              : ''}
                          </span>
                        </div>
                        {lineCost > 0 && (
                          <p className="text-xs text-error mt-0.5">Cost: ₱{lineCost.toFixed(2)} deducted from drawer</p>
                        )}
                      </div>
                      );
                    })}
                  </div>
                  <div className="flex justify-between font-bold text-on-surface border-t border-outline-variant pt-2">
                    <span>Total added</span><span>+{selectedRestock.total_qty}</span>
                  </div>
                  {(() => {
                    const batchCost = (selectedRestock.items || []).reduce((s, it) => s + Number(it.qty_added || 0) * Number(it.new_cost ?? it.old_cost ?? 0), 0);
                    return batchCost > 0 ? (
                      <div className="flex justify-between font-bold text-error pt-1">
                        <span>Deducted from drawer</span><span>₱{batchCost.toFixed(2)}</span>
                      </div>
                    ) : null;
                  })()}
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {selectedRestock && view !== 'stockin' && (
        <>
          <div className="fixed inset-0 bg-black/40 z-50" onClick={() => setSelectedRestock(null)} />
          <div className="fixed inset-y-0 right-0 w-full max-w-md bg-surface shadow-2xl z-50 flex flex-col border-l border-outline-variant">
            <div className="flex justify-between items-center px-4 py-3 border-b border-outline-variant">
              <h2 className="font-semibold text-on-surface">Restock Details</h2>
              <button onClick={() => setSelectedRestock(null)} className="text-on-surface-variant text-xl">
                {'\u2715'}
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <p className="text-on-surface-variant text-sm mb-3">
                {new Date(selectedRestock.created_at).toLocaleString()} · {selectedRestock.created_by_name || '—'} · {selectedRestock.item_count} product{selectedRestock.item_count === 1 ? '' : 's'}
              </p>
              <div className="space-y-2 mb-3">
                {(selectedRestock.items || []).map((it) => {
                  const lineCost = Number(it.qty_added || 0) * Number(it.new_cost ?? it.old_cost ?? 0);
                  return (
                  <div key={it.id} className="border-t border-outline-variant pt-2">
                    <div className="flex justify-between text-sm">
                      <span className="text-on-surface font-medium">{it.product_name}</span>
                      <span className="font-bold text-secondary">+{it.qty_added}</span>
                    </div>
                    <div className="flex justify-between text-xs text-on-surface-variant mt-0.5">
                      <span>Stock: {it.old_qty} → {it.new_qty}</span>
                      <span>
                        {(it.old_cost != null || it.new_cost != null)
                          ? `₱${Number(it.old_cost ?? 0).toFixed(2)} → ₱${Number(it.new_cost ?? 0).toFixed(2)}`
                          : ''}
                      </span>
                    </div>
                    {lineCost > 0 && (
                      <p className="text-xs text-error mt-0.5">Cost: ₱{lineCost.toFixed(2)} deducted from drawer</p>
                    )}
                  </div>
                  );
                })}
              </div>
              <div className="flex justify-between font-bold text-on-surface border-t border-outline-variant pt-2">
                <span>Total added</span><span>+{selectedRestock.total_qty}</span>
              </div>
            </div>
          </div>
        </>
      )}

      {view === 'audit' && (
        <div className="space-y-4">
          <div className="bg-orange-50 border border-orange-200 rounded-xl p-4">
            <h2 className="font-semibold text-orange-800 text-sm mb-1">Find sold-but-unrecorded & missing stock</h2>
            <p className="text-orange-700 text-xs">Count the physical stock on your shelf, enter it below. If the shelf has fewer pieces than the system, the gap is logged as shrinkage — suspected unrecorded sale, theft, damage, etc. — and system stock is corrected.</p>
          </div>

          {auditSummary && (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="bg-surface border border-outline-variant rounded-xl p-4">
                <p className="text-on-surface-variant text-xs">Shortages (30d)</p>
                <p className="text-2xl font-bold text-error">{auditSummary.shortage_counts}</p>
                <p className="text-xs text-on-surface-variant">₱{Number(auditSummary.shortage_value).toFixed(2)} cost value</p>
              </div>
              <div className="bg-surface border border-outline-variant rounded-xl p-4">
                <p className="text-on-surface-variant text-xs">Suspected unrecorded sales</p>
                <p className="text-2xl font-bold text-on-surface">{Number(auditSummary.unrecorded_units)} pcs</p>
                <p className="text-xs text-on-surface-variant">₱{Number(auditSummary.unrecorded_value).toFixed(2)} cost value</p>
              </div>
              <div className="bg-surface border border-outline-variant rounded-xl p-4">
                <p className="text-on-surface-variant text-xs">Theft / missing value</p>
                <p className="text-2xl font-bold text-on-surface">₱{Number(auditSummary.theft_value).toFixed(2)}</p>
                <p className="text-xs text-on-surface-variant">last 30 days</p>
              </div>
              <div className="bg-surface border border-outline-variant rounded-xl p-4">
                <p className="text-on-surface-variant text-xs">Overages (found extra)</p>
                <p className="text-2xl font-bold text-secondary">{auditSummary.overage_counts}</p>
                <p className="text-xs text-on-surface-variant">of {auditSummary.total_counts} audits</p>
              </div>
            </div>
          )}

          <div className="bg-surface border border-outline-variant rounded-xl p-4 lg:p-6">
            <h2 className="font-semibold text-on-surface mb-1">Quick shelf count</h2>
            <p className="text-xs text-on-surface-variant mb-3">Type what you actually see on the shelf and hit Save — system stock corrects instantly and the gap is logged below.</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-2">
              <input
                type="text"
                placeholder="Search name, SKU, or category..."
                value={auditProductSearch}
                onChange={(e) => setAuditProductSearch(e.target.value)}
                className="border border-outline-variant rounded-lg px-3 py-2 text-sm"
              />
              <select value={auditProductCategory} onChange={(e) => setAuditProductCategory(e.target.value)} className="border border-outline-variant rounded-lg px-3 py-2 text-sm">
                {categories.map((c) => (
                  <option key={c} value={c}>{c === 'All' ? 'All categories' : c}</option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-1">
              <select value={quickReason} onChange={(e) => setQuickReason(e.target.value)} className="border border-outline-variant rounded-lg px-3 py-2 text-sm">
                {AUDIT_REASONS.map((r) => (
                  <option key={r.value} value={r.value}>{r.label}</option>
                ))}
              </select>
              <input type="text" value={quickNotes} onChange={(e) => setQuickNotes(e.target.value)} placeholder="Note for all saves (optional)" className="border border-outline-variant rounded-lg px-3 py-2 text-sm" />
            </div>
            <p className="text-xs text-on-surface-variant mb-3">Gap reason + note above apply to every save below.</p>
            {quickVisibleGroups.length === 0 && (
              <p className="text-sm text-on-surface-variant text-center py-4">No products match — clear the search or pick another category.</p>
            )}
            {quickVisibleGroups.map((g) => (
              <div key={g.name} className="mb-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-on-surface-variant mb-1">{g.name} ({g.items.length})</h3>
                <div className="space-y-1.5">
                  {g.items.map((p) => {
                    const raw = quickCounts[p.id];
                    const diff = raw === '' || raw == null ? null : Number(raw) - Number(p.stock_quantity);
                    return (
                      <div key={p.id} className="flex items-center gap-2 border border-outline-variant rounded-lg px-3 py-2">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium text-on-surface truncate">{p.name}</p>
                          <p className="text-xs text-on-surface-variant">System: {p.stock_quantity}
                            {diff !== null && !Number.isNaN(diff) && diff !== 0 && (
                              <span className={`font-medium ${diff < 0 ? 'text-error' : 'text-secondary'}`}> → {diff > 0 ? `+${diff}` : diff}</span>
                            )}
                          </p>
                        </div>
                        <input
                          type="number" min="0" value={raw ?? ''}
                          onChange={(e) => setQuickCounts((prev) => ({ ...prev, [p.id]: e.target.value }))}
                          placeholder="Shelf"
                          className="w-24 border border-outline-variant rounded-lg px-2 py-1.5 text-sm text-right"
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
            <div className="flex justify-between items-center mt-2 mb-1 text-sm text-on-surface-variant">
              <span>
                Showing {quickList.length === 0 ? 0 : (safeAuditCountPage - 1) * AUDIT_COUNT_PER_PAGE + 1}–{Math.min(safeAuditCountPage * AUDIT_COUNT_PER_PAGE, quickList.length)} of {quickList.length}
              </span>
              <div className="flex gap-1 items-center">
                <button
                  disabled={safeAuditCountPage <= 1}
                  onClick={() => setAuditCountPage((p) => p - 1)}
                  className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="px-2 py-1">{safeAuditCountPage} / {auditCountTotalPages}</span>
                <button
                  disabled={safeAuditCountPage >= auditCountTotalPages}
                  onClick={() => setAuditCountPage((p) => p + 1)}
                  className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
            <button
              onClick={handleBulkSave} disabled={bulkSaving || quickPendingCount === 0}
              className="w-full bg-primary text-on-primary font-semibold py-3 rounded-lg disabled:opacity-50 mt-1"
            >
              {bulkSaving ? 'Updating...' : quickPendingCount > 0 ? `Update All (${quickPendingCount})` : 'Update All'}
            </button>
          </div>

          <div className="bg-surface border border-outline-variant rounded-xl overflow-hidden">
            <div className="p-4 border-b border-outline-variant flex flex-col sm:flex-row sm:justify-between gap-2">
              <h2 className="font-semibold text-on-surface">Audit history — shrinkage log</h2>
              <input type="text" placeholder="Search product or reason..." value={auditSearch} onChange={(e) => setAuditSearch(e.target.value)} className="border border-outline-variant rounded-lg px-3 py-1.5 text-sm" />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm min-w-[720px]">
                <thead className="bg-surface-container-low text-on-surface-variant">
                  <tr><th className="px-4 py-3">Date</th><th className="px-4 py-3">Product</th><th className="px-4 py-3">System → Counted</th><th className="px-4 py-3">Variance</th><th className="px-4 py-3">Reason</th><th className="px-4 py-3">By</th></tr>
                </thead>
                <tbody>
                  {paginatedAudits.map((a) => (
                    <tr key={a.id} className="border-t border-outline-variant">
                      <td className="px-4 py-3 text-on-surface-variant whitespace-nowrap">{new Date(a.created_at).toLocaleString()}</td>
                      <td className="px-4 py-3 text-on-surface font-medium">{a.product_name}{a.notes ? <span className="block text-xs font-normal text-on-surface-variant">{a.notes}</span> : null}</td>
                      <td className="px-4 py-3 text-on-surface-variant">{a.system_qty} → {a.counted_qty}</td>
                      <td className={`px-4 py-3 font-bold ${Number(a.difference) < 0 ? 'text-error' : 'text-secondary'}`}>{Number(a.difference) > 0 ? `+${a.difference}` : a.difference} <span className="block text-xs font-normal text-on-surface-variant">₱{Number(a.cost_impact).toFixed(2)}</span></td>
                      <td className="px-4 py-3"><span className="px-2 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-700">{reasonLabel(a.reason)}</span></td>
                      <td className="px-4 py-3 text-on-surface-variant">{a.created_by_name || '—'}</td>
                    </tr>
                  ))}
                  {filteredAudits.length === 0 && <tr><td colSpan={6} className="px-4 py-6 text-center text-on-surface-variant">No audits yet. Do your first physical count above.</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap justify-between items-center gap-2 px-4 py-3 text-sm text-on-surface-variant border-t border-outline-variant">
              <span>
                Showing {filteredAudits.length === 0 ? 0 : (auditPage - 1) * AUDIT_PER_PAGE + 1}–{Math.min(auditPage * AUDIT_PER_PAGE, filteredAudits.length)} of {filteredAudits.length}
              </span>
              <div className="flex gap-1 items-center">
                <button
                  disabled={auditPage <= 1}
                  onClick={() => setAuditPage((p) => p - 1)}
                  className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="px-2 py-1">{auditPage} / {auditTotalPages}</span>
                <button
                  disabled={auditPage >= auditTotalPages}
                  onClick={() => setAuditPage((p) => p + 1)}
                  className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {view === 'history' && (
        <div className="space-y-4">
          <div className="bg-surface border border-outline-variant rounded-xl overflow-hidden">
            <div className="p-4 border-b border-outline-variant flex flex-col sm:flex-row sm:items-center gap-2 sm:justify-between">
              <div>
                <h2 className="font-semibold text-on-surface">History</h2>
                <p className="text-xs text-on-surface-variant">Combined stock-in and stock-audit activity, newest first.</p>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <select
                  value={historyType}
                  onChange={(e) => setHistoryType(e.target.value)}
                  className="border border-outline-variant rounded-lg px-3 py-1.5 text-sm bg-surface"
                >
                  <option value="all">All types</option>
                  <option value="stockin">Stock In</option>
                  <option value="audit">Stock Audit</option>
                </select>
                <input
                  type="text"
                  placeholder="Search product or details..."
                  value={historySearch}
                  onChange={(e) => setHistorySearch(e.target.value)}
                  className="border border-outline-variant rounded-lg px-3 py-1.5 text-sm"
                />
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm min-w-[720px]">
                <thead className="bg-surface-container-low text-on-surface-variant">
                  <tr><th className="px-4 py-3">Date</th><th className="px-4 py-3">Type</th><th className="px-4 py-3">Product(s)</th><th className="px-4 py-3">Change</th><th className="px-4 py-3">By</th><th className="px-4 py-3 text-right">Details</th></tr>
                </thead>
                <tbody>
                  {paginatedHistory.map((h) => (
                    <tr key={h.id} className="border-t border-outline-variant hover:bg-surface-container-low">
                      <td className="px-4 py-3 text-on-surface-variant whitespace-nowrap">{new Date(h.created_at).toLocaleString()}</td>
                      <td className="px-4 py-3">
                        {h.kind === 'stockin'
                          ? <span className="px-2 py-1 rounded-full text-xs font-medium bg-secondary-container text-secondary">Stock In</span>
                          : <span className="px-2 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-700">Stock Audit</span>}
                      </td>
                      <td className="px-4 py-3 text-on-surface">
                        <span className="font-medium block truncate max-w-[320px]">{h.productText || '—'}</span>
                        <span className="block text-xs font-normal text-on-surface-variant">{h.detailText}</span>
                      </td>
                      <td className={`px-4 py-3 font-bold ${h.changeClass}`}>{h.changeText}</td>
                      <td className="px-4 py-3 text-on-surface-variant">{h.created_by_name || '—'}</td>
                      <td className="px-4 py-3 text-right">
                        {h.kind === 'stockin' ? (
                          <button
                            onClick={() => setSelectedRestock(h.ref)}
                            className="p-1.5 text-primary hover:bg-primary-container hover:text-on-primary rounded-md transition-colors"
                            title="View restocked products"
                          >
                            <Eye size={18} />
                          </button>
                        ) : (
                          <span className="text-xs text-on-surface-variant">{h.extra}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                  {filteredHistory.length === 0 && <tr><td colSpan={6} className="px-4 py-6 text-center text-on-surface-variant">No history yet. Stock in products or run a shelf count and activity will show here.</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap justify-between items-center gap-2 px-4 py-3 text-sm text-on-surface-variant border-t border-outline-variant">
              <span>
                Showing {filteredHistory.length === 0 ? 0 : (safeHistoryPage - 1) * HISTORY_PER_PAGE + 1}–{Math.min(safeHistoryPage * HISTORY_PER_PAGE, filteredHistory.length)} of {filteredHistory.length}
              </span>
              <div className="flex gap-1 items-center">
                <button
                  disabled={safeHistoryPage <= 1}
                  onClick={() => setHistoryPage((p) => p - 1)}
                  className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="px-2 py-1">{safeHistoryPage} / {historyTotalPages}</span>
                <button
                  disabled={safeHistoryPage >= historyTotalPages}
                  onClick={() => setHistoryPage((p) => p + 1)}
                  className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {view === 'products' && (
        <>
      {/* Mobile: stacked cards, hidden at lg and above */}
      <div className="lg:hidden space-y-3">
        {paginatedProducts.map((product) => {
          const status = getStatus(product);
          return (
            <div key={product.id} className="bg-surface border border-outline-variant rounded-xl p-4">
              <div className="flex justify-between items-start">
                <div>
                  <p className="font-medium text-on-surface">{product.name}</p>
                  <p className="text-on-surface-variant text-sm">{product.category || '—'}</p>
                </div>
                <span className={`px-2 py-1 rounded-full text-xs font-medium ${status.className}`}>
                  {status.label}
                </span>
              </div>
              <div className="flex flex-wrap justify-between items-center gap-x-3 gap-y-1 mt-3">
                <span className="text-primary font-semibold">₱{product.selling_price}</span>
                <p className="text-on-surface-variant text-xs flex-1 min-w-0 truncate" title={isCombo(product) ? comboLabel(product) : undefined}>
                  {isCombo(product) ? comboLabel(product) : formatStock(product)}
                </p>
                <div className="flex items-center gap-1">
                  <button onClick={() => openEditModal(product)} className="text-primary text-sm font-medium px-2 py-1.5 rounded hover:bg-surface-container-low">
                    Edit
                  </button>
                  <button onClick={() => requestDelete(product.id)} className="text-error text-sm font-medium px-2 py-1.5 rounded hover:bg-error-container">
                    Delete
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Desktop: table, hidden below lg */}
      <div className="hidden lg:block bg-surface border border-outline-variant rounded-xl overflow-hidden">
        <table className="w-full text-left">
          <thead className="bg-surface-container-low text-on-surface-variant text-sm">
            <tr>
              <th className="px-4 py-3">Product</th>
              <th className="px-4 py-3">Category</th>
              <th className="px-4 py-3">Price</th>
              <th className="px-4 py-3">Stock</th>
              <th className="px-4 py-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {paginatedProducts.map((product) => {
              const status = getStatus(product);
              return (
                <tr key={product.id} className="border-t border-outline-variant">
                  <td className="px-4 py-3 font-medium text-on-surface">{product.name}</td>
                  <td className="px-4 py-3 text-on-surface-variant">{product.category || '—'}</td>
                  <td className="px-4 py-3 text-on-surface-variant">₱{product.selling_price}</td>
                  <td className="px-4 py-3">
                    <span className={`px-2 py-1 rounded-full text-xs font-medium ${status.className}`}>
                      {status.label}
                    </span>
                    <p className="text-on-surface-variant text-xs mt-1">{isCombo(product) ? comboLabel(product) : formatStock(product)}</p>
                  </td>
                  <td className="px-4 py-3 space-x-3">
                    <button onClick={() => openEditModal(product)} className="text-primary text-sm font-medium">
                      Edit
                    </button>
                    <button onClick={() => requestDelete(product.id)} className="text-error text-sm font-medium">
                      Delete
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap justify-between items-center gap-2 mt-4 text-sm text-on-surface-variant">
        <span>
          Showing {filteredProducts.length === 0 ? 0 : (page - 1) * PER_PAGE + 1}–{Math.min(page * PER_PAGE, filteredProducts.length)} of {filteredProducts.length}
        </span>
        <div className="flex gap-1">
          <button
            disabled={page <= 1}
            onClick={() => setPage((p) => p - 1)}
            className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
          >
            Previous
          </button>
          <span className="px-2 py-1">{page} / {totalPages}</span>
          <button
            disabled={page >= totalPages}
            onClick={() => setPage((p) => p + 1)}
            className="px-3 py-1 border border-outline-variant rounded disabled:opacity-40"
          >
            Next
          </button>
        </div>
      </div>
        </>
      )}

      <ProductModal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        onSave={handleSave}
        initialData={editingProduct}
        knownCategories={categories.filter((c) => c !== 'All')}
        products={products}
      />

      <RepackModal
        isOpen={repackOpen}
        onClose={() => setRepackOpen(false)}
        onSave={handleRepack}
        products={products}
      />
      
      <ConfirmModal
        isOpen={!!pendingDeleteId}
        title="Delete this product?"
        message="This cannot be undone."
        confirmLabel="Delete"
        onConfirm={confirmDelete}
        onCancel={() => setPendingDeleteId(null)}
      />
    </div>
  );
}

export default Inventory;