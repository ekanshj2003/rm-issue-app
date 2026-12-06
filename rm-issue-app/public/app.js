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
// Put a screen on the page; blank (null/false) parts are skipped.
const render = (...k) => $app.replaceChildren(...k.flat().filter(x => x !== null && x !== undefined && x !== false));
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
const canDo = (p) => !!(state.me && (state.me.perms || []).includes(p));

// ---------- layout ----------
function renderNav() {
  const bar = document.getElementById('topbar');
  bar.hidden = !state.me;
  if (!state.me) return;
  document.getElementById('brandName').textContent = state.settings.company_name || 'MUMUKSH IMPEX LLP';
  document.getElementById('whoName').textContent = `${state.me.name || state.me.username} · ${state.me.role_label || ''}`;
  const cur = location.hash.split('/')[1] || 'slips';
  const link = (key, label) => h('a', { href: '#/' + key, class: cur === key ? 'active' : '' }, label);
  const nav = document.getElementById('nav');
  const items = [canDo('plan') ? link('new', '+ New slip') : null, link('slips', 'Slips'), link('consumption', 'Consumption')].filter(Boolean);
  if (isAdmin()) items.push(h('span', { class: 'sep' }),
    link('bom', 'BOM master'), link('materials', 'Materials'), link('users', 'Users'), link('activity', 'Activity'), link('settings', 'Settings'));
  document.getElementById('pwLink').hidden = !isAdmin();
  nav.replaceChildren(...items);
  document.getElementById('dlBtn').hidden = isInstalled();
}

document.getElementById('logoutBtn').addEventListener('click', async () => {
  await api('POST', '/api/logout', {}).catch(() => {});
  state.me = null; location.hash = '#/slips'; route();
});

// ---------- router ----------
const routes = {
  slips: viewSlips, new: viewNew, slip: viewSlip, password: viewPassword, install: viewInstall, consumption: viewConsumption, activity: viewActivity,
  bom: viewBom, materials: viewMaterials, users: viewUsers, settings: viewSettings,
};
const adminRoutes = new Set(['bom', 'materials', 'users', 'settings', 'activity', 'password']);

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
  if ((adminRoutes.has(key) && !isAdmin()) || (key === 'new' && !canDo('plan'))) { location.hash = '#/slips'; return; }
  render(h('p', { class: 'muted' }, 'Loading…'));
  try { await (routes[key] || viewSlips)(arg); }
  catch (e) { render(h('div', { class: 'card err' }, e.message)); }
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
        await api('POST', '/api/login', { username: u.value, password: p.value });
        state.me = await api('GET', '/api/me');
        state.settings = await api('GET', '/api/settings');
        if (!location.hash || location.hash === '#/') location.hash = '#/slips';
        route();
      } catch (ex) { err.textContent = ex.message; }
    },
  },
    h('label', { class: 'f' }, 'Username', u), h('br'),
    h('label', { class: 'f' }, 'Password', p), h('br'),
    err, h('button', { class: 'btn', type: 'submit', style: 'width:100%;justify-content:center' }, 'Log in'));
  render(h('div', { class: 'login' },
    h('img', { src: '/logo.png', alt: 'Mumuksh Impex LLP' }), h('h1', {}, 'RM Issue Slips'), h('div', { class: 'card' }, form),
    isInstalled() ? null : h('div', { class: 'dlcard' },
      h('div', {}, h('b', {}, 'Get the app'), h('div', { class: 'muted' }, 'Phone, Windows PC or Mac')),
      h('button', { class: 'btn ghost', onclick: downloadApp }, '⬇ Download app'))));
  u.focus();
}

// ---------- slips list ----------
const statusPill = (st) => h('span', { class: 'pill st-' + String(st || '').toLowerCase() }, st || '');

async function viewSlips() {
  const q = h('input', { placeholder: 'Search slip no., product, machine, batch…', style: 'max-width:340px' });
  const stSel = h('select', { style: 'max-width:180px' }, ['', 'Planned', 'Issued', 'Completed', 'Cancelled'].map(x => h('option', { value: x }, x || 'All statuses')));
  stSel.addEventListener('change', () => load());
  const body = h('tbody');
  const load = async () => {
    const rows = await api('GET', '/api/slips?q=' + encodeURIComponent(q.value) + '&status=' + encodeURIComponent(stSel.value));
    body.replaceChildren(...(rows.length ? rows.map(r => h('tr', {},
      h('td', {}, h('a', { href: '#/slip/' + r.id }, r.slip_no)),
      h('td', {}, dmy(r.slip_date)), h('td', {}, r.shift),
      h('td', {}, `${r.product_name}${r.size ? ' · ' + r.size : ''}`),
      h('td', { class: 'num' }, Number(r.planned_qty).toLocaleString('en-IN')),
      h('td', { class: 'num' }, r.good_pcs === null || r.good_pcs === undefined ? '' : Number(r.good_pcs).toLocaleString('en-IN')),
      h('td', {}, r.machine), h('td', {}, statusPill(r.status)),
      h('td', { class: 'num' },
        h('a', { class: 'btn small ghost', href: '#/slip/' + r.id }, 'Open'), ' ',
        h('a', { class: 'btn small', href: '/print.html?id=' + r.id, target: '_blank' }, 'Print')),
    )) : [h('tr', {}, h('td', { colspan: 9, class: 'empty' }, canDo('plan') ? 'No slips yet. Click “+ New slip” to plan production.' : 'No slips yet. The Plant Manager creates them.'))]));
  };
  let t; q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(load, 250); });
  render(
    h('div', { class: 'row' }, h('div', {}, h('h1', {}, 'RM Issue Slips'),
      h('p', { class: 'sub' }, 'Planned → Issued (store has issued material) → Completed (production report entered). Cancelled slips stay listed.')),
      h('span', { class: 'spacer' }), canDo('plan') ? h('a', { class: 'btn', href: '#/new' }, '+ New slip') : null),
    h('div', { class: 'card' }, h('div', { class: 'row', style: 'margin-bottom:12px' }, q, stSel),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' },
        h('thead', {}, h('tr', {}, ['Slip No.', 'Date', 'Shift', 'Product', 'Planned pcs', 'Good pcs', 'Machine', 'Status', '']
          .map((x, i) => h('th', { class: i === 4 || i === 5 ? 'num' : '' }, x)))), body))));
  await load();
}

// ---------- shared: plan fields ----------
function detailFields(s, editable = true) {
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
  if (!editable) Object.values(f).forEach(el => { el.disabled = true; });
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
  const previewHead = h('tr');
  const previewNote = h('p', { class: 'muted', style: 'margin-top:-6px;font-size:13px' });
  const previewCard = h('div', { class: 'card', hidden: true },
    h('h2', {}, 'Raw material required'),
    previewNote,
    h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', {}, previewHead), previewBody)));
  const saveBtn = h('button', { class: 'btn', disabled: true }, 'Save & print slip');

  let t;
  const preview = async () => {
    err.textContent = '';
    if (!sel.value || !(Number(qty.value) > 0)) { previewCard.hidden = true; saveBtn.disabled = true; return; }
    try {
      const { lines, extra_pct } = await api('POST', '/api/slips/preview', { product_id: sel.value, planned_qty: qty.value });
      const kgSum = (f) => lines.filter(l => l.unit === 'kg').reduce((a, l) => a + (l[f] || 0), 0);
      previewHead.replaceChildren(...['Sr', 'Material', 'GSM', 'Width (mm)', 'Unit', 'Qty required (BOM)', `Qty to issue (+${extra_pct}%)`]
        .map((x, i) => h('th', { class: i >= 5 ? 'num' : '' }, x)));
      previewBody.replaceChildren(...lines.map(l => h('tr', {},
        h('td', { class: 'muted' }, l.sr), h('td', {}, l.material_name), h('td', {}, l.gsm), h('td', {}, l.width_mm),
        h('td', {}, l.unit), h('td', { class: 'num' }, fmt(l.qty_required, l.unit === 'kg' ? 2 : 0)),
        h('td', { class: 'calc' }, fmt(l.qty_to_issue, l.unit === 'kg' ? 2 : 0)))),
        h('tr', {}, h('td', { colspan: 5, style: 'text-align:right;font-weight:700;color:var(--navy)' }, 'Total (kg items)'),
          h('td', { class: 'num', style: 'font-weight:700' }, fmt(kgSum('qty_required'))), h('td', { class: 'calc' }, fmt(kgSum('qty_to_issue')))));
      previewNote.textContent = `The Store Manager sees only “Qty to issue” (Qty required + ${extra_pct}%).`;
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

  render(
    h('h1', {}, 'New RM Issue Slip'),
    h('p', { class: 'sub' }, 'Choose the product and planned quantity. Raw material required is calculated from the BOM.'),
    h('div', { class: 'card' }, h('h2', {}, 'Product'),
      h('div', { class: 'grid' }, h('label', { class: 'f' }, 'Product / size', sel), h('label', { class: 'f' }, 'Planned qty (pcs)', qty))),
    h('div', { class: 'card' }, h('h2', {}, 'Production plan details'), det.grid),
    previewCard, err, h('div', { class: 'row' }, saveBtn, h('a', { class: 'btn ghost', href: '#/slips' }, 'Cancel')));
}

// ---------- open / fill a slip ----------
// Plan (Admin, Plant Manager) · Issue, return & production report (Admin, Store Manager)
async function viewSlip(id) {
  const s = await api('GET', '/api/slips/' + id);
  const cancelled = s.status === 'Cancelled';
  const P = canDo('plan') && !cancelled && (isAdmin() || s.status !== 'Completed');
  const SR = canDo('see_required'); // Admin and Plant Manager see the original Qty required too
  const I = canDo('issue') && !cancelled;
  const det = detailFields(s, P);
  const planned = h('input', { type: 'number', min: 1, step: 1, value: s.planned_qty, disabled: !P });
  const plannedNote = h('div', { class: 'check warn', hidden: true }, 'Qty required for every material will be recalculated from the BOM when you save. Quantities the store already entered are kept.');
  planned.addEventListener('input', () => { plannedNote.hidden = Number(planned.value) === Number(s.planned_qty); });

  const n = (v) => h('input', { type: 'number', step: 'any', min: 0, value: v ?? '', style: 'width:90px', disabled: !I });
  const rows = s.lines.map(l => {
    const r = { id: l.id, roll_lot: h('input', { value: l.roll_lot, style: 'width:110px', disabled: !I }), qty_issued: n(l.qty_issued),
      qty_returned: n(l.qty_returned), qty_waste: n(l.qty_waste), remarks: h('input', { value: l.remarks, style: 'min-width:120px', disabled: !I }) };
    const d = l.unit === 'kg' ? 2 : 0;
    r.net = h('td', { class: 'calc' });
    r.upd = () => {
      const iss = r.qty_issued.value, ret = Number(r.qty_returned.value || 0);
      r.net.textContent = iss === '' ? '' : fmt(Number(iss) - ret, d);
      r.net.style.color = iss !== '' && ret > Number(iss) ? 'var(--danger)' : '';
    };
    r.qty_issued.addEventListener('input', r.upd); r.qty_returned.addEventListener('input', r.upd); r.upd();
    r.tr = h('tr', {}, h('td', { class: 'muted' }, l.sr), h('td', {}, l.material_name), h('td', {}, l.gsm), h('td', {}, l.width_mm),
      h('td', {}, l.unit), h('td', {}, r.roll_lot),
      SR ? h('td', { class: 'num muted' }, fmt(l.qty_required, d)) : null,
      h('td', { class: 'num', style: 'font-weight:700;color:var(--navy)' }, fmt(l.qty_to_issue, d)),
      h('td', {}, r.qty_issued), h('td', {}, r.qty_returned), h('td', {}, r.qty_waste), r.net, h('td', {}, r.remarks));
    return r;
  });
  const good = h('input', { type: 'number', min: 0, step: 1, value: s.good_pcs ?? '', disabled: !I });
  const rej = h('input', { type: 'number', min: 0, step: 1, value: s.rejected_pcs ?? '', disabled: !I });
  const remarks = h('textarea', { disabled: !I }, s.remarks || '');
  const err = h('div', { class: 'err' });
  let busy = false;
  const save = async (thenPrint) => {
    if (busy) return; busy = true;
    err.textContent = '';
    const body = { updated_at: s.updated_at };
    if (P) Object.assign(body, det.values(), { planned_qty: planned.value });
    if (I) Object.assign(body, { good_pcs: good.value, rejected_pcs: rej.value, remarks: remarks.value,
      lines: rows.map(r => ({ id: r.id, roll_lot: r.roll_lot.value, qty_issued: r.qty_issued.value,
        qty_returned: r.qty_returned.value, qty_waste: r.qty_waste.value, remarks: r.remarks.value })) });
    try {
      const r = await api('PUT', '/api/slips/' + s.id, body);
      toast(r.unchanged ? 'Nothing changed' : 'Saved');
      if (thenPrint) window.open('/print.html?id=' + s.id + '&auto=1', '_blank');
      route();
    } catch (e) {
      err.replaceChildren(e.message, /Reload/.test(e.message) ? h('button', { class: 'btn small ghost', style: 'margin-left:10px', onclick: route }, 'Reload') : '');
    } finally { busy = false; }
  };

  const cancelBtn = canDo('cancel') && !cancelled && (isAdmin() || s.status === 'Planned')
    ? h('button', { class: 'btn danger', onclick: async () => {
      const reason = prompt(`Cancel slip ${s.slip_no}? Write the reason:`);
      if (reason === null) return;
      try { await api('POST', `/api/slips/${s.id}/cancel`, { reason }); toast('Slip cancelled'); route(); } catch (e) { toast(e.message, true); }
    } }, 'Cancel slip') : null;
  const cancelHint = canDo('cancel') && !isAdmin() && !cancelled && s.status !== 'Planned'
    ? h('span', { class: 'muted', style: 'font-size:12px' }, 'Material is already issued, so only Admin can cancel this slip.') : null;
  const restoreBtn = isAdmin() && cancelled ? h('button', { class: 'btn ghost', onclick: async () => {
    try { await api('POST', `/api/slips/${s.id}/restore`, {}); toast('Slip restored'); route(); } catch (e) { toast(e.message, true); }
  } }, 'Restore slip') : null;
  const del = canDo('delete') ? h('button', { class: 'btn danger', onclick: async () => {
    if (!confirm(`Delete slip ${s.slip_no} for good? This cannot be undone, and its number will be given to the next new slip. (Cancelling keeps the slip and its number — use that unless the slip was made by mistake.)`)) return;
    try { await api('DELETE', '/api/admin/slips/' + s.id); toast('Slip deleted'); location.hash = '#/slips'; } catch (e) { toast(e.message, true); }
  } }, 'Delete slip') : null;
  const who = (txt, mine) => h('span', { class: 'pill' + (mine ? '' : ' off'), style: 'margin-left:8px;text-transform:none;letter-spacing:0' }, mine ? 'You can edit' : txt);

  // History (who changed what)
  const hist = h('div', { class: 'muted' }, 'Loading…');
  const histCard = h('details', { class: 'card' }, h('summary', { style: 'cursor:pointer;font-weight:700;color:var(--navy)' }, 'History — who changed what'), hist);
  histCard.addEventListener('toggle', async () => {
    if (!histCard.open || hist.dataset.done) return;
    const rows = await api('GET', `/api/slips/${s.id}/history`); hist.dataset.done = '1';
    hist.replaceChildren(rows.length ? h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', {}, h('tr', {}, ['When', 'Who', 'What', 'Details'].map(x => h('th', {}, x)))),
      h('tbody', {}, rows.map(r => h('tr', {}, h('td', { style: 'white-space:nowrap' }, when(r.at)), h('td', {}, r.username),
        h('td', {}, ACTIONS[r.action] || r.action), h('td', { style: 'font-size:12px' }, r.details)))))) : 'No history yet.');
  });

  const ok = P || I;
  render(
    h('div', { class: 'row' },
      h('div', {}, h('h1', {}, `Slip ${s.slip_no} `, statusPill(s.status)),
        h('p', { class: 'sub' }, `${s.product_name}${s.size ? ' · ' + s.size : ''} · ${s.category}`)),
      h('span', { class: 'spacer' }), h('a', { class: 'btn ghost', href: '/print.html?id=' + s.id, target: '_blank' }, 'Print')),
    cancelled ? h('div', { class: 'check warn', style: 'margin-bottom:16px' },
      h('b', {}, 'Cancelled'), ` on ${when(s.cancelled_at)} by ${s.cancelled_by_name || '—'}: ${s.cancel_reason || ''}. `,
      'It is left out of the Consumption report and cannot be edited.') : null,
    !cancelled && canDo('plan') && !isAdmin() && s.status === 'Completed'
      ? h('div', { class: 'check', style: 'margin-bottom:16px' }, 'This slip is completed, so the plan is locked. Ask Admin if it needs a change.') : null,
    h('div', { class: 'card' }, h('h2', {}, 'Production plan', who('Plant Manager fills this', P)),
      h('div', { class: 'grid', style: 'margin-bottom:12px' }, h('label', { class: 'f' }, 'Planned qty (pcs)', planned)),
      plannedNote, h('div', { style: 'height:10px' }), det.grid),
    h('div', { class: 'card' }, h('h2', {}, 'Raw material issued & returned', who('Store Manager fills this', I)),
      h('p', { class: 'muted', style: 'margin-top:-6px' }, SR
        ? `Qty required comes from the BOM; Qty to issue adds ${s.extra_pct ?? 0}% (the Store Manager sees only Qty to issue). Net consumed = issued − returned.`
        : 'Issue the “Qty to issue” for each material. Net consumed = issued − returned. Returned can’t be more than issued; waste can’t be more than net consumed.'),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' },
        h('thead', {}, h('tr', {}, ['Sr', 'Material', 'GSM', 'Width', 'Unit', 'Roll / Lot No.'].concat(
          SR ? ['Qty required (BOM)', `Qty to issue (+${s.extra_pct ?? 0}%)`] : ['Qty to issue'],
          ['Qty issued', 'Qty returned', 'Rejection / waste', 'Net consumed', 'Remarks'])
          .map((x, i, arr) => h('th', { class: i >= 6 && i < arr.length - 1 ? 'num' : '' }, x)))),
        h('tbody', {}, rows.map(r => r.tr))))),
    h('div', { class: 'card' }, h('h2', {}, 'Production report', who('Store Manager fills this', I)),
      h('div', { class: 'grid' }, h('label', { class: 'f' }, 'Good pcs produced', good), h('label', { class: 'f' }, 'Rejected pcs', rej)),
      h('br'), h('label', { class: 'f' }, 'Remarks', remarks)),
    histCard,
    err,
    h('div', { class: 'row' },
      ok ? h('button', { class: 'btn', onclick: () => save(false) }, 'Save') : null,
      ok ? h('button', { class: 'btn ghost', onclick: () => save(true) }, 'Save & print') : null,
      h('span', { class: 'spacer' }), cancelHint, cancelBtn, restoreBtn, del));
}

const ACTIONS = { slip_created: 'Created', slip_changed: 'Changed', slip_cancelled: 'Cancelled', slip_restored: 'Restored',
  slip_deleted: 'Deleted slip', bom_saved: 'BOM saved', product_deleted: 'Product deleted', user_added: 'User added',
  user_changed: 'User changed', password_changed: 'Password changed', material_added: 'Material added',
  material_changed: 'Material changed', settings_changed: 'Settings changed', backup_downloaded: 'Backup downloaded' };
// Server times are UTC; show them in the viewer's local time.
const when = (t) => { if (!t) return ''; const d = new Date(t.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? t : d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); };

// ---------- activity log (admin) ----------
async function viewActivity() {
  const q = h('input', { placeholder: 'Search user, slip no., action…', style: 'max-width:340px' });
  const body = h('tbody');
  const load = async () => {
    const rows = await api('GET', '/api/admin/activity?q=' + encodeURIComponent(q.value));
    body.replaceChildren(...(rows.length ? rows.map(r => h('tr', {}, h('td', { style: 'white-space:nowrap' }, when(r.at)), h('td', {}, r.username),
      h('td', {}, ACTIONS[r.action] || r.action),
      h('td', {}, r.slip_id && r.action !== 'slip_deleted' ? h('a', { href: '#/slip/' + r.slip_id }, r.slip_no) : r.slip_no),
      h('td', { style: 'font-size:12px' }, r.details))) : [h('tr', {}, h('td', { colspan: 5, class: 'empty' }, 'Nothing yet.'))]));
  };
  let t; q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(load, 250); });
  render(h('h1', {}, 'Activity log'),
    h('p', { class: 'sub' }, 'Every change to slips, BOMs, materials, users and settings — newest first. Deleted slips stay listed here.'),
    lockNote(),
    h('div', { class: 'card' }, h('div', { class: 'row', style: 'margin-bottom:12px' }, q),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' },
        h('thead', {}, h('tr', {}, ['When', 'Who', 'What', 'Slip', 'Details'].map(x => h('th', {}, x)))), body))));
  await load();
}

// ---------- consumption & reconciliation ----------
async function viewConsumption() {
  const filters = await api('GET', '/api/reports/filters');
  const t = today();
  const from = h('input', { type: 'date', value: t.slice(0, 8) + '01' });
  const to = h('input', { type: 'date', value: t });
  const prod = h('select', {}, h('option', { value: '' }, 'All products'),
    filters.products.map(p => h('option', { value: JSON.stringify([p.name, p.size]) }, `${p.name}${p.size ? ' · ' + p.size : ''}`)));
  const shift = h('select', {}, ['', 'Day', 'Night'].map(x => h('option', { value: x }, x || 'All shifts')));
  const mach = h('select', {}, h('option', { value: '' }, 'All machines'), filters.machines.map(m => h('option', { value: m }, m)));
  const out = h('div');
  let last = null;

  const quick = (label, f) => h('button', { class: 'btn small ghost', onclick: () => { f(); load(); } }, label);
  const setRange = (a, b) => { from.value = a; to.value = b; };
  const monthStart = (d) => d.slice(0, 8) + '01';
  const lastMonth = () => { const d = new Date(t + 'T00:00:00'); d.setDate(0); const e = d.toISOString().slice(0, 10); return [monthStart(e), e]; };

  async function load() {
    const q = new URLSearchParams({ from: from.value, to: to.value, shift: shift.value, machine: mach.value });
    if (prod.value) { const [nm, sz] = JSON.parse(prod.value); q.set('product', nm); q.set('size', sz); }
    out.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
    const r = last = await api('GET', '/api/reports/consumption?' + q);
    drawReport(r);
  }

  const vClass = (pct, over) => (pct === null || pct === undefined ? '' : over ? 'var-bad' : pct > 0 ? 'var-warn' : 'var-ok');
  const sign = (v, d = 2) => (v === null || v === undefined ? '' : (v > 0 ? '+' : '') + fmt(v, d));

  function drawReport(r) {
    const R = r.reconcile;
    const kg = r.materials.filter(m => m.unit === 'kg');
    const tot = (f) => kg.reduce((a, m) => a + (m[f] || 0), 0);
    const tile = (label, val, sub) => h('div', { class: 'tile' }, h('div', { class: 'tl' }, label), h('div', { class: 'tv' }, val), sub ? h('div', { class: 'ts' }, sub) : null);
    const pcs = (v) => Number(v || 0).toLocaleString('en-IN');

    const SR = canDo('see_required');
    const head = ['Material', 'Unit'].concat(SR ? ['Required (BOM)'] : [], ['To issue', 'Issued', 'Returned', 'Waste', 'Net consumed'])
      .concat(R ? ['Standard for good pcs', 'Allowed (+ wastage)', 'Actual (completed slips)', 'Variance', 'Variance %'] : []);
    const matRows = r.materials.map(m => {
      const d = m.unit === 'kg' ? 2 : 0;
      const over = R && m.reconciled && m.actual > m.allowed + 1e-9;
      const cells = [h('td', {}, m.material), h('td', { class: 'muted' }, m.unit), SR ? h('td', { class: 'num' }, fmt(m.required, d)) : null,
        h('td', { class: 'num' }, fmt(m.to_issue, d)), h('td', { class: 'num' }, fmt(m.issued, d)), h('td', { class: 'num' }, fmt(m.returned, d)), h('td', { class: 'num' }, fmt(m.waste, d)),
        h('td', { class: 'calc' }, fmt(m.net, d))];
      if (R) cells.push(...(m.reconciled ? [h('td', { class: 'num' }, fmt(m.std, d)), h('td', { class: 'num' }, fmt(m.allowed, d)),
        h('td', { class: 'num' }, fmt(m.actual, d)), h('td', { class: 'num ' + vClass(m.variance_pct, over) }, sign(m.variance, d)),
        h('td', { class: 'num ' + vClass(m.variance_pct, over) }, m.variance_pct === null ? '' : sign(m.variance_pct, 1) + '%')]
        : [h('td', { colspan: 5, class: 'muted', style: 'font-size:12px' }, 'No completed slips yet')]));
      return h('tr', {}, cells.filter(Boolean));
    });
    const totPct = R && tot('std') ? (tot('actual') - tot('std')) / tot('std') * 100 : null;
    const foot = [h('td', { colspan: 2 }, 'Total (kg items)'), SR ? h('td', { class: 'num' }, fmt(tot('required'))) : null,
      h('td', { class: 'num' }, fmt(tot('to_issue'))), h('td', { class: 'num' }, fmt(tot('issued'))),
      h('td', { class: 'num' }, fmt(tot('returned'))), h('td', { class: 'num' }, fmt(tot('waste'))), h('td', { class: 'num' }, fmt(tot('net')))];
    if (R) foot.push(h('td', { class: 'num' }, fmt(tot('std'))), h('td', { class: 'num' }, fmt(tot('allowed'))), h('td', { class: 'num' }, fmt(tot('actual'))),
      h('td', { class: 'num ' + vClass(totPct, tot('actual') > tot('allowed')) }, sign(tot('actual') - tot('std'))),
      h('td', { class: 'num ' + vClass(totPct, tot('actual') > tot('allowed')) }, totPct === null ? '' : sign(totPct, 1) + '%'));

    const sHead = ['Slip', 'Date', 'Shift', 'Product', 'Machine', 'Planned', 'Good', 'Rejected', 'Status', 'RM consumed (kg)']
      .concat(R ? ['Standard (kg)', 'Variance (kg)', 'Variance %'] : []);
    const sRows = r.slips.map(x => {
      const over = x.allowed_kg !== undefined && x.net_kg > x.allowed_kg + 1e-9;
      const c = [h('td', {}, h('a', { href: '#/slip/' + x.id }, x.slip_no)), h('td', {}, dmy(x.slip_date)), h('td', {}, x.shift),
        h('td', {}, `${x.product}${x.size ? ' · ' + x.size : ''}`), h('td', {}, x.machine), h('td', { class: 'num' }, pcs(x.planned)),
        h('td', { class: 'num' }, x.good === null ? '' : pcs(x.good)), h('td', { class: 'num' }, x.rejected === null ? '' : pcs(x.rejected)),
        h('td', {}, statusPill(x.status)), h('td', { class: 'num' }, x.net_kg === null ? '' : fmt(x.net_kg))];
      if (R) c.push(h('td', { class: 'num' }, x.std_kg === undefined ? '' : fmt(x.std_kg)),
        h('td', { class: 'num ' + vClass(x.variance_pct, over) }, x.variance_kg === undefined ? '' : sign(x.variance_kg)),
        h('td', { class: 'num ' + vClass(x.variance_pct, over) }, x.variance_pct === undefined || x.variance_pct === null ? '' : sign(x.variance_pct, 1) + '%'));
      return h('tr', {}, c);
    });

    const T = r.totals;
    out.replaceChildren(...[
      h('div', { class: 'tiles' },
        tile('Slips', pcs(T.slips), `${T.completed} completed${T.cancelled ? ` · ${T.cancelled} cancelled (left out)` : ''}`), tile('Planned pcs', pcs(T.planned)), tile('Good pcs', pcs(T.good)),
        tile('Rejected pcs', pcs(T.rejected), T.good + T.rejected ? fmt(T.rejected / (T.good + T.rejected) * 100, 1) + '% of output' : null),
        tile('RM consumed', fmt(T.net_kg) + ' kg', 'issued − returned'),
        R && tot('std') ? tile('BOM variance', sign(totPct, 1) + '%', `${sign(tot('actual') - tot('std'))} kg vs standard`) : null),
      R ? h('div', { class: 'check', style: 'margin-bottom:14px;font-size:13px' },
        h('b', {}, 'How reconciliation works: '),
        'only Completed slips (production report entered) are reconciled. Standard = good pcs × BOM per pc. Allowed = standard + BOM wastage %. ',
        'Variance = actual net consumed − standard. ', h('span', { class: 'var-bad' }, 'Red'), ' = more than allowed, ',
        h('span', { class: 'var-warn' }, 'amber'), ' = above standard but within wastage, ', h('span', { class: 'var-ok' }, 'green'), ' = at or below standard.') : null,
      h('div', { class: 'card' }, h('h2', {}, R ? 'Material consumption & BOM reconciliation' : 'Material consumption'),
        r.materials.length ? h('div', { class: 'tablewrap' }, h('table', { class: 't' },
          h('thead', {}, h('tr', {}, head.map((x, i) => h('th', { class: i >= 2 ? 'num' : '' }, x)))),
          h('tbody', {}, matRows), h('tfoot', {}, h('tr', {}, foot.filter(Boolean))))) : h('p', { class: 'empty' }, 'No slips in this period.')),
      r.slips.length ? h('div', { class: 'card' }, h('h2', {}, 'Slip-wise'),
        h('div', { class: 'tablewrap' }, h('table', { class: 't' },
          h('thead', {}, h('tr', {}, sHead.map((x, i) => h('th', { class: i >= 5 && i !== 8 ? 'num' : '' }, x)))), h('tbody', {}, sRows)))) : null].filter(Boolean));
  }

  function csv() {
    if (!last) return;
    const R = last.reconcile;
    // Text starting with = + - @ would run as a formula in Excel: prefix it with ' (numbers are left alone).
    const q = (v) => { let s = v === null || v === undefined ? '' : String(v);
      if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = [[`Consumption ${last.from} to ${last.to}`]];
    const SR = canDo('see_required');
    lines.push([], ['Material', 'Unit'].concat(SR ? ['Required (BOM)'] : [], ['To issue', 'Issued', 'Returned', 'Waste', 'Net consumed'],
      R ? ['Standard', 'Allowed', 'Actual', 'Variance', 'Variance %'] : []));
    for (const m of last.materials) lines.push([m.material, m.unit].concat(SR ? [m.required] : [], [m.to_issue, m.issued, m.returned, m.waste, m.net],
      R ? [m.std, m.allowed, m.actual, m.variance, m.variance_pct] : []));
    lines.push([], ['Slip', 'Date', 'Shift', 'Product', 'Size', 'Machine', 'Planned', 'Good', 'Rejected', 'Status', 'RM consumed kg']
      .concat(R ? ['Standard kg', 'Variance kg', 'Variance %'] : []));
    for (const x of last.slips) lines.push([x.slip_no, x.slip_date, x.shift, x.product, x.size, x.machine, x.planned, x.good, x.rejected, x.status, x.net_kg]
      .concat(R ? [x.std_kg, x.variance_kg, x.variance_pct] : []));
    const blob = new Blob(['﻿' + lines.map(r => r.map(q).join(',')).join('\r\n')], { type: 'text/csv' });
    const a = h('a', { href: URL.createObjectURL(blob), download: `consumption-${last.from}-to-${last.to}.csv` });
    document.body.append(a); a.click(); a.remove();
  }

  [from, to, prod, shift, mach].forEach(el => el.addEventListener('change', load));
  render(
    h('div', { class: 'row' }, h('div', {}, h('h1', {}, 'Consumption'),
      h('p', { class: 'sub' }, isAdmin() ? 'Raw material used, and how it compares with the BOM.' : 'Raw material planned, issued, returned and consumed.')),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn ghost noprint', onclick: csv }, '⬇ Excel (CSV)'), h('button', { class: 'btn ghost noprint', onclick: () => window.print() }, 'Print')),
    h('div', { class: 'card noprint' },
      h('div', { class: 'grid' }, h('label', { class: 'f' }, 'From', from), h('label', { class: 'f' }, 'To', to),
        h('label', { class: 'f' }, 'Product', prod), h('label', { class: 'f' }, 'Shift', shift), h('label', { class: 'f' }, 'Machine', mach)),
      h('div', { class: 'row', style: 'margin-top:12px' },
        quick('Today', () => setRange(t, t)), quick('This month', () => setRange(monthStart(t), t)),
        quick('Last month', () => setRange(...lastMonth())))),
    h('p', { class: 'printonly' }, `${state.settings.company_name || ''} · Consumption ${dmy(from.value)} to ${dmy(to.value)}`),
    out);
  await load();
}

// ---------- my password ----------
function viewPassword() {
  const cur = h('input', { type: 'password', autocomplete: 'current-password' });
  const nw = h('input', { type: 'password', autocomplete: 'new-password' });
  const nw2 = h('input', { type: 'password', autocomplete: 'new-password' });
  const err = h('div', { class: 'err' });
  render(h('h1', {}, 'My password'), h('p', { class: 'sub' }, 'Change your own admin password. Other users’ passwords are set under Users → Edit.'),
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
const lockNote = () => h('div', { class: 'lock' }, '🔒', h('span', {}, 'Admin only. Plant and Store Managers never see these figures — they only see the calculated quantities on each slip.'));

// ---------- BOM helpers: paste from Excel ----------
const ALIASES = [[/\bcons\b\.?/g, 'construction'], [/\bglue\b/g, 'hot melt'], [/\bpulp\b/g, 'fluff pulp'],
  [/\bcuff\b/g, 'leg cuff'], [/^elastic$/, 'spandex elastic'], [/\bsap\b/g, 'sap']];
const tokens = (s, alias) => {
  let t = String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (alias) for (const [re, to] of ALIASES) t = t.replace(re, to);
  return new Set(t.split(' ').filter(Boolean));
};
// Best existing material for a pasted name, or null when nothing fits well.
function matchMaterial(name, materials) {
  const exact = materials.find(m => m.name.trim().toLowerCase() === name.trim().toLowerCase());
  if (exact) return exact;
  const p = tokens(name, true);
  let best = null, bestScore = 0;
  for (const m of materials.filter(x => x.active)) {
    const q = tokens(m.name, false);
    const hit = [...p].filter(x => q.has(x)).length;
    if (!hit) continue;
    const contain = hit / p.size, jac = hit / new Set([...p, ...q]).size;
    const score = contain + jac / 10;
    if (contain >= 0.5 && score > bestScore) { best = m; bestScore = score; }
  }
  return best;
}
const toNum = (c) => { const t = String(c).replace(/,/g, '').trim(); return /^-?\d*\.?\d+$/.test(t) ? Number(t) : null; };
const metres = (v) => (v === null ? null : v > 5 ? v / 1000 : v); // 165 (mm) → 0.165 m

// Each pasted row: Sr | Material | … | GSM | Width (m) | Length (m) | Weight per pc (g)  — or just Material … Weight.
function parseBomPaste(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    const cells = line.split('\t');
    const mi = cells.findIndex(c => /[a-z]/i.test(c) && toNum(c) === null);
    if (mi < 0) continue;
    const name = cells[mi].trim();
    if (/^(sr|s\.?\s*no|material|total|grand total)\b/i.test(name)) continue;
    const nums = cells.slice(mi + 1).map(toNum).filter(n => n !== null);
    if (!nums.length) continue;
    let gsm = null, w = null, l = null, weight = null;
    if (nums.length >= 3) { [gsm, w, l] = nums; weight = nums.length >= 4 ? nums[3] : null; w = metres(w); l = metres(l); }
    else weight = nums[nums.length - 1];
    const calc = gsm && w && l ? gsm * w * l : null;
    rows.push({ name, gsm, width_m: w, length_m: l, per_pc: calc ?? weight,
      mismatch: calc !== null && weight !== null && Math.abs(calc - weight) > 0.001 * Math.max(1, weight) ? weight : null });
  }
  return rows;
}
const g4 = (n) => (n === null || n === undefined || n === '' ? '' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: 4 }));

async function viewBom(arg) {
  const [products, materialsIn] = await Promise.all([api('GET', '/api/admin/products'), api('GET', '/api/admin/materials')]);
  const materials = materialsIn;
  const selId = arg === 'new' ? 'new' : Number(arg) || (products[0] && products[0].id) || 'new';
  const p = selId === 'new' ? { category: 'Baby Pant', name: '', size: '', format_no: 'RM/F-02', std_weight_g: '', active: 1, bom: [] }
    : products.find(x => x.id === selId);
  if (!p) { location.hash = '#/bom'; return; }
  const unitOf = (mid) => (materials.find(m => m.id === Number(mid)) || {}).unit || '';
  const n = (v) => (v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));

  // product list
  const list = h('div', { class: 'card plist' }, h('a', { href: '#/bom/new', class: selId === 'new' ? 'sel' : '' }, h('b', {}, '+ Add product')));
  for (const c of [...new Set(products.map(x => x.category))]) {
    list.append(h('div', { class: 'grp' }, c));
    products.filter(x => x.category === c).forEach(x => list.append(
      h('a', { href: '#/bom/' + x.id, class: x.id === selId ? 'sel' : '' },
        h('span', {}, `${x.name}${x.size ? ' · ' + x.size : ''}`),
        x.active ? h('span', { class: 'muted' }, x.bom.length) : h('span', { class: 'pill off' }, 'off'))));
  }

  // product fields
  const cat = h('input', { value: p.category, list: 'cats' });
  const cats = h('datalist', { id: 'cats' }, ['Baby Pant', 'Baby Diaper', 'Adult Pant', 'Adult Diaper', 'Period Panty', ...products.map(x => x.category)]
    .filter((v, i, a) => a.indexOf(v) === i).map(c => h('option', { value: c })));
  const name = h('input', { value: p.name, placeholder: 'e.g. Baby Pant' });
  const size = h('input', { value: p.size, placeholder: 'e.g. M' });
  const formatNo = h('input', { value: p.format_no, placeholder: 'RM/F-02' });
  const std = h('input', { type: 'number', step: 'any', min: 0, value: p.std_weight_g ?? '' });
  const active = h('select', {}, h('option', { value: '1' }, 'Active'), h('option', { value: '0' }, 'Inactive (hidden from slips)'));
  active.value = p.active ? '1' : '0';

  // BOM lines, kept per piece: grams for kg items, pieces for pcs items
  const toLine = (b) => ({ material_id: b.material_id, gsm: b.gsm || '', width_m: b.width_m ?? (b.width_mm ? Number(b.width_mm) / 1000 : ''),
    length_m: b.length_m ?? '', wastage_pct: b.wastage_pct ?? 0,
    per_pc: unitOf(b.material_id) === 'kg' ? b.qty_per_1000 : (b.qty_per_1000 ?? 0) / 1000 });
  const lines = p.bom.map(toLine);
  const calcOf = (l) => { const g = n(l.gsm), w = n(l.width_m), le = n(l.length_m); return g && w && le ? g * w * le : null; };
  const perPc = (l) => calcOf(l) ?? n(l.per_pc);

  const tbody = h('tbody');
  const totalCell = h('td', { class: 'calc' });
  const check = h('div', { class: 'check' });
  const drawCheck = () => {
    const g = lines.filter(l => unitOf(l.material_id) === 'kg').reduce((a, l) => a + (perPc(l) || 0), 0);
    totalCell.textContent = g4(g) + ' g';
    const target = Number(std.value);
    check.className = 'check' + (target && Math.abs(g - target) / target > 0.05 ? ' warn' : '');
    check.textContent = `Total weight per pc: ${g4(g)} g (kg items, before wastage)` +
      (target ? ` · Standard weight: ${g4(target)} g · Difference ${g4(g - target)} g` : ' · Tip: enter the standard weight above to compare');
  };
  const matSelect = (curId) => {
    const s = h('select', { style: 'min-width:230px' }, h('option', { value: '' }, '— material —'),
      materials.filter(m => m.active || m.id === curId).map(m => h('option', { value: m.id }, `${m.name} (${m.unit})`)));
    s.value = curId || ''; return s;
  };
  const draw = () => {
    tbody.replaceChildren(...lines.map((l, i) => {
      const inp = (key, w, ph) => {
        const el = h('input', { type: 'number', step: 'any', min: 0, value: l[key] ?? '', style: `width:${w}px`, placeholder: ph || '' });
        el.addEventListener('input', () => { l[key] = el.value; refresh(); });
        return el;
      };
      const m = matSelect(l.material_id);
      const unit = h('td', { class: 'muted' });
      const gsm = inp('gsm', 64), wid = inp('width_m', 74, 'm'), len = inp('length_m', 74, 'm');
      const pp = inp('per_pc', 90), was = inp('wastage_pct', 64);
      const per1000 = h('td', { class: 'muted num' });
      const refresh = () => {
        const u = unitOf(l.material_id); unit.textContent = u;
        const c = calcOf(l);
        pp.disabled = c !== null;
        if (c !== null) pp.value = +c.toFixed(6);
        pp.title = c !== null ? 'GSM × Width × Length' : '';
        const v = perPc(l);
        per1000.textContent = v === null ? '' : u === 'kg' ? fmt(v) + ' kg' : fmt(v * 1000, 0) + ' ' + u;
        drawCheck();
      };
      m.addEventListener('change', () => { l.material_id = Number(m.value) || null; refresh(); });
      refresh();
      const mv = (d) => { const j = i + d; if (j < 0 || j >= lines.length) return; [lines[i], lines[j]] = [lines[j], lines[i]]; draw(); };
      return h('tr', {}, h('td', { class: 'muted' }, i + 1), h('td', {}, m), unit, h('td', {}, gsm), h('td', {}, wid), h('td', {}, len),
        h('td', {}, pp), h('td', {}, was), per1000,
        h('td', { style: 'white-space:nowrap' }, h('button', { class: 'icon', title: 'Move up', onclick: () => mv(-1) }, '↑'), ' ',
          h('button', { class: 'icon', title: 'Move down', onclick: () => mv(1) }, '↓'), ' ',
          h('button', { class: 'icon', title: 'Remove', onclick: () => { lines.splice(i, 1); draw(); } }, '✕')));
    }));
    drawCheck();
  };
  std.addEventListener('input', drawCheck);

  // ----- paste from Excel -----
  const pasteBox = h('textarea', { placeholder: 'Copy the BOM rows in Excel (Sr, Material, GSM, Width, Length, Weight) and paste here — Ctrl+V / Cmd+V', style: 'min-height:110px;font-family:monospace;font-size:12px' });
  const pvBody = h('tbody');
  const pvNote = h('div', { class: 'muted', style: 'font-size:12px;margin:8px 0' });
  let parsed = [];
  const NEW = '__new__';
  const renderPreview = () => {
    parsed = parseBomPaste(pasteBox.value);
    pvNote.textContent = parsed.length ? `${parsed.length} material rows found. Check the “Use as” column, then add them.` :
      (pasteBox.value.trim() ? 'No material rows found. Copy whole rows from Excel, including the material name column.' : '');
    pvBody.replaceChildren(...parsed.map(r => {
      const hit = matchMaterial(r.name, materials);
      const sel = h('select', {},
        h('option', { value: NEW }, `+ New material: ${r.name}`),
        materials.filter(m => m.active).map(m => h('option', { value: m.id }, m.name)));
      sel.value = hit ? String(hit.id) : NEW;
      r.sel = sel;
      return h('tr', {}, h('td', {}, r.name), h('td', { class: 'num' }, g4(r.gsm)), h('td', { class: 'num' }, g4(r.width_m)),
        h('td', { class: 'num' }, g4(r.length_m)),
        h('td', { class: 'calc' }, g4(r.per_pc), r.mismatch !== null ? h('div', { style: 'font-weight:400;font-size:11px;color:#8a4b00' }, `sheet says ${g4(r.mismatch)}`) : null),
        h('td', {}, sel));
    }));
    pvWrap.hidden = !parsed.length;
  };
  pasteBox.addEventListener('input', renderPreview);
  const pvWrap = h('div', { hidden: true },
    h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', {}, h('tr', {}, ['Pasted name', 'GSM', 'Width (m)', 'Length (m)', 'g per pc', 'Use as'].map(x => h('th', {}, x)))), pvBody)));
  const applyPaste = async (replace) => {
    if (!parsed.length) return;
    if (replace && lines.length && !confirm('Replace all BOM lines below with the pasted rows?')) return;
    const newNames = parsed.filter(r => r.sel.value === NEW).map(r => ({ name: r.name, unit: 'kg' }));
    let ids = {};
    if (newNames.length) {
      ids = (await api('POST', '/api/admin/materials/bulk', { items: newNames })).ids;
      for (const [nm, id] of Object.entries(ids)) if (!materials.find(m => m.id === id)) materials.push({ id, name: nm, unit: 'kg', active: 1 });
    }
    const rows = parsed.map(r => ({
      material_id: r.sel.value === NEW ? ids[r.name] : Number(r.sel.value),
      gsm: r.gsm ?? '', width_m: r.width_m ?? '', length_m: r.length_m ?? '', per_pc: r.per_pc ?? '', wastage_pct: 0,
    }));
    if (replace) lines.splice(0, lines.length, ...rows); else lines.push(...rows);
    pasteBox.value = ''; renderPreview(); pasteCard.hidden = true; draw();
    toast(`${rows.length} lines added — check them and click Save BOM`);
  };
  const pasteCard = h('div', { class: 'card', hidden: true, style: 'border:2px dashed #9db3d9' },
    h('h2', {}, 'Paste from Excel'),
    h('p', { class: 'muted', style: 'margin-top:-6px;font-size:13px' },
      'Sheets and film: GSM, Width (m) and Length (m) — weight per pc is worked out as GSM × Width × Length. SAP, pulp, glue, elastic: just the grams per pc. Width/length in mm also work. Blank rows and the total row are skipped.'),
    pasteBox, pvNote, pvWrap,
    h('div', { class: 'row', style: 'margin-top:12px' },
      h('button', { class: 'btn', onclick: () => applyPaste(true) }, 'Replace BOM with these'),
      h('button', { class: 'btn ghost', onclick: () => applyPaste(false) }, 'Add below existing lines'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn ghost', onclick: () => { pasteCard.hidden = true; } }, 'Close')));

  const copyFrom = h('select', {}, h('option', { value: '' }, 'Copy BOM from…'),
    products.filter(x => x.id !== selId && x.bom.length).map(x => h('option', { value: x.id }, `${x.category} — ${x.name}${x.size ? ' · ' + x.size : ''}`)));
  copyFrom.addEventListener('change', () => {
    const src = products.find(x => x.id === Number(copyFrom.value));
    if (src && (!lines.length || confirm('Replace the lines below with a copy?'))) { lines.splice(0, lines.length, ...src.bom.map(toLine)); draw(); }
    copyFrom.value = '';
  });

  const err = h('div', { class: 'err' });
  const save = async () => {
    err.textContent = '';
    if (lines.some(l => !l.material_id)) { err.textContent = 'Choose a material on every BOM line (or remove empty lines).'; return; }
    const bom = lines.map(l => {
      const v = perPc(l) || 0;
      return { material_id: l.material_id, gsm: l.gsm === '' || l.gsm === null ? '' : String(l.gsm), width_m: n(l.width_m), length_m: n(l.length_m),
        wastage_pct: n(l.wastage_pct) || 0, qty_per_1000: unitOf(l.material_id) === 'kg' ? v : v * 1000 };
    });
    const body = { category: cat.value, name: name.value, size: size.value, format_no: formatNo.value, std_weight_g: std.value,
      active: active.value === '1', bom };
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

  render(
    h('h1', {}, 'BOM master'), h('p', { class: 'sub' }, 'Material needed per piece for each product and size.'),
    lockNote(),
    h('div', { class: 'split' }, list,
      h('div', {},
        h('div', { class: 'card' }, h('h2', {}, selId === 'new' ? 'New product' : 'Product'),
          h('div', { class: 'grid' }, h('label', { class: 'f' }, 'Category', cat, cats), h('label', { class: 'f' }, 'Product name', name),
            h('label', { class: 'f' }, 'Size', size), h('label', { class: 'f' }, 'Format No. (on slip)', formatNo),
            h('label', { class: 'f' }, 'Standard weight per pc (g)', std), h('label', { class: 'f' }, 'Status', active))),
        pasteCard,
        h('div', { class: 'card' },
          h('div', { class: 'row', style: 'margin-bottom:12px' }, h('h2', { style: 'margin:0' }, 'Bill of materials (per pc)'), h('span', { class: 'spacer' }),
            h('button', { class: 'btn small', onclick: () => { pasteCard.hidden = false; pasteBox.focus(); } }, '📋 Paste from Excel'),
            copyFrom.options.length > 1 ? h('div', { style: 'width:230px' }, copyFrom) : null),
          h('div', { class: 'tablewrap' }, h('table', { class: 't' },
            h('thead', {}, h('tr', {}, ['Sr', 'Material', 'Unit', 'GSM', 'Width (m)', 'Length (m)', 'Weight per pc (g)', 'Wastage %', 'Per 1,000 pcs', '']
              .map(x => h('th', {}, x)))), tbody,
            h('tfoot', {}, h('tr', {}, h('td', { colspan: 6, style: 'text-align:right' }, 'Total weight per pc'), totalCell, h('td', { colspan: 3 }))))),
          h('div', { class: 'row', style: 'margin-top:12px' },
            h('button', { class: 'btn ghost small', onclick: () => { lines.push({ material_id: null, gsm: '', width_m: '', length_m: '', per_pc: '', wastage_pct: 0 }); draw(); } }, '+ Add material line'),
            h('span', { class: 'muted', style: 'font-size:12px' }, 'Fill GSM, Width and Length for sheets and film — weight is worked out. For SAP, pulp, glue and elastic type the grams. For pcs items (poly bags) type pieces per pc, e.g. 1 ÷ 42 = 0.0238.')),
          h('br'), check),
        err, h('div', { class: 'row' }, h('button', { class: 'btn', onclick: save }, 'Save BOM'), h('span', { class: 'spacer' }), del))));
  draw();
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
  render(h('h1', {}, 'Materials'), h('p', { class: 'sub' }, 'The list of raw materials you can use in a BOM. Renaming here updates every BOM; old slips keep the name they were printed with.'),
    lockNote(),
    h('div', { class: 'card' }, h('h2', {}, 'Add material'),
      h('div', { class: 'row' }, h('div', { style: 'flex:1;min-width:220px' }, nm), h('div', { style: 'width:100px' }, un),
        h('button', { class: 'btn', onclick: async () => { err.textContent = ''; try { await api('POST', '/api/admin/materials', { name: nm.value, unit: un.value }); toast('Material added'); route(); } catch (e) { err.textContent = e.message; } } }, 'Add')), err),
    h('div', { class: 'card' }, h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', {}, h('tr', {}, ['Material', 'Unit', 'Used in', 'Status', ''].map(x => h('th', {}, x)))), h('tbody', {}, rows)))));
}

const ROLE_INFO = [
  ['admin', 'Admin', 'Everything: BOM master, users and passwords, settings, plan, issue, cancel any slip, delete slips, full reconciliation, activity log'],
  ['plant_manager', 'Plant Manager', 'Creates the production plan per shift, edits plan and planned qty, cancels slips before material is issued, prints slips'],
  ['store_manager', 'Store Manager', 'Enters qty issued, returned, waste and the production report, prints slips'],
];
const roleLabel = (k) => (ROLE_INFO.find(r => r[0] === k) || [k, k])[1];
async function viewUsers(arg) {
  const users = await api('GET', '/api/admin/users');
  const roleSel = (cur) => { const s = h('select', {}, ROLE_INFO.map(([k, l]) => h('option', { value: k }, l))); s.value = cur; return s; };
  const err = h('div', { class: 'err' });

  // Edit one user
  const editing = arg ? users.find(u => u.id === Number(arg)) : null;
  let editCard = null;
  if (editing) {
    const self = editing.id === state.me.id;
    const nm = h('input', { value: editing.name });
    const rs = roleSel(editing.role); rs.disabled = self;
    const st = h('select', { disabled: self }, h('option', { value: '1' }, 'Active'), h('option', { value: '0' }, 'Disabled (cannot log in)'));
    st.value = editing.active ? '1' : '0';
    const pw = h('input', { type: 'password', placeholder: 'Leave blank to keep the current password', autocomplete: 'new-password' });
    const eerr = h('div', { class: 'err' });
    editCard = h('div', { class: 'card', style: 'border:2px solid var(--navy)' }, h('h2', {}, `Edit user: ${editing.username}`),
      h('div', { class: 'grid' }, h('label', { class: 'f' }, 'Name', nm), h('label', { class: 'f' }, 'Role', rs),
        h('label', { class: 'f' }, 'Status', st), h('label', { class: 'f' }, 'New password (6+)', pw)),
      self ? h('p', { class: 'muted', style: 'font-size:12px' }, 'You can’t change your own role or disable yourself. To change your own password use “Password” at the top right.') : null,
      eerr,
      h('div', { class: 'row', style: 'margin-top:10px' },
        h('button', { class: 'btn', onclick: async () => {
          eerr.textContent = '';
          const body = { name: nm.value };
          if (!self) Object.assign(body, { role: rs.value, active: st.value === '1' });
          if (pw.value) { if (self) { eerr.textContent = 'Use “Password” at the top right for your own password.'; return; } body.password = pw.value; }
          try { await api('PUT', '/api/admin/users/' + editing.id, body); toast('User saved'); location.hash = '#/users'; }
          catch (e) { eerr.textContent = e.message; }
        } }, 'Save user'),
        h('a', { class: 'btn ghost', href: '#/users' }, 'Close')));
  }

  const un = h('input', { placeholder: 'username', autocomplete: 'off' });
  const nm = h('input', { placeholder: 'Full name' });
  const pw = h('input', { type: 'password', placeholder: 'Password (6+)', autocomplete: 'new-password' });
  const role = roleSel('plant_manager');
  const rows = users.map(u => h('tr', {},
    h('td', {}, h('b', {}, u.username), u.id === state.me.id ? h('span', { class: 'muted' }, ' (you)') : null), h('td', {}, u.name),
    h('td', {}, h('span', { class: 'pill' + (u.role === 'admin' ? ' admin' : '') }, roleLabel(u.role))),
    h('td', {}, u.active ? h('span', { class: 'pill' }, 'Active') : h('span', { class: 'pill off' }, 'Disabled')),
    h('td', { class: 'num' }, h('a', { class: 'btn small ghost', href: '#/users/' + u.id }, 'Edit'))));
  render(h('h1', {}, 'Users'), h('p', { class: 'sub' }, 'Give each person the role that matches their job. Only Admin can set or reset passwords.'),
    lockNote(),
    editCard,
    h('div', { class: 'card' }, h('h2', {}, 'Who can do what'),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' },
        h('thead', {}, h('tr', {}, ['Role', 'Can do'].map(x => h('th', {}, x)))),
        h('tbody', {}, ROLE_INFO.map(([, l, d]) => h('tr', {}, h('td', {}, h('b', {}, l)), h('td', {}, d)))))),
      h('p', { class: 'muted', style: 'font-size:12px;margin:10px 0 0' }, 'Everyone can see and print slips and open the Consumption tab. Only Admin sees the BOM and the BOM-vs-actual reconciliation.')),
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
  if (editCard) editCard.scrollIntoView({ block: 'start' });
}

async function viewSettings() {
  const s = await api('GET', '/api/settings');
  const cn = h('input', { value: s.company_name }); const cl = h('input', { value: s.company_line }); const pf = h('input', { value: s.slip_prefix });
  const ex = h('input', { type: 'number', min: 0, max: 100, step: 'any', value: s.extra_issue_pct ?? 10 });
  render(h('h1', {}, 'Settings'), h('p', { class: 'sub' }, 'What prints at the top of every slip.'),
    lockNote(),
    h('div', { class: 'card' }, h('h2', {}, 'Slip header'),
      h('div', { class: 'grid', style: 'grid-template-columns:1fr' },
        h('label', { class: 'f' }, 'Company name', cn), h('label', { class: 'f' }, 'Line under the name (address · GSTIN · phone)', cl),
        h('label', { class: 'f', style: 'max-width:200px' }, 'Slip number prefix', pf),
        h('label', { class: 'f', style: 'max-width:260px' }, 'Extra to issue on top of Qty required (%)', ex),
        h('p', { class: 'muted', style: 'font-size:12px;margin:0' }, 'New slips use this %. Existing slips keep the % they were made with. The Store Manager sees only the total to issue, never this %.')),
      h('br'), h('button', { class: 'btn', onclick: async () => {
        state.settings = await api('PUT', '/api/admin/settings', { company_name: cn.value, company_line: cl.value, slip_prefix: pf.value, extra_issue_pct: ex.value });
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
  render(...[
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
