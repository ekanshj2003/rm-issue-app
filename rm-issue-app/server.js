// RM Issue Slip app — MUMUKSH IMPEX LLP
// Admin keeps the BOM master (hidden from staff); staff create RM Issue Slips
// whose "Qty required" column is calculated from the BOM.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'app.db');
const SESSION_DAYS = 7;

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ---------- Schema ----------
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','staff')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  unit TEXT NOT NULL DEFAULT 'kg',
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  name TEXT NOT NULL,
  size TEXT NOT NULL DEFAULT '',
  format_no TEXT NOT NULL DEFAULT '',
  std_weight_g REAL,
  active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS bom_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  material_id INTEGER NOT NULL REFERENCES materials(id),
  sort INTEGER NOT NULL DEFAULT 0,
  qty_per_1000 REAL NOT NULL DEFAULT 0,
  wastage_pct REAL NOT NULL DEFAULT 0,
  gsm TEXT NOT NULL DEFAULT '',
  width_mm TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS slips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slip_no TEXT NOT NULL UNIQUE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  category TEXT NOT NULL,
  product_name TEXT NOT NULL,
  size TEXT NOT NULL DEFAULT '',
  format_no TEXT NOT NULL DEFAULT '',
  std_weight_g REAL,
  planned_qty INTEGER NOT NULL,
  slip_date TEXT NOT NULL,
  shift TEXT NOT NULL DEFAULT '',
  time_of_issue TEXT NOT NULL DEFAULT '',
  machine TEXT NOT NULL DEFAULT '',
  issued_from TEXT NOT NULL DEFAULT '',
  brand_sku TEXT NOT NULL DEFAULT '',
  batch_no TEXT NOT NULL DEFAULT '',
  operator TEXT NOT NULL DEFAULT '',
  good_pcs INTEGER,
  rejected_pcs INTEGER,
  remarks TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS slip_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slip_id INTEGER NOT NULL REFERENCES slips(id) ON DELETE CASCADE,
  sr INTEGER NOT NULL,
  material_name TEXT NOT NULL,
  unit TEXT NOT NULL,
  gsm TEXT NOT NULL DEFAULT '',
  width_mm TEXT NOT NULL DEFAULT '',
  roll_lot TEXT NOT NULL DEFAULT '',
  qty_required REAL,
  qty_issued REAL,
  qty_returned REAL,
  qty_waste REAL,
  remarks TEXT NOT NULL DEFAULT ''
);
`);

// ---------- Defaults ----------
const DEFAULT_SETTINGS = {
  company_name: 'MUMUKSH IMPEX LLP',
  company_line: 'Address  ·  GSTIN  ·  Phone',
  slip_prefix: 'RMI-',
};
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(k, v);
}

if (db.prepare('SELECT COUNT(*) n FROM materials').get().n === 0) {
  const seed = [
    ['Fluff Pulp', 'kg'], ['SAP (Super Absorbent Polymer)', 'kg'], ['Top Sheet Nonwoven (Hydrophilic)', 'kg'],
    ['Back Sheet Nonwoven (Hydrophobic)', 'kg'], ['Upper Tissue (Core Wrap)', 'kg'], ['Lower Tissue (Core Wrap)', 'kg'],
    ['Outer Panel Nonwoven (Hydrophobic)', 'kg'], ['Inner Panel Nonwoven (Hydrophobic)', 'kg'],
    ['Leg cuff nonwoven (hydrophobic)', 'kg'], ['ADL (acquisition layer)', 'kg'], ['PE Film', 'kg'],
    ['Spandex – leg elastic', 'kg'], ['Spandex – waist / belly elastic', 'kg'], ['Hot melt – construction', 'kg'],
    ['Hot melt – elastic', 'kg'], ['Wetness indicator', 'kg'], ['Disposal / rear tape', 'kg'],
    ['Frontal tape / landing zone', 'kg'], ['Side tape / magic tape (hook)', 'kg'], ['Release paper', 'kg'],
    ['Poly bags (printed)', 'pcs'], ['Cartons / master bags', 'pcs'],
  ];
  const ins = db.prepare('INSERT INTO materials (name, unit) VALUES (?, ?)');
  db.transaction(() => seed.forEach(([n, u]) => ins.run(n, u)))();
}

if (db.prepare('SELECT COUNT(*) n FROM users').get().n === 0) {
  const username = process.env.ADMIN_USERNAME || 'admin';
  let password = process.env.ADMIN_PASSWORD;
  if (!password) {
    password = crypto.randomBytes(6).toString('base64url');
    console.log('\n==============================================');
    console.log(` First admin created. Username: ${username}`);
    console.log(` Password: ${password}`);
    console.log(' Log in and change it under "My password".');
    console.log('==============================================\n');
  }
  db.prepare('INSERT INTO users (username, name, password_hash, role) VALUES (?, ?, ?, ?)')
    .run(username, 'Admin', bcrypt.hashSync(password, 10), 'admin');
}

// ---------- Helpers ----------
const getSettings = () =>
  Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(r => [r.key, r.value]));

const num = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v, max = 200) => (v === null || v === undefined ? '' : String(v)).trim().slice(0, max);
const round2 = (n) => Math.round(n * 100) / 100;

function bomFor(productId) {
  return db.prepare(`
    SELECT b.*, m.name AS material_name, m.unit
    FROM bom_lines b JOIN materials m ON m.id = b.material_id
    WHERE b.product_id = ? ORDER BY b.sort, b.id`).all(productId);
}

// Qty required = planned pcs / 1000 × qty per 1000 pcs × (1 + wastage %)
function calcLines(productId, plannedQty) {
  return bomFor(productId).map((b, i) => {
    const raw = (plannedQty / 1000) * b.qty_per_1000 * (1 + (b.wastage_pct || 0) / 100);
    return {
      sr: i + 1,
      material_name: b.material_name,
      unit: b.unit,
      gsm: b.gsm,
      width_mm: b.width_mm,
      // Countable items (pcs / roll) are rounded up to whole numbers.
      qty_required: ['pcs', 'roll'].includes(b.unit) ? Math.ceil(raw - 1e-9) : round2(raw),
    };
  });
}

// ---------- App ----------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '200kb' }));
app.use(cookieParser());
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

// Every state-changing request must be JSON from our own page (blocks simple cross-site form posts).
app.use('/api', (req, res, next) => {
  if (!['GET', 'HEAD'].includes(req.method) && !req.is('application/json')) {
    return res.status(415).json({ error: 'JSON required' });
  }
  next();
});

function auth(req, res, next) {
  const token = req.cookies.sid;
  if (!token) return res.status(401).json({ error: 'Please log in' });
  const row = db.prepare(`
    SELECT u.id, u.username, u.name, u.role, u.active, s.expires_at
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`).get(token);
  if (!row || row.expires_at < Date.now() || !row.active) {
    if (row) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return res.status(401).json({ error: 'Please log in' });
  }
  req.user = { id: row.id, username: row.username, name: row.name, role: row.role };
  next();
}
const adminOnly = (req, res, next) =>
  req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' });

// --- Login with a simple per-IP limit ---
const fails = new Map();
app.post('/api/login', (req, res) => {
  const ip = req.ip;
  const f = fails.get(ip) || { n: 0, until: 0 };
  if (f.until > Date.now()) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(str(req.body.username, 60));
  if (!user || !user.active || !bcrypt.compareSync(String(req.body.password || ''), user.password_hash)) {
    f.n += 1;
    if (f.n >= 10) { f.until = Date.now() + 15 * 60 * 1000; f.n = 0; }
    fails.set(ip, f);
    return res.status(401).json({ error: 'Wrong username or password' });
  }
  fails.delete(ip);
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)')
    .run(token, user.id, Date.now() + SESSION_DAYS * 864e5);
  res.cookie('sid', token, {
    httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: SESSION_DAYS * 864e5,
  });
  res.json({ id: user.id, username: user.username, name: user.name, role: user.role });
});

app.post('/api/logout', (req, res) => {
  if (req.cookies.sid) db.prepare('DELETE FROM sessions WHERE token = ?').run(req.cookies.sid);
  res.clearCookie('sid');
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => res.json(req.user));

app.post('/api/me/password', auth, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!bcrypt.compareSync(String(req.body.current || ''), u.password_hash)) {
    return res.status(400).json({ error: 'Current password is wrong' });
  }
  const next = String(req.body.next || '');
  if (next.length < 6) return res.status(400).json({ error: 'New password needs at least 6 characters' });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(next, 10), u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(u.id, req.cookies.sid);
  res.json({ ok: true });
});

app.get('/api/settings', auth, (req, res) => res.json(getSettings()));

// ================= ADMIN: settings, users, materials, BOM =================
app.put('/api/admin/settings', auth, adminOnly, (req, res) => {
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (k in req.body) up.run(k, str(req.body[k], 300));
  }
  res.json(getSettings());
});

app.get('/api/admin/users', auth, adminOnly, (req, res) => {
  res.json(db.prepare('SELECT id, username, name, role, active, created_at FROM users ORDER BY role, username').all());
});
app.post('/api/admin/users', auth, adminOnly, (req, res) => {
  const username = str(req.body.username, 60);
  const password = String(req.body.password || '');
  const role = req.body.role === 'admin' ? 'admin' : 'staff';
  if (!/^[A-Za-z0-9._-]{3,60}$/.test(username)) return res.status(400).json({ error: 'Username: 3+ letters/numbers, no spaces' });
  if (password.length < 6) return res.status(400).json({ error: 'Password needs at least 6 characters' });
  try {
    const r = db.prepare('INSERT INTO users (username, name, password_hash, role) VALUES (?, ?, ?, ?)')
      .run(username, str(req.body.name, 80), bcrypt.hashSync(password, 10), role);
    res.json({ id: r.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: 'That username already exists' });
  }
});
app.put('/api/admin/users/:id', auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  if (id === req.user.id && (req.body.active === false || req.body.role === 'staff')) {
    return res.status(400).json({ error: "You can't disable or demote your own account" });
  }
  if ('name' in req.body) db.prepare('UPDATE users SET name = ? WHERE id = ?').run(str(req.body.name, 80), id);
  if ('role' in req.body) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(req.body.role === 'admin' ? 'admin' : 'staff', id);
  if ('active' in req.body) {
    db.prepare('UPDATE users SET active = ? WHERE id = ?').run(req.body.active ? 1 : 0, id);
    if (!req.body.active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  }
  if (req.body.password) {
    if (String(req.body.password).length < 6) return res.status(400).json({ error: 'Password needs at least 6 characters' });
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(String(req.body.password), 10), id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  }
  res.json({ ok: true });
});

app.get('/api/admin/materials', auth, adminOnly, (req, res) => {
  res.json(db.prepare(`SELECT m.*, (SELECT COUNT(*) FROM bom_lines b WHERE b.material_id = m.id) AS used
                       FROM materials m ORDER BY m.active DESC, m.name`).all());
});
app.post('/api/admin/materials', auth, adminOnly, (req, res) => {
  const name = str(req.body.name, 120);
  if (!name) return res.status(400).json({ error: 'Material name is required' });
  try {
    const r = db.prepare('INSERT INTO materials (name, unit) VALUES (?, ?)').run(name, str(req.body.unit, 10) || 'kg');
    res.json({ id: r.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: 'That material already exists' });
  }
});
app.put('/api/admin/materials/:id', auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  const m = db.prepare('SELECT * FROM materials WHERE id = ?').get(id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  try {
    db.prepare('UPDATE materials SET name = ?, unit = ?, active = ? WHERE id = ?').run(
      str(req.body.name ?? m.name, 120) || m.name, str(req.body.unit ?? m.unit, 10) || m.unit,
      'active' in req.body ? (req.body.active ? 1 : 0) : m.active, id);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: 'That material name already exists' });
  }
});

app.get('/api/admin/products', auth, adminOnly, (req, res) => {
  const products = db.prepare('SELECT * FROM products ORDER BY active DESC, category, name, size').all();
  for (const p of products) p.bom = bomFor(p.id);
  res.json(products);
});

function saveProduct(id, body) {
  const category = str(body.category, 60);
  const name = str(body.name, 120);
  if (!category || !name) throw new Error('Category and product name are required');
  const lines = Array.isArray(body.bom) ? body.bom : [];
  const fields = [category, name, str(body.size, 20), str(body.format_no, 30), num(body.std_weight_g),
    body.active === false ? 0 : 1];
  return db.transaction(() => {
    if (id) {
      db.prepare(`UPDATE products SET category=?, name=?, size=?, format_no=?, std_weight_g=?, active=?,
                  updated_at=datetime('now') WHERE id=?`).run(...fields, id);
      db.prepare('DELETE FROM bom_lines WHERE product_id = ?').run(id);
    } else {
      id = db.prepare('INSERT INTO products (category, name, size, format_no, std_weight_g, active) VALUES (?,?,?,?,?,?)')
        .run(...fields).lastInsertRowid;
    }
    const ins = db.prepare(`INSERT INTO bom_lines (product_id, material_id, sort, qty_per_1000, wastage_pct, gsm, width_mm)
                            VALUES (?,?,?,?,?,?,?)`);
    lines.forEach((l, i) => {
      const mid = Number(l.material_id);
      if (!db.prepare('SELECT 1 FROM materials WHERE id = ?').get(mid)) throw new Error('Unknown material in BOM');
      ins.run(id, mid, i, num(l.qty_per_1000) || 0, num(l.wastage_pct) || 0, str(l.gsm, 20), str(l.width_mm, 20));
    });
    return id;
  })();
}
app.post('/api/admin/products', auth, adminOnly, (req, res) => {
  try { res.json({ id: saveProduct(null, req.body) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.put('/api/admin/products/:id', auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM products WHERE id = ?').get(id)) return res.status(404).json({ error: 'Not found' });
  try { res.json({ id: saveProduct(id, req.body) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/admin/products/:id', auth, adminOnly, (req, res) => {
  db.prepare('DELETE FROM products WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.get('/api/admin/backup', auth, adminOnly, async (req, res) => {
  const file = path.join(path.dirname(DB_PATH), `backup-${Date.now()}.db`);
  await db.backup(file);
  res.download(file, `rm-issue-backup-${new Date().toISOString().slice(0, 10)}.db`, () => fs.unlink(file, () => {}));
});

app.delete('/api/admin/slips/:id', auth, adminOnly, (req, res) => {
  db.prepare('DELETE FROM slips WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ================= STAFF + ADMIN: products list (no BOM), slips =================
app.get('/api/products', auth, (req, res) => {
  // Only what is needed to pick a product — no BOM figures.
  res.json(db.prepare(`SELECT p.id, p.category, p.name, p.size,
                         (SELECT COUNT(*) FROM bom_lines b WHERE b.product_id = p.id) AS bom_count
                       FROM products p WHERE p.active = 1 ORDER BY p.category, p.name, p.size`).all());
});

app.post('/api/slips/preview', auth, (req, res) => {
  const p = db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(Number(req.body.product_id));
  const planned = Math.round(num(req.body.planned_qty) || 0);
  if (!p) return res.status(400).json({ error: 'Choose a product' });
  if (planned <= 0) return res.status(400).json({ error: 'Enter planned quantity' });
  res.json({ lines: calcLines(p.id, planned) });
});

app.post('/api/slips', auth, (req, res) => {
  const b = req.body;
  const p = db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(Number(b.product_id));
  const planned = Math.round(num(b.planned_qty) || 0);
  if (!p) return res.status(400).json({ error: 'Choose a product' });
  if (planned <= 0) return res.status(400).json({ error: 'Enter planned quantity' });
  const lines = calcLines(p.id, planned);
  if (!lines.length) return res.status(400).json({ error: 'This product has no BOM yet. Ask the admin to add it.' });
  const prefix = getSettings().slip_prefix || 'RMI-';
  const id = db.transaction(() => {
    const last = db.prepare('SELECT MAX(id) m FROM slips').get().m || 0;
    const slipNo = `${prefix}${String(last + 1).padStart(4, '0')}`;
    const sid = db.prepare(`INSERT INTO slips (slip_no, product_id, category, product_name, size, format_no, std_weight_g,
        planned_qty, slip_date, shift, time_of_issue, machine, issued_from, brand_sku, batch_no, operator, created_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      slipNo, p.id, p.category, p.name, p.size, p.format_no, p.std_weight_g, planned,
      str(b.slip_date, 10) || new Date().toISOString().slice(0, 10), str(b.shift, 20), str(b.time_of_issue, 10),
      str(b.machine, 60), str(b.issued_from, 60), str(b.brand_sku, 60), str(b.batch_no, 60), str(b.operator, 80),
      req.user.id).lastInsertRowid;
    const ins = db.prepare(`INSERT INTO slip_lines (slip_id, sr, material_name, unit, gsm, width_mm, qty_required)
                            VALUES (?,?,?,?,?,?,?)`);
    lines.forEach(l => ins.run(sid, l.sr, l.material_name, l.unit, l.gsm, l.width_mm, l.qty_required));
    return sid;
  })();
  res.json({ id });
});

app.get('/api/slips', auth, (req, res) => {
  const q = `%${str(req.query.q, 60)}%`;
  res.json(db.prepare(`SELECT s.id, s.slip_no, s.slip_date, s.shift, s.category, s.product_name, s.size,
                         s.planned_qty, s.machine, u.name AS created_by_name, u.username AS created_by_user
                       FROM slips s LEFT JOIN users u ON u.id = s.created_by
                       WHERE s.slip_no LIKE ? OR s.product_name LIKE ? OR s.machine LIKE ? OR s.batch_no LIKE ?
                       ORDER BY s.id DESC LIMIT 300`).all(q, q, q, q));
});

app.get('/api/slips/:id', auth, (req, res) => {
  const s = db.prepare('SELECT * FROM slips WHERE id = ?').get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Not found' });
  s.lines = db.prepare('SELECT * FROM slip_lines WHERE slip_id = ? ORDER BY sr').all(s.id);
  res.json(s);
});

// Fill in issue details, issued / returned / waste and production after the shift.
// Material list and Qty required stay as calculated from the BOM.
app.put('/api/slips/:id', auth, (req, res) => {
  const id = Number(req.params.id);
  const s = db.prepare('SELECT * FROM slips WHERE id = ?').get(id);
  if (!s) return res.status(404).json({ error: 'Not found' });
  const b = req.body;
  db.transaction(() => {
    db.prepare(`UPDATE slips SET slip_date=?, shift=?, time_of_issue=?, machine=?, issued_from=?, brand_sku=?,
                batch_no=?, operator=?, good_pcs=?, rejected_pcs=?, remarks=? WHERE id=?`).run(
      str(b.slip_date, 10) || s.slip_date, str(b.shift, 20), str(b.time_of_issue, 10), str(b.machine, 60),
      str(b.issued_from, 60), str(b.brand_sku, 60), str(b.batch_no, 60), str(b.operator, 80),
      num(b.good_pcs), num(b.rejected_pcs), str(b.remarks, 1000), id);
    const up = db.prepare(`UPDATE slip_lines SET roll_lot=?, qty_issued=?, qty_returned=?, qty_waste=?, remarks=?
                           WHERE id=? AND slip_id=?`);
    for (const l of Array.isArray(b.lines) ? b.lines : []) {
      up.run(str(l.roll_lot, 60), num(l.qty_issued), num(l.qty_returned), num(l.qty_waste), str(l.remarks, 120),
        Number(l.id), id);
    }
  })();
  res.json({ ok: true });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.listen(PORT, () => console.log(`RM Issue app running on http://localhost:${PORT}`));
