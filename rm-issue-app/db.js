// Database layer. Works with:
//   - Postgres (e.g. Neon free plan) when DATABASE_URL is set
//   - a local SQLite file otherwise (data/app.db)
// Queries use "?" placeholders; they are converted for Postgres.

const path = require('path');
const fs = require('fs');

const SCHEMA = (pg) => {
  const id = pg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const real = pg ? 'DOUBLE PRECISION' : 'REAL';
  const big = pg ? 'BIGINT' : 'INTEGER';
  return [
    `CREATE TABLE IF NOT EXISTS users (
      id ${id}, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL,
      role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at ${big} NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS materials (
      id ${id}, name TEXT NOT NULL UNIQUE, unit TEXT NOT NULL DEFAULT 'kg', active INTEGER NOT NULL DEFAULT 1)`,
    `CREATE TABLE IF NOT EXISTS products (
      id ${id}, category TEXT NOT NULL, name TEXT NOT NULL, size TEXT NOT NULL DEFAULT '', format_no TEXT NOT NULL DEFAULT '',
      std_weight_g ${real}, active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS bom_lines (
      id ${id}, product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      material_id INTEGER NOT NULL REFERENCES materials(id), sort INTEGER NOT NULL DEFAULT 0,
      qty_per_1000 ${real} NOT NULL DEFAULT 0, wastage_pct ${real} NOT NULL DEFAULT 0,
      gsm TEXT NOT NULL DEFAULT '', width_mm TEXT NOT NULL DEFAULT '', width_m ${real}, length_m ${real})`,
    `CREATE TABLE IF NOT EXISTS slips (
      id ${id}, slip_no TEXT NOT NULL UNIQUE, product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      category TEXT NOT NULL, product_name TEXT NOT NULL, size TEXT NOT NULL DEFAULT '', format_no TEXT NOT NULL DEFAULT '',
      std_weight_g ${real}, planned_qty INTEGER NOT NULL, slip_date TEXT NOT NULL, shift TEXT NOT NULL DEFAULT '',
      time_of_issue TEXT NOT NULL DEFAULT '', machine TEXT NOT NULL DEFAULT '', issued_from TEXT NOT NULL DEFAULT '',
      brand_sku TEXT NOT NULL DEFAULT '', batch_no TEXT NOT NULL DEFAULT '', operator TEXT NOT NULL DEFAULT '',
      good_pcs INTEGER, rejected_pcs INTEGER, remarks TEXT NOT NULL DEFAULT '',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS slip_lines (
      id ${id}, slip_id INTEGER NOT NULL REFERENCES slips(id) ON DELETE CASCADE, sr INTEGER NOT NULL,
      material_name TEXT NOT NULL, unit TEXT NOT NULL, gsm TEXT NOT NULL DEFAULT '', width_mm TEXT NOT NULL DEFAULT '',
      roll_lot TEXT NOT NULL DEFAULT '', qty_required ${real}, qty_issued ${real}, qty_returned ${real}, qty_waste ${real},
      remarks TEXT NOT NULL DEFAULT '', std_per_pc ${real}, wastage_pct ${real})`,
    `CREATE TABLE IF NOT EXISTS audit_log (
      id ${id}, at TEXT NOT NULL, user_id INTEGER, username TEXT NOT NULL DEFAULT '', slip_id INTEGER, slip_no TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL, details TEXT NOT NULL DEFAULT '')`,
    // Masters picked from dropdowns on the production order.
    `CREATE TABLE IF NOT EXISTS machines (id ${id}, name TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1)`,
    `CREATE TABLE IF NOT EXISTS skus (
      id ${id}, code TEXT NOT NULL UNIQUE, brand TEXT NOT NULL DEFAULT '', product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      active INTEGER NOT NULL DEFAULT 1)`,
    // Issue and return slips: many per production order (slips = production orders).
    `CREATE TABLE IF NOT EXISTS movements (
      id ${id}, doc_no TEXT NOT NULL UNIQUE, order_id INTEGER NOT NULL REFERENCES slips(id) ON DELETE CASCADE,
      type TEXT NOT NULL, doc_date TEXT NOT NULL, doc_time TEXT NOT NULL DEFAULT '', person TEXT NOT NULL DEFAULT '',
      remarks TEXT NOT NULL DEFAULT '', created_by INTEGER, created_at TEXT NOT NULL,
      cancelled_at TEXT, cancelled_by INTEGER, cancel_reason TEXT)`,
    `CREATE TABLE IF NOT EXISTS movement_lines (
      id ${id}, movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE, order_line_id INTEGER NOT NULL,
      material_name TEXT NOT NULL, unit TEXT NOT NULL, roll_lot TEXT NOT NULL DEFAULT '', qty ${real} NOT NULL,
      remarks TEXT NOT NULL DEFAULT '')`,
    // Every change to an issue / return slip: who, when, why and what changed.
    `CREATE TABLE IF NOT EXISTS movement_edits (
      id ${id}, movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE, edited_by INTEGER, edited_at TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '', changes TEXT NOT NULL DEFAULT '')`,
    `CREATE INDEX IF NOT EXISTS move_edits ON movement_edits(movement_id)`,
    `CREATE INDEX IF NOT EXISTS mov_order ON movements(order_id)`,
    `CREATE INDEX IF NOT EXISTS movl_mov ON movement_lines(movement_id)`,
    `CREATE INDEX IF NOT EXISTS movl_line ON movement_lines(order_line_id)`,
    `CREATE INDEX IF NOT EXISTS audit_slip ON audit_log(slip_id)`,
    `CREATE INDEX IF NOT EXISTS bom_product ON bom_lines(product_id)`,
    `CREATE INDEX IF NOT EXISTS lines_slip ON slip_lines(slip_id)`,
  ];
};

// Columns added after the first version (safe to run every start).
const MIGRATIONS = (pg) => [
  `ALTER TABLE bom_lines ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}width_m ${pg ? 'DOUBLE PRECISION' : 'REAL'}`,
  `ALTER TABLE bom_lines ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}length_m ${pg ? 'DOUBLE PRECISION' : 'REAL'}`,
  // Per-piece BOM rate copied onto each slip line, so reconciliation stays right after the BOM changes.
  `ALTER TABLE slip_lines ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}std_per_pc ${pg ? 'DOUBLE PRECISION' : 'REAL'}`,
  `ALTER TABLE slip_lines ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}wastage_pct ${pg ? 'DOUBLE PRECISION' : 'REAL'}`,
  `ALTER TABLE slip_lines ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}material_id INTEGER`,
  `ALTER TABLE slips ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}updated_at TEXT`,
  `ALTER TABLE slips ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}cancelled_at TEXT`,
  `ALTER TABLE slips ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}cancelled_by INTEGER`,
  `ALTER TABLE slips ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}cancel_reason TEXT`,
  // Extra % added on top of Qty required to get Qty to issue (kept per slip).
  `ALTER TABLE slips ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}extra_pct ${pg ? 'DOUBLE PRECISION' : 'REAL'}`,
  `ALTER TABLE slips ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}machine_id INTEGER`,
  `ALTER TABLE slips ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}sku_id INTEGER`,
  `ALTER TABLE movements ADD COLUMN ${pg ? 'IF NOT EXISTS ' : ''}edit_count INTEGER NOT NULL DEFAULT 0`,
];
// Roles: the first version had admin/staff only.
const ROLE_FIXES = [`UPDATE users SET role = 'plant_manager' WHERE role = 'staff'`];

const TABLES = ['settings', 'users', 'materials', 'products', 'bom_lines', 'machines', 'skus', 'slips', 'slip_lines',
  'movements', 'movement_lines', 'movement_edits', 'audit_log'];

// Postgres returns COUNT/BIGINT as strings — turn numeric-looking id/count fields into numbers.
const NUMERIC_KEYS = new Set(['n', 'm', 'used', 'bom_count', 'expires_at', 'id', 'line_count', 'order_id', 'order_line_id', 'movement_id', 'edit_count']);
function fixRow(r) {
  if (!r) return r;
  for (const k of Object.keys(r)) if (NUMERIC_KEYS.has(k) && typeof r[k] === 'string') r[k] = Number(r[k]);
  return r;
}

async function open() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
      max: 5,
    });
    // Neon closes idle connections; without this an idle-connection error would stop the app.
    pool.on('error', (e) => console.error('Database connection dropped (will reconnect):', e.message));
    const conv = (sql) => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };
    const make = (runner) => ({
      all: async (sql, p = []) => (await runner.query(conv(sql), p)).rows.map(fixRow),
      get: async (sql, p = []) => fixRow((await runner.query(conv(sql), p)).rows[0]),
      run: async (sql, p = []) => {
        const r = await runner.query(conv(sql), p);
        return { changes: r.rowCount, id: r.rows[0] ? Number(r.rows[0].id) : undefined };
      },
    });
    const api = make(pool);
    api.kind = 'postgres';
    api.tx = async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(make(client));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally { client.release(); }
    };
    for (const s of SCHEMA(true)) await pool.query(s);
    for (const s of MIGRATIONS(true)) await pool.query(s);
    await pool.query('ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check');
    for (const s of ROLE_FIXES) await pool.query(s);
    return api;
  }

  let Database;
  try { Database = require('better-sqlite3'); }
  catch (e) {
    throw new Error('DATABASE_URL is not set. On Render, add DATABASE_URL (your Neon connection string) under Environment, then redeploy.');
  }
  const file = process.env.DB_PATH || path.join(__dirname, 'data', 'app.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  for (const s of SCHEMA(false)) db.exec(s);
  for (const s of MIGRATIONS(false)) { try { db.exec(s); } catch (e) { /* column already there */ } }
  // SQLite can't drop a CHECK rule, so rebuild the users table once if it still limits roles to admin/staff.
  const usersSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'users'").get() || {}).sql || '';
  if (/CHECK\s*\(\s*role/i.test(usersSql)) {
    db.pragma('foreign_keys = OFF');
    db.exec(`BEGIN;
      CREATE TABLE users_new (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
      INSERT INTO users_new SELECT id, username, name, password_hash, role, active, created_at FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
      COMMIT;`);
    db.pragma('foreign_keys = ON');
  }
  for (const s of ROLE_FIXES) db.exec(s);
  const api = {
    kind: 'sqlite',
    all: async (sql, p = []) => db.prepare(sql).all(...p),
    get: async (sql, p = []) => db.prepare(sql).get(...p),
    run: async (sql, p = []) => {
      const st = db.prepare(sql);
      if (/\bRETURNING\b/i.test(sql)) { const row = st.get(...p); return { changes: row ? 1 : 0, id: row && row.id }; }
      const r = st.run(...p);
      return { changes: r.changes, id: Number(r.lastInsertRowid) };
    },
  };
  // better-sqlite3 is synchronous, so a transaction of awaited calls cannot interleave with other requests.
  api.tx = async (fn) => {
    db.exec('BEGIN');
    try { const out = await fn(api); db.exec('COMMIT'); return out; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  return api;
}

module.exports = { open, TABLES };
