// RM Issue Slip app — MUMUKSH IMPEX LLP
// Admin keeps the BOM master (hidden from everyone else) and manages users and passwords.
// Plant Manager plans production (creates slips, edits the plan and planned qty, cancels unissued slips).
// Store Manager records what was issued, returned and produced.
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
  admin: { label: 'Admin', perms: ['bom', 'users', 'plan', 'issue', 'cancel', 'delete', 'reconcile', 'unlock', 'see_required'] },
  plant_manager: { label: 'Plant Manager', perms: ['plan', 'cancel', 'see_required'] },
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
  slip_prefix: 'RMI-',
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
  await db.run('UPDATE slips SET extra_pct = 0 WHERE extra_pct IS NULL'); // slips made before the extra % existed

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
    delete all.slip_seq;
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
    for (const p of products) p.bom = await bomFor(db, p.id);
    res.json(products);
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
      await log(t, user, 'bom_saved', `${category} — ${name}${fields[2] ? ' · ' + fields[2] : ''}: ${lines.length} materials`);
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

  // ================= SLIPS =================
  // Planned → Issued (store has entered issued qty) → Completed (production report entered); or Cancelled.
  const STATUS_SQL = `CASE WHEN s.cancelled_at IS NOT NULL THEN 'Cancelled' WHEN s.good_pcs IS NOT NULL THEN 'Completed'
    WHEN EXISTS (SELECT 1 FROM slip_lines x WHERE x.slip_id = s.id AND x.qty_issued IS NOT NULL) THEN 'Issued'
    ELSE 'Planned' END`;
  const getSlip = (q, id) => q.get(`SELECT s.*, ${STATUS_SQL} AS status FROM slips s WHERE s.id = ?`, [id]);
  // BOM rates stay with the admin.
  // Qty to issue = Qty required + the slip's extra % (countable items rounded up).
  const toIssue = (l, extra) => (l.qty_required === null || l.qty_required === undefined ? null
    : ['pcs', 'roll'].includes(l.unit) ? Math.ceil(l.qty_required * (1 + (extra || 0) / 100) - 1e-9)
      : round2(l.qty_required * (1 + (extra || 0) / 100)));
  // What each role may see on a slip line: BOM rates for the admin; the original Qty required for admin and plant manager.
  const shapeLines = (user, lines, extra) => lines.map(l => {
    const o = { ...l, qty_to_issue: toIssue(l, extra) };
    if (!can(user, 'reconcile')) { delete o.std_per_pc; delete o.wastage_pct; }
    if (!can(user, 'see_required')) delete o.qty_required;
    return o;
  });
  const extraNow = async () => { const v = Number((await getSettings()).extra_issue_pct); return Number.isFinite(v) ? v : 10; };
  const insertLine = (t, slipId, l) => t.run(`INSERT INTO slip_lines (slip_id, sr, material_id, material_name, unit, gsm, width_mm,
      qty_required, std_per_pc, wastage_pct, roll_lot, qty_issued, qty_returned, qty_waste, remarks)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [slipId, l.sr, l.material_id ?? null, l.material_name, l.unit, l.gsm || '', l.width_mm || '', l.qty_required,
      l.std_per_pc ?? null, l.wastage_pct ?? null, l.roll_lot || '', l.qty_issued ?? null, l.qty_returned ?? null,
      l.qty_waste ?? null, l.remarks || '']);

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

  const planFields = (b, s = {}) => {
    const v = (k, max) => (k in b ? str(b[k], max) : (s[k] ?? ''));
    const slipDate = v('slip_date', 10) || todayIST();
    if (!isDate(slipDate)) throw bad('Date is not valid');
    const shift = v('shift', 20);
    if (shift && !['Day', 'Night'].includes(shift)) throw bad('Shift must be Day or Night');
    const time = v('time_of_issue', 5);
    if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw bad('Time of issue is not valid');
    return { slip_date: slipDate, shift, time_of_issue: time, machine: v('machine', 60), issued_from: v('issued_from', 60),
      brand_sku: v('brand_sku', 60), batch_no: v('batch_no', 60), operator: v('operator', 80) };
  };

  app.post('/api/slips', auth, need('plan'), wrap(async (req, res) => {
    const b = req.body;
    const p = await db.get('SELECT * FROM products WHERE id = ? AND active = 1', [Number(b.product_id)]);
    if (!p) throw bad('Choose a product');
    const planned = plannedQty(b.planned_qty);
    const f = planFields(b);
    const lines = await calcLines(p.id, planned);
    if (!lines.length) throw bad('This product has no BOM yet. Ask the admin to add it.');
    const prefix = (await getSettings()).slip_prefix ?? 'RMI-';
    const extra = await extraNow(); // this slip keeps the extra % in force when it was made
    const id = await db.tx(async (t) => {
      // Slip number: the lowest number freed by a deleted slip is used again first, so the sequence has no gaps;
      // otherwise the next number. Touching the counter row first makes two slips at the same moment wait their turn.
      const seq = Number((await t.get("UPDATE settings SET value = value WHERE key = 'slip_seq' RETURNING value")).value) || 0;
      const used = new Set((await t.all('SELECT slip_no FROM slips')).map(r => r.slip_no)
        .filter(n => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length))).map(n => Number(n.slice(prefix.length))));
      // Cancelled slips stay in the table, so their numbers are never handed out again.
      let next = 1;
      while (used.has(next)) next++;
      if (next > seq) await t.run("UPDATE settings SET value = ? WHERE key = 'slip_seq'", [String(next)]);
      const slipNo = `${prefix}${String(next).padStart(4, '0')}`;
      const at = now();
      const sid = (await t.run(`INSERT INTO slips (slip_no, product_id, category, product_name, size, format_no, std_weight_g,
          planned_qty, slip_date, shift, time_of_issue, machine, issued_from, brand_sku, batch_no, operator, created_by, created_at, updated_at, extra_pct)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [
        slipNo, p.id, p.category, p.name, p.size, p.format_no, p.std_weight_g, planned,
        f.slip_date, f.shift, f.time_of_issue, f.machine, f.issued_from, f.brand_sku, f.batch_no, f.operator, req.user.id, at, at, extra])).id;
      for (const l of lines) await insertLine(t, sid, l);
      await log(t, req.user, 'slip_created', `${p.name} ${p.size} · ${planned.toLocaleString('en-IN')} pcs · ${f.slip_date} ${f.shift}`,
        { id: sid, slip_no: slipNo });
      return sid;
    });
    res.json({ id });
  }));

  app.get('/api/slips', auth, wrap(async (req, res) => {
    const q = `%${str(req.query.q, 60).toLowerCase()}%`;
    const st = ['Planned', 'Issued', 'Completed', 'Cancelled'].includes(req.query.status) ? req.query.status : null;
    res.json(await db.all(`SELECT * FROM (
                             SELECT s.id, s.slip_no, s.slip_date, s.shift, s.category, s.product_name, s.size, s.batch_no,
                               s.planned_qty, s.good_pcs, s.machine, ${STATUS_SQL} AS status FROM slips s) z
                           WHERE (lower(slip_no) LIKE ? OR lower(product_name) LIKE ? OR lower(machine) LIKE ? OR lower(batch_no) LIKE ?)
                             ${st ? 'AND status = ?' : ''}
                           ORDER BY id DESC LIMIT 300`, st ? [q, q, q, q, st] : [q, q, q, q]));
  }));

  app.get('/api/slips/:id', auth, wrap(async (req, res) => {
    const s = await getSlip(db, Number(req.params.id));
    if (!s) return res.status(404).json({ error: 'Not found' });
    s.lines = shapeLines(req.user, await db.all('SELECT * FROM slip_lines WHERE slip_id = ? ORDER BY sr', [s.id]), s.extra_pct);
    if (!can(req.user, 'see_required')) delete s.extra_pct;
    if (s.cancelled_by) {
      const u = await db.get('SELECT name, username FROM users WHERE id = ?', [s.cancelled_by]);
      s.cancelled_by_name = u ? (u.name || u.username) : '';
    }
    res.json(s);
  }));

  app.get('/api/slips/:id/history', auth, wrap(async (req, res) => {
    res.json(await db.all('SELECT at, username, action, details FROM audit_log WHERE slip_id = ? ORDER BY id DESC',
      [Number(req.params.id)]));
  }));

  // One slip, two owners:
  //   plan  (Admin, Plant Manager): date, shift, machine… and planned qty (Qty required is recalculated from the BOM)
  //   issue (Admin, Store Manager): roll/lot, issued, returned, waste and the production report
  // Locks: cancelled slips can't be edited; a completed slip's plan is locked for the Plant Manager.
  app.put('/api/slips/:id', auth, wrap(async (req, res) => {
    const id = Number(req.params.id);
    const s = await getSlip(db, id);
    if (!s) return res.status(404).json({ error: 'Not found' });
    const admin = can(req.user, 'unlock');
    let canPlan = can(req.user, 'plan'), canIssue = can(req.user, 'issue');
    if (!canPlan && !canIssue) return res.status(403).json({ error: "Your role can't change slips" });
    if (s.status === 'Cancelled') throw bad('This slip is cancelled. Admin can restore it first.');
    const b = req.body;
    // Someone else saved this slip after it was opened here: don't overwrite their work.
    if (b.updated_at && s.updated_at && b.updated_at !== s.updated_at) {
      throw bad('Someone else changed this slip after you opened it. Reload to see their changes, then try again.', 409);
    }
    const wantsPlan = ['planned_qty', 'slip_date', 'shift', 'time_of_issue', 'machine', 'issued_from', 'brand_sku', 'batch_no', 'operator']
      .some(k => k in b);
    if (canPlan && !admin && s.status === 'Completed' && wantsPlan && !canIssue) {
      // Only refuse if something in the plan actually changed.
      const f = planFields(b, s);
      const changed = Object.keys(f).some(k => f[k] !== (s[k] ?? '')) || ('planned_qty' in b && Number(b.planned_qty) !== s.planned_qty);
      if (changed) throw bad('This slip is completed, so the plan is locked. Ask Admin to change it.');
      canPlan = false;
    }

    const changes = [];
    let f = null, planned = s.planned_qty;
    if (canPlan) {
      f = planFields(b, s);
      for (const k of Object.keys(f)) if (f[k] !== (s[k] ?? '')) changes.push(`${k.replace(/_/g, ' ')}: ${s[k] || '—'} → ${f[k] || '—'}`);
      if ('planned_qty' in b) planned = plannedQty(b.planned_qty);
      if (planned !== s.planned_qty) changes.push(`planned qty: ${s.planned_qty} → ${planned}`);
    }
    let good = s.good_pcs, rej = s.rejected_pcs, remarks = s.remarks;
    const oldLines = await db.all('SELECT * FROM slip_lines WHERE slip_id = ? ORDER BY sr', [id]);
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
        if (!o) continue; // not a line of this slip
        const lbl = o.material_name;
        const iss = qty(l.qty_issued, `${lbl}: qty issued`), ret = qty(l.qty_returned, `${lbl}: qty returned`),
          wst = qty(l.qty_waste, `${lbl}: waste`);
        if (iss === null && (ret || wst)) throw bad(`${lbl}: enter qty issued before returned or waste`);
        if (ret !== null && iss !== null && ret > iss) throw bad(`${lbl}: returned (${ret}) is more than issued (${iss})`);
        if (wst !== null && iss !== null && wst > iss - (ret || 0) + 1e-9) throw bad(`${lbl}: waste (${wst}) is more than net consumed (${round3(iss - (ret || 0))})`);
        const row = { id: o.id, roll_lot: str(l.roll_lot, 60), qty_issued: iss, qty_returned: ret, qty_waste: wst, remarks: str(l.remarks, 120) };
        for (const k of ['qty_issued', 'qty_returned', 'qty_waste', 'roll_lot']) {
          if ((row[k] ?? '') !== (o[k] ?? '')) changes.push(`${lbl} ${k.replace('qty_', '').replace('_', ' ')}: ${o[k] ?? '—'} → ${row[k] ?? '—'}`);
        }
        lineUpdates.push(row);
      }
      if (good !== null && !oldLines.some(o => {
        const u = lineUpdates.find(x => x.id === o.id); return (u ? u.qty_issued : o.qty_issued) !== null;
      })) throw bad('Enter the material issued before the production report');
    }
    // New BOM figures when the planned quantity changes.
    let newLines = null;
    if (planned !== s.planned_qty && s.product_id) {
      newLines = await calcLines(s.product_id, planned);
      if (!newLines.length) newLines = null; // product or BOM gone: scale the existing quantities instead
    }
    if (!changes.length) return res.json({ ok: true, unchanged: true, updated_at: s.updated_at });

    const at = now();
    await db.tx(async (t) => {
      // Re-check inside the transaction so two saves at the same moment can't both win.
      const cur = await t.get('SELECT updated_at FROM slips WHERE id = ?', [id]);
      if ((cur.updated_at || '') !== (s.updated_at || '')) throw bad('Someone else changed this slip just now. Reload and try again.', 409);
      const F = f || s;
      await t.run(`UPDATE slips SET slip_date=?, shift=?, time_of_issue=?, machine=?, issued_from=?, brand_sku=?,
                   batch_no=?, operator=?, planned_qty=?, good_pcs=?, rejected_pcs=?, remarks=?, updated_at=? WHERE id=?`, [
        F.slip_date, F.shift, F.time_of_issue, F.machine, F.issued_from, F.brand_sku, F.batch_no, F.operator,
        planned, good, rej, remarks, at, id]);
      for (const u of lineUpdates) {
        await t.run('UPDATE slip_lines SET roll_lot=?, qty_issued=?, qty_returned=?, qty_waste=?, remarks=? WHERE id=? AND slip_id=?',
          [u.roll_lot, u.qty_issued, u.qty_returned, u.qty_waste, u.remarks, u.id, id]);
      }
      if (planned !== s.planned_qty) {
        const old = await t.all('SELECT * FROM slip_lines WHERE slip_id = ? ORDER BY sr', [id]);
        if (newLines) {
          // Rebuild from the BOM, keeping whatever the store already entered for each material.
          const used = new Set();
          const pick = (nl) => old.find(o => !used.has(o.id) && ((o.material_id && o.material_id === nl.material_id) || o.material_name === nl.material_name));
          const rows = newLines.map(nl => { const o = pick(nl); if (!o) return nl; used.add(o.id);
            return { ...nl, roll_lot: o.roll_lot, qty_issued: o.qty_issued, qty_returned: o.qty_returned, qty_waste: o.qty_waste, remarks: o.remarks }; });
          for (const o of old) {
            if (!used.has(o.id) && (o.qty_issued !== null || o.qty_returned !== null || o.qty_waste !== null)) rows.push({ ...o, qty_required: 0 });
          }
          await t.run('DELETE FROM slip_lines WHERE slip_id = ?', [id]);
          let sr = 1;
          for (const r of rows) await insertLine(t, id, { ...r, sr: sr++ });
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

  // Cancel: Plant Manager (only before any material is issued) or Admin (any time). Cancelled slips leave the reports.
  app.post('/api/slips/:id/cancel', auth, need('cancel'), wrap(async (req, res) => {
    const s = await getSlip(db, Number(req.params.id));
    if (!s) return res.status(404).json({ error: 'Not found' });
    if (s.status === 'Cancelled') throw bad('Already cancelled');
    if (!can(req.user, 'unlock') && s.status !== 'Planned') {
      throw bad('Material has already been issued for this slip. Ask Admin to cancel it.');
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
    if (s.status !== 'Cancelled') throw bad('This slip is not cancelled');
    const at = now();
    await db.tx(async (t) => {
      await t.run('UPDATE slips SET cancelled_at = NULL, cancelled_by = NULL, cancel_reason = NULL, updated_at = ? WHERE id = ?', [at, s.id]);
      await log(t, req.user, 'slip_restored', '', s);
    });
    res.json({ ok: true });
  }));

  // Delete: Admin only. The slip number and a summary stay in the activity log.
  app.delete('/api/admin/slips/:id', auth, need('delete'), wrap(async (req, res) => {
    const s = await getSlip(db, Number(req.params.id));
    if (!s) return res.status(404).json({ error: 'Not found' });
    await db.tx(async (t) => {
      await t.run('DELETE FROM slips WHERE id = ?', [s.id]);
      await log(t, req.user, 'slip_deleted', `${s.product_name} ${s.size} · ${s.planned_qty} pcs · ${s.slip_date} · was ${s.status}`, s);
    });
    res.json({ ok: true });
  }));

  // ================= Consumption & reconciliation =================
  // Consumption (all roles): required, issued, returned, waste and net consumed per material.
  // Reconciliation (admin only): actual net consumed vs BOM standard for the good pieces produced.
  // Cancelled slips are left out.
  app.get('/api/reports/consumption', auth, wrap(async (req, res) => {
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
    const rec = can(req.user, 'reconcile');
    const seeReq = can(req.user, 'see_required');
    const bySlip = new Map(slips.map(x => [x.id, x]));
    const mats = new Map();
    const perSlip = new Map(slips.map(x => [x.id, { net_kg: 0, required_kg: 0, to_issue_kg: 0, std_kg: 0, allowed_kg: 0, actual_kg: 0, issued: false }]));
    for (const l of lines) {
      const sl = bySlip.get(l.slip_id);
      const key = l.material_name + '|' + l.unit;
      const m = mats.get(key) || { material: l.material_name, unit: l.unit, required: 0, to_issue: 0, issued: 0, returned: 0, waste: 0, net: 0,
        std: 0, allowed: 0, actual: 0, rec_slips: 0 };
      const net = l.qty_issued === null ? 0 : l.qty_issued - (l.qty_returned || 0);
      const ti = toIssue(l, sl.extra_pct) || 0;
      m.required += l.qty_required || 0; m.to_issue += ti; m.issued += l.qty_issued || 0; m.returned += l.qty_returned || 0;
      m.waste += l.qty_waste || 0; m.net += net;
      const ps = perSlip.get(l.slip_id);
      if (l.unit === 'kg') { ps.net_kg += net; ps.required_kg += l.qty_required || 0; ps.to_issue_kg += ti; }
      if (l.qty_issued !== null) ps.issued = true;
      // Reconcile only completed slips, and only materials that were issued.
      if (sl.good_pcs !== null && l.qty_issued !== null) {
        const rate = l.std_per_pc !== null && l.std_per_pc !== undefined ? l.std_per_pc
          : (sl.planned_qty ? (l.qty_required || 0) / sl.planned_qty : 0); // older slips: rate from qty required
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

  app.get('/api/reports/filters', auth, wrap(async (req, res) => {
    res.json({
      products: await db.all('SELECT DISTINCT product_name AS name, size FROM slips ORDER BY product_name, size'),
      machines: (await db.all("SELECT DISTINCT machine FROM slips WHERE machine != '' ORDER BY machine")).map(r => r.machine),
    });
  }));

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
