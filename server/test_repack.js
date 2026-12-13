/**
 * Smoke test for the repack improvements:
 *   1. products carry net content (content_qty / content_unit)
 *   2. partial repacks deduct fractional bulk stock
 *   3. implied cost is applied to the destination (with optional override)
 *   4. repack-logs can be filtered by source/dest pair (ratio memory)
 * Creates its own temp owner + two products, then removes everything.
 * Run the API first:  node index.js  (uses http://localhost:5000), then:  node test_repack.js
 */
require('dotenv').config({ quiet: true });
const bcrypt = require('bcrypt');
const pool = require('./db');

const BASE = 'http://localhost:5000/api';
const email = `repack_e2e_${Date.now()}@example.com`;
const password = 'TestPass123!';
let token;
let bulkId;
let retailId;

async function call(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

(async () => {
  try {
    const hash = await bcrypt.hash(password, 10);
    await pool.query(
      `INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, 'owner')`,
      ['E2E Repack', email, hash]
    );

    let r = await call('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
    assert(r.status === 200 && r.body.token, 'login failed: ' + JSON.stringify(r.body));
    token = r.body.token;

    r = await call('/products', {
      method: 'POST',
      body: JSON.stringify({ name: 'E2E Oil 1L Bottle', category: 'E2E', cost_price: 85, selling_price: 0, stock_quantity: 1, content_qty: 1000, content_unit: 'ml' }),
    });
    assert(r.status === 201, 'create bulk failed: ' + JSON.stringify(r.body));
    bulkId = r.body.id;
    assert(Number(r.body.content_qty) === 1000 && r.body.content_unit === 'ml', 'content fields not saved: ' + JSON.stringify(r.body));

    r = await call('/products', {
      method: 'POST',
      body: JSON.stringify({ name: 'E2E Oil 100ml', category: 'E2E', cost_price: 10, selling_price: 15, stock_quantity: 0, content_qty: 100, content_unit: 'ml' }),
    });
    assert(r.status === 201, 'create retail failed: ' + JSON.stringify(r.body));
    retailId = r.body.id;

    // 1) partial repack: 0.4 of the bottle -> 4 pieces, implied cost 85*0.4/4 = 8.50
    r = await call('/products/repack', {
      method: 'POST',
      body: JSON.stringify({ source_product_id: bulkId, source_qty: 0.4, dest_product_id: retailId, dest_qty: 4, update_dest_cost: true, notes: 'e2e' }),
    });
    assert(r.status === 201, 'repack 1 failed: ' + JSON.stringify(r.body));
    assert(Number(r.body.source.stock_quantity) === 0.6, `bulk should be 0.6, got ${r.body.source.stock_quantity}`);
    assert(Number(r.body.dest.stock_quantity) === 4, `retail should be 4, got ${r.body.dest.stock_quantity}`);
    assert(Math.abs(Number(r.body.dest.cost_price) - 8.5) < 1e-6, `implied cost should be 8.5, got ${r.body.dest.cost_price}`);
    assert(r.body.log.dest_cost != null && Math.abs(Number(r.body.log.dest_cost) - 8.5) < 1e-6, `log.dest_cost should be 8.5, got ${r.body.log.dest_cost}`);

    // 2) pair-filtered logs power the "remembered ratio"
    r = await call(`/repack-logs?source_id=${bulkId}&dest_id=${retailId}`);
    assert(Array.isArray(r.body) && r.body.length === 1, 'filtered logs: ' + JSON.stringify(r.body));
    const ratio = Number(r.body[0].dest_qty) / Number(r.body[0].source_qty);
    assert(Math.abs(ratio - 10) < 1e-6, `ratio should be 10 pcs per bottle, got ${ratio}`);

    // 3) override cost wins over the implied one
    r = await call('/products/repack', {
      method: 'POST',
      body: JSON.stringify({ source_product_id: bulkId, source_qty: 0.1, dest_product_id: retailId, dest_qty: 1, update_dest_cost: true, dest_cost_price: 9.25 }),
    });
    assert(r.status === 201, 'repack 2 failed: ' + JSON.stringify(r.body));
    assert(Math.abs(Number(r.body.dest.cost_price) - 9.25) < 1e-6, `override cost should be 9.25, got ${r.body.dest.cost_price}`);
    assert(Number(r.body.source.stock_quantity) === 0.5, `bulk should be 0.5, got ${r.body.source.stock_quantity}`);

    // 4) opt-out leaves the cost alone
    r = await call('/products/repack', {
      method: 'POST',
      body: JSON.stringify({ source_product_id: bulkId, source_qty: 0.1, dest_product_id: retailId, dest_qty: 1, update_dest_cost: false }),
    });
    assert(r.status === 201, 'repack 3 failed: ' + JSON.stringify(r.body));
    assert(Math.abs(Number(r.body.dest.cost_price) - 9.25) < 1e-6, `cost should stay 9.25, got ${r.body.dest.cost_price}`);
    assert(r.body.log.dest_cost == null, `log.dest_cost should be null, got ${r.body.log.dest_cost}`);

    // 5) guard: can't use more bulk than exists
    r = await call('/products/repack', {
      method: 'POST',
      body: JSON.stringify({ source_product_id: bulkId, source_qty: 5, dest_product_id: retailId, dest_qty: 50 }),
    });
    assert(r.status === 400, 'over-stock repack should be rejected, got ' + r.status);

    // 6) editing the product keeps the content fields
    r = await call(`/products/${bulkId}`, {
      method: 'PUT',
      body: JSON.stringify({ name: 'E2E Oil 1L Bottle', category: 'E2E', cost_price: 85, selling_price: 0, content_qty: 1000, content_unit: 'ml' }),
    });
    assert(r.status === 200, 'update failed: ' + JSON.stringify(r.body));
    assert(Number(r.body.content_qty) === 1000 && r.body.content_unit === 'ml', 'content fields lost on update: ' + JSON.stringify(r.body));

    console.log('ALL REPACK TESTS PASSED');
  } catch (err) {
    console.error('FAILED:', err.message);
    process.exitCode = 1;
  } finally {
    try {
      if (token && retailId) await call(`/products/${retailId}`, { method: 'DELETE' });
      if (token && bulkId) await call(`/products/${bulkId}`, { method: 'DELETE' });
      if (bulkId || retailId) {
        await pool.query(`DELETE FROM repack_logs WHERE source_name LIKE 'E2E %' OR dest_name LIKE 'E2E %'`);
      }
      await pool.query(`DELETE FROM users WHERE email = $1`, [email]);
    } catch (e) {
      console.error('cleanup issue:', e.message);
    }
    process.exit(process.exitCode || 0);
  }
})();
