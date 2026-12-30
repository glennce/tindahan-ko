// Reset store data — keeps `products`, `product_components` and `users`,
// wipes everything else (sales, utang, expenses, drawer, counts, customers).
//
//   node reset_data.js          -> backup only, changes nothing
//   node reset_data.js --yes    -> backup, then delete
//
// The backup is a plain SQL file of INSERTs, so any wiped row can be restored.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const pool = require('./db');

// Delete order: children before parents so foreign keys never block the delete.
const TABLES = [
  'sale_items',
  'utang_transactions',
  'sales',
  'customers',
  'expenses',
  'money_transfers',
  'profit_withdrawals',
  'stock_adjustments',
  'repack_logs',
  'restock_logs',
  'cash_shifts',
  'drawer_resets',
];

// Restore order: parents before children (opposite of the delete order).
const RESTORE_ORDER = [
  'customers',
  'sales',
  'sale_items',
  'utang_transactions',
  'expenses',
  'money_transfers',
  'profit_withdrawals',
  'stock_adjustments',
  'repack_logs',
  'restock_logs',
  'cash_shifts',
  'drawer_resets',
];

const KEEP = ['users', 'products', 'product_components'];

const sqlLiteral = (v) => {
  if (v === null || v === undefined) return 'NULL';
  if (v instanceof Date) return `'${v.toISOString()}'`;
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  const s = v instanceof Buffer ? v.toString('hex') : String(v);
  return `'${s.replace(/'/g, "''")}'`;
};

async function backup(tables) {
  const lines = [
    '-- Backup taken ' + new Date().toISOString(),
    '-- Restore with:  psql <dbname> -f this-file.sql',
    '-- (tables are emitted parents-first so foreign keys stay satisfied;',
    '--  explicit ids are inserted, and sequences are re-aligned at the end)',
    'BEGIN;',
  ];
  let rowsTotal = 0;
  for (const table of tables) {
    const r = await pool.query(`SELECT * FROM "${table}"`);
    if (r.rows.length === 0) continue;
    rowsTotal += r.rows.length;
    const cols = Object.keys(r.rows[0]);
    lines.push(`\n-- ${table} (${r.rows.length} rows)`);
    for (const row of r.rows) {
      lines.push(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols
          .map((c) => sqlLiteral(row[c]))
          .join(', ')});`
      );
    }
  }
  // Re-align serial sequences so restored ids don't collide with new rows.
  for (const table of tables) {
    const seq = await pool.query(
      `SELECT column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'id'`,
      [table]
    );
    if (seq.rows[0]?.column_default?.startsWith('nextval')) {
      lines.push(`SELECT setval('${table}', COALESCE((SELECT MAX(id) FROM "${table}"), 1), true);`);
    }
  }
  lines.push('\nCOMMIT;');
  const file = path.join(__dirname, `backup-data-${new Date().toISOString().slice(0, 10)}.sql`);
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  return { file, rowsTotal };
}

(async () => {
  const apply = process.argv.includes('--yes');
  const { file, rowsTotal } = await backup(RESTORE_ORDER);
  const counts = {};
  for (const t of [...TABLES, ...KEEP]) {
    const r = await pool.query(`SELECT COUNT(*) AS n FROM "${t}"`);
    counts[t] = Number(r.rows[0].n);
  }
  console.log('Backup written:', file, `(${rowsTotal} rows)`);
  for (const t of TABLES) console.log(`  ${t.padEnd(22)} ${counts[t]} rows -> will be wiped`);
  for (const t of KEEP) console.log(`  ${t.padEnd(22)} ${counts[t]} rows -> KEPT`);

  if (!apply) {
    console.log('\nDry run only — nothing deleted. Re-run with --yes to reset.');
    await pool.end();
    return;
  }

  await pool.query(`TRUNCATE TABLE ${TABLES.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY`);
  console.log('\nReset complete.');
  for (const t of [...TABLES, ...KEEP]) {
    const r = await pool.query(`SELECT COUNT(*) AS n FROM "${t}"`);
    console.log(`  ${t.padEnd(22)} ${r.rows[0].n} rows`);
  }
  await pool.end();
})().catch(async (e) => {
  console.error('FAILED:', e.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
