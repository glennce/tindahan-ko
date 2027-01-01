// Smoke test for the three new features:
//   1. products.sugar_option + sale_items.notes (POS sugar choice)
//   2. combo availability via auto_repack info (Sold Out when a piece is gone)
//   3. auto-repack at checkout (open ONE twin pack at a time; Styro excluded)
//   4. GET /api/cron/keepalive (the keep-alive cron endpoint)
//
// Creates its own ZZSMOKE-prefixed rows, asserts, then cleans up after itself.
// Run with the server already listening:  node test_sugar_repack.js
require('dotenv').config();
const jwt = require('jsonwebtoken');
const pool = require('./db');

const P = 'ZZSMOKE'; // unique prefix so we never touch real catalog rows
const port = process.env.PORT || 5000;
const base = `http://localhost:${port}/api`;

let failed = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failed += 1;
};

async function cleanup() {
  // Delete in FK order: sales cascade their items, then components/products/logs.
  await pool.query(`DELETE FROM sales WHERE customer_id IS NULL AND id IN (
    SELECT DISTINCT sale_id FROM sale_items si JOIN products p ON p.id = si.product_id
    WHERE p.name LIKE '${P} %'
  )`);
  await pool.query(`DELETE FROM repack_logs WHERE source_name LIKE '${P} %' OR dest_name LIKE '${P} %'`);
  await pool.query(`DELETE FROM products WHERE name LIKE '${P} %'`);
}

(async () => {
  try {
    // ---- migrations -------------------------------------------------------
    const cols = await pool.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE (table_name = 'products' AND column_name = 'sugar_option')
          OR (table_name = 'sale_items' AND column_name = 'notes')`
    );
    const names = cols.rows.map((r) => `${r.table_name}.${r.column_name}`);
    ok(names.includes('products.sugar_option'), 'migration: products.sugar_option exists');
    ok(names.includes('sale_items.notes'), 'migration: sale_items.notes exists');

    const timpla = await pool.query(`SELECT COUNT(*)::int AS n FROM products WHERE name ILIKE 'Timpla %' AND sugar_option = TRUE`);
    console.log(`INFO  ${timpla.rows[0].n} Timpla product(s) flagged with sugar_option`);

    // ---- auth -------------------------------------------------------------
    const u = await pool.query(`SELECT id, role FROM users WHERE role = 'owner' ORDER BY id LIMIT 1`);
    if (u.rows.length === 0) throw new Error('No owner user found');
    const token = jwt.sign({ id: u.rows[0].id, role: u.rows[0].role }, process.env.JWT_SECRET, { expiresIn: '5m' });
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const post = (path, body) =>
      fetch(`${base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) });

    await cleanup();

    // ---- seed -------------------------------------------------------------
    const twin = await pool.query(
      `INSERT INTO products (name, category, cost_price, selling_price, stock_quantity, low_stock_threshold)
       VALUES ($1, 'Smoke', 8, 24, 3, 0) RETURNING id`,
      [`${P} Twin Pack`]
    );
    const single = await pool.query(
      `INSERT INTO products (name, category, cost_price, selling_price, stock_quantity, low_stock_threshold, sugar_option)
       VALUES ($1, 'Smoke', 5, 12, 0, 0, TRUE) RETURNING id`,
      [`${P} Coffee Single`]
    );
    const cup = await pool.query(
      `INSERT INTO products (name, category, cost_price, selling_price, stock_quantity, low_stock_threshold)
       VALUES ($1, 'Smoke', 1, 2, 5, 0) RETURNING id`,
      [`${P} Cup`]
    );
    // Named like a Styro Cup AND given repack history — must still never be
    // auto-opened, or the sale would wrongly succeed.
    const styro = await pool.query(
      `INSERT INTO products (name, category, cost_price, selling_price, stock_quantity, low_stock_threshold)
       VALUES ($1, 'Smoke', 2, 3, 0, 0) RETURNING id`,
      [`${P} Styro Cup`]
    );
    const combo = await pool.query(
      `INSERT INTO products (name, category, cost_price, selling_price, stock_quantity, low_stock_threshold)
       VALUES ($1, 'Smoke', 6, 12, 0, 10) RETURNING id`,
      [`${P} Timpla`]
    );
    const comboStyro = await pool.query(
      `INSERT INTO products (name, category, cost_price, selling_price, stock_quantity, low_stock_threshold)
       VALUES ($1, 'Smoke', 6, 12, 0, 10) RETURNING id`,
      [`${P} Timpla Styro`]
    );
    const [T, S, C, Y, K, KS] = [twin, single, cup, styro, combo, comboStyro].map((r) => r.rows[0].id);

    await pool.query(
      `INSERT INTO product_components (product_id, component_id, quantity) VALUES ($1, $2, 1), ($1, $3, 1), ($4, $5, 1), ($4, $6, 1)`,
      [K, S, C, KS, S, Y]
    );
    // Repack history: 1 twin → 2 singles, and 1 twin → 1 styro (the trap).
    await pool.query(
      `INSERT INTO repack_logs (source_product_id, source_name, source_qty, dest_product_id, dest_name, dest_qty, notes)
       VALUES ($1, $2, 1, $3, $4, 2, 'seed'), ($1, $2, 1, $5, $6, 1, 'seed')`,
      [T, `${P} Twin Pack`, S, `${P} Coffee Single`, Y, `${P} Styro Cup`]
    );

    // ---- 1) products payload: sugar_option + auto_repack -------------------
    const prodsRes = await fetch(`${base}/products`, { headers: auth });
    const prods = await prodsRes.json();
    const pSingle = prods.find((p) => p.id === S);
    const pStyro = prods.find((p) => p.id === Y);
    const pCombo = prods.find((p) => p.id === K);
    ok(prodsRes.ok, 'GET /api/products returns 200');
    ok(pSingle?.sugar_option === true, 'single carries sugar_option=true');
    ok(pCombo?.components?.length === 2, 'combo carries its 2 components');
    ok(
      pSingle?.auto_repack?.source_id === T && Number(pSingle?.auto_repack?.yield_per_unit) === 2,
      'single exposes auto_repack (twin, yield 2)',
      JSON.stringify(pSingle?.auto_repack)
    );
    ok(pCombo?.components?.some((c) => c.product_id === S && c.auto_repack?.source_id === T),
      'combo component carries auto_repack too');
    ok(pStyro?.auto_repack == null, 'styro never exposes auto_repack (excluded)');

    // ---- 2) keepalive endpoint (no auth needed) ---------------------------
    const ka = await fetch(`${base}/cron/keepalive`);
    const kaJson = await ka.json();
    ok(ka.status === 200 && kaJson.ok === true, 'GET /api/cron/keepalive is open and ok');

    // ---- 3) sale with auto-repack + sugar note ----------------------------
    const sale1 = await post('/sales', {
      items: [
        { product_id: K, quantity: 1, unit_price: 12 },
        { product_id: C, quantity: 1, unit_price: 2, notes: 'No sugar' },
      ],
      payment_method: 'cash',
      amount_tendered: 14,
      discount_amount: 0,
    });
    const sale1Json = await sale1.json();
    ok(sale1.status === 201, `combo sale succeeds by auto-opening a twin pack`, sale1Json.error || '');

    const stocks = async (id) =>
      Number((await pool.query(`SELECT stock_quantity FROM products WHERE id = $1`, [id])).rows[0].stock_quantity);
    ok(await stocks(T) === 2, 'twin pack opened exactly ONE (3 -> 2)');
    ok(await stocks(S) === 1, 'single: 0 + 2 made - 1 sold = 1');
    ok(await stocks(C) === 3, 'cup deducted twice on purpose: -1 as combo component, -1 as its own line (5 -> 3)');

    const logs = await pool.query(
      `SELECT source_qty, dest_qty, notes FROM repack_logs
       WHERE source_name = $1 AND notes LIKE 'Auto-repack%'`,
      [`${P} Twin Pack`]
    );
    ok(
      logs.rows.length === 1 && Number(logs.rows[0].source_qty) === 1 && Number(logs.rows[0].dest_qty) === 2,
      'auto-repack logged (1 twin -> 2 singles, tied to the sale)'
    );

    const noteRow = await pool.query(
      `SELECT si.notes FROM sale_items si JOIN sales s ON s.id = si.sale_id
       WHERE s.id = $1 AND si.product_id = $2`,
      [sale1Json.id, C]
    );
    ok(noteRow.rows[0]?.notes === 'No sugar', 'sale line stored notes="No sugar"');

    // ---- 3b) "one twin pack at a time, repeated until covered" -------------
    // 5 singles needed, 0 on hand, each twin yields 2 → exactly 3 packs open.
    await pool.query(`UPDATE products SET stock_quantity = 0 WHERE id = $1`, [S]);
    await pool.query(`UPDATE products SET stock_quantity = 5 WHERE id = $1`, [T]);
    const saleMulti = await post('/sales', {
      items: [{ product_id: S, quantity: 5, unit_price: 12 }],
      payment_method: 'cash',
      amount_tendered: 60,
      discount_amount: 0,
    });
    const saleMultiJson = await saleMulti.json();
    ok(saleMulti.status === 201, 'bulk sale of 5 singles succeeds from twin packs', saleMultiJson.error || '');
    ok(await stocks(T) === 2, 'opened exactly 3 twin packs, one at a time (5 -> 2)');
    ok(await stocks(S) === 1, 'single: 6 made - 5 sold = 1');

    // ---- 4) Styro Cup at 0 must block the sale (and roll the repack back) --
    const twinBefore = await stocks(T);
    const sale2 = await post('/sales', {
      items: [{ product_id: KS, quantity: 1, unit_price: 12 }],
      payment_method: 'cash',
      amount_tendered: 12,
      discount_amount: 0,
    });
    const sale2Json = await sale2.json();
    ok(
      sale2.status !== 201 && /Styro Cup/i.test(sale2Json.error || ''),
      'styro-less combo is refused with "Not enough stock"',
      sale2Json.error || `status ${sale2.status}`
    );
    ok(await stocks(T) === twinBefore, 'failed sale rolled its auto-repack back (twin unchanged)');

    // ---- 5) product create honors sugar_option ----------------------------
    const created = await post('/products', {
      name: `${P} Sugar Flag`,
      selling_price: 5,
      stock_quantity: 1,
      category: 'Smoke',
      sugar_option: true,
    });
    const createdJson = await created.json();
    ok(created.status === 201 && createdJson.sugar_option === true, 'POST /api/products saves sugar_option');

    // ---- 6) sugar OFF stays off after a product update --------------------
    const put = await fetch(`${base}/products/${createdJson.id}`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ name: `${P} Sugar Flag`, selling_price: 5, stock_quantity: 1, category: 'Smoke', sugar_option: false }),
    });
    const putJson = await put.json();
    ok(put.ok && putJson.sugar_option === false, 'PUT /api/products clears sugar_option');
  } catch (err) {
    console.error('TEST CRASHED:', err.message);
    failed += 1;
  } finally {
    try {
      await cleanup();
      const left = await pool.query(`SELECT COUNT(*)::int AS n FROM products WHERE name LIKE '${P} %'`);
      console.log(`cleanup: ${left.rows[0].n} smoke product(s) left behind`);
    } catch (e) {
      console.error('cleanup failed:', e.message);
    }
    await pool.end();
    console.log(failed === 0 ? '\nALL TESTS PASSED' : `\n${failed} TEST(S) FAILED`);
    process.exit(failed === 0 ? 0 : 1);
  }
})();
