import { useState, useEffect } from 'react';
import { apiFetch } from '../api';
import { formatContent } from '../utils';

const round3 = (n) => Math.round(n * 1000) / 1000;

function RepackModal({ isOpen, onClose, onSave, products }) {
  const [sourceId, setSourceId] = useState('');
  const [sourceQty, setSourceQty] = useState('');
  const [destId, setDestId] = useState('');
  const [destQty, setDestQty] = useState('');
  const [notes, setNotes] = useState('');
  const [sourceSearch, setSourceSearch] = useState('');
  const [destSearch, setDestSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [logs, setLogs] = useState([]);
  // Remembered yield for the selected pair, from the last time it was repacked
  // (e.g. 10 pieces per 1L oil bottle). null = no history yet.
  const [ratio, setRatio] = useState(null);
  const [ratioFrom, setRatioFrom] = useState(null);
  const [ratioTo, setRatioTo] = useState(null);
  // Once the user types the produced qty themselves, stop auto-filling it.
  const [destTouched, setDestTouched] = useState(false);
  // Apply the implied cost to the destination product (instead of leaving its
  // cost_price untouched, which is what older repacks did).
  const [updateCost, setUpdateCost] = useState(true);
  const [costOverride, setCostOverride] = useState('');

  useEffect(() => {
    if (isOpen) {
      setSourceId('');
      setSourceQty('');
      setDestId('');
      setDestQty('');
      setNotes('');
      setSourceSearch('');
      setDestSearch('');
      setRatio(null);
      setRatioFrom(null);
      setRatioTo(null);
      setDestTouched(false);
      setUpdateCost(true);
      setCostOverride('');
      apiFetch('/repack-logs').then((r) => r.json()).then((d) => Array.isArray(d) && setLogs(d)).catch(() => {});
    }
  }, [isOpen]);

  // Ask the server for the last repack of THIS pair so the form can prefill
  // "how many pieces does this make" (partial repacks keep their own ratio).
  useEffect(() => {
    const s = Number(sourceId);
    const d = Number(destId);
    setRatio(null);
    setRatioFrom(null);
    setRatioTo(null);
    setDestTouched(false);
    setDestQty('');
    if (!isOpen || !s || !d || s === d) return;
    let cancelled = false;
    apiFetch(`/repack-logs?source_id=${s}&dest_id=${d}`)
      .then((r) => r.json())
      .then((rows) => {
        if (cancelled || !Array.isArray(rows) || rows.length === 0) return;
        const last = rows[0];
        const from = Number(last.source_qty);
        const to = Number(last.dest_qty);
        if (from > 0 && to > 0) {
          setRatio(to / from);
          setRatioFrom(from);
          setRatioTo(to);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [isOpen, sourceId, destId]);

  // Keep the produced qty in step with the typed qty until the user edits it.
  useEffect(() => {
    if (ratio == null || destTouched) return;
    const q = Number(sourceQty);
    setDestQty(q > 0 ? String(round3(q * ratio)) : '');
  }, [ratio, sourceQty, destTouched]);

  if (!isOpen) return null;

  const source = products.find((p) => p.id === Number(sourceId));
  const dest = products.find((p) => p.id === Number(destId));
  const useQty = Number(sourceQty) || 0;
  const makeQty = Number(destQty) || 0;
  const impliedCost =
    source && makeQty > 0
      ? (useQty * Number(source.cost_price || 0)) / makeQty
      : 0;
  // Never zero out a cost we can't compute (source has no cost yet).
  const canApplyCost = Boolean(source) && Number(source.cost_price || 0) > 0 && impliedCost > 0;
  const costValue =
    costOverride !== '' && Number.isFinite(Number(costOverride)) && Number(costOverride) >= 0
      ? Math.round(Number(costOverride) * 10000) / 10000
      : impliedCost;
  const costInvalid = updateCost && canApplyCost && costOverride !== '' && !Number.isFinite(Number(costOverride));
  const valid =
    source && dest && source.id !== dest.id && useQty > 0 && makeQty > 0 &&
    useQty <= Number(source.stock_quantity) && !costInvalid;

  const filterProducts = (q) => {
    const s = q.toLowerCase();
    return products.filter(
      (p) =>
        // Combos have no stock of their own — they can't be repacked.
        !(Array.isArray(p.components) && p.components.length > 0) &&
        (p.name.toLowerCase().includes(s) ||
          (p.sku || '').toLowerCase().includes(s) ||
          (p.category || '').toLowerCase().includes(s))
    );
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!valid || saving) return;
    try {
      setSaving(true);
      await onSave({
        source_product_id: source.id,
        source_qty: useQty,
        dest_product_id: dest.id,
        dest_qty: makeQty,
        notes,
        update_dest_cost: updateCost && canApplyCost,
        ...(updateCost && canApplyCost && costOverride !== ''
          ? { dest_cost_price: costValue }
          : {}),
      });
      onClose();
    } catch {
      // error toast is handled by parent — keep form values for retry
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
      <div className="bg-surface rounded-xl p-4 sm:p-6 w-full max-w-md shadow-lg max-h-[90vh] overflow-y-auto">
        <h2 className="text-xl font-semibold text-on-surface mb-1">Repack / Convert</h2>
        <p className="text-xs text-on-surface-variant mb-4">
          Turn bulk stock into sellable pieces — e.g. 0.4 of a 1L oil bottle → 4 × 100ml plastics. Repeat it
          whenever you fill a few: the bottle level just keeps going down until it depletes.
        </p>
        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="text-sm font-medium text-on-surface-variant">From (bulk) *</label>
            <input
              type="text"
              value={sourceSearch}
              onChange={(e) => setSourceSearch(e.target.value)}
              placeholder="Search bulk product..."
              className="w-full border border-outline-variant rounded-lg px-3 py-2 mt-1 mb-2"
            />
            <select
              value={sourceId}
              onChange={(e) => setSourceId(e.target.value)}
              required
              size={4}
              className="w-full border border-outline-variant rounded-lg px-3 py-2"
            >
              <option value="">Select product...</option>
              {filterProducts(sourceSearch).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} (currently {p.stock_quantity} in stock{formatContent(p) ? `, ${formatContent(p)}` : ''})
                </option>
              ))}
            </select>
            <label className="text-sm font-medium text-on-surface-variant mt-2 block">Quantity used *</label>
            <input
              type="number" min="0" step="any" value={sourceQty}
              onChange={(e) => setSourceQty(e.target.value)}
              placeholder="e.g. 0.4"
              className="w-full border border-outline-variant rounded-lg px-3 py-2 mt-1"
            />
            {source && formatContent(source) && (
              <p className="text-xs text-on-surface-variant mt-1">
                {source.stock_quantity} left = {formatContent(source, source.stock_quantity)}
                {useQty > 0 && formatContent(source, useQty) ? ` · this repack uses ${formatContent(source, useQty)}` : ''}
              </p>
            )}
          </div>

          <div>
            <label className="text-sm font-medium text-on-surface-variant">To (pieces) *</label>
            <input
              type="text"
              value={destSearch}
              onChange={(e) => setDestSearch(e.target.value)}
              placeholder="Search piece product..."
              className="w-full border border-outline-variant rounded-lg px-3 py-2 mt-1 mb-2"
            />
            <select
              value={destId}
              onChange={(e) => setDestId(e.target.value)}
              required
              size={4}
              className="w-full border border-outline-variant rounded-lg px-3 py-2"
            >
              <option value="">Select product...</option>
              {filterProducts(destSearch).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} (currently {p.stock_quantity} in stock{formatContent(p) ? `, ${formatContent(p)}` : ''})
                </option>
              ))}
            </select>
            <label className="text-sm font-medium text-on-surface-variant mt-2 block">Quantity produced *</label>
            <input
              type="number" min="0" step="any" value={destQty}
              onChange={(e) => { setDestQty(e.target.value); setDestTouched(true); }}
              placeholder="e.g. 4"
              className="w-full border border-outline-variant rounded-lg px-3 py-2 mt-1"
            />
            {ratio != null && ratioFrom != null && (
              <p className="text-xs text-on-surface-variant mt-1">
                Filled from your last repack: {ratioFrom} used → {ratioTo} made
                {destTouched ? ' (you edited it)' : ''}
              </p>
            )}
          </div>

          {source && useQty > 0 && useQty > Number(source.stock_quantity) && (
            <p className="text-xs text-error">Not enough {source.name} — only {source.stock_quantity} in stock.</p>
          )}
          {source && dest && source.id === dest.id && (
            <p className="text-xs text-error">Source and destination must be different products.</p>
          )}

          {source && dest && useQty > 0 && makeQty > 0 && (
            <div className="bg-surface-container-low rounded-lg p-2">
              <p className="text-xs text-on-surface-variant">
                {source.name}: <span className="font-medium text-on-surface">{source.stock_quantity} → {round3(Number(source.stock_quantity) - useQty)}</span>
                {formatContent(source) ? <> · <span className="font-medium text-on-surface">{formatContent(source, Number(source.stock_quantity) - useQty)} left</span></> : ''}
                <br />
                {dest.name}: <span className="font-medium text-on-surface">{dest.stock_quantity} → {round3(Number(dest.stock_quantity) + makeQty)}</span>
              </p>
            </div>
          )}

          {source && dest && impliedCost > 0 && (
            <div className="border border-outline-variant rounded-lg p-2 bg-surface-container-low">
              <label className="flex items-center gap-2 text-xs font-medium text-on-surface">
                <input
                  type="checkbox"
                  checked={updateCost}
                  onChange={(e) => setUpdateCost(e.target.checked)}
                  className="h-4 w-4"
                />
                Update {dest.name} cost to ₱{costValue.toFixed(2)}/pc
              </label>
              <p className="text-xs text-on-surface-variant mt-1">
                {updateCost
                  ? <>Implied cost = {useQty} × ₱{Number(source.cost_price || 0).toFixed(2)} ÷ {makeQty} made{costOverride !== '' ? ' (overridden below)' : ''}. Past sales keep their old cost — only future sales use this.</>
                  : 'Cost left unchanged — you set it yourself in Edit Product.'}
              </p>
              {updateCost && (
                <div className="flex items-center gap-2 mt-2">
                  <label className="text-xs text-on-surface-variant whitespace-nowrap">Override ₱</label>
                  <input
                    type="number" min="0" step="0.01"
                    value={costOverride}
                    onChange={(e) => setCostOverride(e.target.value)}
                    placeholder={impliedCost.toFixed(2)}
                    className="flex-1 border border-outline-variant rounded-lg px-2 py-1.5 text-sm"
                  />
                  {costOverride !== '' && (
                    <button
                      type="button"
                      onClick={() => setCostOverride('')}
                      className="text-xs text-primary whitespace-nowrap"
                    >
                      use implied
                    </button>
                  )}
                </div>
              )}
              {costInvalid && (
                <p className="text-xs text-error mt-1">Cost must be a number of 0 or more (or leave blank for the implied cost).</p>
              )}
            </div>
          )}
          {source && Number(source.cost_price || 0) <= 0 && (
            <p className="text-xs text-on-surface-variant">
              {source.name} has no cost yet, so no cost can be carried over — add it via Edit Product if you want costing.
            </p>
          )}

          <div>
            <label className="text-sm font-medium text-on-surface-variant">Notes (optional)</label>
            <input
              type="text" value={notes} onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. afternoon repack"
              className="w-full border border-outline-variant rounded-lg px-3 py-2 mt-1"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button" onClick={onClose}
              className="px-4 py-2 rounded-lg border border-outline-variant text-on-surface-variant"
            >
              Cancel
            </button>
            <button
              type="submit" disabled={!valid || saving}
              className="px-4 py-2 rounded-lg bg-primary text-on-primary font-medium disabled:opacity-50"
            >
              {saving ? 'Saving...' : 'Confirm Repack'}
            </button>
          </div>
        </form>

        {logs.length > 0 && (
          <div className="mt-4 border-t border-outline-variant pt-3">
            <h3 className="text-sm font-semibold text-on-surface mb-2">Recent repacks</h3>
            <div className="space-y-1.5 max-h-40 overflow-y-auto">
              {logs.slice(0, 8).map((l) => (
                <p key={l.id} className="text-xs text-on-surface-variant">
                  <span className="text-on-surface font-medium">{l.source_qty} {l.source_name}</span>
                  {' → '}
                  <span className="text-on-surface font-medium">{l.dest_qty} {l.dest_name}</span>
                  {l.dest_cost != null && <span> · cost ₱{Number(l.dest_cost).toFixed(2)}/pc</span>}
                  <span className="block">{new Date(l.created_at).toLocaleString()}{l.created_by_name ? ` · ${l.created_by_name}` : ''}</span>
                </p>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default RepackModal;
