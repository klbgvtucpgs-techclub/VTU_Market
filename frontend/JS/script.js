/* =========================================================
   DevMarket — 3D/4D storefront logic (vanilla JS, no deps)
   ---------------------------------------------------------
   The storefront reads the catalog from the backend API and
   the admin panel authenticates with a real JWT (bcrypt hashes
   live only in Postgres). Nothing sensitive is stored in JS.
   ========================================================= */

/* Versioned storage so old USD demo data never leaks into ₹ prices. */
const STORE = {
  catalog: 'dm3_catalog',
  cart: 'dm3_cart',
  lastOrder: 'dm3_last_order',
  session: 'dm3_admin_session'
};

const SESSION_MS = 12 * 60 * 60 * 1000; // matches JWT_TTL_MINUTES default

const FINE = window.matchMedia('(pointer: fine)');
const MOTION = window.matchMedia('(prefers-reduced-motion: reduce)');
let prefersReduced = MOTION.matches;

const ICONS = {
  store: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9 21v-6h6v6"/></svg>',
  cart: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="20" r="1.3"/><circle cx="18" cy="20" r="1.3"/><path d="M3 4h2l2.4 12.2a2 2 0 0 0 2 1.6h7.9a2 2 0 0 0 2-1.6L21 8H6"/></svg>',
  trash: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/></svg>',
  edit: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z"/></svg>',
  download: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v10"/><path d="M8 10l4 4 4-4"/><path d="M4 19h16"/></svg>'
};

/* ---------- currency + helpers ---------- */
const inrFmt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
function formatINR(n) {
  const v = Number(n);
  return '₹' + inrFmt.format(isFinite(v) ? v : 0);
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function loadJSON(key, fallback) {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch (e) { return fallback; }
}
function saveJSON(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); return true; } catch (e) { return false; }
}

/* ---------- backend API ---------- */
function resolveApiBase() {
  if (window.API_BASE_URL === '') return '';
  const configured = (window.API_BASE_URL || '').replace(/\/+$/, '');
  // Served by the backend itself → always use same-origin API.
  if (location.protocol !== 'file:' && location.port === '4000') return '';
  if (configured) {
    if (location.hostname === '127.0.0.1' && /^https?:\/\/localhost(?::\d+)?$/i.test(configured)) {
      return configured.replace(/\/\/localhost(?=(?::\d+)?$)/i, '//127.0.0.1');
    }
    return configured;
  }
  // Opened through a static server (Live Server, file://, etc.) → use the API.
  const host = location.hostname === '127.0.0.1' ? '127.0.0.1' : 'localhost';
  return `http://${host}:4000`;
}
const API_BASE = resolveApiBase();
function apiPath(path) { return `${API_BASE}/api${path}`; }
function normalizeMediaUrl(url) {
  if (!url) return '';
  if (url.startsWith('/')) return `${API_BASE}${url}`;
  const localMedia = url.match(/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):4000(\/media\/.*)$/i);
  if (localMedia) return `${API_BASE}${localMedia[1]}`;
  return url;
}
function authToken() {
  const s = loadJSON(STORE.session, null);
  return s && s.token ? s.token : null;
}
async function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  const token = authToken();
  if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
  let res;
  try {
    res = await fetch(apiPath(path), { ...options, headers });
  } catch (err) {
    throw new Error(`Cannot reach the API at ${API_BASE || location.origin} — is the backend running?`);
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data.detail;
    let message = typeof detail === 'string'
      ? detail
      : Array.isArray(detail) ? detail.map(d => d.msg).filter(Boolean).join('; ') : '';
    if (res.status === 405) {
      message = `The API rejected ${options.method || 'GET'} ${apiPath(path)} — open the site from http://localhost:4000 instead of a static server.`;
    }
    const err = new Error(message || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}
function mapSoftware(row) {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    price: Number(row.price) || 0,
    desc: row.description || '',
    image: normalizeMediaUrl(row.image_url || ''),
    file: row.file_name ? { name: row.file_name, size: Number(row.file_size) || 0 } : null
  };
}
async function loadCatalogFromApi() {
  const rows = await apiFetch('/software');
  catalog = (rows || []).map(mapSoftware);
  saveJSON(STORE.catalog, catalog);
}
function handleAuthFailure(message) {
  localStorage.removeItem(STORE.session);
  toast(message || 'Session expired — sign in again');
  go('admin-login');
}

/* ---------- catalog ---------- */
const DEFAULT_CATALOG = [
  { id: 'sw-1', name: 'CodeForge IDE', category: 'Developer Tools', price: 4999, desc: 'Fast, extensible code editor with built-in Git and debugging.', image: '', file: null },
  { id: 'sw-2', name: 'ShieldVPN Pro', category: 'Security', price: 2499, desc: 'Encrypted VPN tunnel with kill-switch and a strict no-logs policy.', image: '', file: null },
  { id: 'sw-3', name: 'PixelCanvas Studio', category: 'Design', price: 5999, desc: 'Layer-based raster and vector editor for designers.', image: '', file: null },
  { id: 'sw-4', name: 'DataPulse Analyzer', category: 'Analytics', price: 7999, desc: 'Visual analytics and reporting for large datasets.', image: '', file: null },
  { id: 'sw-5', name: 'CloudVault Backup', category: 'Utilities', price: 1999, desc: 'Automatic encrypted backups to your private cloud.', image: '', file: null },
  { id: 'sw-6', name: 'TaskFlow Manager', category: 'Productivity', price: 1499, desc: 'Kanban boards and sprints built for small teams.', image: '', file: null }
];

let catalog = loadJSON(STORE.catalog, DEFAULT_CATALOG).map(i => ({ ...i, image: normalizeMediaUrl(i.image || '') }));
let cart = loadJSON(STORE.cart, []);
let activeCategory = 'All';
let editingId = null, pendingDeleteId = null, pendingDeleteTimer = null;
let pendingImage = null, pendingImageFile = null, pendingFile = null;
let firstView = true;
let fx = null;

/* =========================================================
   Theme (black shades only)
   ========================================================= */
function initTheme() {
  document.documentElement.dataset.theme = 'black';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', '#030303');
  try { localStorage.removeItem('dm3_theme'); } catch (e) { /* storage unavailable */ }
}

function initApiLinks() {
  const base = API_BASE || location.origin;
  const health = document.getElementById('link-health');
  const docs = document.getElementById('link-docs');
  if (health) health.href = `${base}/health`;
  if (docs) docs.href = `${base}/docs`;
}

/* =========================================================
   Routing
   ========================================================= */
function go(name) {
  if (location.hash.slice(1) === name) showView(name);
  else location.hash = name;
}
window.addEventListener('hashchange', () => showView(location.hash.slice(1) || 'home'));

function showView(name) {
  if (name === 'admin' && !isAdminLoggedIn()) name = 'admin-login';
  if (!document.getElementById('view-' + name)) name = 'home';
  if (location.hash.slice(1) !== name) history.replaceState(null, '', '#' + name);

  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  const view = document.getElementById('view-' + name);
  view.classList.add('active');

  document.querySelectorAll('.nav-btn').forEach(b => {
    const match = b.dataset.view === name || (name === 'admin-login' && b.dataset.view === 'admin');
    b.classList.toggle('current', match);
    if (match) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });

  if (!firstView) window.scrollTo({ top: 0, behavior: prefersReduced ? 'auto' : 'smooth' });
  firstView = false;

  if (name === 'home') { renderMarket(document.getElementById('search-input').value); layoutShowcase(); }
  if (name === 'cart') renderCart();
  if (name === 'downloads') {
    renderDownloads();
    refreshDownloads().then(ok => {
      if (ok && location.hash.slice(1) === 'downloads') renderDownloads();
    });
  }
  if (name === 'admin') renderAdmin();
  updateCartBadge();
}

function emptyState(msg, view, label) {
  return `<div class="empty-state"><p>${esc(msg)}</p>${view ? `<button class="btn btn-primary" type="button" onclick="go('${view}')">${esc(label)}</button>` : ''}</div>`;
}
function scrollToId(id) {
  const el = document.getElementById(id);
  if (el) el.scrollIntoView({ behavior: prefersReduced ? 'auto' : 'smooth', block: 'start' });
}

/* =========================================================
   Marketplace
   ========================================================= */
function renderFilters() {
  const box = document.getElementById('category-filters');
  if (!box) return;
  const cats = ['All', ...new Set(catalog.map(i => i.category))];
  if (!cats.includes(activeCategory)) activeCategory = 'All';
  box.innerHTML = cats.map(c => `
    <button type="button" class="chip-btn${c === activeCategory ? ' active' : ''}"
      data-cat="${esc(c)}" aria-pressed="${c === activeCategory}">${esc(c)}</button>`).join('');
  box.querySelectorAll('.chip-btn').forEach(btn => {
    btn.addEventListener('click', () => setCategory(btn.dataset.cat));
  });
}
function setCategory(cat) {
  activeCategory = cat;
  renderFilters();
  renderMarket(document.getElementById('search-input').value);
}

function cardHTML(i) {
  const media = i.image
    ? `<div class="card-media"><img class="card-thumb" src="${esc(i.image)}" alt="${esc(i.name)} screenshot" loading="lazy"></div>`
    : `<div class="card-media"><div class="card-icon">${ICONS.store}</div></div>`;
  const fileTag = i.file ? `<span class="tag">.${esc((i.file.name.split('.').pop() || 'bin').toUpperCase())}</span>` : '';
  return `
  <article class="card tilt reveal" data-item="${esc(i.id)}">
    <span class="card-glare" aria-hidden="true"></span>
    ${media}
    <div class="tag-row"><span class="tag">${esc(i.category)}</span>${fileTag}</div>
    <h3>${esc(i.name)}</h3>
    <p>${esc(i.desc)}</p>
    <div class="card-foot">
      <span class="price mono">${formatINR(i.price)}</span>
      <button class="btn btn-primary btn-sm" type="button" onclick="addToCart('${esc(i.id)}')">${ICONS.cart} Add to Cart</button>
    </div>
  </article>`;
}

function renderMarket(filter) {
  filter = (filter || '').toLowerCase().trim();
  const items = catalog.filter(i => {
    const inCat = activeCategory === 'All' || i.category === activeCategory;
    const q = !filter || i.name.toLowerCase().includes(filter) || i.category.toLowerCase().includes(filter) || (i.desc || '').toLowerCase().includes(filter);
    return inCat && q;
  });
  const count = document.getElementById('market-count');
  if (count) count.textContent = items.length;

  const grid = document.getElementById('market-grid');
  const emptyMsg = catalog.length
    ? 'No software matches your search.'
    : 'The catalog is empty — sign in as admin to add the first title.';
  grid.innerHTML = items.length ? items.map(cardHTML).join('') : emptyState(emptyMsg);
  const stat = document.getElementById('stat-titles');
  if (stat) stat.textContent = String(catalog.length);
  grid.querySelectorAll('.tilt').forEach(bindTilt);
  initReveal();
}

function addToCart(id) {
  const p = catalog.find(x => x.id === id);
  if (!p) return;
  const line = cart.find(c => c.id === id);
  if (line) line.qty++; else cart.push({ id, qty: 1 });
  saveJSON(STORE.cart, cart);
  updateCartBadge();
  pulseBadge();
  toast(`${p.name} added · ${formatINR(p.price)}`);
  if (location.hash.slice(1) === 'cart') renderCart();
}
function updateCartBadge() {
  const n = cart.reduce((s, c) => s + c.qty, 0);
  const b = document.getElementById('cart-badge');
  if (!b) return;
  b.textContent = n;
  b.hidden = n === 0;
  b.setAttribute('aria-label', n + ' items in cart');
}
function pulseBadge() {
  const b = document.getElementById('cart-badge');
  if (!b) return;
  b.classList.remove('pulse');
  void b.offsetWidth;
  b.classList.add('pulse');
}

/* =========================================================
   Cart
   ========================================================= */
function renderCart() {
  const wrap = document.getElementById('cart-list');
  const summary = document.getElementById('cart-summary');
  const lines = cart
    .map(c => ({ c, p: catalog.find(x => x.id === c.id) }))
    .filter(x => x.p);
  if (lines.length !== cart.length) {
    cart = lines.map(x => ({ id: x.c.id, qty: x.c.qty }));
    saveJSON(STORE.cart, cart);
    updateCartBadge();
  }
  if (!lines.length) {
    wrap.innerHTML = emptyState('Your cart is empty.', 'home', 'Browse Marketplace');
    summary.style.display = 'none';
    return;
  }
  summary.style.display = '';
  wrap.innerHTML = lines.map(({ c, p }) => {
    return `<div class="cart-row">
      <div class="cart-row-info"><strong>${esc(p.name)}</strong><span class="muted">${esc(p.category)} · ${formatINR(p.price)} each</span></div>
      <div class="qty-control">
        <button type="button" onclick="changeQty('${esc(c.id)}',-1)" aria-label="Decrease quantity of ${esc(p.name)}">−</button>
        <span class="mono" aria-label="Quantity ${c.qty}">${c.qty}</span>
        <button type="button" onclick="changeQty('${esc(c.id)}',1)" aria-label="Increase quantity of ${esc(p.name)}">+</button>
      </div>
      <div class="cart-row-price mono">${formatINR(p.price * c.qty)}</div>
      <button class="icon-btn" type="button" onclick="removeFromCart('${esc(c.id)}')" aria-label="Remove ${esc(p.name)}">${ICONS.trash}</button>
    </div>`;
  }).join('');
  const subtotal = lines.reduce((s, { c, p }) => s + p.price * c.qty, 0);
  document.getElementById('cart-subtotal').textContent = formatINR(subtotal);
  document.getElementById('cart-total').textContent = formatINR(subtotal);
}
function changeQty(id, delta) {
  const line = cart.find(c => c.id === id);
  if (!line) return;
  line.qty += delta;
  if (line.qty <= 0) cart = cart.filter(c => c.id !== id);
  saveJSON(STORE.cart, cart);
  renderCart();
  updateCartBadge();
}
function removeFromCart(id) {
  cart = cart.filter(c => c.id !== id);
  saveJSON(STORE.cart, cart);
  renderCart();
  updateCartBadge();
}
let lastOrder = loadJSON(STORE.lastOrder, null);

function triggerDownload(url, fileName) {
  if (!url) return;
  try {
    const a = document.createElement('a');
    a.href = url;
    if (fileName) a.download = fileName;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch (err) {
    toast('Could not start the download — use the Download buttons below');
  }
}

function renderDownloadModal(order) {
  const list = document.getElementById('download-modal-list');
  const sub = document.getElementById('download-modal-sub');
  const allBtn = document.getElementById('download-all-btn');
  if (!list) return;
  const downloads = (order && order.downloads) || [];
  const missing = (order && order.missing) || [];
  const shortId = order && order.id ? order.id.slice(0, 8) + '…' : '';
  if (sub) {
    sub.textContent = downloads.length
      ? `Order ${shortId} · ${formatINR(order.total)}. Click Download to save your installer file${downloads.length > 1 ? 's' : ''}.`
      : `Order ${shortId} · ${formatINR(order ? order.total : 0)}.`;
  }
  if (allBtn) allBtn.hidden = downloads.length < 2;
  if (!downloads.length && !missing.length) {
    list.innerHTML = '<p class="muted">This order has no installer file attached yet — please contact the store admin.</p>';
    return;
  }
  list.innerHTML = downloads.map(d => `
    <div class="cart-row download-row">
      <div class="cart-row-info">
        <strong>${esc(d.name || 'Installer')}</strong>
        <span class="muted">${esc(d.fileName || 'installer')} · ${formatBytes(Number(d.fileSize) || 0)}</span>
      </div>
      <button class="btn btn-primary btn-sm" type="button" onclick="downloadOrderFile('${esc(d.softwareId)}')">${ICONS.download} Download</button>
    </div>`).join('') + missing.map(d => `
    <div class="cart-row download-row missing">
      <div class="cart-row-info">
        <strong>${esc(d.name || 'Installer')}</strong>
        <span class="muted">${esc(d.reason || 'Installer file unavailable — ask the admin to re-upload it.')}</span>
      </div>
      <span class="tag">Unavailable</span>
    </div>`).join('');
}

function openDownloadModal(order) {
  renderDownloadModal(order);
  const modal = document.getElementById('download-modal');
  if (!modal) return;
  modal.hidden = false;
  document.body.classList.add('modal-open');
  const first = modal.querySelector('#download-modal-list button') || modal.querySelector('.modal-actions .btn');
  if (first) first.focus();
}

function closeDownloadModal() {
  const modal = document.getElementById('download-modal');
  if (!modal) return;
  modal.hidden = true;
  document.body.classList.remove('modal-open');
}

async function downloadAllOrderFiles() {
  await refreshDownloads();
  const list = (lastOrder && lastOrder.downloads || []).filter(d => d && d.url);
  if (!list.length) { toast('No installer files in this order'); return; }
  list.forEach((d, idx) => setTimeout(() => triggerDownload(d.url, d.fileName), idx * 900));
  toast(list.length > 1 ? 'Starting downloads — allow multiple files if prompted' : 'Download started');
}

async function checkout() {
  if (!cart.length) return;
  const items = cart.map(c => ({ id: c.id, qty: c.qty }));
  const btn = document.getElementById('checkout-btn');
  if (btn) btn.disabled = true;
  try {
    const data = await apiFetch('/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items })
    });
    cart = [];
    saveJSON(STORE.cart, cart);
    updateCartBadge();

    lastOrder = {
      id: data.order.id,
      date: data.order.date,
      total: Number(data.order.total) || 0,
      items: data.order.items || [],
      downloads: data.downloads || [],
      missing: data.missing || []
    };
    saveJSON(STORE.lastOrder, lastOrder);

    toast(`Payment secured — order placed for ${formatINR(lastOrder.total)}`);
    go('home');
    openDownloadModal(lastOrder);
  } catch (err) {
    toast(err.message || 'Checkout failed — please try again');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* =========================================================
   Downloads (after checkout)
   ========================================================= */
function renderDownloads() {
  const wrap = document.getElementById('downloads-list');
  if (!wrap) return;
  const meta = document.getElementById('downloads-meta');
  const note = document.getElementById('downloads-note');
  if (!lastOrder) {
    wrap.innerHTML = emptyState('No recent order yet — your purchased installers will appear here after checkout.', 'home', 'Browse Marketplace');
    if (meta) meta.textContent = 'Your purchased installer files are listed here — click Download.';
    if (note) note.textContent = '';
    return;
  }
  if (meta) {
    const when = lastOrder.date ? new Date(lastOrder.date).toLocaleString('en-IN') : '';
    meta.textContent = `Order ${lastOrder.id} · ${formatINR(lastOrder.total)}${when ? ' · ' + when : ''}`;
  }
  const downloads = lastOrder.downloads || [];
  const missing = lastOrder.missing || [];
  if (!downloads.length && !missing.length) {
    wrap.innerHTML = emptyState('This order has no downloadable installers yet.', 'home', 'Browse Marketplace');
    return;
  }
  wrap.innerHTML = downloads.map(d => `
    <div class="cart-row download-row">
      <div class="cart-row-info">
        <strong>${esc(d.name || 'Installer')}</strong>
        <span class="muted">${esc(d.fileName || 'installer')} · ${formatBytes(Number(d.fileSize) || 0)}</span>
      </div>
      <button class="btn btn-primary btn-sm" type="button" onclick="downloadOrderFile('${esc(d.softwareId)}')">${ICONS.download} Download</button>
    </div>`).join('') + missing.map(d => `
    <div class="cart-row download-row missing">
      <div class="cart-row-info">
        <strong>${esc(d.name || 'Installer')}</strong>
        <span class="muted">${esc(d.reason || 'Installer file unavailable — ask the admin to re-upload it.')}</span>
      </div>
      <span class="tag">Unavailable</span>
    </div>`).join('');
}

async function refreshDownloads() {
  if (!lastOrder || !lastOrder.id) return false;
  try {
    const data = await apiFetch(`/orders/${lastOrder.id}/downloads`);
    if (data && data.downloads) {
      lastOrder.downloads = data.downloads;
      lastOrder.missing = data.missing || [];
      if (data.order && data.order.items) lastOrder.items = data.order.items;
      saveJSON(STORE.lastOrder, lastOrder);
      return true;
    }
  } catch (err) { /* keep the links we already have */ }
  return false;
}

async function downloadOrderFile(softwareId) {
  // Refresh first: signed links expire after a few minutes.
  await refreshDownloads();
  const d = (lastOrder && lastOrder.downloads || []).find(x => String(x.softwareId) === String(softwareId));
  if (!d || !d.url) {
    toast('This download link expired — place a new order or ask the store admin');
    return;
  }
  triggerDownload(d.url, d.fileName);
}

/* =========================================================
   Admin auth (real: POST /api/auth/login → JWT)
   ========================================================= */
function isAdminLoggedIn() {
  const s = loadJSON(STORE.session, null);
  return !!(s && s.token && (Date.now() - s.ts < SESSION_MS));
}
async function adminLogin(e) {
  e.preventDefault();
  const u = document.getElementById('login-user').value.trim();
  const p = document.getElementById('login-pass').value;
  const btn = e.target.querySelector('button[type="submit"]');
  if (btn) btn.disabled = true;
  try {
    const data = await apiFetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: u, password: p })
    });
    if (!data || !data.user || data.user.role !== 'admin') {
      throw new Error('This account does not have admin access');
    }
    saveJSON(STORE.session, { token: data.token, user: data.user, ts: Date.now() });
    document.getElementById('login-pass').value = '';
    toast(`Welcome back, ${data.user.username || data.user.email}`);
    go('admin');
  } catch (err) {
    toast(err.message || 'Invalid email/username or password');
  } finally {
    if (btn) btn.disabled = false;
  }
}
function adminLogout() {
  localStorage.removeItem(STORE.session);
  toast('Logged out');
  go('admin-login');
}
async function verifyAdminSession() {
  if (!isAdminLoggedIn()) {
    localStorage.removeItem(STORE.session);
    return false;
  }
  try {
    const user = await apiFetch('/auth/me');
    if (user.role !== 'admin') throw new Error('not admin');
    return true;
  } catch (err) {
    localStorage.removeItem(STORE.session);
    return false;
  }
}

/* =========================================================
   Admin: catalog
   ========================================================= */
function renderAdmin() { renderAdminCatalog(); }

function renderAdminCatalog() {
  document.getElementById('admin-catalog-body').innerHTML = catalog.map(i => `
    <tr><td>${esc(i.name)}</td><td>${esc(i.category)}</td><td class="mono">${formatINR(i.price)}</td>
    <td>${i.file ? esc(i.file.name) : '<span class="muted">—</span>'}</td>
    <td class="row-actions">
      ${i.file ? `<button class="icon-btn" type="button" onclick="downloadItem('${esc(i.id)}')" aria-label="Download installer for ${esc(i.name)}">${ICONS.download}</button>` : ''}
      <button class="icon-btn" type="button" onclick="editItem('${esc(i.id)}')" aria-label="Edit ${esc(i.name)}">${ICONS.edit}</button>
      <button class="icon-btn danger" type="button" onclick="deleteItem('${esc(i.id)}')" aria-label="Delete ${esc(i.name)}">${ICONS.trash}</button>
    </td></tr>`).join('') || '<tr><td colspan="5" class="muted">No software yet — add the first title.</td></tr>';
}
function onImageChange(e) {
  const f = e.target.files[0];
  if (!f) return;
  pendingImageFile = f;
  const reader = new FileReader();
  reader.onload = () => {
    pendingImage = reader.result;
    const img = document.getElementById('image-preview');
    img.src = reader.result;
    img.hidden = false;
  };
  reader.readAsDataURL(f);
}
function onPackageChange(e) {
  const f = e.target.files[0];
  if (!f) return;
  pendingFile = f;
  document.getElementById('package-name').textContent = `${f.name} (${formatBytes(f.size)})`;
}
function openAddForm() {
  editingId = null; pendingImage = null; pendingImageFile = null; pendingFile = null;
  document.getElementById('admin-form-title').textContent = 'Add Software';
  ['f-name', 'f-category', 'f-desc'].forEach(id => document.getElementById(id).value = '');
  document.getElementById('f-price').value = '';
  document.getElementById('f-image').value = '';
  document.getElementById('f-package').value = '';
  document.getElementById('image-preview').hidden = true;
  document.getElementById('package-name').textContent = '';
  document.getElementById('admin-form').classList.remove('hidden');
  document.getElementById('f-name').focus();
}
function editItem(id) {
  const i = catalog.find(x => x.id === id);
  if (!i) return;
  editingId = id; pendingImage = null; pendingImageFile = null; pendingFile = null;
  document.getElementById('admin-form-title').textContent = 'Edit Software';
  document.getElementById('f-name').value = i.name;
  document.getElementById('f-category').value = i.category;
  document.getElementById('f-price').value = i.price;
  document.getElementById('f-desc').value = i.desc;
  document.getElementById('f-image').value = '';
  document.getElementById('f-package').value = '';
  const img = document.getElementById('image-preview');
  if (i.image) { img.src = i.image; img.hidden = false; } else { img.hidden = true; }
  document.getElementById('package-name').textContent = i.file ? `${i.file.name} (${formatBytes(i.file.size)})` : '';
  document.getElementById('admin-form').classList.remove('hidden');
  document.getElementById('f-name').focus();
}
function closeForm() { document.getElementById('admin-form').classList.add('hidden'); }

function refreshCatalogViews() {
  saveJSON(STORE.catalog, catalog);
  renderAdminCatalog();
  renderFilters();
  renderShowcase();
  renderMarket(document.getElementById('search-input').value);
}

async function saveItem(e) {
  e.preventDefault();
  const name = document.getElementById('f-name').value.trim();
  const category = document.getElementById('f-category').value.trim();
  const price = Math.max(0, parseFloat(document.getElementById('f-price').value) || 0);
  const desc = document.getElementById('f-desc').value.trim();
  if (!name || !category) return;

  const existing = editingId ? catalog.find(x => x.id === editingId) : null;
  const form = new FormData();
  form.append('name', name);
  form.append('category', category);
  form.append('price', String(price));
  form.append('description', desc);
  if (pendingImageFile) form.append('image', pendingImageFile);
  if (pendingFile) form.append('installer', pendingFile);

  const submit = e.target.querySelector('button[type="submit"]');
  if (submit) submit.disabled = true;
  try {
    const row = await apiFetch(existing ? `/software/${existing.id}` : '/software', {
      method: existing ? 'PUT' : 'POST',
      body: form
    });
    const mapped = mapSoftware(row);
    if (existing) {
      const idx = catalog.findIndex(x => x.id === existing.id);
      if (idx >= 0) catalog[idx] = mapped; else catalog.unshift(mapped);
    } else {
      catalog.unshift(mapped);
    }
    closeForm();
    refreshCatalogViews();
    toast(existing ? 'Software updated' : 'Software added to the catalog');
  } catch (err) {
    if (err.status === 401 || err.status === 403) handleAuthFailure(err.message);
    else toast(err.message || 'Could not save this software');
  } finally {
    if (submit) submit.disabled = false;
  }
}
async function deleteItem(id) {
  if (pendingDeleteId !== id) {
    pendingDeleteId = id;
    toast('Tap delete again to confirm removal');
    clearTimeout(pendingDeleteTimer);
    pendingDeleteTimer = setTimeout(() => { pendingDeleteId = null; }, 3000);
    return;
  }
  clearTimeout(pendingDeleteTimer);
  pendingDeleteId = null;
  try {
    await apiFetch(`/software/${id}`, { method: 'DELETE' });
    catalog = catalog.filter(x => x.id !== id);
    refreshCatalogViews();
    toast('Software removed');
  } catch (err) {
    if (err.status === 401 || err.status === 403) handleAuthFailure(err.message);
    else toast(err.message || 'Could not delete this software');
  }
}
async function downloadItem(id) {
  try {
    const data = await apiFetch(`/software/${id}/download-url`);
    window.location.href = data.url;
  } catch (err) {
    if (err.status === 401 || err.status === 403) handleAuthFailure(err.message);
    else toast(err.message || 'No installer available');
  }
}

/* =========================================================
   3D showroom carousel
   ========================================================= */
let showcaseRot = 0, showcaseStep = 60, showcaseRadius = 240, showcaseCount = 0;
let carouselPaused = false, carouselHover = false, carouselDrag = null, suppressCarouselClick = false;

function renderShowcase() {
  const stage = document.getElementById('showcase-stage');
  if (!stage) return;
  const items = catalog.slice(0, 6);
  showcaseCount = items.length;
  showcaseStep = showcaseCount ? 360 / showcaseCount : 60;
  showcaseRot = 0;
  stage.innerHTML = items.map((i, idx) => `
    <article class="showcase-card" data-idx="${idx}" aria-label="${esc(i.name)} — ${formatINR(i.price)}">
      <div class="showcase-face">
        <div class="showcase-top"><span class="tag">${esc(i.category)}</span><span class="mono showcase-num">${String(idx + 1).padStart(2, '0')}</span></div>
        <div class="showcase-icon">${ICONS.store}</div>
        <h3>${esc(i.name)}</h3>
        <p>${esc(i.desc)}</p>
        <div class="showcase-foot">
          <span class="price mono">${formatINR(i.price)}</span>
          <button class="btn btn-primary btn-sm" type="button" onclick="addToCart('${esc(i.id)}')">${ICONS.cart} Add</button>
        </div>
      </div>
    </article>`).join('');
  layoutShowcase();
}
function layoutShowcase() {
  const carousel = document.getElementById('carousel');
  const stage = document.getElementById('showcase-stage');
  if (!carousel || !stage || !stage.children.length) return;
  const width = carousel.clientWidth || 360;
  showcaseRadius = Math.max(190, Math.min(330, Math.round(width * 0.42)));
  [...stage.children].forEach((el, idx) => {
    el.style.transform = `rotateY(${(idx * showcaseStep).toFixed(2)}deg) translateZ(${showcaseRadius}px)`;
  });
  applyShowcaseRotation();
}
function applyShowcaseRotation() {
  const stage = document.getElementById('showcase-stage');
  if (!stage) return;
  stage.style.transform = `translateZ(${-showcaseRadius}px) rotateY(${showcaseRot.toFixed(2)}deg)`;
  if (!showcaseCount) return;
  const raw = Math.round(-showcaseRot / showcaseStep);
  const active = ((raw % showcaseCount) + showcaseCount) % showcaseCount;
  [...stage.children].forEach((el, idx) => {
    const isActive = idx === active;
    el.classList.toggle('is-active', isActive);
    el.setAttribute('aria-hidden', String(!isActive));
    el.querySelectorAll('button').forEach(b => { b.tabIndex = isActive ? 0 : -1; });
  });
}
function rotateShowcase(dir) {
  if (!showcaseCount) return;
  showcaseRot -= dir * showcaseStep;
  applyShowcaseRotation();
}
function toggleCarousel() {
  carouselPaused = !carouselPaused;
  const btn = document.getElementById('carousel-pause');
  if (btn) {
    btn.setAttribute('aria-pressed', String(carouselPaused));
    btn.setAttribute('aria-label', carouselPaused ? 'Resume carousel auto-rotation' : 'Pause carousel auto-rotation');
  }
  toast(carouselPaused ? 'Carousel paused' : 'Carousel orbiting');
}
function initShowcase() {
  const carousel = document.getElementById('carousel');
  if (!carousel) return;

  carousel.addEventListener('pointerenter', () => { carouselHover = true; });
  carousel.addEventListener('pointerleave', () => { carouselHover = false; });
  carousel.addEventListener('focusin', () => { carouselHover = true; });
  carousel.addEventListener('focusout', () => { carouselHover = false; });

  carousel.addEventListener('keydown', e => {
    if (e.key === 'ArrowRight') { e.preventDefault(); rotateShowcase(1); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); rotateShowcase(-1); }
    if (e.key === ' ' && e.target === carousel) { e.preventDefault(); toggleCarousel(); }
  });

  carousel.addEventListener('pointerdown', e => {
    if (e.target.closest('button')) return;
    carouselDrag = { x: e.clientX, rot: showcaseRot, moved: 0 };
    carousel.classList.add('dragging');
    try { carousel.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  });
  carousel.addEventListener('pointermove', e => {
    if (!carouselDrag) return;
    const dx = e.clientX - carouselDrag.x;
    carouselDrag.moved = Math.max(carouselDrag.moved, Math.abs(dx));
    showcaseRot = carouselDrag.rot + dx * 0.32;
    applyShowcaseRotation();
  });
  const endDrag = e => {
    if (!carouselDrag) return;
    const moved = carouselDrag.moved;
    carouselDrag = null;
    carousel.classList.remove('dragging');
    try { carousel.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    showcaseRot = Math.round(showcaseRot / showcaseStep) * showcaseStep;
    applyShowcaseRotation();
    if (moved > 6) {
      suppressCarouselClick = true;
      setTimeout(() => { suppressCarouselClick = false; }, 0);
    }
  };
  carousel.addEventListener('pointerup', endDrag);
  carousel.addEventListener('pointercancel', endDrag);
  carousel.addEventListener('click', e => {
    if (suppressCarouselClick) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  window.addEventListener('resize', () => { clearTimeout(initShowcase._t); initShowcase._t = setTimeout(layoutShowcase, 150); });

  setInterval(() => {
    const home = document.getElementById('view-home');
    if (prefersReduced || carouselPaused || carouselHover || document.hidden) return;
    if (!home || !home.classList.contains('active')) return;
    if (showcaseCount < 2) return;
    showcaseRot -= showcaseStep;
    applyShowcaseRotation();
  }, 4200);
}

/* =========================================================
   3D hero cube (drag to rotate, auto-orbit)
   ========================================================= */
function initCube() {
  const scene = document.getElementById('hero-scene');
  const wrap = document.getElementById('hero-cube');
  if (!scene || !wrap) return;

  let rx = -16, ry = 24, vx = 0.11, vy = 0.26;
  let dragging = false, last = null;

  const apply = () => {
    wrap.style.transform = `rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg)`;
  };
  apply();

  const loop = () => {
    if (!dragging) {
      ry += vy;
      rx += vx;
      if (rx < -28) vx = Math.abs(vx);
      if (rx > -6) vx = -Math.abs(vx);
      apply();
    }
    if (!prefersReduced) requestAnimationFrame(loop);
  };
  if (!prefersReduced) requestAnimationFrame(loop);

  scene.addEventListener('pointerdown', e => {
    dragging = true;
    last = { x: e.clientX, y: e.clientY };
    try { scene.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  });
  scene.addEventListener('pointermove', e => {
    if (!dragging || !last) return;
    const dx = e.clientX - last.x;
    const dy = e.clientY - last.y;
    last = { x: e.clientX, y: e.clientY };
    ry += dx * 0.5;
    rx = Math.max(-70, Math.min(40, rx - dy * 0.4));
    apply();
  });
  const end = () => { dragging = false; last = null; };
  scene.addEventListener('pointerup', end);
  scene.addEventListener('pointercancel', end);
  scene.addEventListener('pointerleave', end);
}

/* =========================================================
   Tilt, reveal, magnetic, ripples
   ========================================================= */
function bindTilt(el) {
  if (prefersReduced || !FINE.matches) return;
  el.addEventListener('pointermove', e => {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const px = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const py = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    const rx = (0.5 - py) * 10;
    const ry = (px - 0.5) * 12;
    el.style.transform = `perspective(900px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg) translateY(-4px)`;
    el.style.setProperty('--mx', (px * 100).toFixed(1) + '%');
    el.style.setProperty('--my', (py * 100).toFixed(1) + '%');
  });
  el.addEventListener('pointerleave', () => {
    el.style.transform = '';
    el.style.removeProperty('--mx');
    el.style.removeProperty('--my');
  });
}

let revealObserver = null;
function initReveal() {
  if (!('IntersectionObserver' in window)) {
    document.querySelectorAll('.reveal').forEach(el => el.classList.add('in'));
    return;
  }
  if (!revealObserver) {
    revealObserver = new IntersectionObserver(entries => {
      entries.forEach(en => {
        if (en.isIntersecting) { en.target.classList.add('in'); revealObserver.unobserve(en.target); }
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });
  }
  const nodes = document.querySelectorAll('.reveal:not(.in)');
  nodes.forEach((el, idx) => {
    el.style.setProperty('--reveal-delay', (idx % 8) * 45 + 'ms');
    if (prefersReduced) el.classList.add('in');
    else revealObserver.observe(el);
  });
}

function initMagnetic() {
  if (prefersReduced || !FINE.matches) return;
  document.querySelectorAll('.magnetic').forEach(el => {
    el.addEventListener('pointermove', e => {
      const r = el.getBoundingClientRect();
      const dx = (e.clientX - (r.left + r.width / 2)) * 0.14;
      const dy = (e.clientY - (r.top + r.height / 2)) * 0.2;
      el.style.transform = `translate3d(${Math.max(-8, Math.min(8, dx)).toFixed(1)}px,${Math.max(-6, Math.min(6, dy)).toFixed(1)}px,0)`;
    });
    el.addEventListener('pointerleave', () => { el.style.transform = ''; });
  });
}

function initRipples() {
  document.addEventListener('pointerdown', e => {
    const target = e.target.closest('.btn, .icon-btn, .nav-btn, .chip-btn');
    if (!target || prefersReduced) return;
    const r = target.getBoundingClientRect();
    const size = Math.max(r.width, r.height);
    const span = document.createElement('span');
    span.className = 'ripple';
    span.style.width = span.style.height = size + 'px';
    span.style.left = (e.clientX - r.left - size / 2) + 'px';
    span.style.top = (e.clientY - r.top - size / 2) + 'px';
    target.appendChild(span);
    setTimeout(() => span.remove(), 650);
  });
}

/* =========================================================
   Background: 3D starfield with scroll-driven time (4D)
   ========================================================= */
function initBackground() {
  const canvas = document.getElementById('fx-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const COLORS = ['124,92,255', '34,211,238', '34,197,94'];
  let w = 0, h = 0, dpr = 1, stars = [], raf = null, last = 0, speed = 0.7;

  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    build();
    if (prefersReduced) render(0);
  }
  function build() {
    const count = Math.round(Math.min(150, Math.max(48, (w * h) / 13000)));
    stars = Array.from({ length: count }, () => ({
      x: (Math.random() - 0.5) * w * 1.7,
      y: (Math.random() - 0.5) * h * 1.7,
      z: 120 + Math.random() * 980,
      c: COLORS[Math.random() * COLORS.length | 0]
    }));
  }
  function render(dt) {
    ctx.clearRect(0, 0, w, h);
    for (const s of stars) {
      if (dt) {
        s.z -= speed * dt * 0.055;
        if (s.z < 40) {
          s.z = 1000 + Math.random() * 220;
          s.x = (Math.random() - 0.5) * w * 1.7;
          s.y = (Math.random() - 0.5) * h * 1.7;
        }
      }
      const k = 380 / s.z;
      const x = w / 2 + s.x * k;
      const y = h / 2 + s.y * k;
      if (x < -24 || x > w + 24 || y < -24 || y > h + 24) continue;
      const size = Math.max(0.4, 1.9 * (1 - s.z / 1200));
      const alpha = Math.max(0.05, Math.min(0.85, 1 - s.z / 1150));
      ctx.fillStyle = `rgba(${s.c},${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(x, y, size, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  function loop(t) {
    if (prefersReduced) { raf = null; return; }
    const dt = Math.min(48, t - last) || 16;
    last = t;
    const target = window.scrollY * 0.02 + 0.7;
    speed += (target - speed) * 0.05;
    render(dt);
    raf = requestAnimationFrame(loop);
  }
  function start() {
    if (raf || prefersReduced) return;
    last = 0;
    raf = requestAnimationFrame(loop);
  }
  function stop() {
    if (raf) cancelAnimationFrame(raf);
    raf = null;
  }

  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', () => { document.hidden ? stop() : start(); });

  fx = { start, stop };
  resize();
  if (!prefersReduced) start();
}

/* =========================================================
   Cursor spotlight + scroll UI
   ========================================================= */
function initCursor() {
  const glow = document.getElementById('cursor-glow');
  if (!glow || !FINE.matches || prefersReduced) return;
  document.body.classList.add('has-pointer');
  let tx = window.innerWidth / 2, ty = window.innerHeight / 2;
  let cx = tx, cy = ty;
  window.addEventListener('pointermove', e => { tx = e.clientX; ty = e.clientY; }, { passive: true });
  (function run() {
    cx += (tx - cx) * 0.12;
    cy += (ty - cy) * 0.12;
    glow.style.transform = `translate3d(${cx.toFixed(1)}px,${cy.toFixed(1)}px,0)`;
    requestAnimationFrame(run);
  })();
}

function initScrollUI() {
  const bar = document.getElementById('scroll-bar');
  const top = document.getElementById('topbar');
  const onScroll = () => {
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const p = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
    if (bar) bar.style.transform = `scaleX(${p.toFixed(4)})`;
    if (top) top.classList.toggle('scrolled', window.scrollY > 8);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
}

/* =========================================================
   Keyboard shortcuts
   ========================================================= */
function initKeys() {
  document.addEventListener('keydown', e => {
    const tag = (e.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;

    if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (location.hash.slice(1) !== 'home') go('home');
      setTimeout(() => {
        const s = document.getElementById('search-input');
        if (s) { s.focus(); s.select && s.select(); }
      }, 80);
    }
    if (e.key === 'Escape') {
      const modal = document.getElementById('download-modal');
      if (modal && !modal.hidden) {
        e.preventDefault();
        closeDownloadModal();
        return;
      }
      if (typing) e.target.blur();
    }
  });
}

/* =========================================================
   Toast
   ========================================================= */
let toastTimer = null;
function toast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

/* =========================================================
   Init
   ========================================================= */
document.addEventListener('DOMContentLoaded', async () => {
  initTheme();
  initApiLinks();
  initBackground();
  initCube();
  initCursor();
  initScrollUI();
  initRipples();
  initMagnetic();
  initShowcase();
  initKeys();

  await verifyAdminSession();
  try {
    await loadCatalogFromApi();
  } catch (err) {
    // Backend unreachable: keep the cached catalog so the UI still renders.
    console.warn('Catalog API unavailable — using cached data.', err.message);
  }

  renderFilters();
  renderShowcase();
  showView(location.hash.slice(1) || 'home');
  initReveal();

  MOTION.addEventListener('change', e => {
    prefersReduced = e.matches;
    if (fx) prefersReduced ? fx.stop() : fx.start();
    if (prefersReduced) {
      document.querySelectorAll('.reveal').forEach(el => el.classList.add('in'));
    }
  });
});