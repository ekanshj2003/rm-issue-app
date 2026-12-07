// RM Issue app — MUMUKSH IMPEX LLP
// Admin keeps the BOM master (hidden from everyone else), the machine and Brand/SKU lists, users and passwords.
// Plant Manager makes production orders (plan per shift), edits them and cancels them before any issue.
// Store Manager issues and takes back material on separate numbered issue / return slips, and enters
// waste and the production report.
// Every change to a slip, BOM or user is written to the activity log.

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const { open, TABLES } = require('./db');

const PORT = process.env.PORT || 3000;
const TZ = 'Asia/Kolkata';

// Who may do what.
const ROLES = {
  admin: { label: 'Admin', perms: ['bom', 'users', 'plan', 'issue', 'cancel', 'delete', 'reconcile', 'unlock', 'see_required', 'reports'] },
  plant_manager: { label: 'Plant Manager', perms: ['plan', 'cancel', 'see_required', 'reports'] },
  store_manager: { label: 'Store Manager', perms: ['issue'] },
};
const can = (user, perm) => !!(ROLES[user.role] && ROLES[user.role].perms.includes(perm));
const SESSION_DAYS = 30;
const MAX_PCS = 10_000_000;
const MAX_QTY = 1_000_000;
const UNITS = ['kg', 'pcs', 'mtr', 'roll'];

const DEFAULT_SETTINGS = {
  company_name: 'MUMUKSH IMPEX LLP',
  company_line: 'Address  ·  GSTIN  ·  Phone',
  slip_prefix: 'PO-',
  extra_issue_pct: '10',
};
const SEED_MATERIALS = [
  ['Fluff Pulp', 'kg'], ['SAP (Super Absorbent Polymer)', 'kg'], ['Top Sheet Nonwoven (Hydrophilic)', 'kg'],
  ['Back Sheet Nonwoven (Hydrophobic)', 'kg'], ['Upper Tissue (Core Wrap)', 'kg'], ['Lower Tissue (Core Wrap)', 'kg'],
  ['Outer Panel Nonwoven (Hydrophobic)', 'kg'], ['Inner Panel Nonwoven (Hydrophobic)', 'kg'],
  ['Leg cuff nonwoven (hydrophobic)', 'kg'], ['ADL (acquisition layer)', 'kg'], ['PE Film', 'kg'],
  ['Spandex – leg elastic', 'kg'], ['Spandex – waist / belly elastic', 'kg'], ['Hot melt – construction', 'kg'],
  ['Hot melt – elastic', 'kg'], ['Wetness indicator', 'kg'], ['Disposal / rear tape', 'kg'],
  ['Frontal tape / landing zone', 'kg'], ['Side tape / magic tape (hook)', 'kg'], ['Release paper', 'kg'],
  ['Poly bags (printed)', 'pcs'], ['Cartons / master bags', 'pcs'],
];

// ---------- Helpers ----------
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 23); // UTC, millisecond precision
const todayIST = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); // YYYY-MM-DD
const num = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v, max = 200) => (v === null || v === undefined ? '' : String(v)).trim().slice(0, max);
// Round half up correctly even when the decimal is stored slightly low (81.305 → 81.31, not 81.30).
const roundTo = (n, d) => { const f = 10 ** d; return Math.round((n + Math.sign(n) * 1e-9) * f) / f; };
const round2 = (n) => roundTo(n, 2);
const round3 = (n) => roundTo(n, 3);
const timeIST = () => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()); // HH:MM, 24-hour
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

// A number field: blank allowed, otherwise 0 … max.
function qty(v, label, max = MAX_QTY, whole = false) {
  const n = num(v);
  if (v !== '' && v !== null && v !== undefined && n === null) throw bad(`${label}: not a number`);
  if (n === null) return null;
  if (n < 0) throw bad(`${label} can't be negative`);
  if (n > max) throw bad(`${label} is too large`);
  if (whole && !Number.isInteger(n)) throw bad(`${label} must be a whole number`);
  return whole ? n : round3(n);
}

async function main() {
  const db = await open();
  console.log(`Database: ${db.kind === 'postgres' ? 'online Postgres (DATABASE_URL)' : 'local file'}`);

  // ---------- Defaults ----------
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', [k, v]);
  }
  // Slip numbers come from a counter that never goes back, so a deleted slip's number is never reused.
  const maxSlip = Number((await db.get('SELECT MAX(id) AS m FROM slips')).m) || 0;
  await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', ['slip_seq', String(maxSlip)]);
  await db.run("UPDATE slips SET updated_at = created_at WHERE updated_at IS NULL");
  await db.run('UPDATE slips SET extra_pct = 0 WHERE extra_pct IS NULL'); // orders made before the extra % existed
  for (const k of ['iss_seq', 'ret_seq']) await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', [k, '0']);
  await db.run("UPDATE slips SET issued_from = 'RM Store' WHERE issued_from = '' OR issued_from IS NULL");

  if (Number((await db.get('SELECT COUNT(*) AS n FROM materials')).n) === 0) {
    for (const [n, u] of SEED_MATERIALS) await db.run('INSERT INTO materials (name, unit) VALUES (?, ?)', [n, u]);
  }
  if (Number((await db.get('SELECT COUNT(*) AS n FROM users')).n) === 0) {
    const username = (process.env.ADMIN_USERNAME || 'admin').toLowerCase();
    let password = process.env.ADMIN_PASSWORD;
    if (!password) {
      password = crypto.randomBytes(6).toString('base64url');
      console.log('\n==============================================');
      console.log(` First admin created. Username: ${username}`);
      console.log(` Password: ${password}`);
      console.log(' Log in and change it under "Password".');
      console.log('==============================================\n');
    }
    await db.run('INSERT INTO users (username, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
      [username, 'Admin', bcrypt.hashSync(password, 10), 'admin', now()]);
  }

  const getSettings = async () => {
    const all = Object.fromEntries((await db.all('SELECT key, value FROM settings')).map(r => [r.key, r.value]));
    for (const k of ['slip_seq', 'iss_seq', 'ret_seq', 'movements_migrated', 'machines_migrated']) delete all[k];
    return all;
  };
  const publicSettings = async (user) => {
    const all = await getSettings();
    if (!can(user, 'see_required')) delete all.extra_issue_pct; // the store must not be able to work back to the original
    return all;
  };

  const log = (q, user, action, details = '', slip = null) => q.run(
    'INSERT INTO audit_log (at, user_id, username, slip_id, slip_no, action, details) VALUES (?,?,?,?,?,?,?)',
    [now(), user ? user.id : null, user ? user.username : '', slip ? slip.id : null, slip ? slip.slip_no : '', action,
      typeof details === 'string' ? details : JSON.stringify(details)]);

  const bomFor = (q, productId) => q.all(`
    SELECT b.*, m.name AS material_name, m.unit
    FROM bom_lines b JOIN materials m ON m.id = b.material_id
    WHERE b.product_id = ? ORDER BY b.sort, b.id`, [productId]);

  // Qty required = planned pcs / 1000 × qty per 1000 pcs × (1 + wastage %)
  async function calcLines(productId, plannedQty) {
    return (await bomFor(db, productId)).map((b, i) => {
      const raw = (plannedQty / 1000) * b.qty_per_1000 * (1 + (b.wastage_pct || 0) / 100);
      return {
        sr: i + 1, material_id: b.material_id, material_name: b.material_name, unit: b.unit, gsm: b.gsm,
        // BOM keeps width in metres; the slip shows millimetres.
        width_mm: b.width_m ? String(Math.round(b.width_m * 1000)) : b.width_mm,
        // Countable items (pcs / roll) are rounded up to whole numbers.
        qty_required: ['pcs', 'roll'].includes(b.unit) ? Math.ceil(raw - 1e-9) : round2(raw),
        // BOM rate per piece in the material's unit, kept on the slip for reconciliation.
        std_per_pc: b.qty_per_1000 / 1000,
        wastage_pct: b.wastage_pct || 0,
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
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
  });
  app.get('/healthz', (req, res) => res.send('ok'));

  // Writes must be JSON from our own page (blocks simple cross-site form posts).
  // DELETE carries no body; browsers can't send it cross-site without permission anyway.
  app.use('/api', (req, res, next) => {
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && !req.is('application/json')) {
      return res.status(415).json({ error: 'JSON required' });
    }
    next();
  });

  const auth = wrap(async (req, res, next) => {
    const token = req.cookies.sid;
    if (!token) return res.status(401).json({ error: 'Please log in' });
    const row = await db.get(`
      SELECT u.id, u.username, u.name, u.role, u.active, s.expires_at
      FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`, [token]);
    if (!row || Number(row.expires_at) < Date.now() || !row.active || !ROLES[row.role]) {
      if (row) await db.run('DELETE FROM sessions WHERE token = ?', [token]);
      return res.status(401).json({ error: 'Please log in' });
    }
    req.user = { id: row.id, username: row.username, name: row.name, role: row.role };
    next();
  });
  const need = (perm) => (req, res, next) =>
    can(req.user, perm) ? next() : res.status(403).json({ error: "Your role can't do this" });
  const adminOnly = need('users');

  // --- Login limits ---
  // 10 wrong passwords for one username from one address → that pair waits 15 minutes.
  // 100 from one address in total → that address waits (an office shares one address, so keep this high).
  const fails = new Map();
  const LIMITS = { pair: 10, ip: 100 };
  const blocked = (k) => { const f = fails.get(k); return f && f.until > Date.now(); };
  const failed = (k, max) => {
    const f = fails.get(k) || { n: 0, until: 0 };
    f.n += 1;
    if (f.n >= max) { f.until = Date.now() + 15 * 60 * 1000; f.n = 0; }
    fails.set(k, f);
    if (fails.size > 5000) fails.clear(); // keep memory bounded
  };
  app.post('/api/login', wrap(async (req, res) => {
    const username = str(req.body.username, 60).toLowerCase();
    const pair = 'p:' + req.ip + '|' + username, ipKey = 'ip:' + req.ip;
    if (blocked(pair) || blocked(ipKey)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    const user = await db.get('SELECT * FROM users WHERE username = ?', [username]);
    if (!user || !user.active || !bcrypt.compareSync(String(req.body.password || ''), user.password_hash)) {
      failed(pair, LIMITS.pair); failed(ipKey, LIMITS.ip);
      return res.status(401).json({ error: 'Wrong username or password' });
    }
    fails.delete(pair);
    const token = crypto.randomBytes(32).toString('hex');
    await db.run('DELETE FROM sessions WHERE expires_at < ?', [Date.now()]);
    await db.run('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)',
      [token, user.id, Date.now() + SESSION_DAYS * 864e5]);
    res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: SESSION_DAYS * 864e5 });
    res.json({ id: user.id, username: user.username, name: user.name, role: user.role });
  }));

  app.post('/api/logout', wrap(async (req, res) => {
    if (req.cookies.sid) await db.run('DELETE FROM sessions WHERE token = ?', [req.cookies.sid]);
    res.clearCookie('sid');
    res.json({ ok: true });
  }));

  app.get('/api/me', auth, (req, res) => res.json({ ...req.user, perms: ROLES[req.user.role].perms,
    role_label: ROLES[req.user.role].label }));

  // Only the admin changes passwords (their own here; everyone else's under Users).
  app.post('/api/me/password', auth, adminOnly, wrap(async (req, res) => {
    const u = await db.get('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (!bcrypt.compareSync(String(req.body.current || ''), u.password_hash)) {
      return res.status(400).json({ error: 'Current password is wrong' });
    }
    const next = String(req.body.next || '');
    if (next.length < 6) return res.status(400).json({ error: 'New password needs at least 6 characters' });
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [bcrypt.hashSync(next, 10), u.id]);
    await db.run('DELETE FROM sessions WHERE user_id = ? AND token != ?', [u.id, req.cookies.sid]);
    await log(db, req.user, 'password_changed', 'Own password');
    res.json({ ok: true });
  }));

  app.get('/api/settings', auth, wrap(async (req, res) => res.json(await publicSettings(req.user))));

  // ================= ADMIN: settings, users, materials, BOM =================
  app.put('/api/admin/settings', auth, adminOnly, wrap(async (req, res) => {
    const changes = [];
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
      if (k in req.body) {
        const v = str(req.body[k], 300);
        if (k === 'slip_prefix' && !/^[A-Za-z0-9/_-]{0,12}$/.test(v)) throw bad('Slip prefix: up to 12 letters, numbers, - / _');
        if (k === 'extra_issue_pct' && (v === '' || !(Number(v) >= 0 && Number(v) <= 100))) throw bad('Extra to issue must be between 0 and 100 %');
        await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [k, v]);
        changes.push(`${k}: ${v}`);
      }
    }
    await log(db, req.user, 'settings_changed', changes.join('; '));
    res.json(await getSettings());
  }));

  app.get('/api/admin/users', auth, adminOnly, wrap(async (req, res) => {
    res.json(await db.all('SELECT id, username, name, role, active, created_at FROM users ORDER BY active DESC, role, username'));
  }));
  app.post('/api/admin/users', auth, adminOnly, wrap(async (req, res) => {
    const username = str(req.body.username, 60).toLowerCase();
    const password = String(req.body.password || '');
    if (!ROLES[req.body.role]) throw bad('Choose a role');
    if (!/^[a-z0-9._-]{3,60}$/.test(username)) throw bad('Username: at least 3 letters or numbers, no spaces');
    if (password.length < 6) throw bad('Password needs at least 6 characters');
    if (await db.get('SELECT 1 AS x FROM users WHERE username = ?', [username])) throw bad('That username already exists');
    const r = await db.run('INSERT INTO users (username, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
      [username, str(req.body.name, 80), bcrypt.hashSync(password, 10), req.body.role, now()]);
    await log(db, req.user, 'user_added', `${username} as ${ROLES[req.body.role].label}`);
    res.json({ id: r.id });
  }));
  app.put('/api/admin/users/:id', auth, adminOnly, wrap(async (req, res) => {
    const id = Number(req.params.id);
    const u = await db.get('SELECT * FROM users WHERE id = ?', [id]);
    if (!u) return res.status(404).json({ error: 'Not found' });
    const b = req.body;
    const role = 'role' in b ? b.role : u.role;
    const active = 'active' in b ? (b.active ? 1 : 0) : u.active;
    if (!ROLES[role]) throw bad('Unknown role');
    if (id === req.user.id && (active === 0 || role !== 'admin')) throw bad("You can't disable your own account or remove your own admin role");
    // There must always be at least one active admin.
    if (u.role === 'admin' && u.active && (role !== 'admin' || !active)) {
      const others = Number((await db.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id != ?", [id])).n);
      if (!others) throw bad('This is the last active admin. Make someone else admin first.');
    }
    if (b.password !== undefined && b.password !== '' && String(b.password).length < 6) throw bad('Password needs at least 6 characters');
    const changes = [];
    const name = 'name' in b ? str(b.name, 80) : u.name;
    if (name !== u.name) changes.push(`name → ${name}`);
    if (role !== u.role) changes.push(`role ${ROLES[u.role] ? ROLES[u.role].label : u.role} → ${ROLES[role].label}`);
    if (active !== u.active) changes.push(active ? 'enabled' : 'disabled');
    if (b.password) changes.push('password reset');
    await db.tx(async (t) => {
      await t.run('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?', [name, role, active, id]);
      if (b.password) await t.run('UPDATE users SET password_hash = ? WHERE id = ?', [bcrypt.hashSync(String(b.password), 10), id]);
      // A role change, disabling or a new password logs the person out everywhere.
      if (role !== u.role || !active || b.password) await t.run('DELETE FROM sessions WHERE user_id = ?', [id]);
      if (changes.length) await log(t, req.user, 'user_changed', `${u.username}: ${changes.join(', ')}`);
    });
    res.json({ ok: true });
  }));

  app.get('/api/admin/materials', auth, adminOnly, wrap(async (req, res) => {
    res.json(await db.all(`SELECT m.*, (SELECT COUNT(*) FROM bom_lines b WHERE b.material_id = m.id) AS used
                           FROM materials m ORDER BY m.active DESC, m.name`));
  }));
  const unitOk = (u) => { const v = str(u, 10) || 'kg'; if (!UNITS.includes(v)) throw bad('Unit must be kg, pcs, mtr or roll'); return v; };
  app.post('/api/admin/materials', auth, adminOnly, wrap(async (req, res) => {
    const name = str(req.body.name, 120);
    if (!name) throw bad('Material name is required');
    if (await db.get('SELECT 1 AS x FROM materials WHERE lower(name) = lower(?)', [name])) throw bad('That material already exists');
    const r = await db.run('INSERT INTO materials (name, unit) VALUES (?, ?) RETURNING id', [name, unitOk(req.body.unit)]);
    await log(db, req.user, 'material_added', name);
    res.json({ id: r.id });
  }));
  app.post('/api/admin/materials/bulk', auth, adminOnly, wrap(async (req, res) => {
    const out = {};
    for (const it of Array.isArray(req.body.items) ? req.body.items.slice(0, 100) : []) {
      const name = str(it.name, 120);
      if (!name) continue;
      const found = await db.get('SELECT id FROM materials WHERE lower(name) = lower(?)', [name]);
      out[name] = found ? found.id
        : (await db.run('INSERT INTO materials (name, unit) VALUES (?, ?) RETURNING id', [name, unitOk(it.unit)])).id;
      if (!found) await log(db, req.user, 'material_added', name + ' (from Excel paste)');
    }
    res.json({ ids: out });
  }));
  app.put('/api/admin/materials/:id', auth, adminOnly, wrap(async (req, res) => {
    const id = Number(req.params.id);
    const m = await db.get('SELECT * FROM materials WHERE id = ?', [id]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    const name = str(req.body.name ?? m.name, 120) || m.name;
    if (await db.get('SELECT 1 AS x FROM materials WHERE lower(name) = lower(?) AND id != ?', [name, id])) {
      throw bad('That material name already exists');
    }
    const unit = 'unit' in req.body ? unitOk(req.body.unit) : m.unit;
    const active = 'active' in req.body ? (req.body.active ? 1 : 0) : m.active;
    await db.run('UPDATE materials SET name = ?, unit = ?, active = ? WHERE id = ?', [name, unit, active, id]);
    await log(db, req.user, 'material_changed', `${m.name}${name !== m.name ? ' → ' + name : ''}${unit !== m.unit ? ', unit ' + unit : ''}${active !== m.active ? (active ? ', shown' : ', hidden') : ''}`);
    res.json({ ok: true });
  }));

  app.get('/api/admin/products', auth, need('bom'), wrap(async (req, res) => {
    const products = await db.all('SELECT * FROM products ORDER BY active DESC, category, name, size');
    for (const p of products) {
      p.bom = await bomFor(db, p.id);
      p.skus = await db.all(`SELECT k.id, k.code, k.brand, (SELECT COUNT(*) FROM slips s WHERE s.sku_id = k.id) AS used
                             FROM skus k WHERE k.product_id = ? AND k.active = 1 ORDER BY k.brand, k.code`, [p.id]);
    }
    res.json(products);
  }));
  // SKUs made in the earlier version without a product: typing the same code into a product's BOM links them.
  app.get('/api/admin/skus/unlinked', auth, need('bom'), wrap(async (req, res) => {
    res.json(await db.all('SELECT id, code, brand FROM skus WHERE product_id IS NULL AND active = 1 ORDER BY code'));
  }));

  async function saveProduct(user, id, body) {
    const category = str(body.category, 60);
    const name = str(body.name, 120);
    if (!category || !name) throw bad('Category and product name are required');
    const lines = Array.isArray(body.bom) ? body.bom.slice(0, 200) : [];
    const seen = new Set();
    for (const l of lines) {
      const mid = Number(l.material_id);
      if (!(await db.get('SELECT 1 AS x FROM materials WHERE id = ?', [mid]))) throw bad('Unknown material in BOM');
      if (seen.has(mid)) throw bad('The same material is in the BOM twice. Combine them into one line.');
      seen.add(mid);
      qty(l.qty_per_1000, 'BOM quantity', 1e6); qty(l.wastage_pct, 'Wastage %', 100);
      qty(l.width_m, 'Width', 100); qty(l.length_m, 'Length', 100);
    }
    // Brand / SKU names belong to the BOM: each code once, and not used by another product.
    const skuIn = Array.isArray(body.skus) ? body.skus.slice(0, 200).map(k => ({ id: Number(k.id) || null, code: str(k.code, 40), brand: str(k.brand, 80) }))
      .filter(k => k.code || k.brand) : null;
    if (skuIn) {
      const codes = new Set();
      for (const k of skuIn) {
        if (!k.code) throw bad(`Write the SKU code for brand ${k.brand}`);
        const lc = k.code.toLowerCase();
        if (codes.has(lc)) throw bad(`SKU code ${k.code} is in the list twice`);
        codes.add(lc);
        const other = await db.get(`SELECT k.id, p.category, p.name, p.size FROM skus k JOIN products p ON p.id = k.product_id
                                    WHERE lower(k.code) = lower(?) AND k.product_id != ?`, [k.code, id || 0]);
        if (other) throw bad(`SKU code ${k.code} is already used by ${other.name}${other.size ? ' · ' + other.size : ''}`);
      }
    }
    const std = qty(body.std_weight_g, 'Standard weight', 1e5);
    const fields = [category, name, str(body.size, 20), str(body.format_no, 30), std, body.active === false ? 0 : 1, now()];
    // Same product + size twice would make slips and reports ambiguous.
    const dup = await db.get('SELECT id FROM products WHERE lower(category) = lower(?) AND lower(name) = lower(?) AND lower(size) = lower(?) AND id != ?',
      [category, name, fields[2], id || 0]);
    if (dup) throw bad('This product and size already exist. Open it from the list instead.');
    return db.tx(async (t) => {
      if (id) {
        await t.run(`UPDATE products SET category=?, name=?, size=?, format_no=?, std_weight_g=?, active=?, updated_at=?
                     WHERE id=?`, [...fields, id]);
        await t.run('DELETE FROM bom_lines WHERE product_id = ?', [id]);
      } else {
        id = (await t.run(`INSERT INTO products (category, name, size, format_no, std_weight_g, active, updated_at)
                           VALUES (?,?,?,?,?,?,?) RETURNING id`, fields)).id;
      }
      let i = 0;
      for (const l of lines) {
        await t.run(`INSERT INTO bom_lines (product_id, material_id, sort, qty_per_1000, wastage_pct, gsm, width_mm, width_m, length_m)
                     VALUES (?,?,?,?,?,?,?,?,?)`,
          [id, Number(l.material_id), i++, qty(l.qty_per_1000, 'BOM quantity', 1e6) || 0, qty(l.wastage_pct, 'Wastage %', 100) || 0,
            str(l.gsm, 20), str(l.width_mm, 20), qty(l.width_m, 'Width', 100), qty(l.length_m, 'Length', 100)]);
      }
      let skuNote = '';
      if (skuIn) {
        const mine = await t.all('SELECT * FROM skus WHERE product_id = ?', [id]);
        const kept = new Set();
        // Same row if the id matches or the code is already this product's (or still unlinked from the earlier version).
        const plan = [];
        for (const k of skuIn) {
          const used = new Set(plan.map(x => x.row && x.row.id));
          const row = (k.id && mine.find(x => x.id === k.id && !used.has(x.id))) || mine.find(x => x.code.toLowerCase() === k.code.toLowerCase() && !used.has(x.id))
            || await t.get('SELECT * FROM skus WHERE lower(code) = lower(?) AND product_id IS NULL', [k.code]);
          plan.push({ k, row: row && !used.has(row.id) ? row : null });
        }
        // Park old codes first so two SKUs can swap codes without a clash.
        for (const x of plan) if (x.row) await t.run('UPDATE skus SET code = ? WHERE id = ?', ['~' + x.row.id, x.row.id]);
        for (const { k, row } of plan) {
          let rid = row && row.id;
          if (rid) await t.run('UPDATE skus SET code = ?, brand = ?, product_id = ?, active = 1 WHERE id = ?', [k.code, k.brand, id, rid]);
          else rid = (await t.run('INSERT INTO skus (code, brand, product_id) VALUES (?, ?, ?) RETURNING id', [k.code, k.brand, id])).id;
          kept.add(rid);
        }
        for (const x of mine) {
          if (kept.has(x.id) || !x.active) continue;
          // Removed from the BOM: hide it if old orders use it, otherwise delete.
          if (await t.get('SELECT 1 AS x FROM slips WHERE sku_id = ?', [x.id])) await t.run('UPDATE skus SET active = 0 WHERE id = ?', [x.id]);
          else await t.run('DELETE FROM skus WHERE id = ?', [x.id]);
        }
        skuNote = `, SKUs: ${skuIn.map(k => k.code).join(', ') || 'none'}`;
      }
      await log(t, user, 'bom_saved', `${category} — ${name}${fields[2] ? ' · ' + fields[2] : ''}: ${lines.length} materials${skuNote}`);
      return id;
    });
  }
  app.post('/api/admin/products', auth, need('bom'), wrap(async (req, res) => {
    res.json({ id: await saveProduct(req.user, null, req.body) });
  }));
  app.put('/api/admin/products/:id', auth, need('bom'), wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!(await db.get('SELECT 1 AS x FROM products WHERE id = ?', [id]))) return res.status(404).json({ error: 'Not found' });
    res.json({ id: await saveProduct(req.user, id, req.body) });
  }));
  app.delete('/api/admin/products/:id', auth, need('bom'), wrap(async (req, res) => {
    const p = await db.get('SELECT * FROM products WHERE id = ?', [Number(req.params.id)]);
    if (!p) return res.status(404).json({ error: 'Not found' });
    await db.run('DELETE FROM products WHERE id = ?', [p.id]);
    await log(db, req.user, 'product_deleted', `${p.category} — ${p.name} ${p.size}`);
    res.json({ ok: true });
  }));

  // Backup = every table as one JSON file (works the same for both databases).
  app.get('/api/admin/backup', auth, adminOnly, wrap(async (req, res) => {
    const out = { app: 'rm-issue-app', exported_at: new Date().toISOString(), tables: {} };
    for (const t of TABLES) out.tables[t] = await db.all(`SELECT * FROM ${t} ORDER BY 1`);
    await log(db, req.user, 'backup_downloaded');
    res.set('Content-Disposition', `attachment; filename="rm-issue-backup-${todayIST()}.json"`);
    res.json(out);
  }));

  app.get('/api/admin/activity', auth, adminOnly, wrap(async (req, res) => {
    const q = `%${str(req.query.q, 60).toLowerCase()}%`;
    res.json(await db.all(`SELECT * FROM audit_log WHERE lower(username) LIKE ? OR lower(slip_no) LIKE ? OR lower(action) LIKE ?
                           OR lower(details) LIKE ? ORDER BY id DESC LIMIT 500`, [q, q, q, q]));
  }));

  // ================= MASTERS: machines (and the Brand / SKU names kept in the BOM master) =================
  // Everyone may read the active lists (they fill the dropdowns); only the admin changes them.
  app.get('/api/masters', auth, wrap(async (req, res) => {
    res.json({
      machines: await db.all('SELECT id, name FROM machines WHERE active = 1 ORDER BY name'),
      skus: await db.all(`SELECT k.id, k.code, k.brand, k.product_id, p.category, p.name AS product_name, p.size
        FROM skus k JOIN products p ON p.id = k.product_id
        WHERE k.active = 1 AND p.active = 1 AND EXISTS (SELECT 1 FROM bom_lines b WHERE b.product_id = p.id)
        ORDER BY k.brand, k.code`),
    });
  }));
  app.get('/api/admin/machines', auth, adminOnly, wrap(async (req, res) => {
    res.json(await db.all(`SELECT m.*, (SELECT COUNT(*) FROM slips s WHERE s.machine_id = m.id) AS used
                           FROM machines m ORDER BY m.active DESC, m.name`));
  }));
  app.post('/api/admin/machines', auth, adminOnly, wrap(async (req, res) => {
    const name = str(req.body.name, 60);
    if (!name) throw bad('Machine name is required');
    if (await db.get('SELECT 1 AS x FROM machines WHERE lower(name) = lower(?)', [name])) throw bad('That machine already exists');
    const r = await db.run('INSERT INTO machines (name) VALUES (?) RETURNING id', [name]);
    await log(db, req.user, 'machine_added', name);
    res.json({ id: r.id });
  }));
  app.put('/api/admin/machines/:id', auth, adminOnly, wrap(async (req, res) => {
    const m = await db.get('SELECT * FROM machines WHERE id = ?', [Number(req.params.id)]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    const name = 'name' in req.body ? str(req.body.name, 60) : m.name;
    if (!name) throw bad('Machine name is required');
    if (await db.get('SELECT 1 AS x FROM machines WHERE lower(name) = lower(?) AND id != ?', [name, m.id])) throw bad('That machine already exists');
    const active = 'active' in req.body ? (req.body.active ? 1 : 0) : m.active;
    await db.run('UPDATE machines SET name = ?, active = ? WHERE id = ?', [name, active, m.id]);
    await log(db, req.user, 'machine_changed', `${m.name}${name !== m.name ? ' → ' + name : ''}${active !== m.active ? (active ? ', shown' : ', hidden') : ''}`);
    res.json({ ok: true });
  }));

  // ================= PRODUCTION ORDERS (table "slips") =================
  // Planned → Issued (at least one issue slip) → Completed (production report entered); or Cancelled.
  const STATUS_SQL = `CASE WHEN s.cancelled_at IS NOT NULL THEN 'Cancelled' WHEN s.good_pcs IS NOT NULL THEN 'Completed'
    WHEN EXISTS (SELECT 1 FROM movements mv WHERE mv.order_id = s.id AND mv.type = 'issue' AND mv.cancelled_at IS NULL) THEN 'Issued'
    ELSE 'Planned' END`;
  const getSlip = (q, id) => q.get(`SELECT s.*, ${STATUS_SQL} AS status FROM slips s WHERE s.id = ?`, [id]);
  // Qty to issue = Qty required + the order's extra % (countable items rounded up).
  const toIssue = (l, extra) => (l.qty_required === null || l.qty_required === undefined ? null
    : ['pcs', 'roll'].includes(l.unit) ? Math.ceil(l.qty_required * (1 + (extra || 0) / 100) - 1e-9)
      : round2(l.qty_required * (1 + (extra || 0) / 100)));
  // Issued / returned per order line, from issue and return slips that are not cancelled.
  async function lineTotals(q, orderIds) {
    const out = new Map();
    if (!orderIds.length) return out;
    const rows = await q.all(`SELECT ml.order_line_id, mv.type, SUM(ml.qty) AS qty
      FROM movement_lines ml JOIN movements mv ON mv.id = ml.movement_id
      WHERE mv.cancelled_at IS NULL AND mv.order_id IN (${orderIds.map(() => '?').join(',')})
      GROUP BY ml.order_line_id, mv.type`, orderIds);
    for (const r of rows) {
      const t = out.get(r.order_line_id) || { issued: 0, returned: 0 };
      t[r.type === 'issue' ? 'issued' : 'returned'] = Number(r.qty) || 0;
      out.set(r.order_line_id, t);
    }
    return out;
  }
  // What each role sees on an order line: BOM rates for the admin; the original Qty required for admin and plant manager.
  const shapeLines = (user, lines, extra, totals = new Map()) => lines.map(l => {
    const t = totals.get(l.id) || { issued: 0, returned: 0 };
    const o = { ...l, qty_to_issue: toIssue(l, extra), issued: round3(t.issued), returned: round3(t.returned) };
    o.net = round3(t.issued - t.returned);
    o.balance = o.qty_to_issue === null ? null : round3(o.qty_to_issue - o.net);
    delete o.qty_issued; delete o.qty_returned; delete o.roll_lot; // replaced by issue / return slips
    if (!can(user, 'reconcile')) { delete o.std_per_pc; delete o.wastage_pct; }
    if (!can(user, 'see_required')) delete o.qty_required;
    return o;
  });
  const extraNow = async () => { const v = Number((await getSettings()).extra_issue_pct); return Number.isFinite(v) ? v : 10; };
  const insertLine = (t, slipId, l) => t.run(`INSERT INTO slip_lines (slip_id, sr, material_id, material_name, unit, gsm, width_mm,
      qty_required, std_per_pc, wastage_pct, qty_waste, remarks) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [slipId, l.sr, l.material_id ?? null, l.material_name, l.unit, l.gsm || '', l.width_mm || '', l.qty_required,
      l.std_per_pc ?? null, l.wastage_pct ?? null, l.qty_waste ?? null, l.remarks || '']);

  // Next number for a prefix: the lowest number freed by a deleted record is used again; cancelled records keep theirs.
  // Touching the counter row first makes two saves at the same moment wait their turn.
  async function nextNo(t, seqKey, prefix, table, col) {
    const seq = Number((await t.get('UPDATE settings SET value = value WHERE key = ? RETURNING value', [seqKey])).value) || 0;
    // (alias "doc" on purpose: the database layer turns a column called "n" into a number)
    const used = new Set((await t.all(`SELECT ${col} AS doc FROM ${table}`)).map(r => String(r.doc))
      .filter(n => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length))).map(n => Number(n.slice(prefix.length))));
    let next = 1;
    while (used.has(next)) next++;
    if (next > seq) await t.run('UPDATE settings SET value = ? WHERE key = ?', [String(next), seqKey]);
    return `${prefix}${String(next).padStart(4, '0')}`;
  }

  app.get('/api/products', auth, wrap(async (req, res) => {
    // Only what is needed to pick a product — no BOM figures.
    res.json(await db.all(`SELECT p.id, p.category, p.name, p.size,
                             (SELECT COUNT(*) FROM bom_lines b WHERE b.product_id = p.id) AS bom_count
                           FROM products p WHERE p.active = 1 ORDER BY p.category, p.name, p.size`));
  }));

  const plannedQty = (v) => {
    const n = qty(v, 'Planned qty', MAX_PCS, true);
    if (!n) throw bad('Enter planned quantity (more than 0)');
    return n;
  };

  app.post('/api/slips/preview', auth, need('plan'), wrap(async (req, res) => {
    const p = await db.get('SELECT * FROM products WHERE id = ? AND active = 1', [Number(req.body.product_id)]);
    if (!p) throw bad('Choose a product');
    const extra = await extraNow();
    res.json({ extra_pct: extra, lines: shapeLines(req.user, await calcLines(p.id, plannedQty(req.body.planned_qty)), extra) });
  }));

  // Plan fields. Machine and Brand/SKU come from the masters; location is always RM Store; no manual time or batch no.
  // `create` makes machine and SKU compulsory (when the lists have entries).
  async function planFields(b, s = {}, create = false, productId = null) {
    const v = (k, max) => (k in b ? str(b[k], max) : (s[k] ?? ''));
    const slipDate = v('slip_date', 10) || todayIST();
    if (!isDate(slipDate)) throw bad('Date is not valid');
    const shift = v('shift', 20);
    if (shift && !['Day', 'Night'].includes(shift)) throw bad('Shift must be Day or Night');
    if (create && !shift) throw bad('Choose the shift');

    let machine_id = s.machine_id ?? null, machine = s.machine ?? '';
    if ('machine_id' in b) {
      if (b.machine_id === '' || b.machine_id === null) { machine_id = null; machine = ''; }
      else {
        const m = await db.get('SELECT * FROM machines WHERE id = ?', [Number(b.machine_id)]);
        if (!m || (!m.active && m.id !== s.machine_id)) throw bad('Choose a machine from the list');
        machine_id = m.id; machine = m.name;
      }
    }
    if (create && !machine_id && await db.get('SELECT 1 AS x FROM machines WHERE active = 1')) throw bad('Choose the machine');

    let sku_id = s.sku_id ?? null, brand_sku = s.brand_sku ?? '';
    if ('sku_id' in b) {
      if (b.sku_id === '' || b.sku_id === null) { sku_id = null; brand_sku = ''; }
      else {
        const k = await db.get('SELECT * FROM skus WHERE id = ?', [Number(b.sku_id)]);
        if (!k || (!k.active && k.id !== s.sku_id)) throw bad('Choose a Brand / SKU from the list');
        const pid = productId ?? s.product_id;
        if (k.id !== s.sku_id && (!k.product_id || (pid && k.product_id !== pid))) throw bad('This SKU belongs to a different product');
        sku_id = k.id; brand_sku = k.brand ? `${k.brand} — ${k.code}` : k.code;
      }
    }
    if (create && !sku_id && await db.get('SELECT 1 AS x FROM skus WHERE active = 1 AND product_id = ?', [productId])) throw bad('Choose the Brand / SKU');

    return { slip_date: slipDate, shift, machine_id, machine, sku_id, brand_sku, issued_from: 'RM Store', operator: v('operator', 80) };
  }

  app.post('/api/slips', auth, need('plan'), wrap(async (req, res) => {
    const b = req.body;
    const p = await db.get('SELECT * FROM products WHERE id = ? AND active = 1', [Number(b.product_id)]);
    if (!p) throw bad('Choose a product');
    const planned = plannedQty(b.planned_qty);
    const f = await planFields(b, {}, true, p.id);
    const lines = await calcLines(p.id, planned);
    if (!lines.length) throw bad('This product has no BOM yet. Ask the admin to add it.');
    const prefix = (await getSettings()).slip_prefix ?? 'PO-';
    const extra = await extraNow(); // the order keeps the extra % in force when it was made
    const id = await db.tx(async (t) => {
      const slipNo = await nextNo(t, 'slip_seq', prefix, 'slips', 'slip_no');
      const at = now();
      const sid = (await t.run(`INSERT INTO slips (slip_no, product_id, category, product_name, size, format_no, std_weight_g,
          planned_qty, slip_date, shift, time_of_issue, machine, machine_id, issued_from, brand_sku, sku_id, batch_no, operator,
          created_by, created_at, updated_at, extra_pct)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [
        slipNo, p.id, p.category, p.name, p.size, p.format_no, p.std_weight_g, planned,
        f.slip_date, f.shift, '', f.machine, f.machine_id, f.issued_from, f.brand_sku, f.sku_id, '', f.operator,
        req.user.id, at, at, extra])).id;
      for (const l of lines) await insertLine(t, sid, l);
      await log(t, req.user, 'slip_created', `${p.name} ${p.size} · ${planned.toLocaleString('en-IN')} pcs · ${f.slip_date} ${f.shift} · ${f.machine}`,
        { id: sid, slip_no: slipNo });
      return sid;
    });
    res.json({ id });
  }));

  app.get('/api/slips', auth, wrap(async (req, res) => {
    const q = `%${str(req.query.q, 60).toLowerCase()}%`;
    const st = ['Planned', 'Issued', 'Completed', 'Cancelled'].includes(req.query.status) ? req.query.status : null;
    res.json(await db.all(`SELECT * FROM (
                             SELECT s.id, s.slip_no, s.slip_date, s.shift, s.category, s.product_name, s.size, s.brand_sku,
                               s.planned_qty, s.good_pcs, s.machine, ${STATUS_SQL} AS status,
                               (SELECT COUNT(*) FROM movements mv WHERE mv.order_id = s.id AND mv.type = 'issue' AND mv.cancelled_at IS NULL) AS issues,
                               (SELECT COUNT(*) FROM movements mv WHERE mv.order_id = s.id AND mv.type = 'return' AND mv.cancelled_at IS NULL) AS returns
                             FROM slips s) z
                           WHERE (lower(slip_no) LIKE ? OR lower(product_name) LIKE ? OR lower(machine) LIKE ? OR lower(brand_sku) LIKE ?)
                             ${st ? 'AND status = ?' : ''}
                           ORDER BY id DESC LIMIT 300`, st ? [q, q, q, q, st] : [q, q, q, q]));
  }));

  const nameOf = async (uid) => {
    if (!uid) return '';
    const u = await db.get('SELECT name, username FROM users WHERE id = ?', [uid]);
    return u ? (u.name || u.username) : '';
  };

  app.get('/api/slips/:id', auth, wrap(async (req, res) => {
    const s = await getSlip(db, Number(req.params.id));
    if (!s) return res.status(404).json({ error: 'Not found' });
    const lines = await db.all('SELECT * FROM slip_lines WHERE slip_id = ? ORDER BY sr', [s.id]);
    s.lines = shapeLines(req.user, lines, s.extra_pct, await lineTotals(db, [s.id]));
    s.movements = await db.all(`SELECT mv.id, mv.doc_no, mv.type, mv.doc_date, mv.doc_time, mv.person, mv.remarks, mv.cancelled_at,
        mv.cancel_reason, mv.created_by, mv.edit_count, (SELECT COUNT(*) FROM movement_lines ml WHERE ml.movement_id = mv.id) AS line_count
      FROM movements mv WHERE mv.order_id = ? ORDER BY mv.id`, [s.id]);
    s.created_by_name = await nameOf(s.created_by);
    if (s.cancelled_by) s.cancelled_by_name = await nameOf(s.cancelled_by);
    if (!can(req.user, 'see_required')) delete s.extra_pct;
    res.json(s);
  }));

  app.get('/api/slips/:id/history', auth, wrap(async (req, res) => {
    res.json(await db.all('SELECT at, username, action, details FROM audit_log WHERE slip_id = ? ORDER BY id DESC',
      [Number(req.params.id)]));
  }));

  // One order, two owners:
  //   plan  (Admin, Plant Manager): date, shift, machine, Brand/SKU, operator and planned qty (Qty required recalculated)
  //   store (Admin, Store Manager): waste per material and the production report
  // Material moves in and out only through issue and return slips.
  app.put('/api/slips/:id', auth, wrap(async (req, res) => {
    const id = Number(req.params.id);
    const s = await getSlip(db, id);
    if (!s) return res.status(404).json({ error: 'Not found' });
    const admin = can(req.user, 'unlock');
    let canPlan = can(req.user, 'plan'), canIssue = can(req.user, 'issue');
    if (!canPlan && !canIssue) return res.status(403).json({ error: "Your role can't change orders" });
    if (s.status === 'Cancelled') throw bad('This order is cancelled. Admin can restore it first.');
    const b = req.body;
    if (b.updated_at && s.updated_at && b.updated_at !== s.updated_at) {
      throw bad('Someone else changed this order after you opened it. Reload to see their changes, then try again.', 409);
    }

    const changes = [];
    let f = null, planned = s.planned_qty;
    if (canPlan) {
      f = await planFields(b, s, false);
      if ('planned_qty' in b) planned = plannedQty(b.planned_qty);
      const diff = ['slip_date', 'shift', 'machine', 'brand_sku', 'operator'].filter(k => f[k] !== (s[k] ?? ''));
      if (!admin && s.status === 'Completed' && (diff.length || planned !== s.planned_qty)) {
        throw bad('This order is completed, so the plan is locked. Ask Admin to change it.');
      }
      for (const k of diff) changes.push(`${k.replace(/_/g, ' ')}: ${s[k] || '—'} → ${f[k] || '—'}`);
      if (planned !== s.planned_qty) changes.push(`planned qty: ${s.planned_qty} → ${planned}`);
    }

    let good = s.good_pcs, rej = s.rejected_pcs, remarks = s.remarks;
    const oldLines = await db.all('SELECT * FROM slip_lines WHERE slip_id = ? ORDER BY sr', [id]);
    const totals = await lineTotals(db, [id]);
    const lineUpdates = [];
    if (canIssue) {
      if ('good_pcs' in b) good = qty(b.good_pcs, 'Good pcs', MAX_PCS, true);
      if ('rejected_pcs' in b) rej = qty(b.rejected_pcs, 'Rejected pcs', MAX_PCS, true);
      if (rej !== null && good === null) throw bad('Enter good pcs as well as rejected pcs');
      if ('remarks' in b) remarks = str(b.remarks, 1000);
      if (good !== s.good_pcs) changes.push(`good pcs: ${s.good_pcs ?? '—'} → ${good ?? '—'}`);
      if (rej !== s.rejected_pcs) changes.push(`rejected pcs: ${s.rejected_pcs ?? '—'} → ${rej ?? '—'}`);
      if (remarks !== s.remarks) changes.push('remarks changed');
      const byId = new Map(oldLines.map(l => [l.id, l]));
      for (const l of Array.isArray(b.lines) ? b.lines : []) {
        const o = byId.get(Number(l.id));
        if (!o) continue; // not a line of this order
        const t = totals.get(o.id) || { issued: 0, returned: 0 };
        const net = round3(t.issued - t.returned);
        const wst = 'qty_waste' in l ? qty(l.qty_waste, `${o.material_name}: waste`) : o.qty_waste;
        if (wst !== null && wst > net + 1e-9) throw bad(`${o.material_name}: waste (${wst}) is more than net consumed (${net})`);
        const rmk = 'remarks' in l ? str(l.remarks, 120) : o.remarks;
        if ((wst ?? '') !== (o.qty_waste ?? '')) changes.push(`${o.material_name} waste: ${o.qty_waste ?? '—'} → ${wst ?? '—'}`);
        if (rmk !== o.remarks) changes.push(`${o.material_name} remarks changed`);
        lineUpdates.push({ id: o.id, qty_waste: wst, remarks: rmk });
      }
      if (good !== null && s.good_pcs === null && s.status !== 'Issued' && s.status !== 'Completed') {
        throw bad('Issue material (make an issue slip) before entering the production report');
      }
    }
    let newLines = null;
    if (planned !== s.planned_qty && s.product_id) {
      newLines = await calcLines(s.product_id, planned);
      if (!newLines.length) newLines = null; // product or BOM gone: scale the existing quantities instead
    }
    if (!changes.length) return res.json({ ok: true, unchanged: true, updated_at: s.updated_at });

    const at = now();
    await db.tx(async (t) => {
      const cur = await t.get('SELECT updated_at FROM slips WHERE id = ?', [id]);
      if ((cur.updated_at || '') !== (s.updated_at || '')) throw bad('Someone else changed this order just now. Reload and try again.', 409);
      const F = f || s;
      await t.run(`UPDATE slips SET slip_date=?, shift=?, machine=?, machine_id=?, issued_from=?, brand_sku=?, sku_id=?, operator=?,
                   planned_qty=?, good_pcs=?, rejected_pcs=?, remarks=?, updated_at=? WHERE id=?`, [
        F.slip_date, F.shift, F.machine, F.machine_id ?? null, F.issued_from || 'RM Store', F.brand_sku, F.sku_id ?? null, F.operator,
        planned, good, rej, remarks, at, id]);
      for (const u of lineUpdates) {
        await t.run('UPDATE slip_lines SET qty_waste = ?, remarks = ? WHERE id = ? AND slip_id = ?', [u.qty_waste, u.remarks, u.id, id]);
      }
      if (planned !== s.planned_qty) {
        // Recalculate in place so issue and return slips stay linked to the same lines.
        const old = await t.all('SELECT * FROM slip_lines WHERE slip_id = ? ORDER BY sr', [id]);
        if (newLines) {
          const used = new Set();
          let sr = 1;
          for (const nl of newLines) {
            const o = old.find(x => !used.has(x.id) && ((x.material_id && x.material_id === nl.material_id) || x.material_name === nl.material_name));
            if (o) {
              used.add(o.id);
              await t.run(`UPDATE slip_lines SET sr=?, material_id=?, material_name=?, unit=?, gsm=?, width_mm=?, qty_required=?,
                           std_per_pc=?, wastage_pct=? WHERE id=?`,
                [sr, nl.material_id, nl.material_name, nl.unit, nl.gsm || '', nl.width_mm || '', nl.qty_required, nl.std_per_pc, nl.wastage_pct, o.id]);
            } else await insertLine(t, id, { ...nl, sr });
            sr++;
          }
          for (const o of old) {
            if (used.has(o.id)) continue;
            const moved = await t.get('SELECT 1 AS x FROM movement_lines WHERE order_line_id = ?', [o.id]);
            if (moved || o.qty_waste !== null) await t.run('UPDATE slip_lines SET qty_required = 0, sr = ? WHERE id = ?', [sr++, o.id]);
            else await t.run('DELETE FROM slip_lines WHERE id = ?', [o.id]);
          }
        } else {
          const k = planned / s.planned_qty;
          for (const o of old) {
            const q = o.qty_required === null ? null : ['pcs', 'roll'].includes(o.unit) ? Math.ceil(o.qty_required * k - 1e-9) : round2(o.qty_required * k);
            await t.run('UPDATE slip_lines SET qty_required = ? WHERE id = ?', [q, o.id]);
          }
        }
      }
      await log(t, req.user, 'slip_changed', changes.slice(0, 60).join('; '), s);
    });
    res.json({ ok: true, updated_at: at });
  }));

  // Cancel: Plant Manager (only before any issue slip) or Admin (any time). Cancelled orders leave the reports.
  app.post('/api/slips/:id/cancel', auth, need('cancel'), wrap(async (req, res) => {
    const s = await getSlip(db, Number(req.params.id));
    if (!s) return res.status(404).json({ error: 'Not found' });
    if (s.status === 'Cancelled') throw bad('Already cancelled');
    if (!can(req.user, 'unlock') && s.status !== 'Planned') {
      throw bad('Material has already been issued for this order. Ask Admin to cancel it.');
    }
    const reason = str(req.body.reason, 300);
    if (reason.length < 3) throw bad('Write a reason for cancelling');
    const at = now();
    await db.tx(async (t) => {
      await t.run('UPDATE slips SET cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, updated_at = ? WHERE id = ?',
        [at, req.user.id, reason, at, s.id]);
      await log(t, req.user, 'slip_cancelled', reason, s);
    });
    res.json({ ok: true });
  }));
  app.post('/api/slips/:id/restore', auth, need('unlock'), wrap(async (req, res) => {
    const s = await getSlip(db, Number(req.params.id));
    if (!s) return res.status(404).json({ error: 'Not found' });
    if (s.status !== 'Cancelled') throw bad('This order is not cancelled');
    const at = now();
    await db.tx(async (t) => {
      await t.run('UPDATE slips SET cancelled_at = NULL, cancelled_by = NULL, cancel_reason = NULL, updated_at = ? WHERE id = ?', [at, s.id]);
      await log(t, req.user, 'slip_restored', '', s);
    });
    res.json({ ok: true });
  }));

  // Delete: Admin only. Its issue and return slips go with it; the activity log keeps the record.
  app.delete('/api/admin/slips/:id', auth, need('delete'), wrap(async (req, res) => {
    const s = await getSlip(db, Number(req.params.id));
    if (!s) return res.status(404).json({ error: 'Not found' });
    await db.tx(async (t) => {
      const mv = await t.all('SELECT doc_no FROM movements WHERE order_id = ?', [s.id]);
      await t.run('DELETE FROM movement_lines WHERE movement_id IN (SELECT id FROM movements WHERE order_id = ?)', [s.id]);
      await t.run('DELETE FROM movements WHERE order_id = ?', [s.id]);
      await t.run('DELETE FROM slips WHERE id = ?', [s.id]);
      await log(t, req.user, 'slip_deleted', `${s.product_name} ${s.size} · ${s.planned_qty} pcs · ${s.slip_date} · was ${s.status}` +
        (mv.length ? ` · with ${mv.map(m => m.doc_no).join(', ')}` : ''), s);
    });
    res.json({ ok: true });
  }));

  // ================= ISSUE & RETURN SLIPS =================
  // Store Manager (and Admin) issue material against a production order as many times as needed, each as its own
  // numbered slip with automatic date and 24-hour time; returns work the same way.
  const MOVE = { issue: { prefix: 'ISS-', seq: 'iss_seq', label: 'Issue', person: 'issued to' },
    return: { prefix: 'RET-', seq: 'ret_seq', label: 'Return', person: 'returned by' } };

  app.post('/api/slips/:id/movements', auth, need('issue'), wrap(async (req, res) => {
    const b = req.body;
    const M = MOVE[b.type];
    if (!M) throw bad('Choose issue or return');
    const s = await getSlip(db, Number(req.params.id));
    if (!s) return res.status(404).json({ error: 'Not found' });
    if (s.status === 'Cancelled') throw bad('This order is cancelled');
    if (b.type === 'issue' && s.status === 'Completed' && !can(req.user, 'unlock')) {
      throw bad('This order is completed, so no more material can be issued. Ask Admin if it is needed.');
    }
    const person = str(b.person, 80);
    if (person.length < 2) throw bad(`Write the name of the person the material is ${M.person}`);
    const input = (Array.isArray(b.lines) ? b.lines : []).map(l => ({ id: Number(l.order_line_id), roll_lot: str(l.roll_lot, 60),
      remarks: str(l.remarks, 120), raw: l.qty }));
    const id = await db.tx(async (t) => {
      const lines = await t.all('SELECT * FROM slip_lines WHERE slip_id = ?', [s.id]);
      const totals = await lineTotals(t, [s.id]);
      const rows = [];
      for (const l of input) {
        const o = lines.find(x => x.id === l.id);
        if (!o) continue; // not a line of this order
        const q = qty(l.raw, `${o.material_name}: qty`);
        if (!q) continue;
        if (o.unit !== 'kg' && !Number.isInteger(q)) throw bad(`${o.material_name}: enter whole ${o.unit}`);
        const tt = totals.get(o.id) || { issued: 0, returned: 0 };
        const net = round3(tt.issued - tt.returned);
        if (b.type === 'issue') {
          const bal = round3((toIssue(o, s.extra_pct) || 0) - net);
          if (q > bal + 1e-9 && l.remarks.length < 3) {
            throw bad(`${o.material_name}: ${q} is more than the balance to issue (${Math.max(bal, 0)}). Write the reason in Remarks to issue extra.`);
          }
        } else if (q > net + 1e-9) {
          throw bad(`${o.material_name}: return ${q} is more than issued and not yet returned (${net})`);
        }
        rows.push({ o, q, roll_lot: l.roll_lot, remarks: l.remarks });
      }
      if (!rows.length) throw bad('Enter the quantity for at least one material');
      const docNo = await nextNo(t, M.seq, M.prefix, 'movements', 'doc_no');
      const at = now();
      const mid = (await t.run(`INSERT INTO movements (doc_no, order_id, type, doc_date, doc_time, person, remarks, created_by, created_at)
        VALUES (?,?,?,?,?,?,?,?,?) RETURNING id`, [docNo, s.id, b.type, todayIST(), timeIST(), person, str(b.remarks, 300), req.user.id, at])).id;
      for (const r of rows) {
        await t.run('INSERT INTO movement_lines (movement_id, order_line_id, material_name, unit, roll_lot, qty, remarks) VALUES (?,?,?,?,?,?,?)',
          [mid, r.o.id, r.o.material_name, r.o.unit, r.roll_lot, r.q, r.remarks]);
      }
      await log(t, req.user, `${b.type}_created`, `${docNo} · ${M.person} ${person} · ` +
        rows.map(r => `${r.o.material_name} ${r.q} ${r.o.unit}`).join(', ').slice(0, 900), s);
      return mid;
    });
    res.json({ id });
  }));

  const getMovement = async (id) => {
    const m = await db.get('SELECT * FROM movements WHERE id = ?', [id]);
    if (!m) return null;
    m.status = m.cancelled_at ? 'Cancelled' : 'Active';
    m.lines = await db.all('SELECT * FROM movement_lines WHERE movement_id = ? ORDER BY id', [id]);
    const s = await getSlip(db, m.order_id);
    m.order = s && { id: s.id, slip_no: s.slip_no, status: s.status, category: s.category, product_name: s.product_name, size: s.size,
      machine: s.machine, brand_sku: s.brand_sku, shift: s.shift, slip_date: s.slip_date, planned_qty: s.planned_qty,
      operator: s.operator, issued_from: s.issued_from || 'RM Store' };
    // Show lines in the order's material order.
    if (s) {
      const sr = new Map((await db.all('SELECT id, sr, gsm, width_mm FROM slip_lines WHERE slip_id = ?', [s.id])).map(x => [x.id, x]));
      for (const l of m.lines) { const x = sr.get(l.order_line_id); l.sr = x ? x.sr : 999; l.gsm = x ? x.gsm : ''; l.width_mm = x ? x.width_mm : ''; }
      m.lines.sort((a, c) => a.sr - c.sr);
    }
    m.created_by_name = await nameOf(m.created_by);
    if (m.cancelled_by) m.cancelled_by_name = await nameOf(m.cancelled_by);
    m.edits = await db.all('SELECT * FROM movement_edits WHERE movement_id = ? ORDER BY id', [id]);
    for (const e of m.edits) e.edited_by_name = await nameOf(e.edited_by);
    return m;
  };
  app.get('/api/movements/:id', auth, wrap(async (req, res) => {
    const m = await getMovement(Number(req.params.id));
    if (!m) return res.status(404).json({ error: 'Not found' });
    res.json(m);
  }));
  app.get('/api/movements', auth, wrap(async (req, res) => {
    const q = `%${str(req.query.q, 60).toLowerCase()}%`;
    const type = MOVE[req.query.type] ? req.query.type : null;
    res.json(await db.all(`SELECT mv.id, mv.doc_no, mv.type, mv.doc_date, mv.doc_time, mv.person, mv.cancelled_at, mv.edit_count,
        s.id AS order_id, s.slip_no, s.product_name, s.size, s.machine,
        (SELECT COUNT(*) FROM movement_lines ml WHERE ml.movement_id = mv.id) AS line_count
      FROM movements mv JOIN slips s ON s.id = mv.order_id
      WHERE (lower(mv.doc_no) LIKE ? OR lower(mv.person) LIKE ? OR lower(s.slip_no) LIKE ? OR lower(s.machine) LIKE ? OR lower(s.product_name) LIKE ?)
        ${type ? 'AND mv.type = ?' : ''}
      ORDER BY mv.id DESC LIMIT 300`, type ? [q, q, q, q, q, type] : [q, q, q, q, q]));
  }));

  // Edit an issue or return slip: same people and limits as cancelling. A reason is required, and the slip keeps a
  // list of every edit (who, when, why, old → new) that shows on the slip page and the printout.
  app.put('/api/movements/:id', auth, need('issue'), wrap(async (req, res) => {
    const b = req.body;
    const m = await db.get('SELECT * FROM movements WHERE id = ?', [Number(req.params.id)]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    if (m.cancelled_at) throw bad('This slip is cancelled');
    if (b.edit_count !== undefined && Number(b.edit_count) !== Number(m.edit_count || 0)) {
      return res.status(409).json({ error: 'Someone else changed this slip just now. Reload and try again.' });
    }
    const admin = can(req.user, 'unlock');
    if (!admin && m.doc_date !== todayIST()) throw bad('Only slips made today can be edited here. Ask Admin for older slips.');
    const s = await getSlip(db, m.order_id);
    if (s.status === 'Cancelled') throw bad('This order is cancelled');
    if (!admin && s.status === 'Completed') throw bad('The production report is already entered. Ask Admin to edit this slip.');
    const reason = str(b.reason, 300);
    if (reason.length < 3) throw bad('Write the reason for editing');
    const M = MOVE[m.type];
    const person = 'person' in b ? str(b.person, 80) : m.person;
    if (person.length < 2) throw bad(`Write the name of the person the material is ${M.person}`);
    const remarks = 'remarks' in b ? str(b.remarks, 300) : m.remarks;
    const input = (Array.isArray(b.lines) ? b.lines : []).map(l => ({ id: Number(l.order_line_id), roll_lot: str(l.roll_lot, 60),
      remarks: str(l.remarks, 120), raw: l.qty }));

    await db.tx(async (t) => {
      const lines = await t.all('SELECT * FROM slip_lines WHERE slip_id = ?', [s.id]);
      const old = await t.all('SELECT * FROM movement_lines WHERE movement_id = ? ORDER BY id', [m.id]);
      const all = await lineTotals(t, [s.id]);
      const rows = [];
      for (const o of lines) {
        const l = input.find(x => x.id === o.id);
        const was = old.filter(x => x.order_line_id === o.id);
        const wasQ = round3(was.reduce((a, x) => a + Number(x.qty), 0));
        const q = l ? qty(l.raw, `${o.material_name}: qty`) || 0 : wasQ;
        if (q && o.unit !== 'kg' && !Number.isInteger(q)) throw bad(`${o.material_name}: enter whole ${o.unit}`);
        const rl = l ? l.roll_lot : (was[0] ? was[0].roll_lot : ''), rm = l ? l.remarks : (was[0] ? was[0].remarks : '');
        // Totals of every other slip of this order (this slip taken out).
        const tt = all.get(o.id) || { issued: 0, returned: 0 };
        const issuedX = round3(tt.issued - (m.type === 'issue' ? wasQ : 0));
        const returnedX = round3(tt.returned - (m.type === 'return' ? wasQ : 0));
        const issued = m.type === 'issue' ? issuedX + q : issuedX, returned = m.type === 'return' ? returnedX + q : returnedX;
        const net = round3(issued - returned);
        if (m.type === 'issue') {
          const bal = round3((toIssue(o, s.extra_pct) || 0) - (issuedX - returnedX));
          if (q > wasQ + 1e-9 && q > bal + 1e-9 && rm.length < 3) {
            throw bad(`${o.material_name}: ${q} is more than the balance to issue (${Math.max(bal, 0)}). Write the reason in Remarks to issue extra.`);
          }
          if (net < -1e-9) throw bad(`${o.material_name}: ${returned} has already been returned, so this slip can't issue less than ${round3(returned - issuedX)}. Edit the return slip first.`);
        } else if (net < -1e-9) {
          throw bad(`${o.material_name}: return ${q} is more than issued and not yet returned (${round3(issuedX - returnedX)})`);
        }
        if (o.qty_waste !== null && o.qty_waste !== undefined && o.qty_waste > net + 1e-9) {
          throw bad(`${o.material_name}: waste entered (${o.qty_waste}) would be more than net consumed (${net}). Correct the waste first.`);
        }
        if (q) rows.push({ o, q, roll_lot: rl, remarks: rm, wasQ, was });
        else if (wasQ) rows.push({ o, q: 0, wasQ, was, removed: true });
      }
      if (!rows.some(r => r.q)) throw bad('Enter the quantity for at least one material. To remove the whole slip, cancel it instead.');

      // What changed, in words.
      const ch = [];
      if (person !== m.person) ch.push(`${M.person[0].toUpperCase() + M.person.slice(1)}: ${m.person} → ${person}`);
      for (const r of rows) {
        const u = r.o.unit, w = r.was[0] || {};
        if (r.removed) { ch.push(`${r.o.material_name}: ${r.wasQ} ${u} → removed`); continue; }
        if (!r.was.length) ch.push(`${r.o.material_name}: added ${r.q} ${u}`);
        else if (Math.abs(r.q - r.wasQ) > 1e-9) ch.push(`${r.o.material_name}: ${r.wasQ} → ${r.q} ${u}`);
        if (r.was.length && (w.roll_lot || '') !== r.roll_lot) ch.push(`${r.o.material_name} roll/lot: ${w.roll_lot || '—'} → ${r.roll_lot || '—'}`);
        if (r.was.length && (w.remarks || '') !== r.remarks) ch.push(`${r.o.material_name} remarks: ${w.remarks || '—'} → ${r.remarks || '—'}`);
      }
      if (remarks !== m.remarks) ch.push(`Remarks: ${m.remarks || '—'} → ${remarks || '—'}`);
      if (!ch.length) throw bad('Nothing was changed');

      await t.run('DELETE FROM movement_lines WHERE movement_id = ?', [m.id]);
      for (const r of rows.filter(x => x.q)) {
        await t.run('INSERT INTO movement_lines (movement_id, order_line_id, material_name, unit, roll_lot, qty, remarks) VALUES (?,?,?,?,?,?,?)',
          [m.id, r.o.id, r.o.material_name, r.o.unit, r.roll_lot, r.q, r.remarks]);
      }
      const at = now(), changes = ch.join('\n');
      await t.run('UPDATE movements SET person = ?, remarks = ?, edit_count = ? WHERE id = ?', [person, remarks, Number(m.edit_count || 0) + 1, m.id]);
      await t.run('INSERT INTO movement_edits (movement_id, edited_by, edited_at, reason, changes) VALUES (?,?,?,?,?)', [m.id, req.user.id, at, reason, changes]);
      await log(t, req.user, `${m.type}_edited`, `${m.doc_no} · reason: ${reason} · ${ch.join('; ')}`.slice(0, 1500), s);
    });
    res.json({ ok: true });
  }));

  // Cancel an issue or return slip: Store Manager on the day it was made, Admin any time. The number is kept.
  app.post('/api/movements/:id/cancel', auth, need('issue'), wrap(async (req, res) => {
    const m = await db.get('SELECT * FROM movements WHERE id = ?', [Number(req.params.id)]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    if (m.cancelled_at) throw bad('Already cancelled');
    const admin = can(req.user, 'unlock');
    if (!admin && m.doc_date !== todayIST()) throw bad('Only slips made today can be cancelled here. Ask Admin for older slips.');
    const s = await getSlip(db, m.order_id);
    if (!admin && s.status === 'Completed') throw bad('The production report is already entered. Ask Admin to cancel this slip.');
    const reason = str(req.body.reason, 300);
    if (reason.length < 3) throw bad('Write a reason for cancelling');
    await db.tx(async (t) => {
      if (m.type === 'issue') {
        // Without this issue, nothing may show as returned or wasted beyond what is still issued.
        const mine = await t.all('SELECT order_line_id, SUM(qty) AS qty FROM movement_lines WHERE movement_id = ? GROUP BY order_line_id', [m.id]);
        const totals = await lineTotals(t, [m.order_id]);
        const lines = new Map((await t.all('SELECT * FROM slip_lines WHERE slip_id = ?', [m.order_id])).map(l => [l.id, l]));
        for (const x of mine) {
          const tt = totals.get(x.order_line_id) || { issued: 0, returned: 0 };
          const netAfter = round3(tt.issued - Number(x.qty) - tt.returned);
          const l = lines.get(x.order_line_id) || {};
          if (netAfter < -1e-9) throw bad(`${l.material_name}: some of this material has been returned. Cancel the return slip first.`);
          if (l.qty_waste !== null && l.qty_waste > netAfter + 1e-9) throw bad(`${l.material_name}: waste entered (${l.qty_waste}) would be more than net consumed. Correct the waste first.`);
        }
        const others = await t.get("SELECT COUNT(*) AS n FROM movements WHERE order_id = ? AND type = 'issue' AND cancelled_at IS NULL AND id != ?", [m.order_id, m.id]);
        if (s.good_pcs !== null && !Number(others.n)) throw bad('This is the only issue slip of a completed order. Remove the production report first.');
      }
      await t.run('UPDATE movements SET cancelled_at = ?, cancelled_by = ?, cancel_reason = ? WHERE id = ?', [now(), req.user.id, reason, m.id]);
      await log(t, req.user, `${m.type}_cancelled`, `${m.doc_no}: ${reason}`, s);
    });
    res.json({ ok: true });
  }));

  // ================= Consumption & reconciliation =================
  // Consumption (all roles): to issue, issued, returned, waste and net consumed per material (from issue and return slips).
  // Reconciliation (admin only): actual net consumed vs BOM standard for the good pieces produced. Cancelled orders are left out.
  app.get('/api/reports/consumption', auth, need('reports'), wrap(async (req, res) => {
    const today = todayIST();
    const from = isDate(req.query.from || '') ? req.query.from : today.slice(0, 8) + '01';
    const to = isDate(req.query.to || '') ? req.query.to : today;
    if (from > to) throw bad('"From" date is after "To" date');
    const where = ['s.slip_date >= ?', 's.slip_date <= ?'], params = [from, to];
    if (req.query.product) { where.push('s.product_name = ?'); params.push(str(req.query.product, 120)); }
    if (req.query.size !== undefined && req.query.product) { where.push('s.size = ?'); params.push(str(req.query.size, 20)); }
    if (req.query.shift) { where.push('s.shift = ?'); params.push(str(req.query.shift, 20)); }
    if (req.query.machine) { where.push('s.machine = ?'); params.push(str(req.query.machine, 60)); }
    const all = await db.all(`SELECT s.id, s.slip_no, s.slip_date, s.shift, s.category, s.product_name, s.size, s.machine,
                                s.planned_qty, s.good_pcs, s.rejected_pcs, s.extra_pct, ${STATUS_SQL} AS status
                              FROM slips s WHERE ${where.join(' AND ')} ORDER BY s.slip_date, s.id`, params);
    const slips = all.filter(x => x.status !== 'Cancelled');
    const ids = slips.map(x => x.id);
    const lines = ids.length ? await db.all(`SELECT * FROM slip_lines WHERE slip_id IN (${ids.map(() => '?').join(',')})`, ids) : [];
    const totals = await lineTotals(db, ids);
    const rec = can(req.user, 'reconcile');
    const seeReq = can(req.user, 'see_required');
    const bySlip = new Map(slips.map(x => [x.id, x]));
    const mats = new Map();
    const perSlip = new Map(slips.map(x => [x.id, { net_kg: 0, required_kg: 0, to_issue_kg: 0, std_kg: 0, allowed_kg: 0, actual_kg: 0, issued: false }]));
    for (const l of lines) {
      const sl = bySlip.get(l.slip_id);
      const tt = totals.get(l.id) || { issued: 0, returned: 0 };
      const key = l.material_name + '|' + l.unit;
      const m = mats.get(key) || { material: l.material_name, unit: l.unit, required: 0, to_issue: 0, issued: 0, returned: 0, waste: 0, net: 0,
        std: 0, allowed: 0, actual: 0, rec_slips: 0 };
      const net = tt.issued - tt.returned;
      const ti = toIssue(l, sl.extra_pct) || 0;
      m.required += l.qty_required || 0; m.to_issue += ti; m.issued += tt.issued; m.returned += tt.returned;
      m.waste += l.qty_waste || 0; m.net += net;
      const ps = perSlip.get(l.slip_id);
      if (l.unit === 'kg') { ps.net_kg += net; ps.required_kg += l.qty_required || 0; ps.to_issue_kg += ti; }
      if (tt.issued > 0) ps.issued = true;
      // Reconcile only completed orders, and only materials that were issued.
      if (sl.good_pcs !== null && tt.issued > 0) {
        const rate = l.std_per_pc !== null && l.std_per_pc !== undefined ? l.std_per_pc
          : (sl.planned_qty ? (l.qty_required || 0) / sl.planned_qty : 0); // older orders: rate from qty required
        const std = sl.good_pcs * rate;
        const allowed = std * (1 + (l.wastage_pct || 0) / 100);
        m.std += std; m.allowed += allowed; m.actual += net; m.rec_slips += 1;
        if (l.unit === 'kg') { ps.std_kg += std; ps.allowed_kg += allowed; ps.actual_kg += net; }
      }
      mats.set(key, m);
    }
    const materials = [...mats.values()].map(m => {
      const out = { material: m.material, unit: m.unit, required: round3(m.required), to_issue: round3(m.to_issue),
        issued: round3(m.issued), returned: round3(m.returned), waste: round3(m.waste), net: round3(m.net) };
      if (!seeReq) delete out.required;
      if (rec) Object.assign(out, { std: round3(m.std), allowed: round3(m.allowed), actual: round3(m.actual), variance: round3(m.actual - m.std),
        variance_pct: m.std ? round3((m.actual - m.std) / m.std * 100) : null, reconciled: m.rec_slips > 0 });
      return out;
    });
    const slipRows = slips.map(x => {
      const p = perSlip.get(x.id);
      const o = { id: x.id, slip_no: x.slip_no, slip_date: x.slip_date, shift: x.shift, product: x.product_name, size: x.size,
        machine: x.machine, planned: x.planned_qty, good: x.good_pcs, rejected: x.rejected_pcs, status: x.status,
        required_kg: round3(p.required_kg), to_issue_kg: round3(p.to_issue_kg), net_kg: p.issued ? round3(p.net_kg) : null };
      if (!seeReq) delete o.required_kg;
      if (rec && x.good_pcs !== null && p.issued) Object.assign(o, { std_kg: round3(p.std_kg), allowed_kg: round3(p.allowed_kg),
        variance_kg: round3(p.actual_kg - p.std_kg), variance_pct: p.std_kg ? round3((p.actual_kg - p.std_kg) / p.std_kg * 100) : null });
      return o;
    });
    const sum = (f) => slips.reduce((a, x) => a + (x[f] || 0), 0);
    res.json({ from, to, reconcile: rec, materials, slips: slipRows,
      totals: { slips: slips.length, planned: sum('planned_qty'), good: sum('good_pcs'), rejected: sum('rejected_pcs'),
        completed: slips.filter(x => x.status === 'Completed').length, cancelled: all.length - slips.length,
        net_kg: round3(materials.filter(m => m.unit === 'kg').reduce((a, m) => a + m.net, 0)) } });
  }));

  app.get('/api/reports/filters', auth, need('reports'), wrap(async (req, res) => {
    res.json({
      products: await db.all('SELECT DISTINCT product_name AS name, size FROM slips ORDER BY product_name, size'),
      machines: (await db.all("SELECT DISTINCT machine FROM slips WHERE machine != '' ORDER BY machine")).map(r => r.machine),
    });
  }));

  // ================= One-time upgrades of older data =================
  // 1) Machines typed as free text become entries in the machine list.
  if (!(await db.get("SELECT 1 AS x FROM settings WHERE key = 'machines_migrated'"))) {
    for (const r of await db.all("SELECT DISTINCT machine FROM slips WHERE machine != '' AND machine_id IS NULL")) {
      let m = await db.get('SELECT id FROM machines WHERE lower(name) = lower(?)', [r.machine]);
      if (!m) m = { id: (await db.run('INSERT INTO machines (name) VALUES (?) RETURNING id', [r.machine])).id };
      await db.run('UPDATE slips SET machine_id = ? WHERE machine = ? AND machine_id IS NULL', [m.id, r.machine]);
    }
    await db.run("INSERT INTO settings (key, value) VALUES ('machines_migrated', '1') ON CONFLICT (key) DO NOTHING");
  }
  // 2) Issued / returned quantities typed straight onto orders become one issue slip and one return slip per order.
  if (!(await db.get("SELECT 1 AS x FROM settings WHERE key = 'movements_migrated'"))) {
    const orders = await db.all('SELECT DISTINCT slip_id FROM slip_lines WHERE qty_issued IS NOT NULL OR qty_returned IS NOT NULL ORDER BY slip_id');
    for (const { slip_id: oid } of orders) {
      await db.tx(async (t) => {
        const s = await t.get('SELECT * FROM slips WHERE id = ?', [oid]);
        const lines = await t.all('SELECT * FROM slip_lines WHERE slip_id = ? ORDER BY sr', [oid]);
        for (const [type, col] of [['issue', 'qty_issued'], ['return', 'qty_returned']]) {
          const rows = lines.filter(l => Number(l[col]) > 0);
          if (!rows.length) continue;
          const M = MOVE[type];
          const docNo = await nextNo(t, M.seq, M.prefix, 'movements', 'doc_no');
          const mid = (await t.run(`INSERT INTO movements (doc_no, order_id, type, doc_date, doc_time, person, remarks, created_by, created_at)
            VALUES (?,?,?,?,?,?,?,?,?) RETURNING id`, [docNo, oid, type, s.slip_date, s.time_of_issue || '', '(entered before issue slips)',
            'Moved from the order when issue and return slips were introduced', s.created_by, now()])).id;
          for (const l of rows) {
            await t.run('INSERT INTO movement_lines (movement_id, order_line_id, material_name, unit, roll_lot, qty, remarks) VALUES (?,?,?,?,?,?,?)',
              [mid, l.id, l.material_name, l.unit, type === 'issue' ? (l.roll_lot || '') : '', Number(l[col]), '']);
          }
        }
        await t.run('UPDATE slip_lines SET qty_issued = NULL, qty_returned = NULL WHERE slip_id = ?', [oid]);
      });
    }
    await db.run("INSERT INTO settings (key, value) VALUES ('movements_migrated', '1') ON CONFLICT (key) DO NOTHING");
    if (orders.length) console.log(`Moved issued/returned quantities of ${orders.length} orders into issue and return slips.`);
  }

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

  // Errors: show our own messages, hide internal details.
  app.use((err, req, res, next) => {
    if (err.status) return res.status(err.status).json({ error: err.message });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Too much data in one save' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });

  app.listen(PORT, () => console.log(`RM Issue app running on http://localhost:${PORT}`));
}

main().catch((e) => {
  console.error('Could not start:', e.message);
  if (process.env.DATABASE_URL && /connect|password|auth|ENOTFOUND|getaddrinfo|SSL|timeout/i.test(e.message)) {
    console.error('Check DATABASE_URL: paste the full Neon connection string (starts with postgresql://) with no spaces or quotes.');
  }
  process.exit(1);
});
