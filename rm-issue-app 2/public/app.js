'use strict';

// ---------- tiny helpers (all text goes in with textContent — never as HTML) ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) {
    if (k === null || k === undefined || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}
const $app = document.getElementById('app');
const fmt = (n, d = 2) => (n === null || n === undefined || n === '' ? '' :
  Number(n).toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d }));
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
const dmy = (iso) => (iso ? iso.split('-').reverse().join('-') : '');

function toast(msg, bad) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.className = 'show' + (bad ? ' bad' : '');
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.className = ''), 2600);
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/api/login') { state.me = null; route(); throw new Error(data.error || 'Please log in'); }
  if (!res.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}

const state = { me: null, settings: {} };
const isAdmin = () => state.me && state.me.role === 'admin';

// ---------- layout ----------
function renderNav() {
  const bar = document.getElementById('topbar');
  bar.hidden = !state.me;
  if (!state.me) return;
  document.getElementById('brandName').textContent = state.settings.company_name || 'MUMUKSH IMPEX LLP';
  document.getElementById('whoName').textContent = state.me.name || state.me.username;
  const cur = location.hash.split('/')[1] || 'slips';
  const link = (key, label) => h('a', { href: '#/' + key, class: cur === key ? 'active' : '' }, label);
  const nav = document.getElementById('nav');
  const items = [link('new', '+ New slip'), link('slips', 'Slips'), link('password', 'My password')];
  if (isAdmin()) items.push(h('span', { class: 'sep' }), h('span', { class: 'admin-tag' }, 'Admin'),
    link('bom', 'BOM master'), link('materials', 'Materials'), link('users', 'Users'), link('settings', 'Settings'));
  nav.replaceChildren(...items);
  document.getElementById('dlBtn').hidden = isInstalled();
}

document.getElementById('logoutBtn').addEventListener('click', async () => {
  await api('POST', '/api/logout', {}).catch(() => {});
  state.me = null; location.hash = '#/slips'; route();
});

// ---------- router ----------
const routes = {
  slips: viewSlips, new: viewNew, slip: viewSlip, password: viewPassword, install: viewInstall,
  bom: viewBom, materials: viewMaterials, users: viewUsers, settings: viewSettings,
};
const adminRoutes = new Set(['bom', 'materials', 'users', 'settings']);

async function route() {
  if (!state.me) {
    try { state.me = await (await fetch('/api/me', { credentials: 'same-origin' })).json(); if (!state.me.id) state.me = null; }
    catch { state.me = null; }
    if (state.me) state.settings = await api('GET', '/api/settings').catch(() => ({}));
  }
  renderNav();
  const k0 = location.hash.split('/')[1];
  if (!state.me) return k0 === 'install' ? viewInstall() : viewLogin();
  const [, key = 'slips', arg] = location.hash.split('/');
  if (adminRoutes.has(key) && !isAdmin()) { location.hash = '#/slips'; return; }
  $app.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
  try { await (routes[key] || viewSlips)(arg); }
  catch (e) { $app.replaceChildren(h('div', { class: 'card err' }, e.message)); }
}
window.addEventListener('hashchange', route);

// ---------- login ----------
function viewLogin() {
  const err = h('div', { class: 'err' });
  const u = h('input', { autocomplete: 'username', required: true });
  const p = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault(); err.textContent = '';
      try {
        state.me = await api('POST', '/api/login', { username: u.value, password: p.value });
        state.settings = await api('GET', '/api/settings');
        if (!location.hash || location.hash === '#/') location.hash = '#/slips';
        route();
      } catch (ex) { err.textContent = ex.message; }
    },
  },
    h('label', { class: 'f' }, 'Username', u), h('br'),
    h('label', { class: 'f' }, 'Password', p), h('br'),
    err, h('button', { class: 'btn', type: 'submit', style: 'width:100%;justify-content:center' }, 'Log in'));
  $app.replaceChildren(h('div', { class: 'login' },
    h('img', { src: '/logo.png', alt: 'Mumuksh Impex LLP' }), h('h1', {}, 'RM Issue Slips'), h('div', { class: 'card' }, form),
    isInstalled() ? null : h('div', { class: 'dlcard' },
      h('div', {}, h('b', {}, 'Get the app'), h('div', { class: 'muted' }, 'Phone, Windows PC or Mac')),
      h('button', { class: 'btn ghost', onclick: downloadApp }, '⬇ Download app'))));
  u.focus();
}

// ---------- slips list ----------
async function viewSlips() {
  const q = h('input', { placeholder: 'Search slip no., product, machine, batch…', style: 'max-width:340px' });
  const body = h('tbody');
  const load = async () => {
    const rows = await api('GET', '/api/slips?q=' + encodeURIComponent(q.value));
    body.replaceChildren(...(rows.length ? rows.map(r => h('tr', {},
      h('td', {}, h('a', { href: '#/slip/' + r.id }, r.slip_no)),
      h('td', {}, dmy(r.slip_date)), h('td', {}, r.shift),
      h('td', {}, `${r.product_name}${r.size ? ' · ' + r.size : ''}`), h('td', { class: 'muted' }, r.category),
      h('td', { class: 'num' }, Number(r.planned_qty).toLocaleString('en-IN')),
      h('td', {}, r.machine), h('td', { class: 'muted' }, r.created_by_name || r.created_by_user || ''),
      h('td', { class: 'num' },
        h('a', { class: 'btn small ghost', href: '#/slip/' + r.id }, 'Open'), ' ',
        h('a', { class: 'btn small', href: '/print.html?id=' + r.id, target: '_blank' }, 'Print')),
    )) : [h('tr', {}, h('td', { colspan: 9, class: 'empty' }, 'No slips yet. Click “+ New slip” to make one.'))]));
  };
  let t; q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(load, 250); });
  $app.replaceChildren(
    h('div', { class: 'row' }, h('div', {}, h('h1', {}, 'RM Issue Slips'), h('p', { class: 'sub' }, 'All slips, newest first.')),
      h('span', { class: 'spacer' }), h('a', { class: 'btn', href: '#/new' }, '+ New slip')),
    h('div', { class: 'card' }, h('div', { class: 'row', style: 'margin-bottom:12px' }, q),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' },
        h('thead', {}, h('tr', {}, ['Slip No.', 'Date', 'Shift', 'Product', 'Category', 'Planned pcs', 'Machine', 'Made by', '']
          .map((x, i) => h('th', { class: i === 5 ? 'num' : '' }, x)))), body))));
  await load();
}

// ---------- shared: issue details fields ----------
function detailFields(s) {
  const f = {
    slip_date: h('input', { type: 'date', value: s.slip_date || today() }),
    shift: h('select', {}, ['', 'Day', 'Night'].map(x => h('option', { value: x }, x || '—'))),
    time_of_issue: h('input', { type: 'time', value: s.time_of_issue || '' }),
    machine: h('input', { value: s.machine || '', placeholder: 'e.g. M-02 / Pant line 1' }),
    issued_from: h('input', { value: s.issued_from || '', placeholder: 'Godown / Store' }),
    brand_sku: h('input', { value: s.brand_sku || '' }),
    batch_no: h('input', { value: s.batch_no || '' }),
    operator: h('input', { value: s.operator || '', placeholder: 'Operator / Supervisor' }),
  };
  f.shift.value = s.shift || '';
  const labels = { slip_date: 'Date', shift: 'Shift', time_of_issue: 'Time of issue', machine: 'Machine No. / Name',
    issued_from: 'Issued from', brand_sku: 'Brand / SKU', batch_no: 'Prod. Order / Batch No.', operator: 'Operator / Supervisor' };
  const grid = h('div', { class: 'grid' }, Object.entries(f).map(([k, el]) => h('label', { class: 'f' }, labels[k], el)));
  const values = () => Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));
  return { grid, values };
}

// ---------- new slip ----------
async function viewNew() {
  const products = await api('GET', '/api/products');
  const sel = h('select', {}, h('option', { value: '' }, '— Choose product —'));
  const cats = [...new Set(products.map(p => p.category))];
  for (const c of cats) {
    sel.append(h('optgroup', { label: c }, products.filter(p => p.category === c).map(p =>
      h('option', { value: p.id, disabled: !p.bom_count }, `${p.name}${p.size ? ' · ' + p.size : ''}${p.bom_count ? '' : ' (no BOM)'}`))));
  }
  const qty = h('input', { type: 'number', min: 1, step: 1, placeholder: 'e.g. 16000' });
  const det = detailFields({});
  const err = h('div', { class: 'err' });
  const previewBody = h('tbody');
  const previewCard = h('div', { class: 'card', hidden: true },
    h('h2', {}, 'Raw material required'),
    h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', {}, h('tr', {}, ['Sr', 'Material', 'GSM', 'Width (mm)', 'Unit', 'Qty required'].map((x, i) => h('th', { class: i === 5 ? 'num' : '' }, x)))),
      previewBody)));
  const saveBtn = h('button', { class: 'btn', disabled: true }, 'Save & print slip');

  let t;
  const preview = async () => {
    err.textContent = '';
    if (!sel.value || !(Number(qty.value) > 0)) { previewCard.hidden = true; saveBtn.disabled = true; return; }
    try {
      const { lines } = await api('POST', '/api/slips/preview', { product_id: sel.value, planned_qty: qty.value });
      const kg = lines.filter(l => l.unit === 'kg').reduce((a, l) => a + l.qty_required, 0);
      previewBody.replaceChildren(...lines.map(l => h('tr', {},
        h('td', { class: 'muted' }, l.sr), h('td', {}, l.material_name), h('td', {}, l.gsm), h('td', {}, l.width_mm),
        h('td', {}, l.unit), h('td', { class: 'calc' }, fmt(l.qty_required, l.unit === 'kg' ? 2 : 0)))),
        h('tr', {}, h('td', { colspan: 5, style: 'text-align:right;font-weight:700;color:var(--navy)' }, 'Total (kg items)'),
          h('td', { class: 'calc' }, fmt(kg))));
      previewCard.hidden = false; saveBtn.disabled = false;
    } catch (e) { err.textContent = e.message; previewCard.hidden = true; saveBtn.disabled = true; }
  };
  sel.addEventListener('change', preview);
  qty.addEventListener('input', () => { clearTimeout(t); t = setTimeout(preview, 300); });

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    try {
      const { id } = await api('POST', '/api/slips', { product_id: sel.value, planned_qty: qty.value, ...det.values() });
      toast('Slip saved');
      window.open('/print.html?id=' + id + '&auto=1', '_blank');
      location.hash = '#/slip/' + id;
    } catch (e) { err.textContent = e.message; saveBtn.disabled = false; }
  });

  $app.replaceChildren(
    h('h1', {}, 'New RM Issue Slip'),
    h('p', { class: 'sub' }, 'Choose the product and planned quantity. Raw material required is calculated from the BOM.'),
    h('div', { class: 'card' }, h('h2', {}, 'Product'),
      h('div', { class: 'grid' }, h('label', { class: 'f' }, 'Product / size', sel), h('label', { class: 'f' }, 'Planned qty (pcs)', qty))),
    h('div', { class: 'card' }, h('h2', {}, 'Issue details'), det.grid),
    previewCard, err, h('div', { class: 'row' }, saveBtn, h('a', { class: 'btn ghost', href: '#/slips' }, 'Cancel')));
}

// ---------- open / fill a slip ----------
async function viewSlip(id) {
  const s = await api('GET', '/api/slips/' + id);
  const det = detailFields(s);
  const n = (v) => h('input', { type: 'number', step: 'any', min: 0, value: v ?? '', style: 'width:90px' });
  const rows = s.lines.map(l => {
    const r = { id: l.id, roll_lot: h('input', { value: l.roll_lot, style: 'width:110px' }), qty_issued: n(l.qty_issued),
      qty_returned: n(l.qty_returned), qty_waste: n(l.qty_waste), remarks: h('input', { value: l.remarks, style: 'min-width:120px' }) };
    r.net = h('td', { class: 'calc' });
    r.upd = () => { r.net.textContent = r.qty_issued.value === '' ? '' : fmt(Number(r.qty_issued.value) - Number(r.qty_returned.value || 0)); };
    r.qty_issued.addEventListener('input', r.upd); r.qty_returned.addEventListener('input', r.upd); r.upd();
    r.tr = h('tr', {}, h('td', { class: 'muted' }, l.sr), h('td', {}, l.material_name), h('td', {}, l.gsm), h('td', {}, l.width_mm),
      h('td', {}, l.unit), h('td', {}, r.roll_lot), h('td', { class: 'num' }, fmt(l.qty_required, l.unit === 'kg' ? 2 : 0)),
      h('td', {}, r.qty_issued), h('td', {}, r.qty_returned), h('td', {}, r.qty_waste), r.net, h('td', {}, r.remarks));
    return r;
  });
  const good = h('input', { type: 'number', min: 0, value: s.good_pcs ?? '' });
  const rej = h('input', { type: 'number', min: 0, value: s.rejected_pcs ?? '' });
  const remarks = h('textarea', {}, s.remarks || '');
  const err = h('div', { class: 'err' });
  const save = async (thenPrint) => {
    err.textContent = '';
    try {
      await api('PUT', '/api/slips/' + s.id, {
        ...det.values(), good_pcs: good.value, rejected_pcs: rej.value, remarks: remarks.value,
        lines: rows.map(r => ({ id: r.id, roll_lot: r.roll_lot.value, qty_issued: r.qty_issued.value,
          qty_returned: r.qty_returned.value, qty_waste: r.qty_waste.value, remarks: r.remarks.value })),
      });
      toast('Saved');
      if (thenPrint) window.open('/print.html?id=' + s.id + '&auto=1', '_blank');
    } catch (e) { err.textContent = e.message; }
  };
  const del = isAdmin() ? h('button', { class: 'btn danger', onclick: async () => {
    if (!confirm(`Delete slip ${s.slip_no}? This cannot be undone.`)) return;
    await api('DELETE', '/api/admin/slips/' + s.id); toast('Slip deleted'); location.hash = '#/slips';
  } }, 'Delete slip') : null;

  $app.replaceChildren(
    h('div', { class: 'row' },
      h('div', {}, h('h1', {}, `Slip ${s.slip_no}`),
        h('p', { class: 'sub' }, `${s.product_name}${s.size ? ' · ' + s.size : ''} · ${s.category} · Planned ${Number(s.planned_qty).toLocaleString('en-IN')} pcs`)),
      h('span', { class: 'spacer' }), h('a', { class: 'btn ghost', href: '/print.html?id=' + s.id, target: '_blank' }, 'Print')),
    h('div', { class: 'card' }, h('h2', {}, 'Issue details'), det.grid),
    h('div', { class: 'card' }, h('h2', {}, 'Raw material issued'),
      h('p', { class: 'muted', style: 'margin-top:-6px' }, 'Qty required comes from the BOM and cannot be changed here. Fill issued / returned / waste after the shift, or leave blank and write on the printout.'),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' },
        h('thead', {}, h('tr', {}, ['Sr', 'Material', 'GSM', 'Width', 'Unit', 'Roll / Lot No.', 'Qty required', 'Qty issued', 'Qty returned', 'Rejection / waste', 'Net consumed', 'Remarks']
          .map((x, i) => h('th', { class: i >= 6 && i <= 10 ? 'num' : '' }, x)))),
        h('tbody', {}, rows.map(r => r.tr))))),
    h('div', { class: 'card' }, h('h2', {}, 'Production'),
      h('div', { class: 'grid' }, h('label', { class: 'f' }, 'Good pcs produced', good), h('label', { class: 'f' }, 'Rejected pcs', rej)),
      h('br'), h('label', { class: 'f' }, 'Remarks', remarks)),
    err,
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => save(false) }, 'Save'),
      h('button', { class: 'btn ghost', onclick: () => save(true) }, 'Save & print'), h('span', { class: 'spacer' }), del));
}

// ---------- my password ----------
function viewPassword() {
  const cur = h('input', { type: 'password', autocomplete: 'current-password' });
  const nw = h('input', { type: 'password', autocomplete: 'new-password' });
  const nw2 = h('input', { type: 'password', autocomplete: 'new-password' });
  const err = h('div', { class: 'err' });
  $app.replaceChildren(h('h1', {}, 'My password'), h('p', { class: 'sub' }, 'Change the password you log in with.'),
    h('div', { class: 'card', style: 'max-width:420px' },
      h('label', { class: 'f' }, 'Current password', cur), h('br'),
      h('label', { class: 'f' }, 'New password (6+ characters)', nw), h('br'),
      h('label', { class: 'f' }, 'Repeat new password', nw2), h('br'), err,
      h('button', { class: 'btn', onclick: async () => {
        err.textContent = '';
        if (nw.value !== nw2.value) { err.textContent = 'New passwords do not match'; return; }
        try { await api('POST', '/api/me/password', { current: cur.value, next: nw.value }); toast('Password changed'); cur.value = nw.value = nw2.value = ''; }
        catch (e) { err.textContent = e.message; }
      } }, 'Change password')));
}

// ================= ADMIN =================
const lockNote = () => h('div', { class: 'lock' }, '🔒', h('span', {}, 'Admin only. Staff never see these figures — they only see the calculated quantities on each slip.'));

async function viewBom(arg) {
  const [products, materials] = await Promise.all([api('GET', '/api/admin/products'), api('GET', '/api/admin/materials')]);
  const activeMats = materials.filter(m => m.active);
  const selId = arg === 'new' ? 'new' : Number(arg) || (products[0] && products[0].id) || 'new';
  const p = selId === 'new' ? { category: 'Baby Pant', name: '', size: '', format_no: 'RM/F-02', std_weight_g: '', active: 1, bom: [] }
    : products.find(x => x.id === selId);
  if (!p) { location.hash = '#/bom'; return; }

  // product list
  const list = h('div', { class: 'card plist' }, h('a', { href: '#/bom/new', class: selId === 'new' ? 'sel' : '' }, h('b', {}, '+ Add product')));
  for (const c of [...new Set(products.map(x => x.category))]) {
    list.append(h('div', { class: 'grp' }, c));
    products.filter(x => x.category === c).forEach(x => list.append(
      h('a', { href: '#/bom/' + x.id, class: x.id === selId ? 'sel' : '' },
        h('span', {}, `${x.name}${x.size ? ' · ' + x.size : ''}`),
        x.active ? h('span', { class: 'muted' }, x.bom.length) : h('span', { class: 'pill off' }, 'off'))));
  }

  // header fields
  const cat = h('input', { value: p.category, list: 'cats' });
  const cats = h('datalist', { id: 'cats' }, ['Baby Pant', 'Baby Diaper', 'Adult Pant', 'Adult Diaper', 'Period Panty', ...products.map(x => x.category)]
    .filter((v, i, a) => a.indexOf(v) === i).map(c => h('option', { value: c })));
  const name = h('input', { value: p.name, placeholder: 'e.g. Baby Pant' });
  const size = h('input', { value: p.size, placeholder: 'e.g. M' });
  const formatNo = h('input', { value: p.format_no, placeholder: 'RM/F-02' });
  const std = h('input', { type: 'number', step: 'any', min: 0, value: p.std_weight_g ?? '' });
  const active = h('select', {}, h('option', { value: '1' }, 'Active'), h('option', { value: '0' }, 'Inactive (hidden from staff)'));
  active.value = p.active ? '1' : '0';

  // BOM lines
  const lines = p.bom.map(b => ({ ...b }));
  const tbody = h('tbody');
  const check = h('div', { class: 'check' });
  const matOptions = (curId) => {
    const s = h('select', {}, h('option', { value: '' }, '— material —'),
      materials.filter(m => m.active || m.id === curId).map(m => h('option', { value: m.id }, `${m.name} (${m.unit})`)));
    s.value = curId || ''; return s;
  };
  const unitOf = (mid) => (materials.find(m => m.id === Number(mid)) || {}).unit || '';
  const drawCheck = () => {
    const g = lines.filter(l => unitOf(l.material_id) === 'kg').reduce((a, l) => a + (Number(l.qty_per_1000) || 0), 0);
    const target = Number(std.value);
    check.className = 'check' + (target && Math.abs(g - target) / target > 0.05 ? ' warn' : '');
    check.textContent = `BOM weight: ${fmt(g)} g per pc (sum of kg items before wastage)` +
      (target ? ` · Standard weight: ${fmt(target)} g · Difference ${fmt(g - target)} g` : '');
  };
  const draw = () => {
    tbody.replaceChildren(...lines.map((l, i) => {
      const m = matOptions(l.material_id);
      const q = h('input', { type: 'number', step: 'any', min: 0, value: l.qty_per_1000 ?? '', style: 'width:110px' });
      const w = h('input', { type: 'number', step: 'any', min: 0, value: l.wastage_pct ?? 0, style: 'width:80px' });
      const gsm = h('input', { value: l.gsm || '', style: 'width:70px' });
      const wid = h('input', { value: l.width_mm || '', style: 'width:80px' });
      const unit = h('td', { class: 'muted' }, unitOf(l.material_id));
      const per = h('td', { class: 'muted num' });
      const updPer = () => { per.textContent = q.value === '' ? '' : unitOf(l.material_id) === 'kg' ? fmt(q.value) + ' g' : fmt(q.value / 1000, 4); };
      m.addEventListener('change', () => { l.material_id = Number(m.value) || null; unit.textContent = unitOf(l.material_id); updPer(); drawCheck(); });
      q.addEventListener('input', () => { l.qty_per_1000 = q.value; updPer(); drawCheck(); });
      w.addEventListener('input', () => (l.wastage_pct = w.value));
      gsm.addEventListener('input', () => (l.gsm = gsm.value));
      wid.addEventListener('input', () => (l.width_mm = wid.value));
      updPer();
      const mv = (d) => { const j = i + d; if (j < 0 || j >= lines.length) return; [lines[i], lines[j]] = [lines[j], lines[i]]; draw(); };
      return h('tr', {}, h('td', { class: 'muted' }, i + 1), h('td', {}, m), unit, h('td', {}, gsm), h('td', {}, wid),
        h('td', {}, q), per, h('td', {}, w),
        h('td', { style: 'white-space:nowrap' }, h('button', { class: 'icon', title: 'Move up', onclick: () => mv(-1) }, '↑'), ' ',
          h('button', { class: 'icon', title: 'Move down', onclick: () => mv(1) }, '↓'), ' ',
          h('button', { class: 'icon', title: 'Remove', onclick: () => { lines.splice(i, 1); draw(); } }, '✕')));
    }));
    drawCheck();
  };
  std.addEventListener('input', drawCheck);
  draw();

  const copyFrom = h('select', {}, h('option', { value: '' }, 'Copy BOM from…'),
    products.filter(x => x.id !== selId && x.bom.length).map(x => h('option', { value: x.id }, `${x.category} — ${x.name}${x.size ? ' · ' + x.size : ''}`)));
  copyFrom.addEventListener('change', () => {
    const src = products.find(x => x.id === Number(copyFrom.value));
    if (src && (!lines.length || confirm('Replace the lines below with a copy?'))) {
      lines.splice(0, lines.length, ...src.bom.map(b => ({ material_id: b.material_id, qty_per_1000: b.qty_per_1000, wastage_pct: b.wastage_pct, gsm: b.gsm, width_mm: b.width_mm })));
      draw();
    }
    copyFrom.value = '';
  });

  const err = h('div', { class: 'err' });
  const save = async () => {
    err.textContent = '';
    if (lines.some(l => !l.material_id)) { err.textContent = 'Choose a material on every BOM line (or remove empty lines).'; return; }
    const body = { category: cat.value, name: name.value, size: size.value, format_no: formatNo.value, std_weight_g: std.value,
      active: active.value === '1', bom: lines };
    try {
      const r = selId === 'new' ? await api('POST', '/api/admin/products', body) : await api('PUT', '/api/admin/products/' + selId, body);
      toast('BOM saved');
      if (selId === 'new') location.hash = '#/bom/' + r.id; else route();
    } catch (e) { err.textContent = e.message; }
  };
  const del = selId === 'new' ? null : h('button', { class: 'btn danger', onclick: async () => {
    if (!confirm(`Delete ${p.name} ${p.size}? Old slips stay as they are.`)) return;
    await api('DELETE', '/api/admin/products/' + selId); toast('Product deleted'); location.hash = '#/bom';
  } }, 'Delete product');

  $app.replaceChildren(
    h('h1', {}, 'BOM master'), h('p', { class: 'sub' }, 'Material needed per 1,000 pcs for each product and size.'),
    lockNote(),
    h('div', { class: 'split' }, list,
      h('div', {},
        h('div', { class: 'card' }, h('h2', {}, selId === 'new' ? 'New product' : 'Product'),
          h('div', { class: 'grid' }, h('label', { class: 'f' }, 'Category', cat, cats), h('label', { class: 'f' }, 'Product name', name),
            h('label', { class: 'f' }, 'Size', size), h('label', { class: 'f' }, 'Format No. (on slip)', formatNo),
            h('label', { class: 'f' }, 'Standard weight per pc (g)', std), h('label', { class: 'f' }, 'Status', active))),
        h('div', { class: 'card' },
          h('div', { class: 'row', style: 'margin-bottom:12px' }, h('h2', { style: 'margin:0' }, 'Bill of materials'), h('span', { class: 'spacer' }),
            copyFrom.options.length > 1 ? h('div', { style: 'width:260px' }, copyFrom) : null),
          h('div', { class: 'tablewrap' }, h('table', { class: 't' },
            h('thead', {}, h('tr', {}, ['Sr', 'Material', 'Unit', 'GSM', 'Width (mm)', 'Qty per 1,000 pcs', 'Per pc', 'Wastage %', '']
              .map(x => h('th', {}, x)))), tbody)),
          h('div', { class: 'row', style: 'margin-top:12px' },
            h('button', { class: 'btn ghost small', onclick: () => { lines.push({ material_id: null, qty_per_1000: '', wastage_pct: 0, gsm: '', width_mm: '' }); draw(); } }, '+ Add material line'),
            h('span', { class: 'muted', style: 'font-size:12px' }, 'kg items: kg per 1,000 pcs (= grams per pc). pcs items: pcs per 1,000 pcs (e.g. 1,000 ÷ 42 = 23.81 poly bags).')),
          h('br'), check),
        err, h('div', { class: 'row' }, h('button', { class: 'btn', onclick: save }, 'Save BOM'), h('span', { class: 'spacer' }), del))));
}

async function viewMaterials() {
  const mats = await api('GET', '/api/admin/materials');
  const nm = h('input', { placeholder: 'New material name' });
  const un = h('select', {}, ['kg', 'pcs', 'mtr', 'roll'].map(u => h('option', { value: u }, u)));
  const err = h('div', { class: 'err' });
  const rows = mats.map(m => {
    const n = h('input', { value: m.name }); const u = h('select', {}, ['kg', 'pcs', 'mtr', 'roll'].map(x => h('option', { value: x }, x))); u.value = m.unit;
    return h('tr', {}, h('td', {}, n), h('td', { style: 'width:100px' }, u),
      h('td', {}, m.used ? `${m.used} BOM${m.used > 1 ? 's' : ''}` : h('span', { class: 'muted' }, 'not used')),
      h('td', {}, m.active ? h('span', { class: 'pill' }, 'Active') : h('span', { class: 'pill off' }, 'Hidden')),
      h('td', { class: 'num', style: 'white-space:nowrap' },
        h('button', { class: 'btn small ghost', onclick: async () => { try { await api('PUT', '/api/admin/materials/' + m.id, { name: n.value, unit: u.value }); toast('Saved'); } catch (e) { toast(e.message, true); } } }, 'Save'), ' ',
        h('button', { class: 'btn small ghost', onclick: async () => { await api('PUT', '/api/admin/materials/' + m.id, { active: !m.active }); route(); } }, m.active ? 'Hide' : 'Show')));
  });
  $app.replaceChildren(h('h1', {}, 'Materials'), h('p', { class: 'sub' }, 'The list of raw materials you can use in a BOM. Renaming here updates every BOM; old slips keep the name they were printed with.'),
    lockNote(),
    h('div', { class: 'card' }, h('h2', {}, 'Add material'),
      h('div', { class: 'row' }, h('div', { style: 'flex:1;min-width:220px' }, nm), h('div', { style: 'width:100px' }, un),
        h('button', { class: 'btn', onclick: async () => { err.textContent = ''; try { await api('POST', '/api/admin/materials', { name: nm.value, unit: un.value }); toast('Material added'); route(); } catch (e) { err.textContent = e.message; } } }, 'Add')), err),
    h('div', { class: 'card' }, h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', {}, h('tr', {}, ['Material', 'Unit', 'Used in', 'Status', ''].map(x => h('th', {}, x)))), h('tbody', {}, rows)))));
}

async function viewUsers() {
  const users = await api('GET', '/api/admin/users');
  const un = h('input', { placeholder: 'username', autocomplete: 'off' });
  const nm = h('input', { placeholder: 'Full name' });
  const pw = h('input', { type: 'password', placeholder: 'Password (6+)', autocomplete: 'new-password' });
  const role = h('select', {}, h('option', { value: 'staff' }, 'Staff — make & print slips'), h('option', { value: 'admin' }, 'Admin — also BOM master'));
  const err = h('div', { class: 'err' });
  const rows = users.map(u => h('tr', {},
    h('td', {}, h('b', {}, u.username)), h('td', {}, u.name),
    h('td', {}, h('span', { class: 'pill' + (u.role === 'admin' ? ' admin' : '') }, u.role)),
    h('td', {}, u.active ? h('span', { class: 'pill' }, 'Active') : h('span', { class: 'pill off' }, 'Disabled')),
    h('td', { class: 'num', style: 'white-space:nowrap' },
      h('button', { class: 'btn small ghost', onclick: async () => {
        const p = prompt(`New password for ${u.username} (6+ characters):`); if (!p) return;
        try { await api('PUT', '/api/admin/users/' + u.id, { password: p }); toast('Password reset'); } catch (e) { toast(e.message, true); }
      } }, 'Reset password'), ' ',
      u.id === state.me.id ? null : h('button', { class: 'btn small ghost', onclick: async () => {
        try { await api('PUT', '/api/admin/users/' + u.id, { active: !u.active }); route(); } catch (e) { toast(e.message, true); }
      } }, u.active ? 'Disable' : 'Enable'))));
  $app.replaceChildren(h('h1', {}, 'Users'), h('p', { class: 'sub' }, 'Staff can make, fill and print slips. Only admins can open the BOM master.'),
    lockNote(),
    h('div', { class: 'card' }, h('h2', {}, 'Add user'),
      h('div', { class: 'grid' }, h('label', { class: 'f' }, 'Username', un), h('label', { class: 'f' }, 'Name', nm),
        h('label', { class: 'f' }, 'Password', pw), h('label', { class: 'f' }, 'Role', role)),
      h('br'), err, h('button', { class: 'btn', onclick: async () => {
        err.textContent = '';
        try { await api('POST', '/api/admin/users', { username: un.value, name: nm.value, password: pw.value, role: role.value }); toast('User added'); route(); }
        catch (e) { err.textContent = e.message; }
      } }, 'Add user')),
    h('div', { class: 'card' }, h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', {}, h('tr', {}, ['Username', 'Name', 'Role', 'Status', ''].map(x => h('th', {}, x)))), h('tbody', {}, rows)))));
}

async function viewSettings() {
  const s = await api('GET', '/api/settings');
  const cn = h('input', { value: s.company_name }); const cl = h('input', { value: s.company_line }); const pf = h('input', { value: s.slip_prefix });
  $app.replaceChildren(h('h1', {}, 'Settings'), h('p', { class: 'sub' }, 'What prints at the top of every slip.'),
    lockNote(),
    h('div', { class: 'card' }, h('h2', {}, 'Slip header'),
      h('div', { class: 'grid', style: 'grid-template-columns:1fr' },
        h('label', { class: 'f' }, 'Company name', cn), h('label', { class: 'f' }, 'Line under the name (address · GSTIN · phone)', cl),
        h('label', { class: 'f', style: 'max-width:200px' }, 'Slip number prefix', pf)),
      h('br'), h('button', { class: 'btn', onclick: async () => {
        state.settings = await api('PUT', '/api/admin/settings', { company_name: cn.value, company_line: cl.value, slip_prefix: pf.value });
        renderNav(); toast('Settings saved');
      } }, 'Save settings')),
    h('div', { class: 'card' }, h('h2', {}, 'Backup'),
      h('p', { class: 'muted' }, 'Download a copy of all data (BOMs, slips, users). Keep it somewhere safe — do this weekly.'),
      h('a', { class: 'btn ghost', href: '/api/admin/backup' }, 'Download backup')));
}

// ---------- install as an app (phone, PC, Mac) ----------
let deferredPrompt = null;
const isInstalled = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredPrompt = e; if (location.hash.startsWith('#/install')) route(); });
window.addEventListener('appinstalled', () => { deferredPrompt = null; toast('App installed — open it from your home screen, Start menu or Dock'); renderNav(); });
if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));

async function downloadApp() {
  if (deferredPrompt) {
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    deferredPrompt = null;
    if (outcome === 'accepted') return;
  }
  location.hash = '#/install';
  if (!state.me) route();
}
document.getElementById('dlBtn').addEventListener('click', downloadApp);

function viewInstall() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const android = /Android/.test(ua);
  const mac = /Macintosh/.test(ua) && !ios;
  const steps = (title, list, mine) => h('div', { class: 'card', style: mine ? 'border:2px solid var(--navy)' : '' },
    h('h2', {}, title, mine ? h('span', { class: 'pill', style: 'margin-left:8px' }, 'This device') : null),
    h('ol', { style: 'margin:0;padding-left:20px;line-height:1.9' }, list.map(x => h('li', {}, x))));
  const one = deferredPrompt ? h('div', { class: 'card' }, h('h2', {}, 'One-click download'),
    h('p', { class: 'muted' }, 'This browser can install the app directly.'),
    h('button', { class: 'btn', onclick: async () => { deferredPrompt.prompt(); await deferredPrompt.userChoice; deferredPrompt = null; route(); } }, '⬇ Download RM Issue app')) : null;
  $app.replaceChildren(...[
    state.me ? null : h('p', {}, h('a', { href: '#/' }, '← Back to log in')),
    h('h1', {}, 'Download the app'),
    h('p', { class: 'sub' }, isInstalled() ? 'You are already using the installed app.' :
      'Install once on each phone or computer. It gets its own icon and opens in its own window. It always shows the latest slips and BOMs from the server.'),
    one,
    steps('Android phone (Chrome)', ['Open this page in Chrome.', 'Tap the ⋮ menu (top right).', 'Tap “Install app” or “Add to Home screen”.', 'Open “RM Issue” from your home screen.'], android),
    steps('iPhone / iPad (Safari)', ['Open this page in Safari.', 'Tap the Share button (square with an arrow).', 'Tap “Add to Home Screen”, then “Add”.', 'Open “RM Issue” from your home screen.'], ios),
    steps('Windows PC (Chrome or Edge)', ['Open this page in Chrome or Edge.', 'Click the install icon (⊕) at the right end of the address bar, or ⋮ menu → “Cast, save and share” → “Install page as app”.', 'Click “Install”. The app goes into the Start menu and can be pinned to the taskbar.'], !android && !ios && !mac),
    steps('Mac', ['Safari: File menu → “Add to Dock”.', 'Chrome: click the install icon (⊕) in the address bar → “Install”.', 'The app opens from the Dock or Launchpad.'], mac),
  ].filter(Boolean));
}

route();
