import { apiFetch } from '../api';
import { useState, useEffect, useRef } from 'react';
import CustomerModal from '../components/CustomerModal';
import { useToast } from '../context/ToastContext';
import SaleSuccessModal from '../components/SaleSuccessModal';
import { formatStock } from '../utils';

const PRODUCTS_API = '/products';
const CUSTOMERS_API = '/customers';
const SALES_API = '/sales';

// Combo / prepared product (e.g. brewed coffee in a Styro cup): always
// sellable — its stock lives in components, checked when the sale completes.
const isCombo = (p) => Array.isArray(p?.components) && p.components.length > 0;
const comboRecipe = (p) => p.components.map((c) => `${Number(c.quantity)}× ${c.name}`).join(' + ');

// Units really obtainable for a product/ingredient: what's on hand plus what
// its repack source (e.g. a twin pack) would yield if auto-opened — whole
// source units only, one twin pack at a time, matching what checkout does.
const obtainable = (stock, autoRepack) => {
  const base = Number(stock) || 0;
  if (!autoRepack) return base;
  const wholeUnits = Math.floor(Number(autoRepack.source_stock) || 0);
  const extra = Math.floor(wholeUnits * (Number(autoRepack.yield_per_unit) || 0));
  return base + Math.max(extra, 0);
};

// Biggest quantity the cart can hold for this product — components and
// auto-repack counted — so "Sold Out" here means the server would agree.
const maxQty = (p) => {
  if (!p) return 0;
  if (isCombo(p)) {
    if (!Array.isArray(p.components) || p.components.length === 0) return 0;
    return Math.min(
      ...p.components.map((c) =>
        Math.floor(obtainable(c.stock_quantity, c.auto_repack) / (Number(c.quantity) || 1))
      )
    );
  }
  return Math.floor(obtainable(p.stock_quantity, p.auto_repack));
};

function SalesPOS() {
  const [products, setProducts] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [cart, setCart] = useState([]); // [{ product_id, name, unit_price, quantity, stock_quantity }]
  const [paymentMethod, setPaymentMethod] = useState('cash');
  const [customerId, setCustomerId] = useState('');
  const [amountTendered, setAmountTendered] = useState('');
  const [gcashAmount, setGcashAmount] = useState('');
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [mobileCartOpen, setMobileCartOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreBtnRef = useRef(null);
  const [moreMenuPos, setMoreMenuPos] = useState({ left: 0, top: 0 });
  const [customerModalOpen, setCustomerModalOpen] = useState(false);
  // Product waiting for its sugar choice (Timpla coffee) before it enters the cart.
  const [sugarPrompt, setSugarPrompt] = useState(null);
  const [search, setSearch] = useState('');
  const [activeCategory, setActiveCategory] = useState('All');
  const [discount, setDiscount] = useState('');
  const { showToast } = useToast();
  const [completedSale, setCompletedSale] = useState(null);
  const [suggestions, setSuggestions] = useState(null);
  const [page, setPage] = useState(1);
  const PER_PAGE = 12;

  const loadProducts = () => {
    apiFetch(PRODUCTS_API).then((res) => res.json()).then(setProducts);
  };

  const categories = ['All', ...new Set(products.map((p) => p.category).filter(Boolean))];
  const QUICK_COUNT = 6;
  const quickCategories = categories.slice(0, QUICK_COUNT);
  const moreCategories = categories.slice(QUICK_COUNT);
  const activeInMore = moreCategories.includes(activeCategory);

  // Custom popover instead of a native select — the native one renders an
  // unstyled full-height list that overflows the app frame on mobile.
  const toggleMoreMenu = () => {
    if (moreMenuOpen) {
      setMoreMenuOpen(false);
      return;
    }
    const r = moreBtnRef.current.getBoundingClientRect();
    setMoreMenuPos({
      left: Math.max(8, Math.min(r.left, window.innerWidth - 240)),
      top: r.bottom + 6,
    });
    setMoreMenuOpen(true);
  };

  const filteredProducts = products
  .filter((p) => {
    const matchesSearch = p.name.toLowerCase().includes(search.toLowerCase());
    const matchesCategory = activeCategory === 'All' || p.category === activeCategory;
    return matchesSearch && matchesCategory;
  })
  .sort((a, b) => {
    const aOut = maxQty(a) < 1 ? 1 : 0;
    const bOut = maxQty(b) < 1 ? 1 : 0;
    if (aOut !== bOut) return aOut - bOut;
    return Number(b.total_sold) - Number(a.total_sold);
  });
  
    const totalPages = Math.max(Math.ceil(filteredProducts.length / PER_PAGE), 1);
    const paginatedProducts = filteredProducts.slice((page - 1) * PER_PAGE, page * PER_PAGE);

  useEffect(() => {
    loadProducts();
    apiFetch(CUSTOMERS_API).then((res) => res.json()).then(setCustomers);
  }, []);

  useEffect(() => {
    setPage(1);
  }, [search, activeCategory]);

  const addToCart = (product) => {
    // Guard against malformed items — a cart row without an id would never
    // dedupe and would fail on sale submission ("Product undefined not found").
    if (!product || !product.id) return;
    if (maxQty(product) < 1) return;
    // Sugar choice (Timpla coffee): ask once when the line is first created.
    // Adding to an existing line keeps the choice already made for it.
    if (product.sugar_option && !cart.some((item) => item.product_id === product.id)) {
      setSugarPrompt(product);
      return;
    }
    addLine(product, 'with');
  };

  const addLine = (product, sugar = 'with') => {
    const cap = maxQty(product);
    if (cap < 1) return;
    setCart((prev) => {
      const existing = prev.find((item) => item.product_id === product.id);
      if (existing) {
        // Don't let the cart quantity exceed what's actually obtainable
        // (combos are capped by their rarest component, repack included)
        if (existing.quantity >= cap) return prev;
        return prev.map((item) =>
          item.product_id === product.id ? { ...item, quantity: item.quantity + 1 } : item
        );
      }
      return [
        ...prev,
        {
          product_id: product.id,
          name: product.name,
          unit_price: Number(product.selling_price),
          quantity: 1,
          stock_quantity: cap,
          ...(isCombo(product) ? { components: product.components } : {}),
          ...(product.sugar_option ? { sugar_option: true, sugar } : {}),
        },
      ];
    });
    loadSuggestions(product);
  };

  // Tap the sugar pill in the cart to switch between with / without.
  const toggleSugar = (product_id) =>
    setCart((prev) =>
      prev.map((item) =>
        item.product_id === product_id
          ? { ...item, sugar: item.sugar === 'none' ? 'with' : 'none' }
          : item
      )
    );

  // Association-rule mining: ask the server which products were most often
  // bought together with this one (support/confidence/lift from the last 90
  // days). Purely advisory — nothing is added unless you tap a suggestion.
  const loadSuggestions = (product) => {
    apiFetch(`${PRODUCTS_API}/${product.id}/associations`)
      .then((res) => res.json())
      .then((d) => {
        // Re-map server ids onto the loaded products so suggestions carry the
        // full shape addToCart expects — including a combo's components list.
        const items = Array.isArray(d)
          ? d.map((s) => products.find((p) => p.id === s.product_id)).filter(Boolean)
          : [];
        setSuggestions(items.length > 0 ? { anchor: product.name, items } : null);
      })
      .catch(() => setSuggestions(null));
  };

  const changeQty = (product_id, delta) => {
    setCart((prev) =>
      prev
        .map((item) => {
          if (item.product_id !== product_id) return item;
          // Cap against the LIVE product — stock may have moved since the line
          // was added, and combos count their components + auto-repack.
          const live = products.find((p) => p.id === product_id);
          const cap = live ? maxQty(live) : item.stock_quantity;
          const newQty = item.quantity + delta;
          if (newQty > cap) return item; // block over-adding
          return { ...item, quantity: newQty, stock_quantity: cap };
        })
        .filter((item) => item.quantity > 0) // auto-remove if decremented to 0
    );
  };

  const removeFromCart = (product_id) => {
    setCart((prev) => prev.filter((item) => item.product_id !== product_id));
  };

  const subtotal = cart.reduce((sum, item) => {
    return sum + item.quantity * Number(item.unit_price);
  }, 0);
  const discountAmount = Number(discount) || 0;
  const total = Math.max(subtotal - discountAmount, 0);
  const selectedCustomerInfo = customerId
  ? (() => {
      const c = customers.find((c) => c.id === Number(customerId));
      if (!c) return null;
      return { available: Number(c.credit_limit) - Number(c.balance) };
    })()
  : null;

  const resetSale = () => {
    setCart([]);
    setAmountTendered('');
    setGcashAmount('');
    setPaymentMethod('cash');
    setCustomerId('');
    setDiscount('');
    setError(null);
    setSuggestions(null);
  };

  // Suggestions already in cart or unavailable are hidden; an in-cart
  // suggestion disappears once added, keeping the strip clean. Availability
  // counts components and auto-repack, so a Timpla still suggests while its
  // single is 0 but a twin pack can be opened for it.
  const suggestionItems = suggestions
    ? suggestions.items.filter(
        (s) =>
          maxQty(s) > 0 &&
          !cart.some((i) => i.product_id === s.id)
      )
    : [];

  const handleCompleteSale = async () => {
    if (cart.length === 0) {
      showToast('Cart is empty.', 'error');
      return;
    }
    if (paymentMethod === 'utang' && !customerId) {
      showToast('Select a customer for utang sales.', 'error');
      return;
    }
    // Cash no longer requires Cash Received input — total is used as amount_tendered
    if (paymentMethod === 'utang' && selectedCustomerInfo && total > selectedCustomerInfo.available) {
      showToast(`Exceeds available credit (₱${selectedCustomerInfo.available.toFixed(2)})`, 'error');
      return;
    }
    if (paymentMethod === 'split') {
      const cash = Number(amountTendered) || 0;
      const gcash = Number(gcashAmount) || 0;
      const paid = cash + gcash;
      if (paid <= 0) {
        showToast('Enter a cash and/or GCash amount greater than ₱0.', 'error');
        return;
      }
      if (paid - total > 0.01) {
        showToast('Cash + GCash cannot exceed the total.', 'error');
        return;
      }
      const remainder = total - paid;
      if (remainder > 0.01 && !customerId) {
        showToast('Select a customer for the remaining utang balance.', 'error');
        return;
      }
      if (remainder > 0.01 && selectedCustomerInfo && remainder > selectedCustomerInfo.available) {
        showToast(`Exceeds available credit (₱${selectedCustomerInfo.available.toFixed(2)})`, 'error');
        return;
      }
    }

    setSubmitting(true);
    try {
      const isSplit = paymentMethod === 'split';
      const splitCash = isSplit ? (Number(amountTendered) || 0) : null;
      const splitGcash = isSplit ? (Number(gcashAmount) || 0) : null;
      const splitRemainder = isSplit ? total - splitCash - splitGcash : 0;
      const res = await apiFetch(SALES_API, {
        method: 'POST',
        body: JSON.stringify({
          customer_id: (paymentMethod === 'utang' || (isSplit && splitRemainder > 0.01)) ? Number(customerId) : null,
          items: cart.map(({ product_id, quantity, unit_price, sugar_option, sugar }) => ({
            product_id,
            quantity,
            unit_price,
            // Only the exception is recorded: default is with sugar.
            ...(sugar_option && sugar === 'none' ? { notes: 'No sugar' } : {}),
          })),
          payment_method: paymentMethod,
          amount_tendered: isSplit ? splitCash : paymentMethod === 'cash' ? total : null,
          cash_amount: isSplit ? splitCash : null,
          gcash_amount: isSplit ? splitGcash : null,
          discount_amount: discountAmount,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Sale failed');

      resetSale();
      loadProducts();
      setCompletedSale(data);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveCustomer = async (formData) => {
    try {
      const res = await apiFetch('/customers', {
        method: 'POST',
        body: JSON.stringify(formData),
      });
      const newCustomer = await res.json();
      if (!res.ok) throw new Error(newCustomer.error || 'Failed to add customer');
    
      setCustomers((prev) => [...prev, newCustomer]); // add to the dropdown list
      setCustomerId(String(newCustomer.id));           // auto-select them immediately
      setCustomerModalOpen(false);
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  return (
    <>
    <div className="lg:flex lg:gap-6 h-full">
      {/* Product grid */}
      <div className="flex-1 min-w-0 pb-24 lg:pb-0">
        <h1 className="text-2xl font-bold text-on-surface mb-4">Sales / POS</h1>
        <input
          type="text"
          placeholder="Search product or scan barcode..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full border border-outline-variant rounded-lg px-4 py-2 mb-3"
        />
        <div className="flex gap-2 items-center mb-4 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {quickCategories.map((cat) => (
            <button
              key={cat}
              onClick={() => setActiveCategory(cat)}
              className={`px-3 py-1.5 rounded-full text-sm font-medium whitespace-nowrap shrink-0 ${
                activeCategory === cat
                  ? 'bg-primary text-on-primary'
                  : 'bg-surface-container-low text-on-surface-variant'
              }`}
            >
              {cat}
            </button>
          ))}
          {moreCategories.length > 0 && (
            <button
              ref={moreBtnRef}
              onClick={toggleMoreMenu}
              className={`px-3 py-1.5 rounded-full text-sm font-medium whitespace-nowrap shrink-0 ${
                activeInMore
                  ? 'bg-primary text-on-primary'
                  : 'bg-surface-container-low text-on-surface-variant'
              }`}
            >
              {activeInMore ? `${activeCategory} ▾` : 'More ▾'}
            </button>
          )}
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-3 gap-3 lg:gap-4">
          {paginatedProducts.map((product) => {
            const combo = isCombo(product);
            // Availability counts the combo's components and any auto-repack
            // source (a twin pack that can be opened one at a time), so a
            // Timpla only reads "Sold Out" when a piece really can't be had.
            const cap = maxQty(product);
            const outOfStock = cap < 1;
            const missing =
              combo && outOfStock
                ? product.components
                    .filter(
                      (c) =>
                        Math.floor(obtainable(c.stock_quantity, c.auto_repack) / (Number(c.quantity) || 1)) < 1
                    )
                    .map((c) => c.name)
                : [];
            const stockLine = combo
              ? outOfStock && missing.length > 0
                ? `Out: ${missing.join(', ')}`
                : 'Made to order'
              : formatStock(product) +
                (!outOfStock && Number(product.stock_quantity) <= 0 && product.auto_repack
                  ? ' · auto-repack ready'
                  : '');
            const inCart = cart.find((item) => item.product_id === product.id);
            const cartQty = inCart ? inCart.quantity : 0;
            return (
              <div
                key={product.id}
                className="relative bg-surface border border-outline-variant rounded-xl p-3"
              >
                {cartQty > 0 && (
                  <span
                    title={`${cartQty} in current sale`}
                    className="absolute top-2 right-2 min-w-6 h-6 px-1.5 inline-flex items-center justify-center rounded-full bg-primary text-on-primary text-xs font-bold"
                  >
                    {cartQty}
                  </span>
                )}
                <p className="font-medium text-on-surface text-sm lg:text-base pr-7">{product.name}</p>
                <p className="text-primary font-semibold">₱{product.selling_price}</p>
                <p
                  className="text-on-surface-variant text-sm mb-2"
                  title={
                    combo
                      ? outOfStock && missing.length > 0
                        ? `Missing: ${missing.join(', ')}`
                        : `Uses: ${comboRecipe(product)}`
                      : undefined
                  }
                >
                  {stockLine}
                </p>
                <button
                  disabled={outOfStock}
                  onClick={() => addToCart(product)}
                  className={`w-full py-2 rounded-lg font-medium text-sm ${
                    outOfStock
                      ? 'bg-surface-container text-on-surface-variant cursor-not-allowed'
                      : 'bg-primary text-on-primary'
                  }`}
                >
                  {outOfStock ? 'Sold Out' : '+ Add'}
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex justify-between items-center mt-4 text-sm text-on-surface-variant">
          <span>{page} / {totalPages}</span>
          <div className="flex gap-1">
            <button
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
              className="px-3 py-2 border border-outline-variant rounded disabled:opacity-40"
            >
              Previous
            </button>
            <button
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
              className="px-3 py-2 border border-outline-variant rounded disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </div>
      </div>

      {/* Mobile backdrop: tap to dismiss the cart sheet */}
      {mobileCartOpen && (
        <div
          onClick={() => setMobileCartOpen(false)}
          className="lg:hidden fixed inset-x-0 top-0 bottom-0 bg-black/30 z-40"
        />
      )}

      {/* Cart panel: always visible on desktop (lg+), an overlay on mobile */}
      <div
        className={`
          bg-surface border border-outline-variant p-4 flex flex-col
          lg:static lg:w-80 lg:rounded-xl lg:flex
          fixed inset-x-0 bottom-0 top-16 z-50 rounded-t-2xl
          ${mobileCartOpen ? 'flex' : 'hidden'}
        `}
      >
        <div className="flex justify-between items-center mb-3 lg:hidden">
          <h2 className="font-semibold text-on-surface">Current Sale</h2>
          <button onClick={() => setMobileCartOpen(false)} className="text-on-surface-variant text-xl p-2 -m-2">
            ✕
          </button>
        </div>
        <h2 className="hidden lg:block font-semibold text-on-surface mb-3">Current Sale</h2>

        <div className="flex-1 overflow-y-auto space-y-3">
          {cart.length === 0 && (
            <p className="text-on-surface-variant text-sm">No items yet.</p>
          )}
          {suggestions && suggestionItems.length > 0 && (
            <div className="border border-outline-variant rounded-lg p-2 bg-surface-container-low">
              <div className="flex justify-between items-center gap-2 mb-1">
                <p className="text-[10px] text-on-surface-variant uppercase tracking-wide font-medium truncate">
                  Often bought with {suggestions.anchor}
                </p>
                <button onClick={() => setSuggestions(null)} className="text-on-surface-variant text-xs px-1 py-2 shrink-0" title="Dismiss">
                  ✕
                </button>
              </div>
              <div className="flex flex-col gap-1">
                {suggestionItems.map((s) => (
                  <button
                    key={s.id}
                    onClick={() => addToCart(s)}
                    className="flex justify-between items-center gap-2 bg-surface border border-outline-variant rounded-md px-2 py-1.5 hover:border-primary text-left"
                  >
                    <span className="text-on-surface text-xs font-medium truncate">+ {s.name}</span>
                    <span className="text-on-surface-variant text-xs shrink-0">₱{Number(s.selling_price).toFixed(2)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {cart.map((item) => (
            <div key={item.product_id} className="border-b border-outline-variant pb-2">
              <div className="flex justify-between">
                <span className="text-on-surface text-sm font-medium">{item.name}</span>
                <button
                  onClick={() => removeFromCart(item.product_id)}
                  className="text-error text-xs p-2 -m-2"
                >
                  ✕
                </button>
              </div>
              {item.components && item.components.length > 0 && (
                <p className="text-[11px] text-on-surface-variant">
                  Made to order — {item.components.map((c) => `${Number(c.quantity)}× ${c.name}`).join(' + ')}
                </p>
              )}
              {item.sugar_option && (
                <button
                  onClick={() => toggleSugar(item.product_id)}
                  title="Tap to switch sugar"
                  className="mt-1 text-[11px] px-2 py-0.5 rounded-full border border-outline-variant text-on-surface-variant"
                >
                  {item.sugar === 'none' ? 'No sugar' : 'With sugar'}
                </button>
              )}
              <div className="flex justify-between items-center mt-1">
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => changeQty(item.product_id, -1)}
                    className="h-8 w-8 sm:h-6 sm:w-6 rounded-full bg-surface-container-high"
                  >
                    −
                  </button>
                  <span className="text-sm">{item.quantity}</span>
                  <button
                    onClick={() => changeQty(item.product_id, 1)}
                    className="h-8 w-8 sm:h-6 sm:w-6 rounded-full bg-surface-container-high"
                  >
                    +
                  </button>
                </div>
                <span className="text-on-surface font-medium text-sm">
                  ₱{(item.quantity * item.unit_price).toFixed(2)}
                </span>
              </div>
            </div>
          ))}
        </div>

        <div className="border-t border-outline-variant mt-3 pt-3 shrink-0 max-h-[55dvh] overflow-y-auto">
          <div className="space-y-1 mb-3">
            <div className="flex justify-between text-sm text-on-surface-variant">
              <span>Subtotal</span>
              <span>₱{subtotal.toFixed(2)}</span>
            </div>
            <div className="flex justify-between items-center text-sm text-error">
              <span>Discount</span>
              <input
                type="number"
                min="0"
                value={discount}
                onChange={(e) => setDiscount(e.target.value)}
                placeholder="0.00"
                className="w-24 text-right border border-outline-variant rounded-lg px-2 py-1 text-on-surface text-base"
              />
            </div>
            <div className="flex justify-between font-bold text-on-surface text-lg pt-1 border-t border-outline-variant">
              <span>Total</span>
              <span>₱{total.toFixed(2)}</span>
            </div>
          </div>

          <div className="flex gap-2 mb-3">
            {['cash', 'gcash', 'utang', 'split'].map((method) => (
              <button
                key={method}
                onClick={() => setPaymentMethod(method)}
                className={`flex-1 py-2 rounded-lg text-sm font-medium capitalize ${
                  paymentMethod === method
                    ? 'bg-primary text-on-primary'
                    : 'bg-surface-container-low text-on-surface-variant'
                }`}
              >
                {method}
              </button>
            ))}
          </div>


          
          {paymentMethod === 'utang' && (
            <>
              <div className="flex gap-2 mb-2">
                <select
                  value={customerId}
                  onChange={(e) => setCustomerId(e.target.value)}
                  className="flex-1 border border-outline-variant rounded-lg px-3 py-2"
                >
                  <option value="">Select customer...</option>
                  {customers.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => setCustomerModalOpen(true)}
                  className="px-3 py-2 rounded-lg border border-outline-variant text-primary text-sm font-medium whitespace-nowrap"
                >
                  + New
                </button>
              </div>
              {selectedCustomerInfo && (
                <p className={`text-sm mb-3 ${
                  total > selectedCustomerInfo.available ? 'text-error' : 'text-on-surface-variant'
                }`}>
                  Available credit: ₱{selectedCustomerInfo.available.toFixed(2)}
                </p>
              )}
            </>
          )}

          {paymentMethod === 'split' && (
            <div className="mb-3 space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-sm text-on-surface-variant">Cash</label>
                  <input
                    type="number"
                    min="0"
                    value={amountTendered}
                    onChange={(e) => setAmountTendered(e.target.value)}
                    placeholder="0.00"
                    className="w-full border border-outline-variant rounded-lg px-3 py-2 mt-1"
                  />
                </div>
                <div>
                  <label className="text-sm text-on-surface-variant">GCash</label>
                  <input
                    type="number"
                    min="0"
                    value={gcashAmount}
                    onChange={(e) => setGcashAmount(e.target.value)}
                    placeholder="0.00"
                    className="w-full border border-outline-variant rounded-lg px-3 py-2 mt-1"
                  />
                </div>
              </div>
              {(() => {
                const cash = Number(amountTendered) || 0;
                const gcash = Number(gcashAmount) || 0;
                const paid = cash + gcash;
                const remainder = total - paid;
                if (paid <= 0) return null;
                if (paid - total > 0.01) return <p className="text-sm text-error">Cash + GCash exceeds total.</p>;
                if (remainder > 0.01) {
                  return (
                    <>
                      <p className="text-sm text-on-surface-variant">
                        Paid: ₱{paid.toFixed(2)} · Remaining: ₱{remainder.toFixed(2)} (utang)
                      </p>
                      <select
                        value={customerId}
                        onChange={(e) => setCustomerId(e.target.value)}
                        className="w-full border border-outline-variant rounded-lg px-3 py-2"
                      >
                        <option value="">Select customer for remainder...</option>
                        {customers.map((c) => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                      </select>
                    </>
                  );
                }
                return <p className="text-sm text-secondary">Paid in full: ₱{paid.toFixed(2)} (cash + GCash).</p>;
              })()}
            </div>
          )}

          {error && <p className="text-error text-sm mb-2">{error}</p>}

          <button
            onClick={async () => {
              await handleCompleteSale();
              setMobileCartOpen(false);
            }}
            disabled={submitting}
            className="w-full bg-primary text-on-primary font-semibold py-3 rounded-lg"
          >
            {submitting ? 'Processing...' : 'Complete Sale'}
          </button>
        </div>
      </div>

      {/* Mobile-only "View Cart" bar, sits above the bottom tab nav */}
      {cart.length > 0 && !mobileCartOpen && (
        <button
          onClick={() => setMobileCartOpen(true)}
          className="lg:hidden fixed bottom-16 inset-x-4 bg-primary text-on-primary font-semibold py-3 rounded-xl flex justify-between px-4 z-40"
        >
          <span>{cart.reduce((n, i) => n + i.quantity, 0)} items — View Cart</span>
          <span>₱{total.toFixed(2)}</span>
        </button>
      )}
    </div>

    {moreMenuOpen && (
      <>
        <div className="fixed inset-0 z-[55]" onClick={() => setMoreMenuOpen(false)} />
        <div
          className="fixed z-[60] w-56 max-h-72 overflow-y-auto rounded-xl border border-outline-variant bg-surface shadow-lg py-1"
          style={{ left: moreMenuPos.left, top: moreMenuPos.top }}
        >
          {moreCategories.map((cat) => (
            <button
              key={cat}
              onClick={() => { setActiveCategory(cat); setMoreMenuOpen(false); }}
              className={`block w-full text-left px-3 py-2 text-sm ${
                activeCategory === cat
                  ? 'bg-primary-container text-on-primary font-medium'
                  : 'text-on-surface hover:bg-surface-container-low'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
      </>
    )}
    {sugarPrompt && (
      <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
        <div className="bg-surface rounded-xl p-4 w-full max-w-xs shadow-lg">
          <h3 className="font-semibold text-on-surface mb-1">{sugarPrompt.name}</h3>
          <p className="text-sm text-on-surface-variant mb-3">Sugar for this cup?</p>
          <div className="flex gap-2">
            <button
              onClick={() => { addLine(sugarPrompt, 'with'); setSugarPrompt(null); }}
              className="flex-1 py-2.5 rounded-lg bg-primary text-on-primary font-medium text-sm"
            >
              With sugar
            </button>
            <button
              onClick={() => { addLine(sugarPrompt, 'none'); setSugarPrompt(null); }}
              className="flex-1 py-2.5 rounded-lg border border-outline-variant text-on-surface font-medium text-sm"
            >
              No sugar
            </button>
          </div>
          <button
            onClick={() => setSugarPrompt(null)}
            className="w-full mt-2 py-1.5 text-sm text-on-surface-variant"
          >
            Cancel
          </button>
        </div>
      </div>
    )}
    <CustomerModal
      isOpen={customerModalOpen}
      onClose={() => setCustomerModalOpen(false)}
      onSave={handleSaveCustomer}
      initialData={null}
    />
    <SaleSuccessModal
      isOpen={!!completedSale}
      sale={completedSale}
      onClose={() => setCompletedSale(null)}
      onNewSale={() => setCompletedSale(null)}
    />
    </>
  );
}

export default SalesPOS;