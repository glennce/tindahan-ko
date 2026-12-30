// Smoke test for POST /api/products/zero-stock.
//   node test_zero_stock.js
// Creates a temp owner, exercises the endpoint (reject -> zero -> verify),
// puts the catalog back to zero and removes the temp user.
require('dotenv').config();
const bcrypt = require('bcrypt');
const pool = require('./db');

const BASE = process.env.API_URL || 'http://localhost:5000';
const EMAIL = 'e2e-zero-stock@example.com';

const fail = (msg) => { throw new Error(msg); };

(async () => {
  // Temp owner for the token.
  await pool.query('DELETE FROM users WHERE email = $1', [EMAIL]);
  const hash = await bcrypt.hash('test1234', 10);
  await pool.query(
    `INSERT INTO users (name, email, password_hash, role) VALUES ('E2E Zero Stock', $1, $2, 'owner')`,
    [EMAIL, hash]
  );

  const login = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: 'test1234' }),
  });
  if (!login.ok) fail(`login failed: ${login.status} ${await login.text()}`);
  const { token } = await login.json();
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // Give one product something to lose.
  await pool.query('UPDATE products SET stock_quantity = 7 WHERE id = (SELECT MIN(id) FROM products)');

  // 1. No confirm -> 400, nothing changes.
  const noConfirm = await fetch(`${BASE}/api/products/zero-stock`, {
    method: 'POST', headers: auth, body: JSON.stringify({}),
  });
  if (noConfirm.status !== 400) fail(`expected 400 without confirm, got ${noConfirm.status}`);
  const still = await pool.query('SELECT stock_quantity FROM products WHERE id = (SELECT MIN(id) FROM products)');
  if (Number(still.rows[0].stock_quantity) !== 7) fail('stock changed without confirmation');

  // 2. With confirm -> everything zeroed.
  const ok = await fetch(`${BASE}/api/products/zero-stock`, {
    method: 'POST', headers: auth, body: JSON.stringify({ confirm: true }),
  });
  if (!ok.ok) fail(`zero-stock failed: ${ok.status} ${await ok.text()}`);
  const body = await ok.json();
  console.log('response:', JSON.stringify(body));

  const left = await pool.query('SELECT COUNT(*) AS n FROM products WHERE stock_quantity <> 0');
  if (Number(left.rows[0].n) !== 0) fail(`${left.rows[0].n} products still have stock`);

  // 3. Idempotent: a second call reports nothing to do.
  const again = await fetch(`${BASE}/api/products/zero-stock`, {
    method: 'POST', headers: auth, body: JSON.stringify({ confirm: true }),
  });
  const againBody = await again.json();
  if (againBody.zeroed !== 0) fail(`second call should zero 0, got ${againBody.zeroed}`);
  console.log('second call:', JSON.stringify(againBody));

  // 4. Cashier is refused.
  await pool.query('DELETE FROM users WHERE email = $1', ['e2e-zero-cashier@example.com']);
  const chash = await bcrypt.hash('test1234', 10);
  await pool.query(
    `INSERT INTO users (name, email, password_hash, role) VALUES ('E2E Cashier', $1, $2, 'cashier')`,
    ['e2e-zero-cashier@example.com', chash]
  );
  const clogin = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'e2e-zero-cashier@example.com', password: 'test1234' }),
  });
  const ctoken = (await clogin.json()).token;
  const forbidden = await fetch(`${BASE}/api/products/zero-stock`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ctoken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  if (forbidden.status !== 403) fail(`expected 403 for cashier, got ${forbidden.status}`);
  console.log('cashier correctly forbidden (403)');

  await pool.query('DELETE FROM users WHERE email = $1', [EMAIL]);
  await pool.query('DELETE FROM users WHERE email = $1', ['e2e-zero-cashier@example.com']);
  console.log('PASS');
  await pool.end();
})().catch(async (e) => {
  console.error('FAIL:', e.message);
  await pool.query('DELETE FROM users WHERE email IN ($1, $2)', [EMAIL, 'e2e-zero-cashier@example.com']).catch(() => {});
  await pool.end().catch(() => {});
  process.exit(1);
});
