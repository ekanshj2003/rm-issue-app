// RM Issue Slip app — MUMUKSH IMPEX LLP
// Admin keeps the BOM master (hidden from staff); staff create RM Issue Slips
// whose "Qty required" column is calculated from the BOM.

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const { open, TABLES } = require('./db');

const PORT = process.env.PORT || 3000;
const SESSION_DAYS = 30;

const DEFAULT_SETTINGS = {
  company_name: 'MUMUKSH IMPEX LLP',
  company_line: 'Address  ·  GSTIN  ·  Phone',
  slip_prefix: 'RMI-',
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
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const num = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v, max = 200) => (v === null || v === undefined ? '' : String(v)).trim().slice(0, max);
const round2 = (n) => Math.round(n * 100) / 100;
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

async function main() {
  const db = await open();
  console.log(`Database: ${db.kind === 'postgres' ? 'online Postgres (DATABASE_URL)' : 'local file'}`);

  // ---------- Defaults ----------
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', [k, v]);
  }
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
      console.log(' Log in and change it under "My password".');
      console.log('==============================================\n');
    }
    await db.run('INSERT INTO users (username, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
      [username, 'Admin', bcrypt.hashSync(password, 10), 'admin', now()]);
  }

  const getSettings = async () =>
    Object.fromEntries((await db.all('SELECT key, value FROM settings')).map(r => [r.key, r.value]));

  const bomFor = (q, productId) => q.all(`
    SELECT b.*, m.name AS material_name, m.unit
    FROM bom_lines b JOIN materials m ON m.id = b.material_id
    WHERE b.product_id = ? ORDER BY b.sort, b.id`, [productId]);

  // Qty required = planned pcs / 1000 × qty per 1000 pcs × (1 + wastage %)
  async function calcLines(productId, plannedQty) {
    return (await bomFor(db, productId)).map((b, i) => {
      const raw = (plannedQty / 1000) * b.qty_per_1000 * (1 + (b.wastage_pct || 0) / 100);
      return {
        sr: i + 1, material_name: b.material_name, unit: b.unit, gsm: b.gsm,
        // BOM keeps width in metres; the slip shows millimetres.
        width_mm: b.width_m ? String(Math.round(b.width_m * 1000)) : b.width_mm,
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
  app.get('/healthz', (req, res) => res.send('ok'));

  // Every state-changing request must be JSON from our own page (blocks simple cross-site form posts).
  app.use('/api', (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) && !req.is('application/json')) {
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
    if (!row || Number(row.expires_at) < Date.now() || !row.active) {
      if (row) await db.run('DELETE FROM sessions WHERE token = ?', [token]);
      return res.status(401).json({ error: 'Please log in' });
    }
    req.user = { id: row.id, username: row.username, name: row.name, role: row.role };
    next();
  });
  const adminOnly = (req, res, next) =>
    req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' });

  // --- Login with a simple per-IP limit ---
  const fails = new Map();
  app.post('/api/login', wrap(async (req, res) => {
    const ip = req.ip;
    const f = fails.get(ip) || { n: 0, until: 0 };
    if (f.until > Date.now()) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    const user = await db.get('SELECT * FROM users WHERE username = ?', [str(req.body.username, 60).toLowerCase()]);
    if (!user || !user.active || !bcrypt.compareSync(String(req.body.password || ''), user.password_hash)) {
      f.n += 1;
      if (f.n >= 10) { f.until = Date.now() + 15 * 60 * 1000; f.n = 0; }
      fails.set(ip, f);
      return res.status(401).json({ error: 'Wrong username or password' });
    }
    fails.delete(ip);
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

  app.get('/api/me', auth, (req, res) => res.json(req.user));

  app.post('/api/me/password', auth, wrap(async (req, res) => {
    const u = await db.get('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (!bcrypt.compareSync(String(req.body.current || ''), u.password_hash)) {
      return res.status(400).json({ error: 'Current password is wrong' });
    }
    const next = String(req.body.next || '');
    if (next.length < 6) return res.status(400).json({ error: 'New password needs at least 6 characters' });
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [bcrypt.hashSync(next, 10), u.id]);
    await db.run('DELETE FROM sessions WHERE user_id = ? AND token != ?', [u.id, req.cookies.sid]);
    res.json({ ok: true });
  }));

  app.get('/api/settings', auth, wrap(async (req, res) => res.json(await getSettings())));

  // ================= ADMIN: settings, users, materials, BOM =================
  app.put('/api/admin/settings', auth, adminOnly, wrap(async (req, res) => {
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
      if (k in req.body) {
        await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
          [k, str(req.body[k], 300)]);
      }
    }
    res.json(await getSettings());
  }));

  app.get('/api/admin/users', auth, adminOnly, wrap(async (req, res) => {
    res.json(await db.all('SELECT id, username, name, role, active, created_at FROM users ORDER BY role, username'));
  }));
  app.post('/api/admin/users', auth, adminOnly, wrap(async (req, res) => {
    const username = str(req.body.username, 60).toLowerCase();
    const password = String(req.body.password || '');
    const role = req.body.role === 'admin' ? 'admin' : 'staff';
    if (!/^[a-z0-9._-]{3,60}$/.test(username)) return res.status(400).json({ error: 'Username: 3+ letters/numbers, no spaces' });
    if (password.length < 6) return res.status(400).json({ error: 'Password needs at least 6 characters' });
    if (await db.get('SELECT 1 AS x FROM users WHERE username = ?', [username])) {
      return res.status(400).json({ error: 'That username already exists' });
    }
    const r = await db.run('INSERT INTO users (username, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
      [username, str(req.body.name, 80), bcrypt.hashSync(password, 10), role, now()]);
    res.json({ id: r.id });
  }));
  app.put('/api/admin/users/:id', auth, adminOnly, wrap(async (req, res) => {
    const id = Number(req.params.id);
    const u = await db.get('SELECT * FROM users WHERE id = ?', [id]);
    if (!u) return res.status(404).json({ error: 'Not found' });
    if (id === req.user.id && (req.body.active === false || req.body.role === 'staff')) {
      return res.status(400).json({ error: "You can't disable or demote your own account" });
    }
    if (req.body.password && String(req.body.password).length < 6) {
      return res.status(400).json({ error: 'Password needs at least 6 characters' });
    }
    if ('name' in req.body) await db.run('UPDATE users SET name = ? WHERE id = ?', [str(req.body.name, 80), id]);
    if ('role' in req.body) await db.run('UPDATE users SET role = ? WHERE id = ?', [req.body.role === 'admin' ? 'admin' : 'staff', id]);
    if ('active' in req.body) {
      await db.run('UPDATE users SET active = ? WHERE id = ?', [req.body.active ? 1 : 0, id]);
      if (!req.body.active) await db.run('DELETE FROM sessions WHERE user_id = ?', [id]);
    }
    if (req.body.password) {
      await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [bcrypt.hashSync(String(req.body.password), 10), id]);
      await db.run('DELETE FROM sessions WHERE user_id = ?', [id]);
    }
    res.json({ ok: true });
  }));

  app.get('/api/admin/materials', auth, adminOnly, wrap(async (req, res) => {
    res.json(await db.all(`SELECT m.*, (SELECT COUNT(*) FROM bom_lines b WHERE b.material_id = m.id) AS used
                           FROM materials m ORDER BY m.active DESC, m.name`));
  }));
  app.post('/api/admin/materials', auth, adminOnly, wrap(async (req, res) => {
    const name = str(req.body.name, 120);
    if (!name) return res.status(400).json({ error: 'Material name is required' });
    if (await db.get('SELECT 1 AS x FROM materials WHERE lower(name) = lower(?)', [name])) {
      return res.status(400).json({ error: 'That material already exists' });
    }
    const r = await db.run('INSERT INTO materials (name, unit) VALUES (?, ?) RETURNING id', [name, str(req.body.unit, 10) || 'kg']);
    res.json({ id: r.id });
  }));
  app.post('/api/admin/materials/bulk', auth, adminOnly, wrap(async (req, res) => {
    const out = {};
    for (const it of Array.isArray(req.body.items) ? req.body.items.slice(0, 100) : []) {
      const name = str(it.name, 120);
      if (!name) continue;
      const found = await db.get('SELECT id FROM materials WHERE lower(name) = lower(?)', [name]);
      out[name] = found ? found.id
        : (await db.run('INSERT INTO materials (name, unit) VALUES (?, ?) RETURNING id', [name, str(it.unit, 10) || 'kg'])).id;
    }
    res.json({ ids: out });
  }));
  app.put('/api/admin/materials/:id', auth, adminOnly, wrap(async (req, res) => {
    const id = Number(req.params.id);
    const m = await db.get('SELECT * FROM materials WHERE id = ?', [id]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    const name = str(req.body.name ?? m.name, 120) || m.name;
    if (await db.get('SELECT 1 AS x FROM materials WHERE lower(name) = lower(?) AND id != ?', [name, id])) {
      return res.status(400).json({ error: 'That material name already exists' });
    }
    await db.run('UPDATE materials SET name = ?, unit = ?, active = ? WHERE id = ?', [
      name, str(req.body.unit ?? m.unit, 10) || m.unit, 'active' in req.body ? (req.body.active ? 1 : 0) : m.active, id]);
    res.json({ ok: true });
  }));

  app.get('/api/admin/products', auth, adminOnly, wrap(async (req, res) => {
    const products = await db.all('SELECT * FROM products ORDER BY active DESC, category, name, size');
    for (const p of products) p.bom = await bomFor(db, p.id);
    res.json(products);
  }));

  async function saveProduct(id, body) {
    const category = str(body.category, 60);
    const name = str(body.name, 120);
    if (!category || !name) throw Object.assign(new Error('Category and product name are required'), { status: 400 });
    const lines = Array.isArray(body.bom) ? body.bom : [];
    for (const l of lines) {
      if (!(await db.get('SELECT 1 AS x FROM materials WHERE id = ?', [Number(l.material_id)]))) {
        throw Object.assign(new Error('Unknown material in BOM'), { status: 400 });
      }
    }
    const fields = [category, name, str(body.size, 20), str(body.format_no, 30), num(body.std_weight_g),
      body.active === false ? 0 : 1, now()];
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
          [id, Number(l.material_id), i++, num(l.qty_per_1000) || 0, num(l.wastage_pct) || 0, str(l.gsm, 20),
            str(l.width_mm, 20), num(l.width_m), num(l.length_m)]);
      }
      return id;
    });
  }
  app.post('/api/admin/products', auth, adminOnly, wrap(async (req, res) => {
    res.json({ id: await saveProduct(null, req.body) });
  }));
  app.put('/api/admin/products/:id', auth, adminOnly, wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!(await db.get('SELECT 1 AS x FROM products WHERE id = ?', [id]))) return res.status(404).json({ error: 'Not found' });
    res.json({ id: await saveProduct(id, req.body) });
  }));
  app.delete('/api/admin/products/:id', auth, adminOnly, wrap(async (req, res) => {
    await db.run('DELETE FROM products WHERE id = ?', [Number(req.params.id)]);
    res.json({ ok: true });
  }));

  // Backup = every table as one JSON file (works the same for both databases).
  app.get('/api/admin/backup', auth, adminOnly, wrap(async (req, res) => {
    const out = { app: 'rm-issue-app', exported_at: new Date().toISOString(), tables: {} };
    for (const t of TABLES) out.tables[t] = await db.all(`SELECT * FROM ${t} ORDER BY 1`);
    res.set('Content-Disposition', `attachment; filename="rm-issue-backup-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json(out);
  }));

  app.delete('/api/admin/slips/:id', auth, adminOnly, wrap(async (req, res) => {
    await db.run('DELETE FROM slips WHERE id = ?', [Number(req.params.id)]);
    res.json({ ok: true });
  }));

  // ================= STAFF + ADMIN: products list (no BOM), slips =================
  app.get('/api/products', auth, wrap(async (req, res) => {
    // Only what is needed to pick a product — no BOM figures.
    res.json(await db.all(`SELECT p.id, p.category, p.name, p.size,
                             (SELECT COUNT(*) FROM bom_lines b WHERE b.product_id = p.id) AS bom_count
                           FROM products p WHERE p.active = 1 ORDER BY p.category, p.name, p.size`));
  }));

  app.post('/api/slips/preview', auth, wrap(async (req, res) => {
    const p = await db.get('SELECT * FROM products WHERE id = ? AND active = 1', [Number(req.body.product_id)]);
    const planned = Math.round(num(req.body.planned_qty) || 0);
    if (!p) return res.status(400).json({ error: 'Choose a product' });
    if (planned <= 0) return res.status(400).json({ error: 'Enter planned quantity' });
    res.json({ lines: await calcLines(p.id, planned) });
  }));

  app.post('/api/slips', auth, wrap(async (req, res) => {
    const b = req.body;
    const p = await db.get('SELECT * FROM products WHERE id = ? AND active = 1', [Number(b.product_id)]);
    const planned = Math.round(num(b.planned_qty) || 0);
    if (!p) return res.status(400).json({ error: 'Choose a product' });
    if (planned <= 0) return res.status(400).json({ error: 'Enter planned quantity' });
    const lines = await calcLines(p.id, planned);
    if (!lines.length) return res.status(400).json({ error: 'This product has no BOM yet. Ask the admin to add it.' });
    const prefix = (await getSettings()).slip_prefix || 'RMI-';
    let id;
    for (let attempt = 0; attempt < 5 && !id; attempt++) {
      try {
        id = await db.tx(async (t) => {
          const last = Number((await t.get('SELECT MAX(id) AS m FROM slips')).m) || 0;
          const slipNo = `${prefix}${String(last + 1 + attempt).padStart(4, '0')}`;
          const sid = (await t.run(`INSERT INTO slips (slip_no, product_id, category, product_name, size, format_no, std_weight_g,
              planned_qty, slip_date, shift, time_of_issue, machine, issued_from, brand_sku, batch_no, operator, created_by, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [
            slipNo, p.id, p.category, p.name, p.size, p.format_no, p.std_weight_g, planned,
            str(b.slip_date, 10) || new Date().toISOString().slice(0, 10), str(b.shift, 20), str(b.time_of_issue, 10),
            str(b.machine, 60), str(b.issued_from, 60), str(b.brand_sku, 60), str(b.batch_no, 60), str(b.operator, 80),
            req.user.id, now()])).id;
          for (const l of lines) {
            await t.run(`INSERT INTO slip_lines (slip_id, sr, material_name, unit, gsm, width_mm, qty_required)
                         VALUES (?,?,?,?,?,?,?)`, [sid, l.sr, l.material_name, l.unit, l.gsm, l.width_mm, l.qty_required]);
          }
          return sid;
        });
      } catch (e) {
        if (!/unique|duplicate/i.test(e.message)) throw e; // two slips at the same moment: try the next number
      }
    }
    if (!id) return res.status(409).json({ error: 'Could not get a slip number. Please try again.' });
    res.json({ id });
  }));

  app.get('/api/slips', auth, wrap(async (req, res) => {
    const q = `%${str(req.query.q, 60).toLowerCase()}%`;
    res.json(await db.all(`SELECT s.id, s.slip_no, s.slip_date, s.shift, s.category, s.product_name, s.size,
                             s.planned_qty, s.machine, u.name AS created_by_name, u.username AS created_by_user
                           FROM slips s LEFT JOIN users u ON u.id = s.created_by
                           WHERE lower(s.slip_no) LIKE ? OR lower(s.product_name) LIKE ? OR lower(s.machine) LIKE ?
                             OR lower(s.batch_no) LIKE ?
                           ORDER BY s.id DESC LIMIT 300`, [q, q, q, q]));
  }));

  app.get('/api/slips/:id', auth, wrap(async (req, res) => {
    const s = await db.get('SELECT * FROM slips WHERE id = ?', [Number(req.params.id)]);
    if (!s) return res.status(404).json({ error: 'Not found' });
    s.lines = await db.all('SELECT * FROM slip_lines WHERE slip_id = ? ORDER BY sr', [s.id]);
    res.json(s);
  }));

  // Fill in issue details, issued / returned / waste and production after the shift.
  // Material list and Qty required stay as calculated from the BOM.
  app.put('/api/slips/:id', auth, wrap(async (req, res) => {
    const id = Number(req.params.id);
    const s = await db.get('SELECT * FROM slips WHERE id = ?', [id]);
    if (!s) return res.status(404).json({ error: 'Not found' });
    const b = req.body;
    // Fields left out of the request keep their current value.
    const keep = (k, max) => (k in b ? str(b[k], max) : s[k]);
    const keepNum = (k) => (k in b ? num(b[k]) : s[k]);
    await db.tx(async (t) => {
      await t.run(`UPDATE slips SET slip_date=?, shift=?, time_of_issue=?, machine=?, issued_from=?, brand_sku=?,
                   batch_no=?, operator=?, good_pcs=?, rejected_pcs=?, remarks=? WHERE id=?`, [
        keep('slip_date', 10) || s.slip_date, keep('shift', 20), keep('time_of_issue', 10), keep('machine', 60),
        keep('issued_from', 60), keep('brand_sku', 60), keep('batch_no', 60), keep('operator', 80),
        keepNum('good_pcs'), keepNum('rejected_pcs'), keep('remarks', 1000), id]);
      for (const l of Array.isArray(b.lines) ? b.lines : []) {
        await t.run(`UPDATE slip_lines SET roll_lot=?, qty_issued=?, qty_returned=?, qty_waste=?, remarks=?
                     WHERE id=? AND slip_id=?`,
          [str(l.roll_lot, 60), num(l.qty_issued), num(l.qty_returned), num(l.qty_waste), str(l.remarks, 120), Number(l.id), id]);
      }
    });
    res.json({ ok: true });
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

  // Errors: show our own messages, hide internal details.
  app.use((err, req, res, next) => {
    if (err.status) return res.status(err.status).json({ error: err.message });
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
