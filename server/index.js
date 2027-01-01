const requireAuth = require('./authMiddleware');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const express = require('express');
const cors = require('cors');
require('dotenv').config();
const pool = require('./db');
const requireRole = require('./requireRole');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 5000;

const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:3000',
  process.env.CLIENT_URL,
].filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, curl) and any localhost for dev
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin) || origin.startsWith('http://localhost:')) {
      return callback(null, true);
    }
    return callback(null, true); // fallback allow - change to callback(new Error('Not allowed')) to strict
  },
  credentials: true,
}));
app.use(express.json());

// --- DB bootstrap for local dev: ensure cash_shifts & expenses.payment_method exist ---
async function ensureDB() {
  try {
    // Core tables (no-op when they already exist — makes fresh deploys work)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role VARCHAR(20) DEFAULT 'owner'
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS products (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        sku TEXT UNIQUE,
        category TEXT,
        cost_price NUMERIC DEFAULT 0,
        selling_price NUMERIC NOT NULL DEFAULT 0,
        stock_quantity NUMERIC DEFAULT 0,
        low_stock_threshold INTEGER DEFAULT 10,
        supplier TEXT,
        units_per_pack INTEGER,
        unit_label VARCHAR(50)
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS customers (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        contact_number TEXT,
        credit_limit NUMERIC DEFAULT 0
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sales (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER REFERENCES customers(id),
        subtotal NUMERIC DEFAULT 0,
        discount_amount NUMERIC DEFAULT 0,
        total_amount NUMERIC NOT NULL DEFAULT 0,
        payment_method VARCHAR(20) DEFAULT 'cash',
        amount_tendered NUMERIC,
        gcash_amount NUMERIC DEFAULT 0,
        change_amount NUMERIC,
        status VARCHAR(20) DEFAULT 'completed',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sale_items (
        id SERIAL PRIMARY KEY,
        sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
        product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        quantity NUMERIC NOT NULL,
        unit_price NUMERIC NOT NULL,
        subtotal NUMERIC NOT NULL
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS utang_transactions (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL,
        type VARCHAR(20) NOT NULL,
        amount NUMERIC NOT NULL,
        balance_after NUMERIC NOT NULL,
        payment_method VARCHAR(20) DEFAULT 'cash',
        note TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // Older databases may carry a CHECK constraint limiting utang type to
    // ('charge','payment'), which would reject the monitoring-only cash_loan
    // types. Drop any check constraint that references the type column —
    // all validation for these values lives in the API layer.
    // Widen the column too so longer types like 'cash_loan_payment' always fit.
    try {
      await pool.query(`ALTER TABLE utang_transactions ALTER COLUMN type TYPE VARCHAR(30);`);
    } catch (e) {
      console.error('ensureDB alter utang type width:', e.message);
    }
    try {
      await pool.query(`
      DO $$
      DECLARE r RECORD;
      BEGIN
        FOR r IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'utang_transactions'::regclass
            AND contype = 'c'
            AND pg_get_constraintdef(oid) ILIKE '%type%'
        LOOP
          EXECUTE format('ALTER TABLE utang_transactions DROP CONSTRAINT %I', r.conname);
        END LOOP;
      END $$;
    `);
    } catch (e) {
      console.error('ensureDB drop utang type check:', e.message);
    }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS expenses (
        id SERIAL PRIMARY KEY,
        category TEXT NOT NULL,
        amount NUMERIC NOT NULL,
        description TEXT,
        payment_method VARCHAR(20) DEFAULT 'cash',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cash_shifts (
        id SERIAL PRIMARY KEY,
        shift_date DATE UNIQUE NOT NULL,
        status VARCHAR(20) DEFAULT 'active',
        opening_cash NUMERIC DEFAULT 0,
        opened_by INTEGER REFERENCES users(id),
        closing_cash NUMERIC,
        expected_cash NUMERIC,
        difference NUMERIC,
        gcash_sales NUMERIC DEFAULT 0,
        utang_charged NUMERIC DEFAULT 0,
        closed_by INTEGER REFERENCES users(id),
        closed_at TIMESTAMPTZ,
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`
      ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20) DEFAULT 'cash';
    `);
    // backfill old expenses without method to cash
    await pool.query(`UPDATE expenses SET payment_method='cash' WHERE payment_method IS NULL`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS money_transfers (
        id SERIAL PRIMARY KEY,
        from_wallet VARCHAR(20) NOT NULL,
        to_wallet VARCHAR(20) NOT NULL,
        amount NUMERIC NOT NULL,
        note TEXT,
        bank_name VARCHAR(100),
        created_by INTEGER REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // Ensure products has per-pack columns (deployed has them, local may not)
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS units_per_pack INTEGER`);
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS unit_label VARCHAR(50)`);
    // Net content of ONE stock unit (e.g. 1L oil bottle = 1000 ml, 100ml sachet = 100 ml)
    // so the UI can show what a fractional stock level really means: 0.6 bottle ≈ 600 ml.
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS content_qty NUMERIC`);
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS content_unit VARCHAR(20)`);
    // Older DBs created stock_quantity as INTEGER. Bulk stock is repacked in
    // fractions (0.4 of a 1L bottle → 4 plastics), so it must be NUMERIC.
    await pool.query(`ALTER TABLE products ALTER COLUMN stock_quantity TYPE NUMERIC USING stock_quantity::numeric`);
    // Ensure sales has discount/subtotal/status if local DB is old (safe no-op if exists)
    await pool.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS subtotal NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS discount_amount NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'completed'`);
    await pool.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS gcash_amount NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id)`);
    await pool.query(`ALTER TABLE utang_transactions ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id)`);
    await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'owner'`);
    // Cash drawer breakdown persistence (for history details: debt from credit, GCash paid)
    await pool.query(`ALTER TABLE cash_shifts ADD COLUMN IF NOT EXISTS cash_sales NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE cash_shifts ADD COLUMN IF NOT EXISTS cash_utang_payments NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE cash_shifts ADD COLUMN IF NOT EXISTS gcash_utang_payments NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE cash_shifts ADD COLUMN IF NOT EXISTS cash_expenses NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE cash_shifts ADD COLUMN IF NOT EXISTS gcash_expenses NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE cash_shifts ADD COLUMN IF NOT EXISTS expected_gcash NUMERIC DEFAULT 0`);
    // Snapshot the cost at sale time so later restocks (which update
    // products.cost_price) can't rewrite historical profit.
    await pool.query(`ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS cost_price NUMERIC DEFAULT 0`);
    // Speed up basket co-occurrence (association rules) and date-bounded reports.
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_sale_items_sale_id ON sale_items (sale_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_sale_items_product_id ON sale_items (product_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_sales_created_at ON sales (created_at)`);
    // Ledger scans ask for the latest transaction per customer; this index
    // keeps those DISTINCT ON queries fast instead of full-table sorts.
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_utang_customer_created ON utang_transactions (customer_id, created_at, id)`);
    // Reports filter these tables by created_at constantly; without indexes
    // every scans the whole table, hammering page-load time.
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_expenses_created_at ON expenses (created_at)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_stock_adjustments_created_at ON stock_adjustments (created_at)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_profit_withdrawals_created_at ON profit_withdrawals (created_at)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_money_transfers_created_at ON money_transfers (created_at)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_utang_type_created ON utang_transactions (type, created_at)`);
    await pool.query(`
      UPDATE sale_items si SET cost_price = p.cost_price
      FROM products p WHERE p.id = si.product_id AND (si.cost_price IS NULL OR si.cost_price = 0)
    `);
    // Drawer reset baseline: everything created before the latest reset is
    // ignored by Cash Drawer KPIs (sales/expenses/transfers still kept in history).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS drawer_resets (
        id SERIAL PRIMARY KEY,
        reset_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // Owner profit withdrawals: cash/GCash the owner takes home from profit.
    // Deducts from the Cash Drawer like an expense, but is NEVER counted as
    // an expense in profit reports — so Net Profit stays correct.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS profit_withdrawals (
        id SERIAL PRIMARY KEY,
        amount NUMERIC NOT NULL,
        source_wallet VARCHAR(20) DEFAULT 'cash',
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // Repack / conversion history (bulk -> tingi pieces, twin pack -> singles)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS repack_logs (
        id SERIAL PRIMARY KEY,
        source_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        source_name TEXT NOT NULL,
        source_qty NUMERIC NOT NULL,
        dest_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        dest_name TEXT NOT NULL,
        dest_qty NUMERIC NOT NULL,
        notes TEXT,
        -- Destination cost AFTER the repack (implied cost), NULL when untouched.
        dest_cost NUMERIC,
        created_by INTEGER REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`ALTER TABLE repack_logs ADD COLUMN IF NOT EXISTS dest_cost NUMERIC`);
    // Restock / stock-in history: every inventory restock is logged here.
    // One bulk Confirm = one batch_id, so multi-product deliveries read as a
    // single transaction-like entry with expandable line items.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS restock_logs (
        id SERIAL PRIMARY KEY,
        product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        product_name TEXT NOT NULL,
        qty_added NUMERIC NOT NULL,
        old_qty NUMERIC NOT NULL,
        new_qty NUMERIC NOT NULL,
        old_cost NUMERIC,
        new_cost NUMERIC,
        created_by INTEGER REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        batch_id TEXT
      );
    `);
    await pool.query(`ALTER TABLE restock_logs ADD COLUMN IF NOT EXISTS batch_id TEXT`);
    // Stock audit / shrinkage tracking (sold-but-unrecorded, theft, damage, etc.)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS stock_adjustments (
        id SERIAL PRIMARY KEY,
        product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        product_name TEXT NOT NULL,
        system_qty NUMERIC NOT NULL,
        counted_qty NUMERIC NOT NULL,
        difference NUMERIC NOT NULL,
        reason VARCHAR(40) NOT NULL DEFAULT 'unrecorded_sale',
        notes TEXT,
        cost_impact NUMERIC DEFAULT 0,
        created_by INTEGER REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // Combo / prepared products (e.g. brewed coffee = Kopiko sachet + Styro cup).
    // A product with rows here is a "combo": it sells as one line on the receipt,
    // but completing the sale deducts each component's stock instead of the
    // combo row's own stock_quantity (which stays unused).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS product_components (
        id SERIAL PRIMARY KEY,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        component_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        quantity NUMERIC NOT NULL DEFAULT 1,
        UNIQUE (product_id, component_id)
      );
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_product_components_product ON product_components (product_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_product_components_component ON product_components (component_id)`);
    // POS sugar choice (Timpla coffee: the customer can say "no sugar").
    // The Timpla backfill runs ONLY the first time the column is created —
    // otherwise a product whose owner switched the option off would flip
    // back on at every server restart.
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'products' AND column_name = 'sugar_option'
        ) THEN
          ALTER TABLE products ADD COLUMN sugar_option BOOLEAN NOT NULL DEFAULT FALSE;
          UPDATE products SET sugar_option = TRUE WHERE name ILIKE 'Timpla %';
        END IF;
      END $$;
    `);
    // Per-line receipt note (e.g. "No sugar" on a Timpla sale line).
    await pool.query(`ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS notes TEXT`);
  } catch (e) {
    console.error('ensureDB error', e.message);
  }
}
ensureDB();

function previousPeriod(start, end) {
  const startDate = new Date(start);
  const endDate = new Date(end);
  const rangeDays = Math.round((endDate - startDate) / 86400000) + 1;
  const prevEnd = new Date(startDate);
  prevEnd.setDate(prevEnd.getDate() - 1);
  const prevStart = new Date(prevEnd);
  prevStart.setDate(prevStart.getDate() - rangeDays + 1);
  return {
    prevStart: prevStart.toISOString().slice(0, 10),
    prevEnd: prevEnd.toISOString().slice(0, 10),
  };
}

// Sanity-check route + live database connectivity report. The DB check makes
// outages obvious at a glance: db="ok" with a fast db_ms, or the exact error.
app.get('/api/health', async (req, res) => {
  const t = Date.now();
  let db = 'ok';
  let dbError = null;
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    db = 'error';
    dbError = err.message;
  }
  res.json({
    status: 'ok',
    message: 'Tindahan Ko server is running',
    db,
    db_ms: Date.now() - t,
    ...(dbError ? { db_error: dbError } : {}),
  });
});

// --- Keep-alive (the "cron job") --------------------------------------------
// Free-tier hosts sleep a service that gets no traffic, and a sleeping API
// means "Failed to fetch" until someone opens the app. Two pieces cover it:
//   1. GET /api/cron/keepalive — an UNAUTHENTICATED, near-zero-cost endpoint
//      for an external scheduler (cron-job.org, UptimeRobot, ...) to ping
//      every 5–10 minutes. Point your cron job at:
//          https://<your-api-host>/api/cron/keepalive
//   2. An in-process interval that pings the database while the process is
//      alive, so a dead connection shows up in the logs as
//      "[keepalive] db error: ..." instead of on the cashier's next sale.
// Cadence: KEEPALIVE_INTERVAL_MS (default 10 min). Off: KEEPALIVE_ENABLED=false.
const KEEPALIVE_ENABLED = !/^(0|false|off|no)$/i.test(process.env.KEEPALIVE_ENABLED || '');
const KEEPALIVE_INTERVAL_MS = Math.max(60_000, Number(process.env.KEEPALIVE_INTERVAL_MS) || 10 * 60 * 1000);

app.get('/api/cron/keepalive', (req, res) => {
  res.json({
    ok: true,
    service: 'tindahan-ko',
    now: new Date().toISOString(),
    uptime_s: Math.round(process.uptime()),
  });
});

function startKeepAlive() {
  if (!KEEPALIVE_ENABLED) {
    console.log('keepalive: disabled (KEEPALIVE_ENABLED=false)');
    return;
  }
  const tick = async () => {
    try {
      const t = Date.now();
      await pool.query('SELECT 1');
      console.log(`[keepalive] db ok (${Date.now() - t}ms)`);
    } catch (err) {
      console.error('[keepalive] db error:', err.message);
    }
  };
  setInterval(tick, KEEPALIVE_INTERVAL_MS);
  console.log(
    `keepalive: db check every ${Math.round(KEEPALIVE_INTERVAL_MS / 60000)}min · ` +
    `external cron -> GET /api/cron/keepalive`
  );
}

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }
  try {
    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    const user = result.rows[0];
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const token = jwt.sign(
      { id: user.id, name: user.name, email: user.email, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({ token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// ---- User management (owner only) ----
const ROLES = ['owner', 'cashier'];

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, created_at: u.created_at });

const validateUserFields = ({ name, email, password, role }, { requirePassword = false } = {}) => {
  if (!name || !name.trim()) return 'Name is required';
  if (!email || !/^\S+@\S+\.\S+$/.test(email.trim())) return 'A valid email is required';
  if (role && !ROLES.includes(role)) return 'Invalid role';
  if (requirePassword && (!password || password.length < 6)) return 'Password must be at least 6 characters';
  if (password && password.length > 0 && password.length < 6) return 'Password must be at least 6 characters';
  return null;
};

app.get('/api/users', requireAuth, requireRole('owner'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, email, role, created_at FROM users ORDER BY role DESC, name ASC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

app.post('/api/users', requireAuth, requireRole('owner'), async (req, res) => {
  const { name, email, password, role } = req.body;
  const invalid = validateUserFields({ name, email, password, role }, { requirePassword: true });
  if (invalid) return res.status(400).json({ error: invalid });
  try {
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email.trim()]);
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'A user with this email already exists' });
    }
    if (password === 'admin123') {
      return res.status(400).json({ error: 'Please choose a secure password' });
    }
    const password_hash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, email, role, created_at`,
      [name.trim(), email.trim().toLowerCase(), password_hash, role || 'cashier']
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

app.put('/api/users/:id', requireAuth, requireRole('owner'), async (req, res) => {
  const { name, email, password, role } = req.body;
  const targetId = Number(req.params.id);
  const invalid = validateUserFields({ name, email, password, role });
  if (invalid) return res.status(400).json({ error: invalid });
  if (role && role !== 'owner' && req.user.id === targetId && req.user.role === 'owner') {
    return res.status(400).json({ error: "You can't change your own role" });
  }
  try {
    const existingEmail = await pool.query('SELECT id FROM users WHERE email = $1 AND id <> $2', [email.trim(), targetId]);
    if (existingEmail.rows.length > 0) {
      return res.status(400).json({ error: 'Another user already has this email' });
    }
    let password_hash = null;
    if (password) password_hash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      `UPDATE users
       SET name = $1, email = $2, role = $3, password_hash = COALESCE($4, password_hash)
       WHERE id = $5
       RETURNING id, name, email, role, created_at`,
      [name.trim(), email.trim().toLowerCase(), role || 'cashier', password_hash, targetId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    // Guard: every owner demotion must leave at least one owner behind.
    if (result.rows[0].role !== 'owner') {
      const owners = await pool.query(`SELECT COUNT(*)::int AS n FROM users WHERE role = 'owner'`);
      if (owners.rows[0].n === 0) {
        return res.status(400).json({ error: 'The store must keep at least one owner account' });
      }
    }
    res.json(publicUser(result.rows[0]));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

app.delete('/api/users/:id', requireAuth, requireRole('owner'), async (req, res) => {
  const targetId = Number(req.params.id);
  try {
    if (targetId === req.user.id) {
      return res.status(400).json({ error: "You can't delete your own account" });
    }
    const owners = await pool.query(`SELECT id FROM users WHERE role = 'owner'`);
    if (owners.rows.length === 1 && owners.rows[0].id === targetId) {
      return res.status(400).json({ error: 'You cannot delete the last owner account' });
    }
    const result = await pool.query(
      `DELETE FROM users WHERE id = $1 RETURNING id, name`,
      [targetId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    res.json({ message: 'User deleted', user: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// Real database-backed route
// ---------------------------------------------------------------------------
// Combo / prepared products (e.g. a brewed coffee sold in a Styro cup).
// A combo is a regular product row plus 1+ rows in product_components. It
// prints as one line on the receipt, but a sale deducts the components'
// stock (the combo row's own stock_quantity is never used).
// ---------------------------------------------------------------------------

// Attaches `components: [...]` to every product row ([] = regular product).
// Net content of one stock unit ("0.6 bottle ≈ 600 ml"). Optional — only used
// to translate a fractional bulk stock level into real volume/weight.
function cleanContentQty(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function cleanContentUnit(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  return String(v).trim().slice(0, 20);
}

// Latest repack that PRODUCES each id (e.g. twin pack → single): tells the POS
// that a product reading "0 in stock" can still be sold by auto-opening its
// repack source — one whole source unit at a time, same as checkout does.
// Styro Cups are excluded: they are never auto-opened, so a Timpla with no
// cups honestly reads as sold out.
async function autoRepackMap(client, ids) {
  const map = new Map();
  if (!ids || ids.length === 0) return map;
  const r = await client.query(
    `SELECT DISTINCT ON (rl.dest_product_id)
            rl.dest_product_id, rl.source_product_id, rl.source_qty, rl.dest_qty,
            dp.name AS dest_name,
            sp.name AS source_name, sp.stock_quantity AS source_stock
     FROM repack_logs rl
     JOIN products sp ON sp.id = rl.source_product_id
     JOIN products dp ON dp.id = rl.dest_product_id
     WHERE rl.dest_product_id = ANY($1)
       AND rl.source_product_id IS NOT NULL
       AND rl.source_product_id <> rl.dest_product_id
       AND rl.source_qty > 0 AND rl.dest_qty > 0
       AND dp.name !~* 'styro'
     ORDER BY rl.dest_product_id, rl.created_at DESC, rl.id DESC`,
    [ids]
  );
  for (const row of r.rows) {
    map.set(Number(row.dest_product_id), {
      source_id: Number(row.source_product_id),
      source_name: row.source_name,
      source_stock: Number(row.source_stock) || 0,
      yield_per_unit: Math.round((Number(row.dest_qty) / Number(row.source_qty)) * 1000) / 1000,
    });
  }
  return map;
}

async function withComponents(rows, client = pool) {
  if (rows.length === 0) return rows;
  const ids = rows.map((r) => r.id);
  const comps = await client.query(
    `SELECT pc.product_id, pc.component_id, pc.quantity,
            p.name, p.stock_quantity, p.cost_price
     FROM product_components pc
     JOIN products p ON p.id = pc.component_id
     WHERE pc.product_id = ANY($1)
     ORDER BY pc.id`,
    [ids]
  );
  const repack = await autoRepackMap(
    client,
    [...new Set([...ids, ...comps.rows.map((c) => c.component_id)])]
  );
  const byProduct = new Map();
  for (const c of comps.rows) {
    if (!byProduct.has(c.product_id)) byProduct.set(c.product_id, []);
    byProduct.get(c.product_id).push({
      product_id: c.component_id,
      name: c.name,
      quantity: Number(c.quantity),
      stock_quantity: Number(c.stock_quantity),
      cost_price: Number(c.cost_price || 0),
      auto_repack: repack.get(Number(c.component_id)) || null,
    });
  }
  return rows.map((r) => ({
    ...r,
    auto_repack: repack.get(Number(r.id)) || null,
    components: byProduct.get(r.id) || [],
  }));
}

// Normalizes + validates the client's component list. Returns:
//   undefined -> field not sent (leave existing components untouched)
//   []        -> product is NOT a combo (removes any existing components)
//   [...]     -> the cleaned [{ product_id, quantity }] list
// Throws user-facing Error messages for any rule a combo breaks.
async function prepareComponents(client, productId, productName, components) {
  if (components === undefined) return undefined;
  if (!Array.isArray(components)) throw new Error('Components must be a list');
  const seen = new Map();
  for (const c of components) {
    const id = Number(c && c.product_id);
    const qty = Number(c && c.quantity);
    if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid combo component');
    if (productId && id === Number(productId)) throw new Error('A product cannot be its own component');
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error(`Each component of ${productName} needs a quantity of at least 1`);
    }
    if (!seen.has(id)) seen.set(id, qty); // dedupe repeated picks
  }
  const cleaned = [...seen.entries()].map(([product_id, quantity]) => ({ product_id, quantity }));
  if (cleaned.length === 0) return [];
  const ids = cleaned.map((c) => c.product_id);
  // Recipes are one level deep only — a combo inside a combo would leave the
  // inner components' stock untouched (we'd only deduct the inner combo row).
  const nested = await client.query(
    `SELECT DISTINCT p.name FROM product_components pc JOIN products p ON p.id = pc.product_id
     WHERE pc.product_id = ANY($1)`,
    [ids]
  );
  if (nested.rows.length > 0) {
    throw new Error(
      `Cannot use ${nested.rows.map((r) => r.name).join(', ')} — a combo cannot contain another combo`
    );
  }
  // This product must not already be an ingredient of a *different* combo,
  // otherwise its stock would stop being deducted for that combo's sales.
  if (productId) {
    const used = await client.query(
      `SELECT p.name FROM product_components pc JOIN products p ON p.id = pc.product_id
       WHERE pc.component_id = $1`,
      [productId]
    );
    if (used.rows.length > 0) {
      throw new Error(`Cannot make ${productName} a combo — it is used inside ${used.rows[0].name}`);
    }
  }
  return cleaned;
}

// Cost of one combo unit = Σ (component cost × qty), pulled live so the combo
// row itself never needs a maintained cost_price for profit reports to work.
// Reads from the products table (the cleaned recipe), not from stored rows —
// the recipe being saved may not be persisted yet.
async function componentsCost(client, cleaned) {
  if (cleaned.length === 0) return 0;
  const r = await client.query(
    `SELECT id, cost_price FROM products WHERE id = ANY($1)`,
    [cleaned.map((c) => c.product_id)]
  );
  const costById = new Map(r.rows.map((row) => [Number(row.id), Number(row.cost_price || 0)]));
  return cleaned.reduce(
    (sum, c) => sum + (costById.get(Number(c.product_id)) || 0) * Number(c.quantity),
    0
  );
}

async function replaceComponents(client, productId, cleaned) {
  await client.query('DELETE FROM product_components WHERE product_id = $1', [productId]);
  for (const c of cleaned) {
    await client.query(
      `INSERT INTO product_components (product_id, component_id, quantity) VALUES ($1, $2, $3)`,
      [productId, c.product_id, c.quantity]
    );
  }
}

app.get('/api/products', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.*, COALESCE(sold.total_sold, 0) AS total_sold
      FROM products p
      LEFT JOIN (
        SELECT si.product_id, SUM(si.quantity) AS total_sold
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
        GROUP BY si.product_id
      ) sold ON sold.product_id = p.id
      ORDER BY p.id
    `);
    res.json(await withComponents(result.rows));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch products' });
  }
});

// Association-rule (market-basket) suggestions: products most likely to be
// bought together with this one, mined from the last 90 days of completed
// sales. Returns support, confidence and lift per candidate so the UI can
// rank them; same math as Apriori's 2-item rules, done in one SQL pass.
app.get('/api/products/:id/associations', requireAuth, async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid product id' });
  }
  try {
    const result = await pool.query(
      `
      WITH base AS (
        SELECT id FROM sales
        WHERE status = 'completed'
          AND created_at >= NOW() - ($2::int * INTERVAL '1 day')
      ),
      occ_a AS (
        SELECT COUNT(DISTINCT si.sale_id) AS n
        FROM sale_items si
        WHERE si.product_id = $1 AND si.sale_id IN (SELECT id FROM base)
      ),
      pairs AS (
        SELECT b.product_id, COUNT(DISTINCT b.sale_id) AS co
        FROM sale_items a
        JOIN sale_items b ON b.sale_id = a.sale_id
          AND b.product_id IS NOT NULL
          AND b.product_id <> a.product_id
        WHERE a.product_id = $1
          AND a.sale_id IN (SELECT id FROM base)
        GROUP BY b.product_id
        HAVING COUNT(DISTINCT b.sale_id) >= 2
      ),
      occ_b AS (
        SELECT b2.product_id, COUNT(DISTINCT b2.sale_id) AS n
        FROM sale_items b2
        WHERE b2.product_id IN (SELECT product_id FROM pairs)
          AND b2.sale_id IN (SELECT id FROM base)
        GROUP BY b2.product_id
      ),
      meta AS (
        SELECT (SELECT n FROM occ_a) AS occ_a, (SELECT COUNT(*) FROM base) AS baskets
      )
      SELECT p.id AS product_id, p.name, p.selling_price, p.stock_quantity,
             pairs.co, occ_b.n AS occ_b, meta.occ_a, meta.baskets
      FROM pairs
      JOIN occ_b ON occ_b.product_id = pairs.product_id
      JOIN products p ON p.id = pairs.product_id
      CROSS JOIN meta
      ORDER BY (pairs.co::numeric / GREATEST(meta.occ_a, 1)) DESC, pairs.co DESC
      LIMIT 5
      `,
      [Number(req.params.id), 90]
    );
    res.json(result.rows.map((r) => {
      const co = Number(r.co);
      const occA = Number(r.occ_a);
      const occB = Number(r.occ_b);
      const baskets = Number(r.baskets);
      const confidence = occA > 0 ? co / occA : 0;
      const support = baskets > 0 ? co / baskets : 0;
      const lift = confidence > 0 && occB > 0 ? confidence / (occB / baskets) : 0;
      return {
        product_id: r.product_id,
        name: r.name,
        selling_price: Number(r.selling_price),
        stock_quantity: Number(r.stock_quantity),
        bought_together: co,
        support: Number(support.toFixed(4)),
        confidence: Number(confidence.toFixed(4)),
        lift: Number(lift.toFixed(2)),
      };
    }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load product associations' });
  }
});

app.post('/api/products', requireAuth, requireRole('owner'), async (req, res) => {
  const { name, sku, category, cost_price, selling_price, stock_quantity, low_stock_threshold, supplier, units_per_pack, unit_label, content_qty, content_unit, components, sugar_option } = req.body;
  const cleanSku = sku && sku.trim() !== '' ? sku.trim() : null;
  const sugarOption = sugar_option === true || sugar_option === 'true';
  if (!name || selling_price === undefined) {
    return res.status(400).json({ error: 'Name and selling price are required' });
  }
  const client = await pool.connect();
  try {
    const cleaned = await prepareComponents(pool, null, name, Array.isArray(components) ? components : []);
    await client.query('BEGIN');
    // Combos get their cost from the recipe so profit math stays correct even
    // if the form sends something else.
    const effectiveCost = cleaned.length > 0 ? await componentsCost(client, cleaned) : (cost_price || 0);
    const result = await client.query(
      `INSERT INTO products (name, sku, category, cost_price, selling_price, stock_quantity, low_stock_threshold, supplier, units_per_pack, unit_label, content_qty, content_unit, sugar_option)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *`,
      [name, cleanSku, category, effectiveCost, selling_price, stock_quantity || 0, low_stock_threshold || 10, supplier, units_per_pack || null, unit_label || null, cleanContentQty(content_qty), cleanContentUnit(content_unit), sugarOption]
    );
    if (cleaned.length > 0) await replaceComponents(client, result.rows[0].id, cleaned);
    await client.query('COMMIT');
    const [product] = await withComponents(result.rows, pool);
    res.status(201).json(product);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    if (err.message && !err.code) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: 'Failed to create product' });
  } finally {
    client.release();
  }
});

// Get a single product by id
app.get('/api/products/:id', requireAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM products WHERE id = $1', [req.params.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }
    const [product] = await withComponents(result.rows, pool);
    res.json(product);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch product' });
  }
});

// Update a product
app.put('/api/products/:id', requireAuth, requireRole('owner'), async (req, res) => {
  const { name, sku, category, cost_price, selling_price, stock_quantity, low_stock_threshold, supplier, units_per_pack, unit_label, content_qty, content_unit, components, sugar_option } = req.body;
  const cleanSku = sku && sku.trim() !== '' ? sku.trim() : null;
  const sugarOption = sugar_option === true || sugar_option === 'true';
  const productId = Number(req.params.id);
  const client = await pool.connect();
  try {
    // undefined components = caller didn't touch the recipe; keep existing rows.
    const cleaned = await prepareComponents(pool, productId, name, components);
    await client.query('BEGIN');
    const effectiveCost = cleaned && cleaned.length > 0
      ? await componentsCost(client, cleaned)
      : cost_price;
    const result = await client.query(
      `UPDATE products
       SET name = $1, sku = $2, category = $3,
           cost_price = COALESCE($4, cost_price, 0), selling_price = $5,
           stock_quantity = COALESCE($6, stock_quantity), low_stock_threshold = $7, supplier = $8, units_per_pack = $9, unit_label = $10,
           content_qty = $11, content_unit = $12, sugar_option = $13
       WHERE id = $14
       RETURNING *`,
      [name, cleanSku, category, effectiveCost, selling_price, stock_quantity, low_stock_threshold, supplier, units_per_pack, unit_label, cleanContentQty(content_qty), cleanContentUnit(content_unit), sugarOption, productId]
    );
    if (result.rows.length === 0) throw new Error('Product not found');
    if (cleaned) await replaceComponents(client, productId, cleaned);
    await client.query('COMMIT');
    const [product] = await withComponents(result.rows, pool);
    res.json(product);
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.message === 'Product not found') return res.status(404).json({ error: err.message });
    if (err.message && !err.code) return res.status(400).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Failed to update product' });
  } finally {
    client.release();
  }
});

// Delete a product
app.delete('/api/products/:id', requireAuth, requireRole('owner'), async (req, res) => {
  try {
    // Block deleting a combo's ingredient — the recipe would silently stop
    // deducting it on every future sale.
    const used = await pool.query(
      `SELECT p.name FROM product_components pc JOIN products p ON p.id = pc.product_id
       WHERE pc.component_id = $1`,
      [req.params.id]
    );
    if (used.rows.length > 0) {
      return res.status(409).json({
        error: `Cannot delete — this product is an ingredient of ${used.rows[0].name}. Remove it from that combo first.`,
      });
    }
    const result = await pool.query('DELETE FROM products WHERE id = $1 RETURNING *', [req.params.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }
    res.json({ message: 'Product deleted', product: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete product' });
  }
});

// Zero every product's stock in one call — for reopening the store on a clean
// slate. The catalog itself (name, cost, price) is untouched; only quantities
// go to 0. Owner-only and requires an explicit `confirm: true` because it
// overwrites real stock levels.
//
//   POST /api/products/zero-stock   { "confirm": true, "record_history": false }
//
// `record_history: true` also writes a stock_adjustments row per product so the
// change shows up in the audit trail (leave it off for a fresh-start reset,
// otherwise it reads as shrinkage in reports).
app.post('/api/products/zero-stock', requireAuth, requireRole('owner'), async (req, res) => {
  if (req.body?.confirm !== true) {
    return res.status(400).json({ error: 'Send { "confirm": true } to zero all stock' });
  }
  const recordHistory = req.body?.record_history === true;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const prod = await client.query('SELECT * FROM products ORDER BY id FOR UPDATE');
    const changed = [];
    for (const p of prod.rows) {
      const systemQty = Number(p.stock_quantity);
      if (systemQty === 0) continue;
      const costImpact = -systemQty * Number(p.cost_price || 0);
      await client.query('UPDATE products SET stock_quantity = 0 WHERE id = $1', [p.id]);
      if (recordHistory) {
        await client.query(
          `INSERT INTO stock_adjustments (product_id, product_name, system_qty, counted_qty, difference, reason, notes, cost_impact, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [p.id, p.name, systemQty, 0, -systemQty, 'other', 'Store reset — stock zeroed', costImpact, req.user.id]
        );
      }
      changed.push({ id: p.id, name: p.name, from: systemQty, to: 0 });
    }
    await client.query('COMMIT');
    res.json({
      message: `${changed.length} product(s) zeroed`,
      zeroed: changed.length,
      already_zero: prod.rows.length - changed.length,
      products: changed,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Failed to zero stock' });
  } finally {
    client.release();
  }
});

app.get('/api/customers', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT c.*, COALESCE(latest.balance_after, 0) AS balance
      FROM customers c
      LEFT JOIN LATERAL (
        SELECT balance_after FROM utang_transactions
        WHERE customer_id = c.id
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      ) latest ON true
      ORDER BY c.name
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch customers' });
  }
});

app.post('/api/customers', requireAuth, async (req, res) => {
  const { name, contact_number, credit_limit } = req.body;
  if (!name) return res.status(400).json({ error: 'Name is required' });
  try {
    const result = await pool.query(
      `INSERT INTO customers (name, contact_number, credit_limit) VALUES ($1, $2, $3) RETURNING *`,
      [name, contact_number, credit_limit || 0]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create customer' });
  }
});

app.put('/api/customers/:id', requireAuth, async (req, res) => {
  const { name, contact_number, credit_limit } = req.body;
  if (!name) return res.status(400).json({ error: 'Name is required' });
  try {
    const result = await pool.query(
      `UPDATE customers SET name = $1, contact_number = $2, credit_limit = $3
       WHERE id = $4 RETURNING *`,
      [name, contact_number, credit_limit || 0, req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Customer not found' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update customer' });
  }
});

app.delete('/api/customers/:id', requireAuth, async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM customers WHERE id = $1 RETURNING *', [req.params.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Customer not found' });
    res.json({ message: 'Customer deleted' });
  } catch (err) {
    // Foreign key violation — this customer has sales/utang history linked to them
    if (err.code === '23503') {
      return res.status(409).json({
        error: 'Cannot delete this customer — they have existing sales or utang history.',
      });
    }
    console.error(err);
    res.status(500).json({ error: 'Failed to delete customer' });
  }
});

// --- Auto-repack at checkout -----------------------------------------------
// When a sale needs more of something than is on hand (a Timpla needs a
// Kopiko Blanka Single and the singles hit 0), open the product's repack
// source — one source unit (one twin pack) at a time — until the shortfall is
// covered. Only products with repack history qualify ("only the one where we
// can repack"), and Styro Cups are excluded, so a Timpla with no cups stays
// sold out instead of opening some random box.
// Runs inside the sale's own transaction: a failed sale rolls every auto
// repack back with it. Returns true when it re-costed the destination, so the
// caller can refresh its cost snapshot before writing the sale line.
async function autoRepackToCover(client, { destId, destName, shortfall, saleId, userId }) {
  if (!(shortfall > 0)) return false;
  if (/styro/i.test(destName || '')) return false; // never auto-open Styro Cups

  // Latest repack that PRODUCED this product (twin pack → single).
  const pair = await client.query(
    `SELECT source_product_id, source_qty, dest_qty
     FROM repack_logs
     WHERE dest_product_id = $1
       AND source_product_id IS NOT NULL
       AND source_product_id <> dest_product_id
       AND source_qty > 0 AND dest_qty > 0
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [destId]
  );
  if (pair.rows.length === 0) return false;
  const { source_product_id: srcId, source_qty: srcQty, dest_qty: dstQty } = pair.rows[0];
  // Pieces made by opening ONE source unit.
  const perStep = Math.round((Number(dstQty) / Number(srcQty)) * 1000) / 1000;
  if (!(perStep > 0)) return false;

  const srcRes = await client.query(
    `SELECT id, name, cost_price, stock_quantity FROM products WHERE id = $1 FOR UPDATE`,
    [srcId]
  );
  if (srcRes.rows.length === 0) return false;
  const source = srcRes.rows[0];

  let remaining = Number(shortfall);
  let opened = 0;
  // One twin pack per step; the cap just keeps a malformed ratio from spinning.
  while (remaining > 0 && Number(source.stock_quantity) >= 1 && opened < 50) {
    const took = await client.query(
      `UPDATE products SET stock_quantity = stock_quantity - 1
       WHERE id = $1 AND stock_quantity >= 1
       RETURNING stock_quantity`,
      [srcId]
    );
    if (took.rows.length === 0) break;
    source.stock_quantity = Number(took.rows[0].stock_quantity);
    opened += 1;
    remaining -= perStep;
  }
  if (opened === 0) return false;

  const made = Math.round(opened * perStep * 1000) / 1000;
  await client.query(
    `UPDATE products SET stock_quantity = stock_quantity + $1 WHERE id = $2`,
    [made, destId]
  );
  // Carry the source's cost onto the new pieces — the same default the manual
  // Repack form uses — so profit math stays right after auto-opening.
  const srcCost = Number(source.cost_price || 0);
  let impliedCost = null;
  if (srcCost > 0) {
    impliedCost = Math.round((srcCost / perStep) * 10000) / 10000;
    await client.query(`UPDATE products SET cost_price = $1 WHERE id = $2`, [impliedCost, destId]);
  }
  await client.query(
    `INSERT INTO repack_logs (source_product_id, source_name, source_qty, dest_product_id, dest_name, dest_qty, notes, dest_cost, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [srcId, source.name, opened, destId, destName, made,
     `Auto-repack — sale #${saleId} · opened ${opened} × ${source.name}`, impliedCost, userId]
  );
  return impliedCost !== null;
}

app.post('/api/sales', requireAuth, async (req, res) => {
  const { customer_id, items, payment_method, amount_tendered, cash_amount, gcash_amount, discount_amount } = req.body;

  if (!items || items.length === 0) {
    return res.status(400).json({ error: 'Sale must include at least one item' });
  }
  if (payment_method === 'utang' && !customer_id) {
    return res.status(400).json({ error: 'Utang sales require a customer' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const subtotal = items.reduce(
      (sum, item) => sum + item.quantity * Number(item.unit_price),
      0
    );
    const discount = Number(discount_amount) || 0;
    const total_amount = Math.max(subtotal - discount, 0);
    const change_amount = payment_method === 'cash' ? (amount_tendered - total_amount) : null;

    // Split = cash + GCash (e.g. total 150 = 50 cash + 100 GCash).
    // If cash + GCash < total, the remainder goes to utang (requires customer).
    let splitCash = 0;
    let splitGcash = 0;
    let utangPortion = 0;
    if (payment_method === 'split') {
      splitCash = Number(cash_amount ?? amount_tendered ?? 0) || 0;
      splitGcash = Number(gcash_amount ?? 0) || 0;
      if (splitCash < 0 || splitGcash < 0) throw new Error('Split amounts cannot be negative.');
      const paid = splitCash + splitGcash;
      if (paid <= 0) throw new Error('Enter a cash and/or GCash amount greater than ₱0.');
      if (paid - total_amount > 0.01) throw new Error('Cash + GCash cannot exceed the total.');
      utangPortion = Math.max(total_amount - paid, 0);
      if (utangPortion > 0.01 && !customer_id) {
        throw new Error('Remaining balance requires a customer (utang).');
      }
    }

    const saleResult = await client.query(
      `INSERT INTO sales (customer_id, subtotal, discount_amount, total_amount, payment_method, amount_tendered, gcash_amount, change_amount, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [
        customer_id || null,
        subtotal,
        discount,
        total_amount,
        payment_method,
        payment_method === 'split' ? splitCash : (amount_tendered || null),
        payment_method === 'split' ? splitGcash : null,
        change_amount,
        req.user.id,
      ]
    );
    const sale = saleResult.rows[0];

    for (const item of items) {
    const effectiveUnitPrice = Number(item.unit_price);
    const itemSubtotal = item.quantity * effectiveUnitPrice;
    // Per-line note (e.g. "No sugar" on a Timpla line).
    const itemNotes = item.notes == null || String(item.notes).trim() === ''
      ? null
      : String(item.notes).trim().slice(0, 120);

    const fetchProduct = () => client.query(
      `SELECT name, cost_price, stock_quantity FROM products WHERE id = $1`,
      [item.product_id]
    );
    // Combo / prepared products (e.g. brewed coffee in a Styro cup) have
    // components: the receipt keeps one line, but stock moves on each
    // component instead of the combo row (whose own stock is never used).
    const fetchComponents = () => client.query(
      `SELECT pc.component_id, pc.quantity, p.name, p.cost_price, p.stock_quantity
       FROM product_components pc
       JOIN products p ON p.id = pc.component_id
       WHERE pc.product_id = $1
       ORDER BY pc.id`,
      [item.product_id]
    );

    // Snapshot current cost so future restocks don't rewrite this sale's profit.
    let prodRows = (await fetchProduct()).rows;
    if (prodRows.length === 0) throw new Error(`Product ${item.product_id} not found`);
    const productName = prodRows[0].name;
    let comps = (await fetchComponents()).rows;

    // Top up anything short by auto-opening its repack source (one twin pack
    // at a time) BEFORE the cost snapshot below, so the sale is costed at the
    // price of the pack that was really opened. A Timpla whose component can't
    // be repacked (e.g. Styro Cup at 0) skips this and fails with the usual
    // "Not enough stock" error further down.
    let repacked = false;
    if (comps.length > 0) {
      for (const c of comps) {
        const need = Number(c.quantity) * Number(item.quantity);
        const have = Number(c.stock_quantity);
        if (need > have) {
          const changed = await autoRepackToCover(client, {
            destId: c.component_id,
            destName: c.name,
            shortfall: need - have,
            saleId: sale.id,
            userId: req.user.id,
          });
          repacked = changed || repacked;
        }
      }
    } else {
      const need = Number(item.quantity);
      const have = Number(prodRows[0].stock_quantity);
      if (need > have) {
        repacked = await autoRepackToCover(client, {
          destId: item.product_id,
          destName: productName,
          shortfall: need - have,
          saleId: sale.id,
          userId: req.user.id,
        });
      }
    }
    if (repacked) {
      // The opened pack may have re-costed the destination — re-read both
      // snapshots so this sale's profit uses the fresh numbers.
      prodRows = (await fetchProduct()).rows;
      comps = (await fetchComponents()).rows;
    }

    const costAtSale = comps.length > 0
      ? comps.reduce((sum, c) => sum + Number(c.quantity) * Number(c.cost_price || 0), 0)
      : Number(prodRows[0].cost_price || 0);

    await client.query(
      `INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, subtotal, cost_price, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [sale.id, item.product_id, item.quantity, effectiveUnitPrice, itemSubtotal, costAtSale, itemNotes]
    );

      if (comps.length > 0) {
        // Deduct the recipe: quantity sold × units per combo, all-or-nothing.
        for (const c of comps) {
          const needed = Number(c.quantity) * Number(item.quantity);
          const stockResult = await client.query(
            `UPDATE products SET stock_quantity = stock_quantity - $1
             WHERE id = $2 AND stock_quantity >= $1
             RETURNING stock_quantity`,
            [needed, c.component_id]
          );
          if (stockResult.rows.length === 0) {
            throw new Error(
              `Not enough stock for ${c.name} — ${needed} needed for "${productName}"`
            );
          }
        }
      } else {
        const stockResult = await client.query(
          `UPDATE products SET stock_quantity = stock_quantity - $1
           WHERE id = $2 AND stock_quantity >= $1
           RETURNING stock_quantity`,
          [item.quantity, item.product_id]
        );
        if (stockResult.rows.length === 0) {
          throw new Error(`Not enough stock for ${productName}`);
        }
      }
    }

    if (payment_method === 'utang' || (payment_method === 'split' && utangPortion > 0.01)) {
      const custResult = await client.query(
        `SELECT name, credit_limit FROM customers WHERE id = $1`,
        [customer_id]
      );
      if (custResult.rows.length === 0) {
        throw new Error('Customer not found');
      }
      const { name: customerName, credit_limit } = custResult.rows[0];
      const creditLimit = Number(credit_limit);
      const chargeAmount = payment_method === 'utang' ? total_amount : utangPortion;
    
      const lastUtang = await client.query(
        `SELECT balance_after FROM utang_transactions WHERE customer_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [customer_id]
      );
      const previousBalance = lastUtang.rows.length ? Number(lastUtang.rows[0].balance_after) : 0;
      const newBalance = previousBalance + chargeAmount;
    
      if (newBalance > creditLimit) {
        const available = Math.max(creditLimit - previousBalance, 0);
        throw new Error(
          `This sale exceeds ${customerName}'s credit limit. Available credit: ₱${available.toFixed(2)}`
        );
      }
    
      await client.query(
        `INSERT INTO utang_transactions (customer_id, sale_id, type, amount, balance_after, note, created_by)
         VALUES ($1, $2, 'charge', $3, $4, $5, $6)`,
        [customer_id, sale.id, chargeAmount, newBalance, payment_method === 'split' ? 'Split sale (partial credit)' : 'Sale purchase', req.user.id]
      );
    }

    await client.query('COMMIT');
    res.status(201).json(sale);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(400).json({ error: err.message || 'Failed to process sale' });
  } finally {
    client.release();
  }
});

app.get('/api/sales/:id', requireAuth, async (req, res) => {
  try {
    const sale = await pool.query(
      `SELECT s.*, c.name AS customer_name FROM sales s
       LEFT JOIN customers c ON c.id = s.customer_id WHERE s.id = $1`,
      [req.params.id]
    );
    if (sale.rows.length === 0) return res.status(404).json({ error: 'Sale not found' });
    const items = await pool.query(
      `SELECT si.*, p.name AS product_name FROM sale_items si
       JOIN products p ON p.id = si.product_id WHERE si.sale_id = $1`,
      [req.params.id]
    );
    return res.json({ source: 'sale', ...sale.rows[0], items: items.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch sale' });
  }
});

app.post('/api/sales/:id/void', requireAuth, requireRole('owner'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const saleRes = await client.query('SELECT * FROM sales WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (saleRes.rows.length === 0) throw new Error('Sale not found');
    const sale = saleRes.rows[0];
    if (sale.status === 'voided') throw new Error('This sale is already voided');

    const items = await client.query('SELECT * FROM sale_items WHERE sale_id = $1', [sale.id]);
    for (const item of items.rows) {
      if (!item.product_id) continue;
      // Combo lines restore their recipe (the sale deducted components, not
      // the combo row) — regular lines restore the product itself.
      const comps = await client.query(
        `SELECT component_id, quantity FROM product_components WHERE product_id = $1`,
        [item.product_id]
      );
      if (comps.rows.length > 0) {
        for (const c of comps.rows) {
          await client.query(
            'UPDATE products SET stock_quantity = stock_quantity + $1 WHERE id = $2',
            [Number(c.quantity) * Number(item.quantity), c.component_id]
          );
        }
      } else {
        await client.query(
          'UPDATE products SET stock_quantity = stock_quantity + $1 WHERE id = $2',
          [item.quantity, item.product_id]
        );
      }
    }

    if ((sale.payment_method === 'utang' || sale.payment_method === 'split') && sale.customer_id) {
      const utangPortion =
        sale.payment_method === 'split'
          ? Number(sale.total_amount) - Number(sale.amount_tendered || 0) - Number(sale.gcash_amount || 0)
          : Number(sale.total_amount);

      if (utangPortion > 0.01) {
        const lastUtang = await client.query(
          `SELECT balance_after FROM utang_transactions WHERE customer_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
          [sale.customer_id]
        );
        const previousBalance = lastUtang.rows.length ? Number(lastUtang.rows[0].balance_after) : 0;
        const newBalance = previousBalance - utangPortion;
      
        await client.query(
          `INSERT INTO utang_transactions (customer_id, sale_id, type, amount, balance_after, note, created_by)
           VALUES ($1, $2, 'payment', $3, $4, 'Sale voided', $5)`,
          [sale.customer_id, sale.id, utangPortion, newBalance, req.user.id]
        );
      }
    }

    await client.query(`UPDATE sales SET status = 'voided' WHERE id = $1`, [sale.id]);
    await client.query('COMMIT');
    res.json({ message: 'Sale voided successfully' });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.get('/api/dashboard', requireAuth, requireRole('owner'), async (req, res) => {
  try {
    const today = manilaToday();
    const { start, end } = manilaDayBounds(today);

    // All queries run in parallel. Running them sequentially made the wall
    // time the SUM of every DB roundtrip, which the dashboard data load
    // extremely slow on hosted/free-tier Postgres.
    const [salesToday, profitToday, lowStock, topSelling, latestUtang] = await Promise.all([
      pool.query(`
        SELECT COALESCE(SUM(total_amount),0) AS total_sales, COUNT(*) AS transaction_count
        FROM sales WHERE created_at >= $1 AND created_at < $2 AND status = 'completed'
      `, [start, end]),

      pool.query(`
        SELECT COALESCE(SUM((si.unit_price - COALESCE(si.cost_price, p.cost_price)) * si.quantity),0) AS gross_profit,
               COALESCE(SUM(si.quantity),0) AS items_sold
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        JOIN products p ON p.id = si.product_id
        WHERE s.created_at >= $1 AND s.created_at < $2 AND s.status = 'completed'
      `, [start, end]),

      // Window count replaces a second COUNT(*) roundtrip: fetch the 5 rows
      // and the grand total of low-stock products in a single query.
      pool.query(`
        SELECT id, name, stock_quantity, units_per_pack, unit_label,
               COUNT(*) OVER() AS total_count
        FROM products pr
        WHERE pr.stock_quantity <= pr.low_stock_threshold
          AND NOT EXISTS (SELECT 1 FROM product_components pc WHERE pc.product_id = pr.id)
        ORDER BY pr.stock_quantity ASC
        LIMIT 5
      `),

      pool.query(`
        SELECT p.id, p.name, SUM(si.quantity) AS qty_sold, SUM(si.subtotal) AS revenue
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        JOIN products p ON p.id = si.product_id
        WHERE s.created_at >= $1 AND s.created_at < $2 AND s.status = 'completed'
        GROUP BY p.id, p.name
        ORDER BY qty_sold DESC
        LIMIT 4
      `, [start, end]),

      pool.query(`
        SELECT DISTINCT ON (ut.customer_id) ut.customer_id, ut.balance_after, ut.created_at, c.name
        FROM utang_transactions ut
        JOIN customers c ON c.id = ut.customer_id
        ORDER BY ut.customer_id, ut.created_at DESC, ut.id DESC
      `),
    ]);

    const outstanding = latestUtang.rows.filter((r) => Number(r.balance_after) > 0);
    const totalOutstanding = outstanding.reduce((sum, r) => sum + Number(r.balance_after), 0);
    const recentOutstanding = outstanding
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 5);

    res.json({
      today_sales: Number(salesToday.rows[0].total_sales),
      transaction_count: Number(salesToday.rows[0].transaction_count),
      gross_profit: Number(profitToday.rows[0].gross_profit),
      items_sold: Number(profitToday.rows[0].items_sold),
      low_stock_count: Number(lowStock.rows[0]?.total_count ?? 0),
      low_stock_items: lowStock.rows,
      top_selling: topSelling.rows,
      total_outstanding_utang: totalOutstanding,
      recent_utang: recentOutstanding,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load dashboard data' });
  }
});

app.get('/api/dashboard/trend', requireAuth, requireRole('owner'), async (req, res) => {
  const { range = 'today' } = req.query;
  try {
    if (range === 'today') {
      const today = manilaToday();
      const { start, end } = manilaDayBounds(today);
      const result = await pool.query(`
        SELECT EXTRACT(HOUR FROM created_at AT TIME ZONE 'Asia/Manila')::int AS bucket, SUM(total_amount) AS total
        FROM sales
        WHERE created_at >= $1 AND created_at < $2 AND status = 'completed'
        GROUP BY bucket
        ORDER BY bucket
      `, [start, end]);
      const map = Object.fromEntries(result.rows.map((r) => [r.bucket, Number(r.total)]));
      const trend = Array.from({ length: 24 }, (_, hour) => ({ label: hour, total: map[hour] || 0 }));
      return res.json({ granularity: 'hour', trend });
    }

    if (range === 'week' || range === 'month') {
      const days = range === 'week' ? 6 : 29;
      const today = manilaToday();
      const rangeStartDate = addDaysToManilaDate(today, -days);
      const { start } = manilaDayBounds(rangeStartDate);
      const { end } = manilaDayBounds(today);

      const result = await pool.query(`
        SELECT (created_at AT TIME ZONE 'Asia/Manila')::date AS bucket, SUM(total_amount) AS total
        FROM sales
        WHERE created_at >= $1 AND created_at < $2 AND status = 'completed'
        GROUP BY bucket
        ORDER BY bucket
      `, [start, end]);
      const map = Object.fromEntries(result.rows.map((r) => [dbDateToManila(r.bucket), Number(r.total)]));

      const trend = [];
      for (let i = days; i >= 0; i--) {
        const key = addDaysToManilaDate(today, -i);
        trend.push({ label: key, total: map[key] || 0 });
      }
      return res.json({ granularity: 'day', trend });
    }

    res.status(400).json({ error: 'Invalid range' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load trend data' });
  }
});

// List all customers with their current balance (ledger pattern again)
app.get('/api/utang', requireAuth, async (req, res) => {
  try {
    const [result, cash] = await Promise.all([
      pool.query(`
        SELECT DISTINCT ON (c.id) c.id AS customer_id, c.name, c.credit_limit,
               COALESCE(ut.balance_after, 0) AS balance, ut.created_at AS last_active
        FROM customers c
        LEFT JOIN utang_transactions ut ON ut.customer_id = c.id
        ORDER BY c.id, ut.created_at DESC, ut.id DESC
      `),
      // Split each balance into store credit vs cash loan so the UI can show
      // exactly what a customer's "owed" amount consists of.
      pool.query(`
        SELECT customer_id,
               COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan'), 0) AS loaned,
               COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan_payment'), 0) AS repaid
        FROM utang_transactions
        GROUP BY customer_id
      `),
    ]);
    const cashByCustomer = new Map(
      cash.rows.map((r) => [r.customer_id, Math.max(Number(r.loaned) - Number(r.repaid), 0)])
    );
    res.json(result.rows.map((c) => {
      const cashLoanBalance = cashByCustomer.get(c.customer_id) || 0;
      return {
        ...c,
        cash_loan_balance: cashLoanBalance,
        store_balance: Math.max(Number(c.balance) - cashLoanBalance, 0),
      };
    }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch utang ledger' });
  }
});

app.get('/api/utang/summary', requireAuth, async (req, res) => {
  try {
    const [outstanding, paymentsToday, cashStats] = await Promise.all([
      pool.query(`
        SELECT COALESCE(SUM(balance_after), 0) AS total, COUNT(*) AS customer_count
        FROM (
          SELECT DISTINCT ON (customer_id) customer_id, balance_after
          FROM utang_transactions
          ORDER BY customer_id, created_at DESC, id DESC
        ) latest
        WHERE balance_after > 0
      `),
      pool.query(`
        SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
        FROM utang_transactions
        WHERE type = 'payment' AND created_at::date = CURRENT_DATE
      `),
      // Cash loans are monitoring-only (drawer-excluded): report them separately
      pool.query(`
        SELECT COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan'), 0) AS loaned,
               COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan_payment'), 0) AS repaid,
               COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan' AND created_at::date = CURRENT_DATE), 0) AS loaned_today,
               COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan_payment' AND created_at::date = CURRENT_DATE), 0) AS repaid_today
        FROM utang_transactions
      `),
    ]);
    res.json({
      total_outstanding: Number(outstanding.rows[0].total),
      customers_with_balance: Number(outstanding.rows[0].customer_count),
      payments_today: Number(paymentsToday.rows[0].total),
      payments_today_count: Number(paymentsToday.rows[0].count),
      cash_loans_outstanding: Number(cashStats.rows[0].loaned) - Number(cashStats.rows[0].repaid),
      cash_loaned_today: Number(cashStats.rows[0].loaned_today),
      cash_loan_repaid_today: Number(cashStats.rows[0].repaid_today),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load utang summary' });
  }
});

// One customer's itemized debt statement: every charge with its products
// (camel, coke, noodles...) plus payments, so the total can be accounted for.
app.get('/api/utang/:customerId/statement', requireAuth, async (req, res) => {
  if (!/^\d+$/.test(req.params.customerId)) {
    return res.status(400).json({ error: 'Invalid customer id' });
  }
  try {
    // Customer row and full ledger are independent — fetch together.
    const [cust, txns] = await Promise.all([
      pool.query(
        `SELECT c.*, COALESCE(latest.balance_after, 0) AS balance
         FROM customers c
         LEFT JOIN LATERAL (
           SELECT balance_after FROM utang_transactions
           WHERE customer_id = c.id ORDER BY created_at DESC, id DESC LIMIT 1
         ) latest ON true
         WHERE c.id = $1`,
        [req.params.customerId]
      ),
      pool.query(
        `SELECT ut.*, u.name AS created_by_name
         FROM utang_transactions ut
         LEFT JOIN users u ON u.id = ut.created_by
         WHERE ut.customer_id = $1 ORDER BY ut.created_at ASC, ut.id ASC`,
        [req.params.customerId]
      ),
    ]);
    if (cust.rows.length === 0) return res.status(404).json({ error: 'Customer not found' });
    const charges = txns.rows.filter((t) => t.type === 'charge');
    const payments = txns.rows.filter((t) => t.type === 'payment');
    const cashLoans = txns.rows.filter((t) => t.type === 'cash_loan');
    const cashLoanPayments = txns.rows.filter((t) => t.type === 'cash_loan_payment');
    const saleIds = [...new Set(charges.map((c) => c.sale_id).filter(Boolean))];
    const itemsBySale = {};
    if (saleIds.length > 0) {
      const items = await pool.query(
        `SELECT si.sale_id, si.quantity, si.unit_price, si.subtotal, si.notes,
                COALESCE(p.name, 'Deleted product') AS product_name
         FROM sale_items si
         LEFT JOIN products p ON p.id = si.product_id
         WHERE si.sale_id = ANY($1)
         ORDER BY si.sale_id ASC, si.id ASC`,
        [saleIds]
      );
      for (const it of items.rows) {
        (itemsBySale[it.sale_id] = itemsBySale[it.sale_id] || []).push({
          product_name: it.product_name,
          quantity: Number(it.quantity),
          unit_price: Number(it.unit_price),
          subtotal: Number(it.subtotal),
          notes: it.notes || null,
        });
      }
    }
    res.json({
      customer: cust.rows[0],
      charges: charges.map((c) => ({
        id: c.id,
        sale_id: c.sale_id,
        created_at: c.created_at,
        amount: Number(c.amount),
        note: c.note,
        items: c.sale_id ? (itemsBySale[c.sale_id] || []) : [],
      })),
      payments: payments.map((p) => ({
        id: p.id,
        created_at: p.created_at,
        amount: Number(p.amount),
        payment_method: p.payment_method,
        note: p.note,
      })),
      cash_loans: cashLoans.map((c) => ({
        id: c.id,
        created_at: c.created_at,
        amount: Number(c.amount),
        note: c.note,
      })),
      cash_loan_payments: cashLoanPayments.map((p) => ({
        id: p.id,
        created_at: p.created_at,
        amount: Number(p.amount),
        payment_method: p.payment_method,
        note: p.note,
      })),
      total_charged: charges.reduce((s, c) => s + Number(c.amount), 0),
      total_paid: payments.reduce((s, p) => s + Number(p.amount), 0),
      total_cash_loaned: cashLoans.reduce((s, c) => s + Number(c.amount), 0),
      total_cash_repaid: cashLoanPayments.reduce((s, p) => s + Number(p.amount), 0),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to build debt statement' });
  }
});

// One customer's full transaction history
app.get('/api/utang/:customerId', requireAuth, async (req, res) => {
  if (!/^\d+$/.test(req.params.customerId)) {
    return res.status(400).json({ error: 'Invalid customer id' });
  }
  try {
    const history = await pool.query(
      `SELECT ut.*, u.name AS created_by_name
       FROM utang_transactions ut
       LEFT JOIN users u ON u.id = ut.created_by
       WHERE ut.customer_id = $1 ORDER BY ut.created_at DESC, ut.id DESC`,
      [req.params.customerId]
    );
    res.json(history.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch customer history' });
  }
});

// Record a payment against a customer's STORE balance (product credit).
// Store payments ARE counted in the Cash Drawer. Cash-loan repayments must
// use /utang/cash-loan/payment instead (monitoring only, drawer-excluded).
app.post('/api/utang/payment', requireAuth, async (req, res) => {
  const { customer_id, amount, payment_method, note } = req.body;
  if (!customer_id || !amount || amount <= 0) {
    return res.status(400).json({ error: 'Valid customer_id and amount are required' });
  }
  try {
    const lastEntry = await pool.query(
      `SELECT balance_after FROM utang_transactions WHERE customer_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [customer_id]
    );
    const currentBalance = lastEntry.rows.length ? Number(lastEntry.rows[0].balance_after) : 0;

    if (Number(amount) > currentBalance) {
      return res.status(400).json({
        error: `Payment exceeds current balance. Customer owes ₱${currentBalance.toFixed(2)}.`,
      });
    }

    // Keep buckets clean: a store payment may not exceed the store-credit
    // portion (total minus cash-loan outstanding). Anything for a cash loan
    // should go through the cash-loan repayment endpoint instead.
    const cashStat = await pool.query(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan'), 0) AS loaned,
              COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan_payment'), 0) AS repaid
       FROM utang_transactions WHERE customer_id = $1`,
      [customer_id]
    );
    const cashOutstanding = Number(cashStat.rows[0].loaned) - Number(cashStat.rows[0].repaid);
    const storeBalance = currentBalance - cashOutstanding;
    if (Number(amount) > storeBalance + 0.005) {
      return res.status(400).json({
        error: `That exceeds the store-credit balance of ₱${Math.max(storeBalance, 0).toFixed(2)}. Use Cash Repayment for the cash-loan part.`,
      });
    }

    const newBalance = currentBalance - Number(amount);

    const method = payment_method === 'gcash' ? 'gcash' : 'cash';
    const result = await pool.query(
      `INSERT INTO utang_transactions (customer_id, type, amount, balance_after, payment_method, note, created_by)
       VALUES ($1, 'payment', $2, $3, $4, $5, $6) RETURNING *`,
      [customer_id, amount, newBalance, method, note || null, req.user.id]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to record payment' });
  }
});

// Lend cash to a customer (monitoring only — NOT counted in Cash Drawer).
// Increases the customer's utang balance using type='cash_loan', which all
// drawer queries ignore (they only sum type='charge' / type='payment').
app.post('/api/utang/cash-loan', requireAuth, async (req, res) => {
  const { customer_id, amount, note } = req.body;
  if (!customer_id || !amount || Number(amount) <= 0) {
    return res.status(400).json({ error: 'Valid customer_id and amount are required' });
  }
  try {
    const cust = await pool.query(`SELECT id, name, credit_limit FROM customers WHERE id = $1`, [customer_id]);
    if (cust.rows.length === 0) return res.status(404).json({ error: 'Customer not found' });
    const lastEntry = await pool.query(
      `SELECT balance_after FROM utang_transactions WHERE customer_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [customer_id]
    );
    const currentBalance = lastEntry.rows.length ? Number(lastEntry.rows[0].balance_after) : 0;
    const newBalance = currentBalance + Number(amount);
    const creditLimit = Number(cust.rows[0].credit_limit);
    if (newBalance > creditLimit) {
      const available = Math.max(creditLimit - currentBalance, 0);
      return res.status(400).json({
        error: `This loan exceeds ${cust.rows[0].name}'s credit limit. Available credit: ₱${available.toFixed(2)}`,
      });
    }
    const result = await pool.query(
      `INSERT INTO utang_transactions (customer_id, type, amount, balance_after, payment_method, note, created_by)
       VALUES ($1, 'cash_loan', $2, $3, 'cash', $4, $5) RETURNING *`,
      [customer_id, Number(amount), newBalance, note || 'Cash loan', req.user.id]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Failed to record cash loan' });
  }
});

// Repay a cash loan (monitoring only — NOT counted in Cash Drawer).
// Uses type='cash_loan_payment', which drawer queries ignore. payment_method
// is stored for info only (cash/gcash).
app.post('/api/utang/cash-loan/payment', requireAuth, async (req, res) => {
  const { customer_id, amount, payment_method, note } = req.body;
  if (!customer_id || !amount || Number(amount) <= 0) {
    return res.status(400).json({ error: 'Valid customer_id and amount are required' });
  }
  try {
    const lastEntry = await pool.query(
      `SELECT balance_after FROM utang_transactions WHERE customer_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [customer_id]
    );
    const currentBalance = lastEntry.rows.length ? Number(lastEntry.rows[0].balance_after) : 0;
    const cashStat = await pool.query(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan'), 0) AS loaned,
              COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan_payment'), 0) AS repaid
       FROM utang_transactions WHERE customer_id = $1`,
      [customer_id]
    );
    const cashOutstanding = Number(cashStat.rows[0].loaned) - Number(cashStat.rows[0].repaid);
    if (cashOutstanding <= 0) {
      return res.status(400).json({ error: 'This customer has no outstanding cash loan.' });
    }
    if (Number(amount) > cashOutstanding + 0.005) {
      return res.status(400).json({
        error: `Repayment exceeds cash-loan balance of ₱${cashOutstanding.toFixed(2)}.`,
      });
    }
    if (Number(amount) > currentBalance + 0.005) {
      return res.status(400).json({
        error: `Repayment exceeds total balance of ₱${currentBalance.toFixed(2)}.`,
      });
    }
    const newBalance = currentBalance - Number(amount);
    const method = payment_method === 'gcash' ? 'gcash' : 'cash';
    const result = await pool.query(
      `INSERT INTO utang_transactions (customer_id, type, amount, balance_after, payment_method, note, created_by)
       VALUES ($1, 'cash_loan_payment', $2, $3, $4, $5, $6) RETURNING *`,
      [customer_id, Number(amount), newBalance, method, note || null, req.user.id]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('cash-loan/payment failed:', err);
    res.status(500).json({ error: err.message || 'Failed to record cash-loan repayment' });
  }
});

app.get('/api/transactions', requireAuth, requireRole('owner'), async (req, res) => {
  const { start = '2000-01-01', end = '2100-12-31', type = 'All', status = 'All', page = 1, limit = 10 } = req.query;
  const offset = (Number(page) - 1) * Number(limit);
  const { start: rangeStart, end: rangeEnd } = manilaRangeBounds(start, end);
  const params = [rangeStart, rangeEnd, type, status];

  const cte = `
    WITH combined AS (
      SELECT 'sale' AS source, s.id, s.created_at,
             COALESCE(c.name, '- Walk-in -') AS customer_name,
             s.total_amount AS amount,
             CASE WHEN s.payment_method = 'utang' THEN 'Sale (Utang)'
                  WHEN s.payment_method = 'gcash' THEN 'Sale (GCash)'
                  WHEN s.payment_method = 'split' THEN 'Sale (Split)'
                  ELSE 'Sale (Cash)' END AS type_label,
             s.status,
             su.name AS created_by_name
      FROM sales s
      LEFT JOIN customers c ON c.id = s.customer_id
      LEFT JOIN users su ON su.id = s.created_by

      UNION ALL

      SELECT 'utang_payment' AS source, ut.id, ut.created_at,
             c.name AS customer_name, ut.amount AS amount,
             'Utang Payment' AS type_label, 'completed' AS status,
             uu.name AS created_by_name
      FROM utang_transactions ut
      JOIN customers c ON c.id = ut.customer_id
      LEFT JOIN users uu ON uu.id = ut.created_by
      WHERE ut.type = 'payment'

      UNION ALL

      SELECT 'cash_loan' AS source, ut.id, ut.created_at,
             c.name AS customer_name, ut.amount AS amount,
             'Cash Loan' AS type_label, 'completed' AS status,
             uu.name AS created_by_name
      FROM utang_transactions ut
      JOIN customers c ON c.id = ut.customer_id
      LEFT JOIN users uu ON uu.id = ut.created_by
      WHERE ut.type = 'cash_loan'

      UNION ALL

      SELECT 'cash_loan_payment' AS source, ut.id, ut.created_at,
             c.name AS customer_name, ut.amount AS amount,
             'Cash Loan Repayment' AS type_label, 'completed' AS status,
             uu.name AS created_by_name
      FROM utang_transactions ut
      JOIN customers c ON c.id = ut.customer_id
      LEFT JOIN users uu ON uu.id = ut.created_by
      WHERE ut.type = 'cash_loan_payment'
    )
  `;

  try {
    const rows = await pool.query(
      `${cte}
       SELECT * FROM combined
       WHERE created_at >= $1 AND created_at < $2
         AND ($3 = 'All' OR type_label = $3)
         AND ($4 = 'All' OR status = $4)
       ORDER BY created_at DESC
       LIMIT $5 OFFSET $6`,
      [...params, Number(limit), offset]
    );
    const countResult = await pool.query(
      `${cte}
       SELECT COUNT(*) FROM combined
       WHERE created_at >= $1 AND created_at < $2
         AND ($3 = 'All' OR type_label = $3)
         AND ($4 = 'All' OR status = $4)`,
      params
    );

    res.json({
      transactions: rows.rows,
      total: Number(countResult.rows[0].count),
      page: Number(page),
      limit: Number(limit),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

app.get('/api/transactions/:source/:id', requireAuth, requireRole('owner'), async (req, res) => {
  const { source, id } = req.params;
  try {
    if (source === 'sale') {
      const [sale, items] = await Promise.all([
        pool.query(
          `SELECT s.*, c.name AS customer_name, u.name AS created_by_name
           FROM sales s
           LEFT JOIN customers c ON c.id = s.customer_id
           LEFT JOIN users u ON u.id = s.created_by
           WHERE s.id = $1`,
          [id]
        ),
        pool.query(
          `SELECT si.*, p.name AS product_name FROM sale_items si
           JOIN products p ON p.id = si.product_id WHERE si.sale_id = $1`,
          [id]
        ),
      ]);
      if (sale.rows.length === 0) return res.status(404).json({ error: 'Not found' });
      return res.json({ source: 'sale', ...sale.rows[0], items: items.rows });
    }

    if (source === 'utang_payment' || source === 'cash_loan' || source === 'cash_loan_payment') {
      const payment = await pool.query(
        `SELECT ut.*, c.name AS customer_name, u.name AS created_by_name
         FROM utang_transactions ut
         JOIN customers c ON c.id = ut.customer_id
         LEFT JOIN users u ON u.id = ut.created_by
         WHERE ut.id = $1`,
        [id]
      );
      if (payment.rows.length === 0) return res.status(404).json({ error: 'Not found' });
      return res.json({ source, ...payment.rows[0] });
    }

    res.status(400).json({ error: 'Invalid source' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch transaction detail' });
  }
});

// Expenses CRUD (simple, no update/delete needed for now)
app.get('/api/expenses', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT e.*, u.name AS created_by_name
       FROM expenses e LEFT JOIN users u ON u.id = e.created_by
       ORDER BY e.created_at DESC LIMIT 20`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch expenses' });
  }
});

// Delete a single expense (owner only) — e.g. a mistaken entry.
app.delete('/api/expenses/:id', requireAuth, requireRole('owner'), async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM expenses WHERE id = $1 RETURNING *', [req.params.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Expense not found' });
    res.json({ message: 'Expense deleted', expense: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete expense' });
  }
});

// Convert an expense into a profit withdrawal (owner only) — for profit that
// was mistakenly recorded as an expense (which wrongly shrank Net Profit).
// The withdrawal keeps the original date/amount/wallet so the Cash Drawer
// history stays exactly the same; only the profit report is fixed.
app.post('/api/expenses/:id/convert-to-withdrawal', requireAuth, requireRole('owner'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const exp = await client.query('SELECT * FROM expenses WHERE id = $1', [req.params.id]);
    if (exp.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Expense not found' });
    }
    const e = exp.rows[0];
    const wallet = e.payment_method === 'gcash' ? 'gcash' : 'cash';
    const note = [e.category, e.description].filter(Boolean).join(' — ');
    const wd = await client.query(
      `INSERT INTO profit_withdrawals (amount, source_wallet, note, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [e.amount, wallet, note || 'Converted from expense', req.user.id, e.created_at]
    );
    await client.query('DELETE FROM expenses WHERE id = $1', [req.params.id]);
    await client.query('COMMIT');
    res.status(201).json(wd.rows[0]);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(err);
    res.status(500).json({ error: 'Failed to convert expense' });
  } finally {
    client.release();
  }
});

app.post('/api/expenses', requireAuth, async (req, res) => {
  const { category, amount, description, payment_method } = req.body;
  const method = payment_method === 'gcash' ? 'gcash' : 'cash';
  // Normalize typo/case variants so expense reports group cleanly
  // ("transport" → "Transportation", "Store supply" → "Store Supplies", ...).
  const normalizedCategory = (() => {
    const cleaned = String(category || '').trim().toLowerCase();
    const aliases = {
      transport: 'Transportation',
      transportation: 'Transportation',
      transportations: 'Transportation',
      'store supply': 'Store Supplies',
      'store supplies': 'Store Supplies',
      'storesupplies': 'Store Supplies',
      restock: 'Restock',
      utility: 'Utilities',
      utilities: 'Utilities',
      rent: 'Rent',
      other: 'Other',
    };
    return aliases[cleaned] || String(category).trim();
  })();
  if (!normalizedCategory || !amount) {
    return res.status(400).json({ error: 'Category and amount are required' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO expenses (category, amount, description, payment_method, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [normalizedCategory, amount, description, method, req.user.id]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add expense' });
  }
});

// Reports: everything scoped to a date range via query params ?start=YYYY-MM-DD&end=YYYY-MM-DD
app.get('/api/reports', requireAuth, requireRole('owner'), async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) {
    return res.status(400).json({ error: 'start and end query params are required' });
  }
  try {
    const [totals, profit, expenseTotal, trend, categories] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(total_amount),0) AS total_sales
         FROM sales WHERE created_at::date BETWEEN $1 AND $2 AND status = 'completed'`,
        [start, end]
      ),
      pool.query(
        `SELECT COALESCE(SUM((si.unit_price - COALESCE(si.cost_price, p.cost_price)) * si.quantity),0) AS gross_profit
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
         JOIN products p ON p.id = si.product_id
         WHERE s.created_at::date BETWEEN $1 AND $2`,
        [start, end]
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total_expenses
         FROM expenses WHERE created_at::date BETWEEN $1 AND $2`,
        [start, end]
      ),
      pool.query(
        `SELECT created_at::date AS day, SUM(total_amount) AS total
         FROM sales WHERE created_at::date BETWEEN $1 AND $2 AND status = 'completed'
         GROUP BY day ORDER BY day`,
        [start, end]
      ),
      pool.query(
        `SELECT COALESCE(p.category, 'Uncategorized') AS category, SUM(si.subtotal) AS revenue
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
         JOIN products p ON p.id = si.product_id
         WHERE s.created_at::date BETWEEN $1 AND $2
         GROUP BY p.category
         ORDER BY revenue DESC`,
        [start, end]
      ),
    ]);

    res.json({
      total_sales: Number(totals.rows[0].total_sales),
      gross_profit: Number(profit.rows[0].gross_profit),
      total_expenses: Number(expenseTotal.rows[0].total_expenses),
      trend: trend.rows,
      categories: categories.rows,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load report' });
  }
});

app.get('/api/reports/sales', requireAuth, requireRole('owner'), async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) return res.status(400).json({ error: 'start and end are required' });
  const { prevStart, prevEnd } = previousPeriod(start, end);
  const { start: rangeStart, end: rangeEnd } = manilaRangeBounds(start, end);
  const { start: prevRangeStart, end: prevRangeEnd } = manilaRangeBounds(prevStart, prevEnd);

  try {
    const [current, previous, trend, categories] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(total_amount),0) AS total, COUNT(*) AS count
         FROM sales WHERE created_at >= $1 AND created_at < $2 AND status = 'completed'`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT COALESCE(SUM(total_amount),0) AS total
         FROM sales WHERE created_at >= $1 AND created_at < $2 AND status = 'completed'`,
        [prevRangeStart, prevRangeEnd]
      ),
      pool.query(
        `SELECT (created_at AT TIME ZONE 'Asia/Manila')::date AS day, SUM(total_amount) AS total
         FROM sales WHERE created_at >= $1 AND created_at < $2 AND status = 'completed'
         GROUP BY day ORDER BY day`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT COALESCE(p.category, 'Uncategorized') AS category, SUM(si.subtotal) AS revenue
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
         JOIN products p ON p.id = si.product_id
         WHERE s.created_at >= $1 AND s.created_at < $2
         GROUP BY p.category ORDER BY revenue DESC`,
        [rangeStart, rangeEnd]
      ),
    ]);

    res.json({
      total_sales: Number(current.rows[0].total),
      transaction_count: Number(current.rows[0].count),
      prev_total_sales: Number(previous.rows[0].total),
      trend: trend.rows.map((r) => ({
        ...r,
        day: r.day instanceof Date
          ? r.day.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' })
          : String(r.day).slice(0, 10),
      })),
      categories: categories.rows,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load sales report' });
  }
});

app.get('/api/reports/profit', requireAuth, requireRole('owner'), async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) return res.status(400).json({ error: 'start and end are required' });
  const { prevStart, prevEnd } = previousPeriod(start, end);
  const { start: rangeStart, end: rangeEnd } = manilaRangeBounds(start, end);
  const { start: prevRangeStart, end: prevRangeEnd } = manilaRangeBounds(prevStart, prevEnd);

  try {
    const singleGross = async (s, e) => {
      const r = await pool.query(
        `SELECT COALESCE(SUM((si.unit_price - COALESCE(si.cost_price, p.cost_price)) * si.quantity),0) AS gross_profit
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
         JOIN products p ON p.id = si.product_id
         WHERE s.created_at >= $1 AND s.created_at < $2`,
        [s, e]
      );
      return Number(r.rows[0].gross_profit);
    };

    // All independent totals run in one wave instead of six roundtrips in a row.
    const [currentGross, prevGross, expensesResult, takenResult, salesResult, trend] = await Promise.all([
      singleGross(rangeStart, rangeEnd),
      singleGross(prevRangeStart, prevRangeEnd),
      pool.query(
        `SELECT
           COALESCE(SUM(amount) FILTER (WHERE category ILIKE 'restock'), 0) AS inventory,
           COALESCE(SUM(amount) FILTER (WHERE NOT (category ILIKE 'restock')), 0) AS operating
         FROM expenses WHERE created_at >= $1 AND created_at < $2`,
        [rangeStart, rangeEnd]
      ),
      // Owner's take-home for the period — shown separately, NEVER subtracted
      // from net profit (recording profit-taking as an expense was making net
      // profit go negative).
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals WHERE created_at >= $1 AND created_at < $2`,
        [rangeStart, rangeEnd]
      ).catch(() => ({ rows: [{ total: 0 }] })),
      pool.query(
        `SELECT COALESCE(SUM(total_amount),0) AS total FROM sales
         WHERE created_at >= $1 AND created_at < $2 AND status = 'completed'`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT (s.created_at AT TIME ZONE 'Asia/Manila')::date AS day,
                SUM((si.unit_price - COALESCE(si.cost_price, p.cost_price)) * si.quantity) AS profit
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
         JOIN products p ON p.id = si.product_id
         WHERE s.created_at >= $1 AND s.created_at < $2
         GROUP BY day ORDER BY day`,
        [rangeStart, rangeEnd]
      ),
    ]);

    // Split expenses: restock = buying inventory, whose cost is already
    // deducted per unit sold inside gross profit. Only real operating
    // expenses (supplies, utilities...) belong in Net Profit.
    const inventoryPurchases = Number(expensesResult.rows[0].inventory);
    const totalExpenses = Number(expensesResult.rows[0].operating);
    const netProfit = currentGross - totalExpenses;
    const profitTaken = Number(takenResult.rows[0].total);
    const totalSales = Number(salesResult.rows[0].total);

    res.json({
      gross_profit: currentGross,
      prev_gross_profit: prevGross,
      total_expenses: totalExpenses,
      inventory_purchases: inventoryPurchases,
      total_sales: totalSales,
      net_profit: netProfit,
      profit_taken: profitTaken,
      net_after_withdrawals: netProfit - profitTaken,
      margin_pct: totalSales > 0 ? (netProfit / totalSales) * 100 : 0,
      trend: trend.rows.map((r) => ({
        ...r,
        day: r.day instanceof Date
          ? r.day.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' })
          : String(r.day).slice(0, 10),
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load profit report' });
  }
});

// End of Day: everything the owner checks before closing the store, for ONE
// date — sales recorded vs cash actually counted (shortage/excess), inventory
// differences, capital set aside for restocking, and the profit really earned.
app.get('/api/reports/end-of-day', requireAuth, requireRole('owner'), endOfDayHandler);
// The Reports tab key is `eod`, so the loader requests /reports/eod — keep
// both paths working.
app.get('/api/reports/eod', requireAuth, requireRole('owner'), endOfDayHandler);

async function endOfDayHandler(req, res) {
  const dateStr = req.query.date || req.query.start;
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return res.status(400).json({ error: 'date (YYYY-MM-DD) is required' });
  }
  const { start, end } = manilaDayBounds(dateStr);

  try {
    const [salesRes, itemsRes, utangPayRes, expRes, wdRes, shiftRes, adjRes, adjTotRes] = await Promise.all([
      // Sales by money type. Split sales count toward both wallets
      // (amount_tendered = cash part, gcash_amount = GCash part).
      pool.query(
        `SELECT COUNT(*) AS orders,
                COALESCE(SUM(total_amount), 0) AS total,
                COALESCE(SUM(CASE WHEN payment_method = 'cash' THEN total_amount
                                  WHEN payment_method = 'split' THEN COALESCE(amount_tendered, 0)
                                  ELSE 0 END), 0) AS cash,
                COALESCE(SUM(CASE WHEN payment_method = 'gcash' THEN total_amount
                                  WHEN payment_method = 'split' THEN COALESCE(gcash_amount, 0)
                                  ELSE 0 END), 0) AS gcash,
                COALESCE(SUM(CASE WHEN payment_method = 'utang' THEN total_amount ELSE 0 END), 0) AS credit
         FROM sales WHERE status = 'completed' AND created_at >= $1 AND created_at < $2`,
        [start, end]
      ),
      // Capital tied up in what was sold (cost of goods sold) and the profit
      // those sales generated — this is the amount to set aside for restock.
      pool.query(
        `SELECT COUNT(*) AS lines,
                COALESCE(SUM(si.quantity), 0) AS units,
                COALESCE(SUM(COALESCE(si.cost_price, p.cost_price) * si.quantity), 0) AS capital,
                COALESCE(SUM((si.unit_price - COALESCE(si.cost_price, p.cost_price)) * si.quantity), 0) AS gross_profit
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
         LEFT JOIN products p ON p.id = si.product_id
         WHERE s.created_at >= $1 AND s.created_at < $2`,
        [start, end]
      ),
      pool.query(
        `SELECT COUNT(*) AS count,
                COALESCE(SUM(amount) FILTER (WHERE payment_method = 'cash'), 0) AS cash,
                COALESCE(SUM(amount) FILTER (WHERE payment_method = 'gcash'), 0) AS gcash
         FROM utang_transactions
         WHERE type = 'payment' AND created_at >= $1 AND created_at < $2`,
        [start, end]
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount), 0) AS total,
                COALESCE(SUM(amount) FILTER (WHERE category ILIKE 'restock'), 0) AS restock,
                COALESCE(SUM(amount) FILTER (WHERE NOT (category ILIKE 'restock')), 0) AS operating,
                COALESCE(SUM(amount) FILTER (WHERE payment_method = 'gcash'), 0) AS gcash,
                COALESCE(SUM(amount) FILTER (WHERE payment_method IS NULL OR payment_method <> 'gcash'), 0) AS cash
         FROM expenses WHERE created_at >= $1 AND created_at < $2`,
        [start, end]
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount), 0) AS total,
                COALESCE(SUM(amount) FILTER (WHERE source_wallet = 'gcash'), 0) AS gcash
         FROM profit_withdrawals WHERE created_at >= $1 AND created_at < $2`,
        [start, end]
      ),
      pool.query(`SELECT * FROM cash_shifts WHERE shift_date = $1`, [dateStr]),
      pool.query(
        `SELECT id, product_id, product_name, system_qty, counted_qty, difference, reason, notes, cost_impact, created_at
         FROM stock_adjustments
         WHERE created_at >= $1 AND created_at < $2
         ORDER BY created_at DESC LIMIT 100`,
        [start, end]
      ),
      pool.query(
        `SELECT COUNT(*) AS counts,
                COALESCE(SUM(difference) FILTER (WHERE difference < 0), 0) AS shortage_units,
                COALESCE(SUM(cost_impact) FILTER (WHERE difference < 0), 0) AS shortage_value,
                COALESCE(SUM(difference) FILTER (WHERE difference > 0), 0) AS overage_units,
                COALESCE(SUM(cost_impact) FILTER (WHERE difference > 0), 0) AS overage_value
         FROM stock_adjustments WHERE created_at >= $1 AND created_at < $2`,
        [start, end]
      ),
    ]);

    const sales = salesRes.rows[0];
    const items = itemsRes.rows[0];
    const utangPay = utangPayRes.rows[0];
    const exp = expRes.rows[0];
    const wd = wdRes.rows[0];
    const adjTot = adjTotRes.rows[0];

    // Cash reconciliation: expected = cash in for the day, counted = what the
    // owner physically counted. Stored shift values win when the day is closed
    // (that is the official count); otherwise recompute so an open day shows a
    // live expected figure.
    const shiftRow = shiftRes.rows[0];
    const counted = shiftRow?.status === 'closed' && shiftRow.closing_cash != null;
    let expectedCash;
    let cashExpenses;
    if (shiftRow && counted) {
      expectedCash = Number(shiftRow.expected_cash ?? 0);
      cashExpenses = Number(shiftRow.cash_expenses ?? 0);
    } else {
      const live = await computeExpectedCash(0, start, end);
      expectedCash = Number(shiftRow?.expected_cash ?? live.expected_cash);
      cashExpenses = Number(shiftRow?.cash_expenses ?? live.cash_expenses);
    }
    const countedCash = counted ? Number(shiftRow.closing_cash) : null;
    const cashDifference = countedCash === null ? null : countedCash - expectedCash;

    const grossProfit = Number(items.gross_profit);
    const operatingExpenses = Number(exp.operating);
    const restockPurchases = Number(exp.restock);
    const takenHome = Number(wd.total);

    res.json({
      date: dateStr,
      shift: {
        id: shiftRow?.id ?? null,
        status: shiftRow?.status ?? 'none',
        counted,
        expected_cash: expectedCash,
        closing_cash: countedCash,
        difference: cashDifference,
        notes: shiftRow?.notes ?? null,
        closed_at: shiftRow?.closed_at ?? null,
      },
      cash: {
        sales: Number(sales.cash),
        utang_payments: Number(utangPay.cash),
        // Same figure the difference is measured against, so the card always
        // adds up: counted - expected = difference.
        expected: expectedCash,
        expenses: cashExpenses,
        counted: countedCash,
        difference: cashDifference,
      },
      sales: {
        orders: Number(sales.orders),
        units: Number(items.units),
        total: Number(sales.total),
        cash: Number(sales.cash),
        gcash: Number(sales.gcash),
        credit: Number(sales.credit),
        utang_payments_cash: Number(utangPay.cash),
        utang_payments_gcash: Number(utangPay.gcash),
        utang_payment_count: Number(utangPay.count),
      },
      capital: {
        // Set aside: what the items sold cost + money spent on new stock today
        sold_cogs: Number(items.capital),
        restock_purchases: restockPurchases,
        total_out: Number(items.capital) + restockPurchases + operatingExpenses,
      },
      profit: {
        gross: grossProfit,
        operating_expenses: operatingExpenses,
        net: grossProfit - operatingExpenses,
        taken: takenHome,
        available: grossProfit - operatingExpenses - takenHome,
        margin_pct: Number(sales.total) > 0 ? ((grossProfit - operatingExpenses) / Number(sales.total)) * 100 : 0,
      },
      expenses: {
        total: Number(exp.total),
        restock: restockPurchases,
        operating: operatingExpenses,
        cash: Number(exp.cash),
        gcash: Number(exp.gcash),
      },
      profit_taken: { total: takenHome, cash: takenHome - Number(wd.gcash), gcash: Number(wd.gcash) },
      inventory: {
        counts: Number(adjTot.counts),
        shortage_units: -Number(adjTot.shortage_units),
        shortage_value: -Number(adjTot.shortage_value),
        overage_units: Number(adjTot.overage_units),
        overage_value: Number(adjTot.overage_value),
        items: adjRes.rows,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load end of day summary' });
  }
}

app.get('/api/reports/inventory', requireAuth, requireRole('owner'), async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) return res.status(400).json({ error: 'start and end are required' });
  const { start: rangeStart, end: rangeEnd } = manilaRangeBounds(start, end);

  try {
    const [stockValue, statusCounts, topMovers, slowMovers, lowStockList, outOfStockList] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(cost_price * stock_quantity), 0) AS value FROM products p
         WHERE NOT EXISTS (SELECT 1 FROM product_components pc WHERE pc.product_id = p.id)`
      ),
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE stock_quantity <= 0) AS out_of_stock,
          COUNT(*) FILTER (WHERE stock_quantity > 0 AND stock_quantity <= low_stock_threshold) AS low_stock,
          COUNT(*) FILTER (WHERE stock_quantity > low_stock_threshold) AS available
        FROM products p
        WHERE NOT EXISTS (SELECT 1 FROM product_components pc WHERE pc.product_id = p.id)
      `),
      pool.query(
        `SELECT p.id, p.name, SUM(si.quantity) AS qty_sold
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
         JOIN products p ON p.id = si.product_id
         WHERE s.created_at >= $1 AND s.created_at < $2
         GROUP BY p.id, p.name ORDER BY qty_sold DESC LIMIT 5`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT p.id, p.name, p.stock_quantity
         FROM products p
         WHERE p.id NOT IN (
           SELECT DISTINCT si.product_id FROM sale_items si
           JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
           WHERE s.created_at >= $1 AND s.created_at < $2
         )
         AND NOT EXISTS (SELECT 1 FROM product_components pc WHERE pc.product_id = p.id)
         ORDER BY p.stock_quantity DESC LIMIT 5`,
        [rangeStart, rangeEnd]
      ),
      pool.query(`
        SELECT p.id, p.name, p.category, p.stock_quantity, p.low_stock_threshold,
               p.units_per_pack, p.unit_label,
               COALESCE(sold.qty, 0) AS qty_sold
        FROM products p
        LEFT JOIN (
          SELECT si.product_id AS pid, SUM(si.quantity) AS qty
          FROM sale_items si
          JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
          WHERE s.created_at >= $1 AND s.created_at < $2
          GROUP BY si.product_id
        ) sold ON sold.pid = p.id
        WHERE p.stock_quantity > 0 AND p.stock_quantity <= p.low_stock_threshold
          AND NOT EXISTS (SELECT 1 FROM product_components pc WHERE pc.product_id = p.id)
        ORDER BY p.stock_quantity ASC
      `, [rangeStart, rangeEnd]),
      pool.query(`
        SELECT p.id, p.name, p.category, p.stock_quantity, p.low_stock_threshold,
               p.units_per_pack, p.unit_label,
               COALESCE(sold.qty, 0) AS qty_sold
        FROM products p
        LEFT JOIN (
          SELECT si.product_id AS pid, SUM(si.quantity) AS qty
          FROM sale_items si
          JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
          WHERE s.created_at >= $1 AND s.created_at < $2
          GROUP BY si.product_id
        ) sold ON sold.pid = p.id
        WHERE p.stock_quantity <= 0
          AND NOT EXISTS (SELECT 1 FROM product_components pc WHERE pc.product_id = p.id)
        ORDER BY p.name ASC
      `, [rangeStart, rangeEnd]),
    ]);

    res.json({
      total_stock_value: Number(stockValue.rows[0].value),
      out_of_stock: Number(statusCounts.rows[0].out_of_stock),
      low_stock: Number(statusCounts.rows[0].low_stock),
      available: Number(statusCounts.rows[0].available),
      top_movers: topMovers.rows,
      slow_movers: slowMovers.rows,
      low_stock_list: lowStockList.rows,
      out_of_stock_list: outOfStockList.rows,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load inventory report' });
  }
});

app.get('/api/reports/utang', requireAuth, requireRole('owner'), async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) return res.status(400).json({ error: 'start and end are required' });
  const { start: rangeStart, end: rangeEnd } = manilaRangeBounds(start, end);

  try {
    const [outstanding, periodActivity, topDebtors] = await Promise.all([
      pool.query(`
        SELECT COALESCE(SUM(balance_after), 0) AS total
        FROM (
          SELECT DISTINCT ON (customer_id) customer_id, balance_after
          FROM utang_transactions ORDER BY customer_id, created_at DESC, id DESC
        ) latest WHERE balance_after > 0
      `),
      pool.query(
        `SELECT
          COALESCE(SUM(amount) FILTER (WHERE type = 'charge'), 0) AS charged,
          COALESCE(SUM(amount) FILTER (WHERE type = 'payment'), 0) AS paid,
          COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan'), 0) AS cash_loaned,
          COALESCE(SUM(amount) FILTER (WHERE type = 'cash_loan_payment'), 0) AS cash_repaid
         FROM utang_transactions WHERE created_at >= $1 AND created_at < $2`,
        [rangeStart, rangeEnd]
      ),
      pool.query(`
        SELECT c.id, c.name, latest.balance_after AS balance
        FROM customers c
        JOIN LATERAL (
          SELECT balance_after FROM utang_transactions
          WHERE customer_id = c.id ORDER BY created_at DESC, id DESC LIMIT 1
        ) latest ON true
        WHERE latest.balance_after > 0
        ORDER BY latest.balance_after DESC LIMIT 5
      `),
    ]);

    res.json({
      total_outstanding: Number(outstanding.rows[0].total),
      charged_this_period: Number(periodActivity.rows[0].charged),
      paid_this_period: Number(periodActivity.rows[0].paid),
      cash_loaned_this_period: Number(periodActivity.rows[0].cash_loaned),
      cash_repaid_this_period: Number(periodActivity.rows[0].cash_repaid),
      top_debtors: topDebtors.rows,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load utang report' });
  }
});

app.get('/api/reports/losses', requireAuth, requireRole('owner'), async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) return res.status(400).json({ error: 'start and end are required' });
  const { prevStart, prevEnd } = previousPeriod(start, end);
  const { start: rangeStart, end: rangeEnd } = manilaRangeBounds(start, end);
  const { start: prevRangeStart, end: prevRangeEnd } = manilaRangeBounds(prevStart, prevEnd);

  try {
    const [totals, prevTotal, byReason, topItems, recent] = await Promise.all([
      pool.query(
        `SELECT
          COUNT(*) AS total_counts,
          COUNT(*) FILTER (WHERE difference < 0) AS shortage_counts,
          COUNT(*) FILTER (WHERE difference > 0) AS overage_counts,
          COALESCE(SUM(difference) FILTER (WHERE difference < 0), 0) AS units_lost,
          COALESCE(SUM(cost_impact) FILTER (WHERE difference < 0), 0) AS lost_value,
          COALESCE(SUM(difference) FILTER (WHERE difference > 0), 0) AS overage_units,
          COALESCE(SUM(cost_impact) FILTER (WHERE difference > 0), 0) AS overage_value
         FROM stock_adjustments
         WHERE created_at >= $1 AND created_at < $2`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT COALESCE(SUM(cost_impact) FILTER (WHERE difference < 0), 0) AS lost_value
         FROM stock_adjustments
         WHERE created_at >= $1 AND created_at < $2`,
        [prevRangeStart, prevRangeEnd]
      ),
      pool.query(
        `SELECT reason, COUNT(*) AS adjustments,
                COALESCE(SUM(difference), 0) AS units,
                COALESCE(SUM(cost_impact), 0) AS value
         FROM stock_adjustments
         WHERE created_at >= $1 AND created_at < $2
         GROUP BY reason ORDER BY value ASC`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT product_id, product_name,
                COALESCE(SUM(difference), 0) AS units_lost,
                COALESCE(SUM(cost_impact), 0) AS value
         FROM stock_adjustments
         WHERE created_at >= $1 AND created_at < $2 AND difference < 0
         GROUP BY product_id, product_name
         ORDER BY value ASC LIMIT 10`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT sa.id, sa.product_id, sa.product_name, sa.system_qty, sa.counted_qty,
                sa.difference, sa.reason, sa.notes, sa.cost_impact, sa.created_at,
                u.name AS created_by_name
         FROM stock_adjustments sa
         LEFT JOIN users u ON u.id = sa.created_by
         WHERE sa.created_at >= $1 AND sa.created_at < $2
         ORDER BY sa.created_at DESC LIMIT 50`,
        [rangeStart, rangeEnd]
      ),
    ]);

    const row = totals.rows[0];
    res.json({
      total_counts: Number(row.total_counts),
      shortage_counts: Number(row.shortage_counts),
      overage_counts: Number(row.overage_counts),
      units_lost: -Number(row.units_lost),
      lost_value: -Number(row.lost_value),
      prev_lost_value: -Number(prevTotal.rows[0].lost_value),
      overage_units: Number(row.overage_units),
      overage_value: Number(row.overage_value),
      by_reason: byReason.rows,
      top_items: topItems.rows.map((r) => ({
        product_id: r.product_id,
        product_name: r.product_name,
        units_lost: -Number(r.units_lost),
        value: -Number(r.value),
      })),
      recent: recent.rows.map((r) => ({
        ...r,
        date: dbDateToManila(r.created_at),
        created_at: undefined,
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load losses report' });
  }
});

app.get('/api/reports/product-sales', requireAuth, requireRole('owner'), async (req, res) => {
  const { product_id, category, categories, start, end, granularity = 'day' } = req.query;
  // Support single `category`, comma-separated `categories`, or repeated ?category=a&category=b
  const categoryList = [
    ...(Array.isArray(category) ? category : category ? [category] : []),
    ...(Array.isArray(categories) ? categories : typeof categories === 'string' && categories ? categories.split(',') : []),
  ].map((c) => String(c).trim()).filter(Boolean);
  const uniqueCategories = [...new Set(categoryList)];
  if (!start || !end) return res.status(400).json({ error: 'start and end are required' });
  const { start: rangeStart, end: rangeEnd } = manilaRangeBounds(start, end);
  const validGran = ['day','week','month'];
  const gran = validGran.includes(granularity) ? granularity : 'day';
  try {
    let groupExpr;
    if (gran === 'day') {
      groupExpr = `(s.created_at AT TIME ZONE 'Asia/Manila')::date`;
    } else if (gran === 'week') {
      groupExpr = `date_trunc('week', s.created_at AT TIME ZONE 'Asia/Manila')::date`;
    } else {
      groupExpr = `date_trunc('month', s.created_at AT TIME ZONE 'Asia/Manila')::date`;
    }
    const params = [rangeStart, rangeEnd];
    let productFilter = '';
    let categoryFilter = '';
    let categoryJoin = '';
    if (product_id) {
      productFilter = `AND si.product_id = $${params.length + 1}`;
      params.push(product_id);
    }
    if (uniqueCategories.length > 0) {
      categoryFilter = `AND p.category = ANY($${params.length + 1})`;
      categoryJoin = `JOIN products p ON p.id = si.product_id`;
      params.push(uniqueCategories);
      // need p join for category filter even if product_id not set, ensure join exists
      if (!product_id) {
        // already have join for category, no extra
      }
    } else if (product_id) {
      // need join for product filter? si already has product_id, no need
    }
    // For trend, need to handle category filter which requires join
    const trendJoin = uniqueCategories.length > 0 ? `JOIN products p ON p.id = si.product_id` : '';
    const trendCategoryFilter = uniqueCategories.length > 0 ? `AND p.category = ANY($${params.length})` : '';
    // Actually params already includes category if present, so use same
    // Trend, totals, and top products share the same filters — run together.
    const [trend, total, topProducts] = await Promise.all([
      pool.query(`
        SELECT ${groupExpr} AS period,
               SUM(si.quantity) AS qty_sold,
               SUM(si.subtotal) AS revenue,
               COUNT(DISTINCT s.id) AS transactions
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id AND s.status='completed'
        ${trendJoin}
        WHERE s.created_at >= $1 AND s.created_at < $2 ${productFilter} ${trendCategoryFilter}
        GROUP BY 1
        ORDER BY 1
      `, params),
      pool.query(`
        SELECT COALESCE(SUM(si.quantity),0) AS total_qty,
               COALESCE(SUM(si.subtotal),0) AS total_revenue,
               COUNT(DISTINCT s.id) AS total_transactions
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id AND s.status='completed'
        ${trendJoin}
        WHERE s.created_at >= $1 AND s.created_at < $2 ${productFilter} ${trendCategoryFilter}
      `, params),
      product_id
        ? Promise.resolve({ rows: [] })
        : (() => {
            const topParams = [rangeStart, rangeEnd];
            let topCategoryFilter = '';
            if (uniqueCategories.length > 0) {
              topCategoryFilter = `AND p.category = ANY($3)`;
              topParams.push(uniqueCategories);
            }
            return pool.query(`
              SELECT p.id, p.name, p.category, p.stock_quantity, p.units_per_pack, p.unit_label, SUM(si.quantity) AS qty_sold, SUM(si.subtotal) AS revenue
              FROM sale_items si
              JOIN sales s ON s.id = si.sale_id AND s.status='completed'
              JOIN products p ON p.id = si.product_id
              WHERE s.created_at >= $1 AND s.created_at < $2 ${topCategoryFilter}
              GROUP BY p.id, p.name, p.category, p.stock_quantity, p.units_per_pack, p.unit_label
              ORDER BY qty_sold DESC
            `, topParams);
          })(),
    ]);
    res.json({
      granularity: gran,
      trend: trend.rows.map(r => ({ period: r.period instanceof Date ? r.period.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }) : String(r.period).slice(0, 10), qty_sold: Number(r.qty_sold), revenue: Number(r.revenue), transactions: Number(r.transactions) })),
      total_qty: Number(total.rows[0].total_qty),
      total_revenue: Number(total.rows[0].total_revenue),
      total_transactions: Number(total.rows[0].total_transactions),
      top_products: topProducts.rows.map(r => ({ ...r, qty_sold: Number(r.qty_sold), revenue: Number(r.revenue), stock_quantity: Number(r.stock_quantity ?? 0) })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load product sales report' });
  }
});

// Next-week restock forecast (v1: 4-week average + buffer).
// GET /api/reports/forecast?weeks=4&buffer_pct=10&category=Yosi
// weeks: 1-12 (default 4), buffer_pct: 0-100 (default 10).
// weekly_avg = total sold in last (weeks*7 days) / weeks
// forecast  = weekly_avg * (1 + buffer)
// needed    = max(ceil(forecast - stock), ceil(threshold - stock), 0)
// packs     = ceil(needed / units_per_pack) when pack size is known.
// est_cost  = suggested_total_pcs * cost_price (null when cost is unknown);
//             total_est_cost sums est_cost over every row that needs a buy.
app.get('/api/reports/forecast', requireAuth, requireRole('owner'), async (req, res) => {
  let weeks = parseInt(req.query.weeks, 10);
  if (!Number.isFinite(weeks)) weeks = 4;
  weeks = Math.min(Math.max(weeks, 1), 12);
  let bufferPct = Number(req.query.buffer_pct);
  if (!Number.isFinite(bufferPct)) bufferPct = 10;
  bufferPct = Math.min(Math.max(bufferPct, 0), 100);
  const buffer = bufferPct / 100;
  const categoryListRaw = [
    ...(Array.isArray(req.query.category) ? req.query.category : req.query.category ? [req.query.category] : []),
    ...(Array.isArray(req.query.categories) ? req.query.categories : typeof req.query.categories === 'string' && req.query.categories ? req.query.categories.split(',') : []),
  ].map((c) => String(c).trim()).filter(Boolean);
  const uniqueCategories = [...new Set(categoryListRaw)];
  try {
    const end = manilaToday();
    const start = addDaysToManilaDate(end, -(weeks * 7 - 1));
    const { start: rangeStart, end: rangeEnd } = manilaRangeBounds(start, end);

    const params = [rangeStart, rangeEnd];
    let categoryFilter = '';
    if (uniqueCategories.length > 0) {
      categoryFilter = `AND p.category = ANY($3)`;
      params.push(uniqueCategories);
    }
    const rows = await pool.query(
      `SELECT p.id, p.name, p.category, p.stock_quantity,
              p.low_stock_threshold, p.units_per_pack, p.unit_label, p.cost_price,
              COALESCE(SUM(CASE WHEN s.created_at >= $1 AND s.created_at < $2 THEN si.quantity ELSE 0 END), 0) AS total_sold
       FROM products p
       LEFT JOIN sale_items si ON si.product_id = p.id
       LEFT JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
       WHERE 1=1 ${categoryFilter}
         AND NOT EXISTS (SELECT 1 FROM product_components pc WHERE pc.product_id = p.id)
       GROUP BY p.id, p.name, p.category, p.stock_quantity,
                p.low_stock_threshold, p.units_per_pack, p.unit_label, p.cost_price
       ORDER BY total_sold DESC`,
      params
    );
    const items = rows.rows.map((r) => {
      const totalSold = Number(r.total_sold || 0);
      const stock = Number(r.stock_quantity || 0);
      const threshold = Number(r.low_stock_threshold ?? 0);
      const perPack = Number(r.units_per_pack) || 0;
      const weeklyAvg = totalSold / weeks;
      const forecast = weeklyAvg * (1 + buffer);
      const needed = Math.max(
        Math.ceil(forecast - stock - 1e-9),
        Math.ceil(threshold - stock - 1e-9),
        0
      );
      const packs = perPack > 0 ? Math.ceil((needed - 1e-9) / perPack) : needed;
      // Whole packs only: you can't buy loose pcs from the supplier,
      // so always round UP. Label shows what you actually order
      // (e.g. need 15 pcs, pack = 10 → "2 packs (20 pcs)").
      const totalPcs = perPack > 0 ? packs * perPack : needed;
      // What this row costs to actually buy: whole-pack pcs × cost per piece.
      // cost_price is 0 (the column default) until the owner records a restock,
      // so 0 / missing counts as "no cost known" instead of "free".
      const costPrice = r.cost_price == null || Number(r.cost_price) <= 0 ? null : Number(r.cost_price);
      const estCost = needed <= 0 || costPrice == null
        ? null
        : Math.round(totalPcs * costPrice * 100) / 100;
      const buyLabel =
        needed <= 0
          ? '—'
          : perPack > 0
            ? `${packs} pack${packs === 1 ? '' : 's'} (${totalPcs} pcs)`
            : `${needed} pcs`;
      return {
        id: r.id,
        name: r.name,
        category: r.category,
        stock_quantity: stock,
        low_stock_threshold: threshold,
        units_per_pack: perPack || null,
        unit_label: r.unit_label,
        total_sold: totalSold,
        weekly_avg: Math.round(weeklyAvg * 100) / 100,
        forecast_qty: Math.round(forecast * 100) / 100,
        suggested_qty: needed,
        suggested_packs: perPack > 0 ? packs : null,
        suggested_total_pcs: perPack > 0 ? packs * perPack : needed,
        pack_size: perPack || null,
        cost_price: costPrice,
        est_cost: estCost,
        buy_label: buyLabel,
      };
    });
    // How much the whole To Buy list costs: ₱ of every row that needs a buy.
    // Rows without a recorded cost are left out of the total and counted so the
    // UI can say the number is incomplete.
    const buyItems = items.filter((it) => it.suggested_qty > 0);
    const totalEstCost = Math.round(
      items.reduce((sum, it) => sum + (it.est_cost || 0), 0) * 100
    ) / 100;
    res.json({
      weeks,
      buffer_pct: bufferPct,
      start,
      end,
      items,
      buy_count: buyItems.length,
      no_cost_count: buyItems.filter((it) => it.est_cost == null).length,
      total_est_cost: totalEstCost,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load forecast' });
  }
});

app.get('/api/reports/expenses', requireAuth, requireRole('owner'), async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) return res.status(400).json({ error: 'start and end are required' });
  const { prevStart, prevEnd } = previousPeriod(start, end);
  const { start: rangeStart, end: rangeEnd } = manilaRangeBounds(start, end);
  const { start: prevRangeStart, end: prevRangeEnd } = manilaRangeBounds(prevStart, prevEnd);

  try {
    const [current, previous, cashCurrent, gcashCurrent, cashPrev, gcashPrev, byCategory, byPayment, recent] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE created_at >= $1 AND created_at < $2`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE created_at >= $1 AND created_at < $2`,
        [prevRangeStart, prevRangeEnd]
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE created_at >= $1 AND created_at < $2 AND (payment_method='cash' OR payment_method IS NULL)`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE created_at >= $1 AND created_at < $2 AND payment_method='gcash'`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE created_at >= $1 AND created_at < $2 AND (payment_method='cash' OR payment_method IS NULL)`,
        [prevRangeStart, prevRangeEnd]
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE created_at >= $1 AND created_at < $2 AND payment_method='gcash'`,
        [prevRangeStart, prevRangeEnd]
      ),
      pool.query(
        `SELECT category, SUM(amount) AS total FROM expenses
         WHERE created_at >= $1 AND created_at < $2
         GROUP BY category ORDER BY total DESC`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT COALESCE(payment_method,'cash') AS payment_method, SUM(amount) AS total FROM expenses
         WHERE created_at >= $1 AND created_at < $2
         GROUP BY payment_method`,
        [rangeStart, rangeEnd]
      ),
      pool.query(
        `SELECT e.*, u.name AS created_by_name
         FROM expenses e LEFT JOIN users u ON u.id = e.created_by
         WHERE e.created_at >= $1 AND e.created_at < $2
         ORDER BY e.created_at DESC LIMIT 20`,
        [rangeStart, rangeEnd]
      ),
    ]);

    res.json({
      total_expenses: Number(current.rows[0].total),
      prev_total_expenses: Number(previous.rows[0].total),
      cash_total: Number(cashCurrent.rows[0].total),
      gcash_total: Number(gcashCurrent.rows[0].total),
      prev_cash_total: Number(cashPrev.rows[0].total),
      prev_gcash_total: Number(gcashPrev.rows[0].total),
      by_category: byCategory.rows,
      by_payment: byPayment.rows,
      recent: recent.rows,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load expenses report' });
  }
});

// Bulk restock: add stock to many products in one tap (audit-style).
// Body: { items: [{ product_id, quantity (pieces), cost_price (per piece, optional) }], payment_method: 'cash'|'gcash' }
// The total purchase cost (qty × effective cost/piece — new cost if given,
// otherwise the product's current cost) is auto-recorded as a Restock
// expense so the Cash Drawer deducts it immediately.
app.post('/api/products/restock/bulk', requireAuth, requireRole('owner'), async (req, res) => {
  const { items, payment_method } = req.body;
  const method = payment_method === 'gcash' ? 'gcash' : 'cash';
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'No stock-in entries to save' });
  }
  if (items.length > 500) return res.status(400).json({ error: 'Too many items at once (max 500)' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const batchId = crypto.randomUUID();
    const saved = [];
    let totalCost = 0;
    const descParts = [];
    for (const it of items) {
      const qty = Number(it.quantity);
      if (!it.product_id || !Number.isFinite(qty) || qty <= 0) {
        throw new Error('Each entry needs a product and a quantity greater than 0');
      }
      const cost = it.cost_price === '' || it.cost_price == null ? null : Number(it.cost_price);
      if (cost !== null && (!Number.isFinite(cost) || cost < 0)) {
        throw new Error('Cost price cannot be negative');
      }
      const before = await client.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [it.product_id]);
      if (before.rows.length === 0) throw new Error(`Product #${it.product_id} not found`);
      const prev = before.rows[0];
      const comboCheck = await client.query(
        'SELECT 1 FROM product_components WHERE product_id = $1 LIMIT 1',
        [it.product_id]
      );
      if (comboCheck.rows.length > 0) {
        throw new Error(`${prev.name} is a combo — stock in its ingredients instead`);
      }
      const oldQty = Number(prev.stock_quantity);
      const oldCost = prev.cost_price == null ? null : Number(prev.cost_price);
      const result = await client.query(
        `UPDATE products
         SET stock_quantity = stock_quantity + $1,
             cost_price = COALESCE($2, cost_price)
         WHERE id = $3
         RETURNING *`,
        [qty, cost, it.product_id]
      );
      if (result.rows.length === 0) throw new Error(`Product #${it.product_id} not found`);
      const updated = result.rows[0];
      await client.query(
        `INSERT INTO restock_logs (product_id, product_name, qty_added, old_qty, new_qty, old_cost, new_cost, created_by, batch_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [updated.id, updated.name, qty, oldQty, Number(updated.stock_quantity), oldCost, updated.cost_price == null ? null : Number(updated.cost_price), req.user.id, batchId]
      );
      saved.push(result.rows[0]);
      // Drawer deduction: new cost if supplied, else the kept current cost.
      const effectiveCost = cost !== null ? cost : (oldCost || 0);
      totalCost += qty * effectiveCost;
      descParts.push(`${updated.name} +${qty}`);
    }
    totalCost = Math.round(totalCost * 100) / 100;
    let expense = null;
    if (totalCost > 0) {
      const preview = descParts.slice(0, 3).join(', ') + (descParts.length > 3 ? ` +${descParts.length - 3} more` : '');
      const expRes = await client.query(
        `INSERT INTO expenses (category, amount, description, payment_method) VALUES ('Restock', $1, $2, $3) RETURNING *`,
        [totalCost, `Stock in: ${preview}`, method]
      );
      expense = expRes.rows[0];
    }
    await client.query('COMMIT');
    res.status(201).json({ saved, count: saved.length, batch_id: batchId, total_cost: totalCost, expense });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(400).json({ error: err.message || 'Failed to save stock-in' });
  } finally {
    client.release();
  }
});

app.post('/api/products/:id/restock', requireAuth, requireRole('owner'), async (req, res) => {
  const { quantity, cost_price, payment_method } = req.body;
  const method = payment_method === 'gcash' ? 'gcash' : 'cash';
  const qty = Number(quantity);

  if (!qty || qty <= 0) {
    return res.status(400).json({ error: 'Quantity must be a positive number' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const before = await client.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (before.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Product not found' });
    }
    const prev = before.rows[0];
    const comboCheck = await client.query(
      'SELECT 1 FROM product_components WHERE product_id = $1 LIMIT 1',
      [req.params.id]
    );
    if (comboCheck.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `${prev.name} is a combo — stock in its ingredients instead` });
    }
    const oldQty = Number(prev.stock_quantity);
    const oldCost = prev.cost_price == null ? null : Number(prev.cost_price);
    const cost = cost_price === '' || cost_price == null ? null : Number(cost_price);
    if (cost !== null && (!Number.isFinite(cost) || cost < 0)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Cost price cannot be negative' });
    }
    const result = await client.query(
      `UPDATE products
       SET stock_quantity = stock_quantity + $1,
           cost_price = COALESCE($2, cost_price)
       WHERE id = $3
       RETURNING *`,
      [qty, cost, req.params.id]
    );
    const updated = result.rows[0];
    await client.query(
      `INSERT INTO restock_logs (product_id, product_name, qty_added, old_qty, new_qty, old_cost, new_cost, created_by, batch_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [updated.id, updated.name, qty, oldQty, Number(updated.stock_quantity), oldCost, updated.cost_price == null ? null : Number(updated.cost_price), req.user.id, crypto.randomUUID()]
    );
    // Drawer deduction: new cost if supplied, else the kept current cost.
    const effectiveCost = cost !== null ? cost : (oldCost || 0);
    const totalCost = Math.round(qty * effectiveCost * 100) / 100;
    let expense = null;
    if (totalCost > 0) {
      const expRes = await client.query(
        `INSERT INTO expenses (category, amount, description, payment_method) VALUES ('Restock', $1, $2, $3) RETURNING *`,
        [totalCost, `Stock in: ${updated.name} +${qty}`, method]
      );
      expense = expRes.rows[0];
    }
    await client.query('COMMIT');
    res.json({ ...updated, total_cost: totalCost, expense });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(err);
    res.status(500).json({ error: 'Failed to restock product' });
  } finally {
    client.release();
  }
});

// Transaction-style restock history: one entry per Confirm (batch), with
// nested line items — mirrors how sales transactions read in history.
app.get('/api/restock-logs', requireAuth, requireRole('owner'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT rl.*, u.name AS created_by_name FROM restock_logs rl
       LEFT JOIN users u ON u.id = rl.created_by
       ORDER BY rl.created_at DESC LIMIT 500`
    );
    const groups = new Map();
    for (const r of result.rows) {
      // Pre-batch rows (batch_id NULL) each stand as their own single-item entry
      const key = r.batch_id || `single-${r.id}`;
      if (!groups.has(key)) {
        groups.set(key, {
          batch_id: r.batch_id || `single-${r.id}`,
          created_at: r.created_at,
          created_by: r.created_by,
          created_by_name: r.created_by_name,
          item_count: 0,
          total_qty: 0,
          items: [],
        });
      }
      const g = groups.get(key);
      g.items.push(r);
      g.item_count = g.items.length;
      g.total_qty = g.items.reduce((n, it) => n + Number(it.qty_added || 0), 0);
      if (new Date(r.created_at) > new Date(g.created_at)) g.created_at = r.created_at;
    }
    res.json([...groups.values()].slice(0, 100));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load restock history' });
  }
});

// --- Repack / convert: turn units of one product into units of another ---
// e.g. 2 packs of 1/4 Sugar -> 15 pcs of P2 Sugar, 1 twin-pack coffee -> 2 singles,
// or 0.4 of a 1L oil bottle -> 4 x 100ml plastics (partial, repeatable until depleted).
// Atomic: deducts source, adds destination, optionally re-costs the destination,
// and logs everything to repack_logs.
app.post('/api/products/repack', requireAuth, requireRole('owner'), async (req, res) => {
  const { source_product_id, source_qty, dest_product_id, dest_qty, notes, update_dest_cost, dest_cost_price } = req.body;
  const useQty = Number(source_qty);
  const makeQty = Number(dest_qty);
  const srcId = Number(source_product_id);
  const dstId = Number(dest_product_id);

  if (!srcId || !dstId) return res.status(400).json({ error: 'Source and destination products are required' });
  if (srcId === dstId) return res.status(400).json({ error: 'Source and destination must be different products' });
  if (!Number.isFinite(useQty) || useQty <= 0) return res.status(400).json({ error: 'Quantity used must be greater than 0' });
  if (!Number.isFinite(makeQty) || makeQty <= 0) return res.status(400).json({ error: 'Quantity produced must be greater than 0' });

  // Destination cost on repack: an explicit override when the form sends one,
  // otherwise the implied cost (source used × source cost ÷ pieces made).
  const hasOverride = dest_cost_price !== undefined && dest_cost_price !== null && dest_cost_price !== '';
  if (update_dest_cost && hasOverride) {
    const n = Number(dest_cost_price);
    if (!Number.isFinite(n) || n < 0) {
      return res.status(400).json({ error: 'Destination cost must be a number of 0 or more' });
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rows = await client.query(
      `SELECT * FROM products WHERE id = ANY($1) ORDER BY id FOR UPDATE`,
      [[srcId, dstId]]
    );
    const src = rows.rows.find((p) => Number(p.id) === srcId);
    const dst = rows.rows.find((p) => Number(p.id) === dstId);
    if (!src) throw new Error('Source product not found');
    if (!dst) throw new Error('Destination product not found');
    if (Number(src.stock_quantity) < useQty) {
      throw new Error(`Not enough ${src.name} — only ${src.stock_quantity} in stock.`);
    }
    // Implied cost is computed from the LIVE source cost inside the transaction,
    // so a stale form can't push a wrong number.
    const appliedCost = !update_dest_cost
      ? null
      : hasOverride
        ? Math.round(Number(dest_cost_price) * 10000) / 10000
        : Math.round(((useQty * Number(src.cost_price || 0)) / makeQty) * 10000) / 10000;
    const updSrc = await client.query(
      `UPDATE products SET stock_quantity = stock_quantity - $1 WHERE id = $2 RETURNING *`,
      [useQty, srcId]
    );
    const updDst = await client.query(
      appliedCost === null
        ? `UPDATE products SET stock_quantity = stock_quantity + $1 WHERE id = $2 RETURNING *`
        : `UPDATE products SET stock_quantity = stock_quantity + $1, cost_price = $3 WHERE id = $2 RETURNING *`,
      appliedCost === null ? [makeQty, dstId] : [makeQty, dstId, appliedCost]
    );
    const log = await client.query(
      `INSERT INTO repack_logs (source_product_id, source_name, source_qty, dest_product_id, dest_name, dest_qty, notes, dest_cost, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [srcId, src.name, useQty, dstId, dst.name, makeQty, notes || null, appliedCost, req.user.id]
    );
    await client.query('COMMIT');
    res.status(201).json({ source: updSrc.rows[0], dest: updDst.rows[0], log: log.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(400).json({ error: err.message || 'Failed to repack' });
  } finally {
    client.release();
  }
});

app.get('/api/repack-logs', requireAuth, requireRole('owner'), async (req, res) => {
  try {
    // Optional pair filter: the repack form asks for the last ratio of THIS
    // source → destination pair so it can prefill "how many pieces does this make".
    const srcId = Number(req.query.source_id);
    const dstId = Number(req.query.dest_id);
    const filtered = Number.isInteger(srcId) && srcId > 0 && Number.isInteger(dstId) && dstId > 0 && srcId !== dstId;
    const result = await pool.query(
      filtered
        ? `SELECT rl.*, u.name AS created_by_name FROM repack_logs rl
           LEFT JOIN users u ON u.id = rl.created_by
           WHERE rl.source_product_id = $1 AND rl.dest_product_id = $2
           ORDER BY rl.created_at DESC, rl.id DESC LIMIT 5`
        : `SELECT rl.*, u.name AS created_by_name FROM repack_logs rl
           LEFT JOIN users u ON u.id = rl.created_by
           ORDER BY rl.created_at DESC, rl.id DESC LIMIT 30`,
      filtered ? [srcId, dstId] : []
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load repack history' });
  }
});

// --- Stock audit / shrinkage ---
// Record a physical count. System stock is corrected to counted_qty and the
// variance is logged with a reason (unrecorded sale, theft, damaged, ...).
app.get('/api/stock-adjustments', requireAuth, requireRole('owner'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT sa.*, u.name AS created_by_name FROM stock_adjustments sa
       LEFT JOIN users u ON u.id = sa.created_by
       ORDER BY sa.created_at DESC LIMIT 100`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load stock adjustments' });
  }
});

app.get('/api/stock-adjustments/summary', requireAuth, requireRole('owner'), async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT
        COUNT(*) AS total_counts,
        COUNT(*) FILTER (WHERE difference < 0) AS shortage_counts,
        COUNT(*) FILTER (WHERE difference > 0) AS overage_counts,
        COALESCE(SUM(cost_impact) FILTER (WHERE difference < 0), 0) AS shortage_value,
        COALESCE(SUM(ABS(difference)) FILTER (WHERE reason = 'unrecorded_sale'), 0) AS unrecorded_units,
        COALESCE(SUM(cost_impact) FILTER (WHERE reason = 'unrecorded_sale'), 0) AS unrecorded_value,
        COALESCE(SUM(cost_impact) FILTER (WHERE reason = 'theft'), 0) AS theft_value
      FROM stock_adjustments
      WHERE created_at >= NOW() - INTERVAL '30 days'
    `);
    const row = r.rows[0];
    res.json({
      total_counts: Number(row.total_counts),
      shortage_counts: Number(row.shortage_counts),
      overage_counts: Number(row.overage_counts),
      shortage_value: Number(row.shortage_value),
      unrecorded_units: Number(row.unrecorded_units),
      unrecorded_value: Number(row.unrecorded_value),
      theft_value: Number(row.theft_value),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load audit summary' });
  }
});

app.post('/api/stock-adjustments', requireAuth, requireRole('owner'), async (req, res) => {
  const { product_id, counted_qty, reason, notes } = req.body;
  const validReasons = ['unrecorded_sale', 'theft', 'damaged', 'expired', 'miscount_correction', 'supplier_shortage', 'return_correction', 'other'];
  const useReason = validReasons.includes(reason) ? reason : 'unrecorded_sale';
  const counted = Number(counted_qty);
  if (!product_id) return res.status(400).json({ error: 'Product is required' });
  if (!Number.isFinite(counted) || counted < 0) {
    return res.status(400).json({ error: 'Counted quantity must be 0 or more' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const prod = await client.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [product_id]);
    if (prod.rows.length === 0) throw new Error('Product not found');
    const p = prod.rows[0];
    const systemQty = Number(p.stock_quantity);
    const diff = counted - systemQty;
    if (diff === 0) throw new Error('No variance — counted matches system stock.');
    const costImpact = diff * Number(p.cost_price || 0);
    await client.query('UPDATE products SET stock_quantity = $1 WHERE id = $2', [counted, product_id]);
    const log = await client.query(
      `INSERT INTO stock_adjustments (product_id, product_name, system_qty, counted_qty, difference, reason, notes, cost_impact, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [product_id, p.name, systemQty, counted, diff, useReason, notes || null, costImpact, req.user.id]
    );
    await client.query('COMMIT');
    res.status(201).json(log.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: err.message || 'Failed to save audit' });
  } finally {
    client.release();
  }
});

// Bulk shelf count: update many products in one tap. Items with no variance
// are skipped (not errors); unknown products abort the whole batch.
app.post('/api/stock-adjustments/bulk', requireAuth, requireRole('owner'), async (req, res) => {
  const { items, reason, notes } = req.body;
  const validReasons = ['unrecorded_sale', 'theft', 'damaged', 'expired', 'miscount_correction', 'supplier_shortage', 'return_correction', 'other'];
  const useReason = validReasons.includes(reason) ? reason : 'unrecorded_sale';
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'No counts to save' });
  }
  if (items.length > 500) return res.status(400).json({ error: 'Too many items at once (max 500)' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const saved = [];
    const skipped = [];
    for (const it of items) {
      const counted = Number(it.counted_qty);
      if (!it.product_id || !Number.isFinite(counted) || counted < 0) {
        throw new Error('Each count needs a product and a quantity of 0 or more');
      }
      const prod = await client.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [it.product_id]);
      if (prod.rows.length === 0) throw new Error(`Product #${it.product_id} not found`);
      const p = prod.rows[0];
      const systemQty = Number(p.stock_quantity);
      const diff = counted - systemQty;
      if (diff === 0) {
        skipped.push({ product_id: p.id, product_name: p.name });
        continue;
      }
      const costImpact = diff * Number(p.cost_price || 0);
      await client.query('UPDATE products SET stock_quantity = $1 WHERE id = $2', [counted, p.id]);
      const log = await client.query(
        `INSERT INTO stock_adjustments (product_id, product_name, system_qty, counted_qty, difference, reason, notes, cost_impact, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [p.id, p.name, systemQty, counted, diff, useReason, notes || null, costImpact, req.user.id]
      );
      saved.push(log.rows[0]);
    }
    await client.query('COMMIT');
    res.status(201).json({ saved, skipped });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: err.message || 'Failed to save counts' });
  } finally {
    client.release();
  }
});

async function computeExpectedCash(openingCash, startTime, endTime, client = pool, expenseStart = null) {
  // Sales/utang count from startTime, but expenses can start later (after a
  // drawer reset, pre-reset expenses such as a manual "zeroing" entry are ignored).
  const expStart = expenseStart || startTime;
  const cashSales = await client.query(
    `SELECT COALESCE(SUM(
       CASE
         WHEN payment_method = 'cash' THEN total_amount
         WHEN payment_method = 'split' THEN amount_tendered
         ELSE 0
       END
     ), 0) AS total
     FROM sales
     WHERE status = 'completed' AND created_at BETWEEN $1 AND $2`,
    [startTime, endTime]
  );
  const gcashSales = await client.query(
    `SELECT COALESCE(SUM(
       CASE
         WHEN payment_method = 'gcash' THEN total_amount
         WHEN payment_method = 'split' THEN COALESCE(gcash_amount, 0)
         ELSE 0
       END
     ), 0) AS total
     FROM sales
     WHERE status = 'completed' AND created_at BETWEEN $1 AND $2`,
    [startTime, endTime]
  );
  const cashUtangPayments = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS total
     FROM utang_transactions
     WHERE type = 'payment' AND payment_method = 'cash' AND created_at BETWEEN $1 AND $2`,
    [startTime, endTime]
  );
  const gcashUtangPayments = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS total
     FROM utang_transactions
     WHERE type = 'payment' AND payment_method = 'gcash' AND created_at BETWEEN $1 AND $2`,
    [startTime, endTime]
  );
  const utangCharged = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS total
     FROM utang_transactions
     WHERE type = 'charge' AND created_at BETWEEN $1 AND $2`,
    [startTime, endTime]
  );
  const cashExpenses = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS total
     FROM expenses WHERE created_at BETWEEN $1 AND $2 AND (payment_method = 'cash' OR payment_method IS NULL)`,
    [expStart, endTime]
  );
  const gcashExpenses = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS total
     FROM expenses WHERE created_at BETWEEN $1 AND $2 AND payment_method = 'gcash'`,
    [expStart, endTime]
  );
  const totalExpenses = Number(cashExpenses.rows[0].total) + Number(gcashExpenses.rows[0].total);

  // No starting cash: expected is just today's actual cash sales
  // (cash sales + cash utang payments). Opening is always 0 — the user
  // counts the drawer every morning and takes the cash to their wallet,
  // so nothing carries over. `openingCash` param is kept for compat but ignored.
  void openingCash;
  const expectedCash =
    Number(cashSales.rows[0].total) +
    Number(cashUtangPayments.rows[0].total);
  const expectedGcash =
    Number(gcashSales.rows[0].total) +
    Number(gcashUtangPayments.rows[0].total);

  const cashInHand =
    expectedCash - Number(cashExpenses.rows[0].total);
  const gcashInHand =
    expectedGcash - Number(gcashExpenses.rows[0].total);

  return {
    cash_sales: Number(cashSales.rows[0].total),
    gcash_sales: Number(gcashSales.rows[0].total),
    cash_utang_payments: Number(cashUtangPayments.rows[0].total),
    gcash_utang_payments: Number(gcashUtangPayments.rows[0].total),
    utang_charged: Number(utangCharged.rows[0].total),
    cash_expenses: Number(cashExpenses.rows[0].total),
    gcash_expenses: Number(gcashExpenses.rows[0].total),
    expenses: totalExpenses,
    // Expected is total sale for the day (no expense deduction) — used for Today's pending & close Expected
    expected_cash: expectedCash,
    expected_gcash: expectedGcash,
    // Actual drawer with expenses — used for counted KPI via closed logic, kept for legacy
    total_cash: cashInHand,
    total_gcash: gcashInHand,
  };
}

function manilaToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
}

function manilaDayBounds(dateStr) {
  const start = new Date(`${dateStr}T00:00:00+08:00`);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);
  return { start, end };
}

function manilaRangeBounds(startDateStr, endDateStr) {
  const { start } = manilaDayBounds(startDateStr);
  const { end } = manilaDayBounds(endDateStr);
  return { start, end };
}

function addDaysToManilaDate(dateStr, deltaDays) {
  const d = new Date(`${dateStr}T12:00:00+08:00`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
}

// DATE columns come back from pg as JS Dates at midnight in the DB/server
// timezone, so .toISOString().slice(0,10) shifts a Manila date back one day
// (e.g. Sep 11 00:00+08 -> Sep 10 in UTC). Always format in Asia/Manila.
function dbDateToManila(dateVal) {
  if (dateVal == null) return null;
  if (typeof dateVal === 'string') return dateVal.slice(0, 10);
  return dateVal.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
}

async function ensureTodayShift() {
  const today = manilaToday();
  let result = await pool.query(`SELECT * FROM cash_shifts WHERE shift_date = $1`, [today]);
  if (result.rows.length === 0) {
    // No starting cash / no carry-over: every morning starts at 0.
    // The user counts the actual cash drawer and takes it to their wallet,
    // then the KPI simply accumulates each day's counted actual.
    result = await pool.query(
      `INSERT INTO cash_shifts (shift_date, status, opening_cash) VALUES ($1, 'active', 0) RETURNING *`,
      [today]
    );
  } else if (result.rows[0].opening_cash === null) {
    await pool.query(`UPDATE cash_shifts SET opening_cash = 0 WHERE shift_date = $1 AND opening_cash IS NULL`, [today]);
    result = await pool.query(`SELECT * FROM cash_shifts WHERE shift_date = $1`, [today]);
  } else if (Number(result.rows[0].opening_cash) !== 0 && result.rows[0].status === 'active') {
    // Normalize any legacy carried-over opening back to 0 for active days.
    await pool.query(`UPDATE cash_shifts SET opening_cash = 0 WHERE shift_date = $1 AND status = 'active'`, [today]);
    result = await pool.query(`SELECT * FROM cash_shifts WHERE shift_date = $1`, [today]);
  }
  return result.rows[0];
}

async function freezeStaleShifts() {
  const today = manilaToday();
  const stale = await pool.query(
    `SELECT * FROM cash_shifts WHERE status = 'active' AND shift_date < $1`,
    [today]
  );
  for (const shift of stale.rows) {
    const dateStr = dbDateToManila(shift.shift_date);
    // No starting cash: normalize opening to 0.
    const opening = 0;
    if (shift.opening_cash === null || Number(shift.opening_cash) !== 0) {
      await pool.query(`UPDATE cash_shifts SET opening_cash = 0 WHERE id = $1`, [shift.id]);
    }
    const { start, end } = manilaDayBounds(dateStr);
    const running = await computeExpectedCash(0, start, end);
    await pool.query(
      `UPDATE cash_shifts SET status = 'pending_count', expected_cash = $1, gcash_sales = $2, utang_charged = $3,
        cash_sales = $4, cash_utang_payments = $5, gcash_utang_payments = $6,
        cash_expenses = $7, gcash_expenses = $8, expected_gcash = $9 WHERE id = $10`,
      [running.expected_cash, running.gcash_sales, running.utang_charged,
       running.cash_sales, running.cash_utang_payments, running.gcash_utang_payments,
       running.cash_expenses, running.gcash_expenses, running.expected_gcash, shift.id]
    );
  }
}

app.get('/api/shift/current', requireAuth, async (req, res) => {
  try {
    await ensureTodayShift();
    await freezeStaleShifts();

    const today = manilaToday();
    const { start, end: todayEnd } = manilaDayBounds(today);

    // Wave 0: maintenance tasks first (they touch today's row and stale
    // rows, so everything else waits for them).
    await Promise.all([ensureTodayShift(), freezeStaleShifts()]);

    // Wave 1: today's row / drawer reset / pending list run together.
    const [todayResult, resetAt, pending] = await Promise.all([
      pool.query(
        `SELECT cs.*, u.name AS opened_by_name FROM cash_shifts cs
         LEFT JOIN users u ON u.id = cs.opened_by WHERE shift_date = $1`,
        [today]
      ),
      getDrawerResetAt(),
      pool.query(
        `SELECT cs.*, u.name AS opened_by_name FROM cash_shifts cs
         LEFT JOIN users u ON u.id = cs.opened_by
         WHERE status = 'pending_count' ORDER BY shift_date ASC`
      ),
    ]);
    const shift = todayResult.rows[0];
    const todayStart = start;
    // Reset is date-level for sales (today's sales from 00:00 still count),
    // but expenses before the reset moment are ignored (e.g. a manual
    // "zeroing" entry stays in history without deducting from the drawer).
    const expenseStart = resetAt && resetAt > start ? resetAt : start;

    // Wave 2: every aggregate below only needs `resetAt` / today bounds, so
    // they all fire in a single parallel batch instead of 20+ roundtrips in a row.
    const [running, closedCashSales, closedGcashSales, closedCashPayments, closedGcashPayments,
      closedCashExpenses, closedGcashExpenses, closedCashWithdrawals, closedGcashWithdrawals,
      closedActualRes, todayProfitRes, takenTodayCashRes, takenTodayGcashRes,
      totalGrossProfitRes, totalTakenRes, recentWithdrawals] = await Promise.all([
      computeExpectedCash(shift.opening_cash || 0, start, new Date(), pool, expenseStart),

      // Closed totals: all sales from yesterday and so on (only days already counted as closed)
      // Don't include today's active sales until counted.
      // After a reset there are no closed rows, so old history is ignored while
      // today's sales/expenses from 00:00 still count via `running` above.
      pool.query(`
        SELECT COALESCE(SUM(CASE WHEN s.payment_method='cash' THEN s.total_amount WHEN s.payment_method='split' THEN s.amount_tendered ELSE 0 END),0) AS total
        FROM sales s
        WHERE s.status='completed' AND (s.created_at AT TIME ZONE 'Asia/Manila')::date IN (SELECT shift_date FROM cash_shifts WHERE status='closed')
      `),
      pool.query(`
        SELECT COALESCE(SUM(CASE WHEN s.payment_method='gcash' THEN s.total_amount WHEN s.payment_method='split' THEN COALESCE(s.gcash_amount,0) ELSE 0 END),0) AS total FROM sales s
        WHERE s.status='completed' AND (s.created_at AT TIME ZONE 'Asia/Manila')::date IN (SELECT shift_date FROM cash_shifts WHERE status='closed')
      `),
      pool.query(`
        SELECT COALESCE(SUM(amount),0) AS total FROM utang_transactions
        WHERE type='payment' AND payment_method='cash' AND (created_at AT TIME ZONE 'Asia/Manila')::date IN (SELECT shift_date FROM cash_shifts WHERE status='closed')
      `),
      pool.query(`
        SELECT COALESCE(SUM(amount),0) AS total FROM utang_transactions
        WHERE type='payment' AND payment_method='gcash' AND (created_at AT TIME ZONE 'Asia/Manila')::date IN (SELECT shift_date FROM cash_shifts WHERE status='closed')
      `),
      pool.query(`
        SELECT COALESCE(SUM(amount),0) AS total FROM expenses
        WHERE (payment_method='cash' OR payment_method IS NULL) AND (created_at AT TIME ZONE 'Asia/Manila')::date IN (SELECT shift_date FROM cash_shifts WHERE status='closed')
          AND ($1::timestamptz IS NULL OR created_at >= $1)
      `, [resetAt]),
      pool.query(`
        SELECT COALESCE(SUM(amount),0) AS total FROM expenses
        WHERE payment_method='gcash' AND (created_at AT TIME ZONE 'Asia/Manila')::date IN (SELECT shift_date FROM cash_shifts WHERE status='closed')
          AND ($1::timestamptz IS NULL OR created_at >= $1)
      `, [resetAt]),
      // Profit withdrawals behave like expenses for the drawer (deduct cash),
      // but live in their own table so profit reports stay correct.
      pool.query(`
        SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals
        WHERE (source_wallet='cash' OR source_wallet IS NULL) AND (created_at AT TIME ZONE 'Asia/Manila')::date IN (SELECT shift_date FROM cash_shifts WHERE status='closed')
          AND ($1::timestamptz IS NULL OR created_at >= $1)
      `, [resetAt]),
      pool.query(`
        SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals
        WHERE source_wallet='gcash' AND (created_at AT TIME ZONE 'Asia/Manila')::date IN (SELECT shift_date FROM cash_shifts WHERE status='closed')
          AND ($1::timestamptz IS NULL OR created_at >= $1)
      `, [resetAt]),
      // KPI accumulates every counted actual: each morning the user counts the
      // drawer and takes it to their wallet, so total = SUM of all closing_cash.
      // opening_cash is always 0 now, so SUM(closing - opening) == SUM(closing)
      // while staying compatible with legacy carried-over rows.
      pool.query(`
        SELECT COUNT(*) AS closed_days,
               COALESCE(SUM(closing_cash - COALESCE(opening_cash, 0)), 0) AS cumulative_net,
               MAX(closed_at) AS last_closed_at
        FROM cash_shifts WHERE status='closed' AND closing_cash IS NOT NULL
      `),
      // Today's gross profit (all completed sales today, Manila time).
      pool.query(
        `SELECT COALESCE(SUM((si.unit_price - COALESCE(si.cost_price, p.cost_price)) * si.quantity),0) AS gross_profit
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
         JOIN products p ON p.id = si.product_id
         WHERE s.created_at >= $1 AND s.created_at < $2`,
        [todayStart, todayEnd]
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals
         WHERE (source_wallet='cash' OR source_wallet IS NULL) AND created_at >= $1 AND created_at < $2`,
        [todayStart, todayEnd]
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals
         WHERE source_wallet='gcash' AND created_at >= $1 AND created_at < $2`,
        [todayStart, todayEnd]
      ),
      // Available-basis is CUMULATIVE, not day-scoped: the owner takes profit
      // home the next morning, so "today's profit - taken today" breaks when
      // the take-home belongs to yesterday's profit (today's Available would
      // be zeroed by a take-home recorded after last night's sales). Cumulative
      // earned vs cumulative taken is timing-independent.
      pool.query(
        `SELECT COALESCE(SUM((si.unit_price - COALESCE(si.cost_price, p.cost_price)) * si.quantity),0) AS gross_profit
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
         JOIN products p ON p.id = si.product_id`
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals`
      ),
      pool.query(
        `SELECT w.*, u.name AS created_by_name FROM profit_withdrawals w
         LEFT JOIN users u ON u.id = w.created_by
         ORDER BY w.created_at DESC LIMIT 10`
      ),
    ]);
    const closedDays = Number(closedActualRes.rows[0].closed_days || 0);
    const hasClosedActual = closedDays > 0;
    let closedTotalCash = hasClosedActual ? Number(closedActualRes.rows[0].cumulative_net) : (Number(closedCashSales.rows[0].total) + Number(closedCashPayments.rows[0].total) - Number(closedCashExpenses.rows[0].total) - Number(closedCashWithdrawals.rows[0].total));
    let closedTotalGcash = Number(closedGcashSales.rows[0].total) + Number(closedGcashPayments.rows[0].total) - Number(closedGcashExpenses.rows[0].total) - Number(closedGcashWithdrawals.rows[0].total);
    let closedCashExpDisplay = Number(closedCashExpenses.rows[0].total);
    let closedGcashExpDisplay = Number(closedGcashExpenses.rows[0].total);
    let closedCashWdDisplay = Number(closedCashWithdrawals.rows[0].total);
    let closedGcashWdDisplay = Number(closedGcashWithdrawals.rows[0].total);

    // Deduct expenses that happened AFTER the last counted time from previous sale (user wants expense to reduce previous sale, not today's pending sales)
    if (hasClosedActual) {
      const lastClosedAt = closedActualRes.rows[0].last_closed_at;
      const lastClosedDateStr = new Date(lastClosedAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
      const isTodayClosed = lastClosedDateStr === today;
      // All post-last-count adjustments only need lastClosedAt — fetch in one wave.
      const [postCashExp, postGcashExp, postCashWd, postGcashWd, postCashTransfersOut, postCashTransfersIn, postGcashTransfersOut, postGcashTransfersIn] = await Promise.all([
        // Cash: deduct ALL post expenses (latest closing is actual, not sum, so remainder + today all deduct)
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE (payment_method='cash' OR payment_method IS NULL) AND created_at > $1`, [lastClosedAt]),
        // GCash: same as cash — deduct ALL post GCash expenses after last count
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE payment_method='gcash' AND created_at > $1`, [lastClosedAt]),
        // Profit withdrawals after the last count: deduct like expenses.
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals WHERE (source_wallet='cash' OR source_wallet IS NULL) AND created_at > $1`, [lastClosedAt]),
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals WHERE source_wallet='gcash' AND created_at > $1`, [lastClosedAt]),
        // Money transfers: affect counted totals (previous sale)
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM money_transfers WHERE from_wallet='cash' AND created_at > $1`, [lastClosedAt]),
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM money_transfers WHERE to_wallet='cash' AND created_at > $1`, [lastClosedAt]),
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM money_transfers WHERE from_wallet='gcash' AND created_at > $1`, [lastClosedAt]),
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM money_transfers WHERE to_wallet='gcash' AND created_at > $1`, [lastClosedAt]),
      ]);
      const postCash = Number(postCashExp.rows[0].total);
      const postGcash = Number(postGcashExp.rows[0].total);
      const postCashWdTotal = Number(postCashWd.rows[0].total);
      const postGcashWdTotal = Number(postGcashWd.rows[0].total);
      // The "today-only" breakdown queries are conditional — but they only
      // depend on what we just fetched, so gather the needed ones together.
      const needToday = !isTodayClosed && (postCash || postGcash || postCashWdTotal || postGcashWdTotal);
      const [postCashTodayExp, postGcashTodayExp, postCashWdToday, postGcashWdToday] = needToday
        ? await Promise.all([
            pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE (payment_method='cash' OR payment_method IS NULL) AND (created_at AT TIME ZONE 'Asia/Manila')::date = $1 AND created_at > $2`, [today, lastClosedAt]),
            pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE payment_method='gcash' AND (created_at AT TIME ZONE 'Asia/Manila')::date = $1 AND created_at > $2`, [today, lastClosedAt]),
            pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals WHERE (source_wallet='cash' OR source_wallet IS NULL) AND (created_at AT TIME ZONE 'Asia/Manila')::date = $1 AND created_at > $2`, [today, lastClosedAt]),
            pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals WHERE source_wallet='gcash' AND (created_at AT TIME ZONE 'Asia/Manila')::date = $1 AND created_at > $2`, [today, lastClosedAt]),
          ])
        : [{ rows: [{ total: 0 }] }, { rows: [{ total: 0 }] }, { rows: [{ total: 0 }] }, { rows: [{ total: 0 }] }];

      if (postCash) {
        closedTotalCash -= postCash;
        if (!isTodayClosed) closedCashExpDisplay += Number(postCashTodayExp.rows[0].total);
      }
      if (postGcash) {
        closedTotalGcash -= postGcash;
        if (!isTodayClosed) closedGcashExpDisplay += Number(postGcashTodayExp.rows[0].total);
      }
      if (postCashWdTotal) {
        closedTotalCash -= postCashWdTotal;
        if (!isTodayClosed) closedCashWdDisplay += Number(postCashWdToday.rows[0].total);
      }
      if (postGcashWdTotal) {
        closedTotalGcash -= postGcashWdTotal;
        if (!isTodayClosed) closedGcashWdDisplay += Number(postGcashWdToday.rows[0].total);
      }
      const netCashTransfer = Number(postCashTransfersIn.rows[0].total) - Number(postCashTransfersOut.rows[0].total);
      const netGcashTransfer = Number(postGcashTransfersIn.rows[0].total) - Number(postGcashTransfersOut.rows[0].total);
      closedTotalCash += netCashTransfer;
      closedTotalGcash += netGcashTransfer;
    } else {
      // No counted day yet: KPI is 0 - today's pending expenses (so expense still deducts)
      const todayCashExp = Number(running.cash_expenses ?? 0);
      const todayGcashExp = Number(running.gcash_expenses ?? 0);
      if (todayCashExp) { closedTotalCash -= todayCashExp; closedCashExpDisplay += todayCashExp; }
      if (todayGcashExp) { closedTotalGcash -= todayGcashExp; closedGcashExpDisplay += todayGcashExp; }
      // Today's withdrawals + transfers only need the date — one parallel wave.
      const [todayCashWd, todayGcashWd, todayCashTransOut, todayCashTransIn, todayGcashTransOut, todayGcashTransIn] = await Promise.all([
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals WHERE (source_wallet='cash' OR source_wallet IS NULL) AND (created_at AT TIME ZONE 'Asia/Manila')::date = $1`, [today]),
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM profit_withdrawals WHERE source_wallet='gcash' AND (created_at AT TIME ZONE 'Asia/Manila')::date = $1`, [today]),
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM money_transfers WHERE from_wallet='cash' AND (created_at AT TIME ZONE 'Asia/Manila')::date = $1`, [today]),
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM money_transfers WHERE to_wallet='cash' AND (created_at AT TIME ZONE 'Asia/Manila')::date = $1`, [today]),
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM money_transfers WHERE from_wallet='gcash' AND (created_at AT TIME ZONE 'Asia/Manila')::date = $1`, [today]),
        pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM money_transfers WHERE to_wallet='gcash' AND (created_at AT TIME ZONE 'Asia/Manila')::date = $1`, [today]),
      ]);
      if (Number(todayCashWd.rows[0].total)) { closedTotalCash -= Number(todayCashWd.rows[0].total); closedCashWdDisplay += Number(todayCashWd.rows[0].total); }
      if (Number(todayGcashWd.rows[0].total)) { closedTotalGcash -= Number(todayGcashWd.rows[0].total); closedGcashWdDisplay += Number(todayGcashWd.rows[0].total); }
      closedTotalCash += Number(todayCashTransIn.rows[0].total) - Number(todayCashTransOut.rows[0].total);
      closedTotalGcash += Number(todayGcashTransIn.rows[0].total) - Number(todayGcashTransOut.rows[0].total);
    }

    const todayGrossProfit = Number(todayProfitRes.rows[0].gross_profit);
    const takenTodayCash = Number(takenTodayCashRes.rows[0].total);
    const takenTodayGcash = Number(takenTodayGcashRes.rows[0].total);
    const totalGrossProfit = Number(totalGrossProfitRes.rows[0].gross_profit);
    const totalTaken = Number(totalTakenRes.rows[0].total);

    const closed = {
      cash_sales: Number(closedCashSales.rows[0].total),
      gcash_sales: Number(closedGcashSales.rows[0].total),
      cash_utang_payments: Number(closedCashPayments.rows[0].total),
      gcash_utang_payments: Number(closedGcashPayments.rows[0].total),
      cash_expenses: closedCashExpDisplay,
      gcash_expenses: closedGcashExpDisplay,
      cash_withdrawals: closedCashWdDisplay,
      gcash_withdrawals: closedGcashWdDisplay,
      total_cash: closedTotalCash,
      total_gcash: closedTotalGcash,
      closed_days: closedDays,
    };

    const profit = {
      today_gross: todayGrossProfit,
      taken_today_cash: takenTodayCash,
      taken_today_gcash: takenTodayGcash,
      taken_today_total: takenTodayCash + takenTodayGcash,
      total_gross: totalGrossProfit,
      taken_total: totalTaken,
      available_total: Math.max(totalGrossProfit - totalTaken, 0),
    };

    res.json({ shift, running, pending: pending.rows, closed, profit, withdrawals: recentWithdrawals.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load current shift' });
  }
});

// Deprecated: starting cash was removed. Every day starts at 0 and the KPI
// just accumulates each counted actual. Kept for old clients — always
// normalizes today's opening to 0 instead of storing a value.
app.post('/api/shift/opening-cash', requireAuth, async (req, res) => {
  try {
    const today = manilaToday();
    const result = await pool.query(
      `UPDATE cash_shifts SET opening_cash = 0, opened_by = $1
       WHERE shift_date = $2 AND status = 'active' RETURNING *`,
      [req.user.id, today]
    );
    if (result.rows.length === 0) {
      return res.status(400).json({ error: "Today's shift is not active" });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to set opening cash' });
  }
});

// Reset Cash Drawer to zero: clears all shift history and records a baseline
// timestamp. Drawer KPIs ignore everything created before the reset moment
// (including any manual "zeroing" expense made earlier today). Sales, expenses,
// transfers and profit-withdrawal records are kept in history; only the drawer
// baseline resets.
app.post('/api/shift/reset', requireAuth, requireRole('owner'), async (req, res) => {
  try {
    await pool.query(`DELETE FROM cash_shifts`);
    await pool.query(`INSERT INTO drawer_resets DEFAULT VALUES`);
    const today = manilaToday();
    const result = await pool.query(
      `INSERT INTO cash_shifts (shift_date, status, opening_cash) VALUES ($1, 'active', 0) RETURNING *`,
      [today]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to reset cash drawer' });
  }
});

async function getDrawerResetAt(client = pool) {
  try {
    const r = await client.query(`SELECT MAX(reset_at) AS reset_at FROM drawer_resets`);
    return r.rows[0]?.reset_at ? new Date(r.rows[0].reset_at) : null;
  } catch {
    return null;
  }
}

app.post('/api/shift/:id/close', requireAuth, async (req, res) => {
  const { closing_cash, notes } = req.body;
  if (closing_cash === undefined || Number(closing_cash) < 0) {
    return res.status(400).json({ error: 'Enter a valid closing cash amount' });
  }
  try {
    const shiftResult = await pool.query(`SELECT * FROM cash_shifts WHERE id = $1`, [req.params.id]);
    if (shiftResult.rows.length === 0) return res.status(404).json({ error: 'Shift not found' });
    const shift = shiftResult.rows[0];
    if (shift.status === 'closed') return res.status(400).json({ error: 'Shift already closed' });

    const dateStr = dbDateToManila(shift.shift_date);
    const resetAt = await getDrawerResetAt();
    let breakdown;
    if (shift.status === 'active') {
      const { start } = manilaDayBounds(dateStr);
      const expenseStart = resetAt && resetAt > start ? resetAt : start;
      breakdown = await computeExpectedCash(shift.opening_cash || 0, start, new Date(), pool, expenseStart);
    } else {
      // pending_count: prefer frozen values, backfill missing pieces from full-day recompute
      const { start, end } = manilaDayBounds(dateStr);
      const expenseStart = resetAt && resetAt > start ? resetAt : start;
      const full = await computeExpectedCash(shift.opening_cash || 0, start, end, pool, expenseStart);
      breakdown = {
        expected_cash: shift.expected_cash ?? full.expected_cash,
        gcash_sales: shift.gcash_sales ?? full.gcash_sales,
        utang_charged: shift.utang_charged ?? full.utang_charged,
        cash_sales: shift.cash_sales ?? full.cash_sales,
        cash_utang_payments: shift.cash_utang_payments ?? full.cash_utang_payments,
        gcash_utang_payments: shift.gcash_utang_payments ?? full.gcash_utang_payments,
        cash_expenses: shift.cash_expenses ?? full.cash_expenses,
        gcash_expenses: shift.gcash_expenses ?? full.gcash_expenses,
        expected_gcash: shift.expected_gcash ?? full.expected_gcash,
      };
    }

    const difference = Number(closing_cash) - Number(breakdown.expected_cash);
    const result = await pool.query(
      `UPDATE cash_shifts
       SET closed_by = $1, closing_cash = $2, expected_cash = $3, difference = $4,
           gcash_sales = $5, utang_charged = $6, status = 'closed', closed_at = NOW(), notes = $7,
           cash_sales = $8, cash_utang_payments = $9, gcash_utang_payments = $10,
           cash_expenses = $11, gcash_expenses = $12, expected_gcash = $13
       WHERE id = $14 RETURNING *`,
      [req.user.id, closing_cash, breakdown.expected_cash, difference,
       breakdown.gcash_sales, breakdown.utang_charged, notes || null,
       breakdown.cash_sales, breakdown.cash_utang_payments, breakdown.gcash_utang_payments,
       breakdown.cash_expenses, breakdown.gcash_expenses, breakdown.expected_gcash, shift.id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to close shift' });
  }
});

// Enrich a closed shift with full-day breakdown (debt from credit + GCash paid).
// Uses stored snapshot when present, otherwise recomputes from sales/utang/expenses.
// Always attaches that day's profit withdrawals (owner's take-home, not an expense).
async function enrichShiftRow(shift) {
  const attachWithdrawals = async (row) => {
    try {
      const dateStr = dbDateToManila(row.shift_date);
      const { start, end } = manilaDayBounds(dateStr);
      const wd = await pool.query(
        `SELECT COALESCE(SUM(amount) FILTER (WHERE source_wallet = 'cash' OR source_wallet IS NULL), 0) AS cash_wd,
                COALESCE(SUM(amount) FILTER (WHERE source_wallet = 'gcash'), 0) AS gcash_wd
         FROM profit_withdrawals WHERE created_at >= $1 AND created_at < $2`,
        [start, end]
      );
      const cashWd = Number(wd.rows[0].cash_wd);
      const gcashWd = Number(wd.rows[0].gcash_wd);
      return { ...row, cash_withdrawals: cashWd, gcash_withdrawals: gcashWd, profit_taken: cashWd + gcashWd };
    } catch {
      return { ...row, cash_withdrawals: 0, gcash_withdrawals: 0, profit_taken: 0 };
    }
  };
  const needsCompute =
    shift.cash_sales == null || shift.cash_utang_payments == null ||
    shift.gcash_utang_payments == null || shift.cash_expenses == null ||
    shift.gcash_expenses == null || shift.expected_gcash == null;
  if (!needsCompute) {
    const gcashReceived = Number(shift.gcash_sales || 0) + Number(shift.gcash_utang_payments || 0);
    return attachWithdrawals({
      ...shift,
      gcash_received: gcashReceived,
      gcash_in_hand: gcashReceived - Number(shift.gcash_expenses || 0),
    });
  }
  try {
    const dateStr = dbDateToManila(shift.shift_date);
    const { start, end } = manilaDayBounds(dateStr);
    const full = await computeExpectedCash(shift.opening_cash || 0, start, end);
    const gcashReceived = full.gcash_sales + full.gcash_utang_payments;
    return attachWithdrawals({
      ...shift,
      cash_sales: shift.cash_sales ?? full.cash_sales,
      cash_utang_payments: shift.cash_utang_payments ?? full.cash_utang_payments,
      gcash_sales: shift.gcash_sales ?? full.gcash_sales,
      gcash_utang_payments: shift.gcash_utang_payments ?? full.gcash_utang_payments,
      utang_charged: shift.utang_charged ?? full.utang_charged,
      cash_expenses: shift.cash_expenses ?? full.cash_expenses,
      gcash_expenses: shift.gcash_expenses ?? full.gcash_expenses,
      expected_gcash: shift.expected_gcash ?? full.expected_gcash,
      gcash_received: gcashReceived,
      gcash_in_hand: gcashReceived - (Number(shift.gcash_expenses ?? full.gcash_expenses)),
    });
  } catch {
    return attachWithdrawals(shift);
  }
}

app.get('/api/shift/history', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT cs.*, u1.name AS opened_by_name, u2.name AS closed_by_name
       FROM cash_shifts cs
       LEFT JOIN users u1 ON u1.id = cs.opened_by
       LEFT JOIN users u2 ON u2.id = cs.closed_by
       WHERE cs.status = 'closed'
       ORDER BY cs.closed_at DESC
       LIMIT 30`
    );
    const enriched = [];
    for (const row of result.rows) {
      enriched.push(await enrichShiftRow(row));
    }
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load shift history' });
  }
});

// Unified Cash Drawer activity feed — counted days, expenses, money
// transfers and profit take-homes in one paginated, type-filterable list.
// Declared BEFORE /api/shift/:id so 'activity' is never treated as an id.
app.get('/api/shift/activity', requireAuth, async (req, res) => {
  try {
    const validTypes = ['all', 'shift', 'expense', 'transfer', 'withdrawal'];
    const type = validTypes.includes(req.query.type) ? req.query.type : 'all';
    const exportAll = req.query.all === '1';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const offset = exportAll ? 0 : (page - 1) * perPage;

    const union = `(
      SELECT
        'shift' AS type,
          cs.id AS ref_id,
          COALESCE(cs.closed_at, cs.created_at) AS occurred_at,
          cs.shift_date::date AS event_date,
          'Cash counted' AS title,
          'cash' AS wallet,
          cs.closing_cash AS amount,
          cs.difference AS extra,
          cs.notes AS note,
          u2.name AS created_by_name
        FROM cash_shifts cs
        LEFT JOIN users u2 ON u2.id = cs.closed_by
        WHERE cs.status = 'closed'
        UNION ALL
        SELECT 'expense', e.id, e.created_at, NULL::date,
          e.category, COALESCE(e.payment_method, 'cash'),
          e.amount, NULL::numeric, e.description, u.name
        FROM expenses e
        LEFT JOIN users u ON u.id = e.created_by
        UNION ALL
        SELECT
          'transfer', t.id, t.created_at, NULL::date,
          (t.from_wallet || ' -> ' || t.to_wallet), t.from_wallet,
          t.amount, NULL::numeric, t.note, u.name
        FROM money_transfers t
        LEFT JOIN users u ON u.id = t.created_by
        UNION ALL
        SELECT
          'withdrawal', w.id, w.created_at, NULL::date,
          'Profit taken home', COALESCE(w.source_wallet, 'cash'),
          w.amount, NULL::numeric, w.note, u.name
        FROM profit_withdrawals w
        LEFT JOIN users u ON u.id = w.created_by
      ) all_activity`;

    const where = type === 'all' ? '' : ` WHERE all_activity.type = $1`;
    const params = type === 'all' ? [] : [type];

    const totalRes = await pool.query(`SELECT COUNT(*)::int AS n FROM ${union}${where}`, params);
    const total = totalRes.rows[0].n;
    const limitSql = exportAll
      ? 'LIMIT ALL OFFSET 0'
      : `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    const qParams = exportAll ? params : [...params, perPage, offset];
    const rowsRes = await pool.query(
      `SELECT * FROM ${union}${where} ORDER BY occurred_at DESC, ref_id DESC ${limitSql}`,
      qParams
    );

    res.json({
      rows: rowsRes.rows,
      total,
      page: exportAll ? 1 : page,
      per_page: exportAll ? total : perPage,
      pages: exportAll ? 1 : Math.max(1, Math.ceil(total / perPage)),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load drawer activity' });
  }
});

app.get('/api/shift/:id', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT cs.*, u1.name AS opened_by_name, u2.name AS closed_by_name
       FROM cash_shifts cs
       LEFT JOIN users u1 ON u1.id = cs.opened_by
       LEFT JOIN users u2 ON u2.id = cs.closed_by
       WHERE cs.id = $1`,
      [req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Shift not found' });
    res.json(await enrichShiftRow(result.rows[0]));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load shift detail' });
  }
});

// Money transfers: cash <-> gcash (monitoring only, no real bank integration)
app.get('/api/transfers', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT t.*, u.name AS created_by_name
      FROM money_transfers t
      LEFT JOIN users u ON u.id = t.created_by
      ORDER BY t.created_at DESC LIMIT 50
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load transfers' });
  }
});

app.post('/api/transfers', requireAuth, async (req, res) => {
  const { from_wallet, to_wallet, amount, note } = req.body;
  const valid = ['cash','gcash'];
  if (!valid.includes(from_wallet) || !valid.includes(to_wallet)) {
    return res.status(400).json({ error: 'Invalid wallets. Use cash or gcash.' });
  }
  if (from_wallet === to_wallet) {
    return res.status(400).json({ error: 'From and To must be different.' });
  }
  const amt = Number(amount);
  if (!amt || amt <= 0) return res.status(400).json({ error: 'Amount must be > 0' });
  try {
    const result = await pool.query(
      `INSERT INTO money_transfers (from_wallet, to_wallet, amount, note, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [from_wallet, to_wallet, amt, note || null, req.user.id]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create transfer' });
  }
});

// Profit withdrawals: owner takes profit home. Deducts from the Cash Drawer
// (like an expense) but is NEVER counted as an expense in profit reports,
// so Net Profit = Gross − real expenses stays correct.
app.get('/api/profit-withdrawals', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT w.*, u.name AS created_by_name
      FROM profit_withdrawals w
      LEFT JOIN users u ON u.id = w.created_by
      ORDER BY w.created_at DESC LIMIT 50
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load profit withdrawals' });
  }
});

app.post('/api/profit-withdrawals', requireAuth, async (req, res) => {
  const { amount, source_wallet, note } = req.body;
  const wallet = source_wallet === 'gcash' ? 'gcash' : 'cash';
  const amt = Number(amount);
  if (!amt || amt <= 0) return res.status(400).json({ error: 'Amount must be > 0' });
  try {
    const result = await pool.query(
      `INSERT INTO profit_withdrawals (amount, source_wallet, note, created_by) VALUES ($1,$2,$3,$4) RETURNING *`,
      [amt, wallet, note || null, req.user.id]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to record profit withdrawal' });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  startKeepAlive();
});