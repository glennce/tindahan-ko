// Smoke test for GET /api/reports/end-of-day
require('dotenv').config();
const jwt = require('jsonwebtoken');
const pool = require('./db');

const date = process.argv[2] || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });

(async () => {
  try {
    const u = await pool.query(`SELECT id, role FROM users WHERE role = 'owner' ORDER BY id LIMIT 1`);
    if (u.rows.length === 0) {
      console.log('No owner user found — skipping HTTP test');
      process.exit(0);
    }
    const token = jwt.sign({ id: u.rows[0].id, role: u.rows[0].role }, process.env.JWT_SECRET, { expiresIn: '5m' });
    const port = process.env.PORT || 5000;
    const res = await fetch(`http://localhost:${port}/api/reports/end-of-day?date=${date}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const json = await res.json();
    console.log('status', res.status);
    console.log(JSON.stringify(json, null, 2));
    if (!res.ok) process.exitCode = 1;
  } catch (err) {
    console.error('TEST FAILED:', err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
