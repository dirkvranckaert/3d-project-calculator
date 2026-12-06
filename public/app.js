'use strict';

/* ================================================================== */
/*  State                                                              */
/* ================================================================== */
let projects = [];
let projectCategories = [];
let printers = [];
let materials = [];
let extraCostItems = [];
let settings = {};
let editingProjectId = null;
let editingPlateId = null;
let editingPlateProjectId = null;
let searchQuery = '';
let projectCategoryFilter = 0; // 0 is All, a grid filter.
let currentView = 'list'; // 'list' or 'detail'
let currentProjectId = null;
// Project whose "How these numbers are built" block the user expanded; the block is
// collapsed by default and re-renders rebuild the DOM, so this keeps it open meanwhile.
let calcExplainOpenId = null;
let currentDetailTab = 'print'; // 'print' | 'design'
// Project fetched by id but absent from the last list response.
let detachedProject = null;

// Verify Batch modal state
let verifyProjectId = null;
let verifyProjectRef = null; // { itemsPerSet, productionCost, sellingPrice, sellingPriceLabel, hourlyRate }
let verifyPlates = [];       // [{ filename, parsedResult, printerId, materialId, plateItems: number[] }]
let verifySupplies = [];     // [{ description, price_excl_vat, quantity }]
let verifyPreMinutes = 0;
let verifyPostMinutes = 0;
let verifyHourlyRate = 40;
let verifyActualSelling = 0; // actual selling price incl. VAT for the whole batch
let _verifyRecomputeTimer = null;

/* ================================================================== */
/*  API helpers                                                        */
/* ================================================================== */
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...opts.headers },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) { window.location.replace('/login'); return null; }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    const err = new Error(e.error || res.statusText);
    err.status = res.status;
    throw err;
  }
  return res.json();
}
const GET = (p) => api(p);
const POST = (p, body) => api(p, { method: 'POST', body });
const PUT = (p, body) => api(p, { method: 'PUT', body });
const DEL = (p) => api(p, { method: 'DELETE' });
const PATCH = (p, body) => api(p, { method: 'PATCH', body });

/* ================================================================== */
/*  Formatting helpers                                                 */
/* ================================================================== */
function fmt(n, decimals = 2) {
  const sym = settings.currency_symbol || '\u20ac';
  return `${sym}${Number(n || 0).toFixed(decimals)}`;
}
/** Money shown on screen: whole cents, half up (PlateModeText.cents), never toFixed on a raw float. */
function fmtCents(n) { return fmt(PlateModeText.cents(n)); }
function fmtPct(n) { return `${Number(n || 0).toFixed(2)}%`; }
function fmtTime(minutes) {
  const total = Math.round(minutes || 0);   // whole minutes
  const m = total % 60;
  const totalHours = Math.floor(total / 60);
  // 24h+ → days + hours + minutes, zero components omitted (2d 0h 5m → "2d 5m",
  // 48h → "2d"). Below 24h keeps the original "Hh Mm" / "Mm" output unchanged.
  if (totalHours >= 24) {
    const d = Math.floor(totalHours / 24);
    const h = totalHours % 24;
    const parts = [`${d}d`];
    if (h > 0) parts.push(`${h}h`);
    if (m > 0) parts.push(`${m}m`);
    return parts.join(' ');
  }
  return totalHours > 0 ? `${totalHours}h ${m}m` : `${m}m`;
}

/**
 * Parse an "H:MM" / decimal / bare-integer hours string into decimal hours.
 *
 * Accepts:
 *   - "0:45"  -> 0.75       (H:MM canonical form)
 *   - "1:30"  -> 1.5
 *   - "2"     -> 2          (bare integer hours)
 *   - "0.5"   -> 0.5        (decimal — power-user fallback)
 *   - ""      -> 0          (empty -> zero, mirrors current "drop empty desc" semantics)
 *   - 0.75    -> 0.75       (numeric pass-through, used when re-formatting from DB)
 *
 * Rejects (returns NaN — caller clamps to 0):
 *   - "1:60"   minutes >= 60 -> NaN  (we don't auto-roll: surfaces typos to the user)
 *   - "-1:30"  negative      -> NaN  (caller clamps)
 *   - "abc"    garbage       -> NaN
 *
 * Negative auto-clamp + minutes>=60 reject is intentional: users want typos
 * visible, not silently rolled over (simpler than auto-roll, easier to debug).
 *
 * @param {string|number} value
 * @returns {number} decimal hours, or NaN on garbage input
 */
function parseHoursMinutes(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : NaN;
  const s = String(value).trim();
  if (s === '') return 0;
  if (s.includes(':')) {
    const parts = s.split(':');
    if (parts.length !== 2) return NaN;
    const h = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return NaN;
    if (h < 0 || m < 0) return NaN;
    if (m >= 60) return NaN;          // reject, don't auto-roll
    return h + m / 60;
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return NaN;
  if (n < 0) return NaN;
  return n;
}

/**
 * Format decimal hours as "H:MM" for display.
 *   formatHoursMinutes(0.75) -> "0:45"
 *   formatHoursMinutes(1)    -> "1:00"
 *   formatHoursMinutes(2.5)  -> "2:30"
 *   formatHoursMinutes(NaN)  -> "0:00"
 *   formatHoursMinutes(-1)   -> "0:00"  (clamped)
 *
 * @param {number} hours decimal hours
 * @returns {string} "H:MM"
 */
function formatHoursMinutes(hours) {
  const n = Number(hours);
  if (!Number.isFinite(n) || n < 0) return '0:00';
  const totalMinutes = Math.round(n * 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${h}:${String(m).padStart(2, '0')}`;
}

/**
 * Parse a "time per unit" number typed by a human: decimal point OR comma
 * ("0,75" -> 0.75). Empty -> 0; garbage / negative -> NaN (caller clamps).
 *
 * @param {string|number} value
 * @returns {number}
 */
function parsePerUnitInput(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : NaN;
  const s = String(value).trim().replace(',', '.');
  if (s === '') return 0;
  if (!/^\d*\.?\d+$|^\d+\.$/.test(s)) return NaN;
  return Number(s);
}
/**
 * Format a plastic weight for display.
 * Below 1000 g -> grams with 2 decimals ("845.30g").
 * From 1000 g up -> kilograms with 2 decimals ("13.81kg").
 *
 * @param {number} g weight in grams
 * @returns {string}
 */
function fmtGrams(g) {
  const n = Number(g || 0);
  if (Math.abs(n) >= 1000) return `${(n / 1000).toFixed(2)}kg`;
  return `${n.toFixed(2)}g`;
}
function fmtWeight(g) {
  if (g >= 1000) return `${(g / 1000).toFixed(g % 1000 === 0 ? 0 : 1)}kg`;
  return `${g}g`;
}
function fmtFileSize(bytes) {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

/* ================================================================== */
/*  Theme                                                              */
/* ================================================================== */
function applyTheme(mode) {
  if (mode === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  else if (mode === 'light') document.documentElement.setAttribute('data-theme', 'light');
  else document.documentElement.removeAttribute('data-theme');
}

/* ================================================================== */
/*  Modal helpers                                                      */
/* ================================================================== */
function openModal(id, returnFocusId) {
  const modal = document.getElementById(id);
  if (returnFocusId) modal.dataset.returnFocusId = returnFocusId;
  modal.classList.add('open');
}
function closeModal(id) {
  const modal = document.getElementById(id);
  modal.classList.remove('open');
  const { returnFocusId } = modal.dataset;
  delete modal.dataset.returnFocusId;
  if (returnFocusId) document.getElementById(returnFocusId)?.focus({ preventScroll: true });
  // Abort any in-flight map/parse requests when edit-dialog is closed
  if (id === 'edit-dialog' && mapAbortController) { mapAbortController.abort(); mapAbortController = null; }
}
document.addEventListener('click', e => {
  const closeBtn = e.target.closest('[data-close]');
  if (closeBtn) closeModal(closeBtn.dataset.close);
  const overlay = e.target.closest('.modal-overlay');
  if (overlay && e.target === overlay) closeModal(overlay.id);
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') document.querySelectorAll('.modal-overlay.open:not(#dialog-modal)').forEach(m => closeModal(m.id));
});

/* ================================================================== */
/*  Centered dialogs — showAlert / showConfirm / showPrompt            */
/* ================================================================== */
//
// Reuse the single #dialog-modal shell in index.html. The three helpers
// inject title/message/buttons/input and resolve on OK / Cancel / Esc /
// overlay-click. Replaces native alert() / confirm() /
// prompt() so the page doesn't break PWA/mobile flows.

function _dialogEls() {
  return {
    overlay: document.getElementById('dialog-modal'),
    title:   document.getElementById('dialog-modal-title'),
    msg:     document.getElementById('dialog-modal-message'),
    wrap:    document.getElementById('dialog-modal-input-wrap'),
    input:   document.getElementById('dialog-modal-input'),
    err:     document.getElementById('dialog-modal-input-error'),
    cancel:  document.getElementById('dialog-modal-cancel'),
    ok:      document.getElementById('dialog-modal-ok'),
  };
}

// Shared runner — variant is one of 'alert' | 'confirm' | 'prompt'.
function _runDialog({ variant, title, message, okText, cancelText, label, placeholder, initialValue, validate }) {
  return new Promise(resolve => {
    const e = _dialogEls();
    e.title.textContent   = title   || (variant === 'alert' ? 'Notice' : variant === 'confirm' ? 'Confirm' : 'Enter value');
    e.msg.textContent     = message || '';
    e.ok.textContent      = okText  || 'OK';
    e.cancel.textContent  = cancelText || 'Cancel';
    e.cancel.style.display = variant === 'alert' ? 'none' : '';
    if (variant === 'prompt') {
      e.wrap.hidden = false;
      e.err.hidden = true;
      e.err.textContent = '';
      if (label) {
        document.getElementById('dialog-modal-input-label').textContent = label;
        document.getElementById('dialog-modal-input-label').style.display = '';
      } else {
        document.getElementById('dialog-modal-input-label').style.display = 'none';
      }
      e.input.value = initialValue != null ? String(initialValue) : '';
      e.input.placeholder = placeholder || '';
      setTimeout(() => { e.input.focus(); e.input.select(); }, 0);
    } else {
      e.wrap.hidden = true;
    }

    function cleanup() {
      e.ok.removeEventListener('click', onOk);
      e.cancel.removeEventListener('click', onCancel);
      e.overlay.removeEventListener('click', onOverlay);
      document.removeEventListener('keydown', onKey);
      e.input.removeEventListener('keydown', onInputKey);
      closeModal('dialog-modal');
    }
    function resolveWith(v) { cleanup(); resolve(v); }

    function onOk() {
      if (variant === 'prompt') {
        const v = e.input.value;
        if (validate) {
          const err = validate(v);
          if (err) { e.err.hidden = false; e.err.textContent = err; return; }
        }
        resolveWith(v);
      } else if (variant === 'confirm') {
        resolveWith(true);
      } else {
        resolveWith();
      }
    }
    function onCancel() {
      if (variant === 'confirm') resolveWith(false);
      else if (variant === 'prompt') resolveWith(null);
      else resolveWith();
    }
    function onOverlay(ev) {
      if (ev.target !== e.overlay) return;
      ev.stopPropagation();
      onCancel();
    }
    function onKey(ev) {
      if (ev.key === 'Escape') { ev.stopPropagation(); onCancel(); }
    }
    function onInputKey(ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); onOk(); }
    }

    e.ok.addEventListener('click', onOk);
    e.cancel.addEventListener('click', onCancel);
    e.overlay.addEventListener('click', onOverlay);
    document.addEventListener('keydown', onKey);
    if (variant === 'prompt') e.input.addEventListener('keydown', onInputKey);
    openModal('dialog-modal');
    if (variant !== 'prompt') setTimeout(() => e.ok.focus(), 0);
  });
}

async function showAlert({ title, message }) {
  return _runDialog({ variant: 'alert', title, message });
}
async function showConfirm({ title, message, okText, cancelText }) {
  return _runDialog({ variant: 'confirm', title, message, okText, cancelText });
}
async function showPrompt({ title, message, label, initialValue, placeholder, okText, cancelText, validate }) {
  return _runDialog({ variant: 'prompt', title, message, label, initialValue, placeholder, okText, cancelText, validate });
}



/* ================================================================== */
/*  Routing (hash-based)                                               */
/* ================================================================== */
function navigate(hash) {
  window.location.hash = hash;
}

function parseRoute() {
  const hash = window.location.hash || '#/';
  const match = hash.match(/^#\/project\/(\d+)$/);
  if (match) return { view: 'detail', projectId: parseInt(match[1]) };
  return { view: 'list' };
}

window.addEventListener('hashchange', () => render());

/* ================================================================== */
/*  Data loading                                                       */
/* ================================================================== */
let plannerAvailable = false;
let plannerUrl = '';
let plannerPublicUrl = '';
let filamentAvailable = false;
let filamentPublicUrl = '';

async function loadAll() {
  [projects, printers, materials, extraCostItems, settings, projectCategories] = await Promise.all([
    GET('/api/projects?lite=1&archived=1'), GET('/api/printers'), GET('/api/materials'),
    GET('/api/extra-costs'), GET('/api/settings'), GET('/api/project-categories'),
  ]);
  // Discover sibling apps
  GET('/api/discover').then(d => {
    if (d?.apps?.planner?.available) {
      plannerAvailable = true; plannerUrl = d.apps.planner.url; plannerPublicUrl = d.apps.planner.publicUrl || plannerUrl;
      render(); // re-render to show Schedule Print buttons
    }
    if (d?.apps?.filament?.available) {
      filamentAvailable = true;
      filamentPublicUrl = d.apps.filament.publicUrl || d.apps.filament.url || '';
    }
  }).catch(() => {});
  applyTheme(settings.theme || 'system');
  render();
}

let projectReloadVersion = 0;
let categoryRenameVersion = 0;
let projectErrorTimeout;

function showProjectError(title, message) {
  const notice = document.getElementById('project-error-notice');
  clearTimeout(projectErrorTimeout);
  notice.textContent = `${title}\n${message}`;
  projectErrorTimeout = setTimeout(() => { notice.textContent = ''; }, 8000);
}

async function reloadProjects() {
  const version = ++projectReloadVersion;
  const renameVersion = categoryRenameVersion;
  const [rows, categories] = await Promise.allSettled([
    GET('/api/projects?lite=1&archived=1'), GET('/api/project-categories'),
  ]);
  if (version !== projectReloadVersion) return;
  if (rows.value) projects = rows.value;
  if (categories.value && renameVersion === categoryRenameVersion) mergeProjectCategories(categories.value);
  if (rows.value || categories.value) render();

  const errors = [];
  if (rows.status === 'rejected') errors.push(`Projects: ${rows.reason.message}`);
  if (categories.status === 'rejected') errors.push(`Project categories: ${categories.reason.message}`);
  if (errors.length) showProjectError('Could not refresh project grid', errors.join('\n'));
}

function mergeProjectCategories(categories) {
  // Keep local additions made during a grid refresh.
  const byId = new Map([...projectCategories, ...categories].map(category => [category.id, category]));
  projectCategories = [...byId.values()].sort((a, b) => a.id - b.id);
}

// Resolve a project by id, including direct links absent from the last list.
// Returns the live object, so in-place mutations reach whichever store holds it.
function findProject(id) {
  return projects.find(p => p.id === id)
    || (detachedProject && detachedProject.id === id ? detachedProject : null);
}

// Store a freshly fetched full project. If it isn't part of the loaded list it is
// held aside instead of injected, so the list keeps its membership.
function storeLoadedProject(full) {
  if (!full) return null; // api() returns null on 401 and redirects to /login
  full._full = true;
  const idx = projects.findIndex(p => p.id === full.id);
  if (idx >= 0) {
    projects[idx] = full;
    // It's in the list now, so a copy held aside earlier is stale.
    if (detachedProject && detachedProject.id === full.id) detachedProject = null;
  } else {
    detachedProject = full;
  }
  return full;
}

async function reloadSingleProject(id) {
  storeLoadedProject(await GET(`/api/projects/${id}`));
  render();
}

/* ================================================================== */
/*  Main render dispatcher                                             */
/* ================================================================== */
function render() {
  const route = parseRoute();
  const el = document.getElementById('main');
  const newBtn = document.getElementById('btn-new-project');
  const focused = document.activeElement;
  const focusedCard = focused.closest('.summary-card') || focused.closest('.context-menu')?.previousElementSibling;
  const focusedMoreId = focusedCard?.querySelector('.project-more').id;
  closeContextMenu();

  if (route.view === 'detail') {
    currentView = 'detail';
    if (route.projectId !== currentProjectId) calcExplainOpenId = null;
    currentProjectId = route.projectId;
    newBtn.style.display = 'none';
    const p = findProject(route.projectId);
    // Fetch full detail by id when the project is missing or has lite data.
    if (!p || !p._full) {
      el.innerHTML = `<div style="text-align:center;padding:40px;color:var(--text-muted)">Loading...</div>`;
      GET(`/api/projects/${route.projectId}`).then(full => {
        if (!full) return; // 401 — api() is redirecting to /login
        storeLoadedProject(full);
        render();
      }).catch(err => {
        const msg = err && err.status === 404
          ? 'Project not found.'
          : `Could not load this project. ${esc(err?.message || 'Please try again.')}`;
        el.innerHTML = `<div class="empty-state"><p>${msg}</p><button class="btn btn-primary" onclick="navigate('#/')">Back to list</button></div>`;
      });
      return;
    }
    el.innerHTML = renderDetailView(p);
    applyListWriteLocks();
  } else {
    currentView = 'list';
    currentProjectId = null;
    newBtn.style.display = '';
    const tabScroll = el.querySelector('.project-category-tabs')?.scrollLeft ?? 0;
    el.innerHTML = renderListView();
    el.querySelector('.project-category-tabs').scrollLeft = tabScroll;
    if (focusedMoreId) {
      const focusTarget = document.getElementById(focusedMoreId) || el.querySelector('.project-category-tabs .active');
      focusTarget?.focus({ preventScroll: true });
    }
    setTimeout(attachLongPress, 0);
  }
}

/* ================================================================== */
/*  LIST VIEW — summary cards                                          */
/* ================================================================== */
function renderListView() {
  const categories = [{ id: 0, name: 'All' }, ...projectCategories];
  const tabs = `<nav class="project-category-tabs" aria-label="Project categories">
    ${categories.map(({ id, name }) => {
      const active = id === projectCategoryFilter;
      return `<button type="button" class="tab ${active ? 'active' : ''}" aria-pressed="${active}"
        onclick="filterProjectCategory(${id})">${esc(name)}</button>`;
    }).join('')}
  </nav>`;
  const searchBar = `<div class="search-bar">
    <div class="search-bar-row">
      <input type="text" id="search-input" placeholder="Search projects..." value="${escAttr(searchQuery)}" oninput="onSearch(this.value)">
    </div>
  </div>`;

  if (projects.length === 0) {
    return searchBar + tabs + `<div class="empty-state">
      <h2>No projects yet</h2>
      <p>Create your first 3D printing project to start calculating costs and pricing.</p>
      <button class="btn btn-primary" onclick="openProjectModal()">+ New Project</button>
    </div>`;
  }

  const q = searchQuery.toLowerCase();
  const filtered = projects.filter(p =>
    (!projectCategoryFilter || p.category_id === projectCategoryFilter) &&
    [p.name, p.customer_name, p.tags].some(value => (value || '').toLowerCase().includes(q))
  );
  if (filtered.length === 0) {
    const message = searchQuery ? `No projects match "${esc(searchQuery)}"` : 'No projects in this category.';
    return searchBar + tabs + `<div class="empty-state"><p>${message}</p></div>`;
  }

  return searchBar + tabs + `<div class="project-grid">${filtered.map(p => renderSummaryCard(p)).join('')}</div>`;
}

function filterProjectCategory(id) {
  projectCategoryFilter = id;
  render();
  document.querySelector('.project-category-tabs .active')?.focus();
}

function onSearch(q) {
  searchQuery = q;
  render();
  const inp = document.getElementById('search-input');
  if (inp) { inp.focus(); inp.selectionStart = inp.selectionEnd = q.length; }
}

function renderSummaryCard(p) {
  const c = p.calculation;
  const pr = c?.pricing || {};
  const productionPlateCount = (p.plates || []).filter(pl => !pl.is_test_print).length;
  const hasPlates = productionPlateCount > 0;

  const primaryImage = (p.images || []).find(i => i.is_primary) || (p.images || [])[0] || null;

  // Determine which price/margin to highlight. A locked margin derives its own
  // price, so read the effective price rather than the stored manual one.
  const effectivePrice = c?.effectiveSalesPrice;
  // `actualMargin` is only set for a real actual price; a recorded 0 counts,
  // a lock that derives no price does not.
  const hasActual = !!c?.actualMargin;
  const displayPrice = hasActual ? effectivePrice : (pr.suggestedPrice || 0);
  const indicator = hasActual ? c?.actualIndicator : c?.suggestedIndicator;
  const marginPct = hasActual ? c?.actualMargin?.marginPct : pr.suggestedMarginPct;
  // Suggested and actual share one basis: all-in whenever setup & design is on.
  const marginAllIn = pr.suggestedBasis === 'all-in';

  return `
  <div class="summary-card ${p.archived ? 'summary-card-archived' : ''}" data-project-id="${p.id}" onclick="navigate('#/project/${p.id}')" oncontextmenu="showProjectContextMenu(event, ${p.id})">
    <div class="summary-card-img">${primaryImage
      ? `<img src="/api/images/${primaryImage.id}" alt="">`
      : `<div class="summary-card-img-placeholder"><svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" opacity=".25"><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 002 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0022 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg></div>`}</div>
    <div class="summary-card-top">
      <div class="summary-card-title">
        <span class="project-name">${esc(p.name)}</span>${p.archived ? ' <span class="archived-badge">ARCHIVED</span>' : ''}
        ${p.customer_name ? `<span class="project-customer">${esc(p.customer_name)}</span>` : ''}
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
        ${hasPlates ? `<span class="project-price-badge ${indicator || 'green'}">${fmt(displayPrice)}</span>` : `<span class="project-price-badge" style="opacity:.4">No plates</span>`}
        <button type="button" class="btn-icon project-more" id="project-more-${p.id}" title="More"
          aria-label="More actions for ${escAttr(p.name)}" aria-expanded="false" onclick="showProjectContextMenu(event,${p.id},true)">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/></svg>
        </button>
      </div>
    </div>
    ${hasPlates ? `
    <div class="summary-card-grid">
      <div class="summary-stat"><span class="summary-stat-label">Production</span><span class="summary-stat-value">${fmt(pr.productionCost)}</span></div>
      <div class="summary-stat"><span class="summary-stat-label">Suggested</span><span class="summary-stat-value">${fmt(pr.suggestedPrice)}</span></div>
      <div class="summary-stat"><span class="summary-stat-label">Actual</span><span class="summary-stat-value">${hasActual ? `${fmt(effectivePrice)}${c?.marginLock?.locked ? ' <span class="lock-badge lock-badge--mini" title="Margin locked">&#128274;</span>' : ''}` : '<span style="opacity:.4">-</span>'}</span></div>
      <div class="summary-stat"><span class="summary-stat-label" title="${marginAllIn ? `All-in margin excl. VAT (${allInBasisText(p.design_invoiced_separately)})` :'Margin on the price excl. VAT'}">${marginAllIn ? 'All-in margin excl. VAT' : 'Margin excl. VAT'}</span><span class="summary-stat-value"><span class="margin-badge ${indicator || 'green'}">${marginPct != null ? fmtPct(marginPct) : '-'}</span></span></div>
    </div>
    <div class="summary-card-meta">${productionPlateCount} plate${productionPlateCount !== 1 ? 's' : ''}${p.items_per_set > 1 ? ` \u00b7 set of ${p.items_per_set}` : ''}</div>
    ${renderTagsPills(p.tags)}
    ` : ''}
  </div>`;
}

/* ================================================================== */
/*  DETAIL VIEW — full project                                         */
/* ================================================================== */
function renderDetailView(p) {
  const c = p.calculation;
  const pr = c?.pricing || {};

  if (!p.is_custom && currentDetailTab === 'design') currentDetailTab = 'print';

  const topbar = `
  <div class="detail-topbar">
    <button class="btn btn-icon" onclick="navigate('#/')" title="Back to list">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg>
    </button>
    <div class="detail-topbar-title">
      <h2>${esc(p.name)}</h2>
      <div>
        ${p.customer_name ? `<span class="project-customer">${esc(p.customer_name)}</span>` : ''}
        ${p.items_per_set > 1 ? `<span class="project-customer">(set of ${p.items_per_set})</span>` : ''}
        ${renderTagsPills(p.tags)}
      </div>
    </div>
    <div class="detail-topbar-actions">
      <button class="btn btn-sm ${p.is_custom ? 'btn-active' : ''}"
        onclick="toggleCustomFlag(${p.id})"
        title="${p.is_custom ? 'Custom project (click to turn off)' : 'Mark as custom project'}">
        ${p.is_custom ? 'Include setup & design work ✓' : 'Include setup & design work'}
      </button>
      <button class="btn btn-sm" onclick="openProjectModal(${p.id})">Edit</button>
      <button class="btn btn-sm btn-danger" onclick="deleteProject(${p.id})">Delete</button>
    </div>
  </div>`;

  if (!p.is_custom) {
    return `${topbar}
  ${renderProjectNotes(p)}
  ${renderPlatesSection(p)}
  ${renderCostSection(p)}
  ${renderMaterialRequirements(p)}
  ${renderExtraHoursSection(p)}
  ${renderExtrasSection(p)}
  ${renderImagesSection(p)}
  ${renderFilesSection(p)}
  ${renderPricingSection(p)}`;
  }

  return `${topbar}
  <div class="detail-tabs" id="detail-tabs-${p.id}">
    <button class="tab ${currentDetailTab === 'print' ? 'active' : ''}"
            data-dtab="print" onclick="switchDetailTab('print', ${p.id})">Print Project</button>
    <button class="tab ${currentDetailTab === 'design' ? 'active' : ''}"
            data-dtab="design" onclick="switchDetailTab('design', ${p.id})">Setup &amp; Design</button>
  </div>

  <div class="detail-tab-pane ${currentDetailTab === 'print' ? '' : 'hidden'}" data-pane="print">
    ${renderProjectNotes(p)}
    ${renderPlatesSection(p)}
    ${renderCostSection(p)}
    ${renderMaterialRequirements(p)}
    ${renderExtraHoursSection(p)}
    ${renderExtrasSection(p)}
    ${renderImagesSection(p)}
    ${renderFilesSection(p)}
    ${renderPricingSection(p)}
  </div>

  <div class="detail-tab-pane ${currentDetailTab === 'design' ? '' : 'hidden'}" data-pane="design">
    ${renderDesignCostSection(p)}
  </div>`;
}

/* ================================================================== */
/*  Plates table                                                       */
/* ================================================================== */
function renderPlatesSection(p) {
  const importBtn = `<button class="btn btn-sm" type="button" onclick="document.getElementById('import3mf-${p.id}').click()">Import 3MF</button><input type="file" id="import3mf-${p.id}" accept=".3mf" style="display:none" onchange="import3mf(${p.id}, this)">`;
  const productionPlates = (p.plates || []).filter(pl => !pl.is_test_print);
  if (productionPlates.length === 0) {
    return `<div class="plates-section">
      <div class="plates-section-header"><h3>Print Plates</h3>
        <div style="display:flex;gap:6px">${importBtn}<button class="btn btn-sm btn-primary" onclick="openPlateModal(${p.id})">+ Add Plate</button></div></div>
      <div class="drop-zone drop-zone-lg" data-project-id="${p.id}" data-drop-type="3mf">
        <div class="drop-zone-hint">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 002 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0022 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>
          Drop a sliced .3mf file here to import plates
        </div>
      </div>
    </div>`;
  }
  const plateMode = p.plate_mode === 'batch' ? 'batch' : 'parts';
  const modeChip = `<span class="plate-mode-chip" title="${escAttr(PlateModeText.modeHelp(plateMode))} Click to change."
    onclick="openProjectModal(${p.id})">Plate mode: ${esc(PlateModeText.modeLabel(plateMode))}</span>`;
  const rows = productionPlates.map(pl => {
    const pb = (p.calculation?.plateBreakdowns || []).find(b => b.plateId === pl.id);
    const disabled = !pl.enabled;
    const rowCls = disabled ? 'plate-disabled' : '';
    const disabledBadge = disabled ? '<span class="plate-disabled-badge">DISABLED</span>' : '';
    // Override badge: only meaningful in parts mode (batch ignores it), so it is
    // driven by the server's resolved count, never by the raw flag alone.
    const shareBadge = pb?.count?.mode === 'share'
      ? `<span class="plate-share-badge" title="${escAttr(PlateModeText.shareTooltip({ setSize: pb.count.shareNum, ipp: pb.count.shareDen, fmt: fmtCents, ...PlateModeText.shareCosts(pb, pb.count.shareNum, pb.count.shareDen) }))}">${esc(PlateModeText.shareBadge(pb.count.shareNum, pb.count.shareDen))}</span>`
      : '';
    const toggleTitle = disabled ? 'Enable plate' : 'Disable plate';
    const toggleIcon = disabled
      ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/><line x1="1" y1="1" x2="23" y2="23"/></svg>'
      : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
    return `<tr class="${rowCls}">
      <td>${esc(pl.name || `Plate ${pl.id}`)} ${disabledBadge}${shareBadge}${renderColorSwatches(pl.colors)}${pl.notes ? `<div style="font-size:11px;color:var(--text-muted);white-space:normal">${esc(pl.notes)}</div>` : ''}</td>
      <td class="num editable" data-label="Time" onclick="startInlineEdit(${p.id},${pl.id},'print_time_minutes',${pl.print_time_minutes},this,'time')">${fmtTime(pl.print_time_minutes)}</td>
      <td class="num editable" data-label="Plastic" onclick="startInlineEdit(${p.id},${pl.id},'plastic_grams',${pl.plastic_grams},this,'float')">${fmtGrams(pl.plastic_grams)}</td>
      <td class="num editable" data-label="#/Plate" onclick="startInlineEdit(${p.id},${pl.id},'items_per_plate',${pl.items_per_plate},this,'int')">${pl.items_per_plate}</td>
      <td class="num col-hide-mobile editable" data-label="Risk" onclick="startInlineEdit(${p.id},${pl.id},'risk_multiplier',${pl.risk_multiplier},this,'float')">${pl.risk_multiplier}</td>
      <td class="col-hide-mobile editable" data-label="Printer" onclick="startInlineEdit(${p.id},${pl.id},'printer_id',${pl.printer_id||'null'},this,'select-printer')">${esc(pl.printer_name || '-')}</td>
      <td class="col-hide-mobile editable" data-label="Material" onclick="startInlineEdit(${p.id},${pl.id},'material_id',${pl.material_id||'null'},this,'select-material')">${esc(pl.material_name || '-')}</td>
      <td class="num col-hide-mobile" data-label="Mat. cost">${fmtCents(pb?.materialCost)}</td>
      <td class="num col-hide-mobile" data-label="Proc. cost">${fmtCents(pb?.processingCost)}</td>
      <td class="num col-hide-mobile" data-label="Elec. cost">${fmtCents(pb?.electricityCost)}</td>
      <td class="num col-hide-mobile" data-label="Print. cost">${fmtCents(pb?.printerUsageCost)}</td>
      <td class="num" data-label="Total" style="font-weight:600">${pb ? fmtCents(plateRowTotal(pb)) : fmt(undefined)}</td>
      <td><div class="plate-actions">
        <button class="btn-icon" title="${toggleTitle}" onclick="togglePlate(${p.id}, ${pl.id})">${toggleIcon}</button>
        <button class="btn-icon" title="Duplicate" onclick="duplicatePlate(${p.id}, ${pl.id})"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg></button>
        <button class="btn-icon" title="Edit" onclick="openPlateModal(${p.id}, ${pl.id})"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>
        <button class="btn-icon" title="Delete" onclick="deletePlate(${p.id},${pl.id},event)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg></button>
      </div></td>
    </tr>`;
  });

  // Raw one-run sum of the enabled plates (cross-check against the cost boxes).
  const ps = p.calculation?.plateSum;
  const sumRow = ps ? `<tr class="plates-sum-row">
      <td>Sum of enabled plates, one run each<span class="plates-sum-note">Raw sum, every plate printed once. The cost boxes below count runs per plate mode.</span></td>
      <td class="num" data-label="Time">${fmtTime(ps.minutes)}</td>
      <td class="num" data-label="Plastic" title="Including risk multiplier and material waste">${fmtGrams(ps.plasticGrams)}</td>
      <td></td><td class="col-hide-mobile"></td><td class="col-hide-mobile"></td><td class="col-hide-mobile"></td>
      <td class="num col-hide-mobile" data-label="Mat. cost">${fmtCents(ps.materialCost)}</td>
      <td class="num col-hide-mobile" data-label="Proc. cost">${fmtCents(ps.processingCost)}</td>
      <td class="num col-hide-mobile" data-label="Elec. cost">${fmtCents(ps.electricityCost)}</td>
      <td class="num col-hide-mobile" data-label="Print. cost">${fmtCents(ps.printerUsageCost)}</td>
      <td class="num" data-label="Total">${fmtCents(ps.totalCost)}</td>
      <td></td>
    </tr>` : '';
  const qc = PlateModeText.quantityCheckMessage(p.calculation?.quantityCheck);
  const qcHtml = qc ? `<div class="plate-qty-note${qc.level === 'short' ? ' plate-qty-note--short' : ''}" role="${qc.level === 'short' ? 'alert' : 'note'}">${esc(qc.text)}</div>` : '';
  return `<div class="plates-section">
    <div class="plates-section-header"><h3>Print Plates${modeChip}</h3>
      <div style="display:flex;gap:6px">${importBtn}<button class="btn btn-sm btn-primary" onclick="openPlateModal(${p.id})">+ Add Plate</button></div></div>
    <div class="drop-zone drop-zone-subtle" data-project-id="${p.id}" data-drop-type="3mf">
      <div class="plates-table-wrap"><table class="plates-table">
        <thead><tr><th>Name</th><th>Time</th><th>Plastic</th><th>#/Plate</th><th class="col-hide-mobile">Risk</th><th class="col-hide-mobile">Printer</th><th class="col-hide-mobile">Material</th><th class="col-hide-mobile">Mat. Cost</th><th class="col-hide-mobile">Process.</th><th class="col-hide-mobile">Electric.</th><th class="col-hide-mobile">Printer</th><th>Total</th><th></th></tr></thead>
        <tbody>${rows.join('')}${sumRow}</tbody>
      </table></div>
      ${qcHtml}
      <div class="drop-zone-hint-sm">Drop .3mf to add plates</div>
    </div>
  </div>`;
}

/* ================================================================== */
/*  Cost breakdown cards                                               */
/* ================================================================== */
/** Row total = sum of the four cent-rounded columns shown beside it (same rule as calc.js scaleContribution). */
function plateRowTotal(pb) { return PlateModeText.rowTotal(pb); }

function renderCostSection(p) {
  const c = p.calculation;
  if (!c || !(p.plates || []).some(pl => !pl.is_test_print)) return '';
  const pi = c.perItemCosts;
  const pr = c.profits;
  return `<div class="cost-section"><div class="cost-grid">
    <div class="cost-card"><h4>Material Cost</h4><div class="value">${fmt(pi.materialCost * p.items_per_set)}</div>
      <div class="detail" style="opacity:.6">excl. VAT</div>
      <div class="detail">+ ${fmtPct(settings.material_profit_pct)} profit: ${fmt(pr.materialProfit * p.items_per_set)}</div></div>
    <div class="cost-card"><h4>Processing Cost</h4><div class="value">${fmt(pi.processingCost * p.items_per_set)}</div>
      <div class="detail" style="opacity:.6">excl. VAT</div>
      <div class="detail">+ ${fmtPct(settings.processing_profit_pct)} profit: ${fmt(pr.processingProfit * p.items_per_set)}</div></div>
    <div class="cost-card"><h4>Electricity Cost</h4><div class="value">${fmt(pi.electricityCost * p.items_per_set)}</div>
      <div class="detail" style="opacity:.6">excl. VAT</div>
      <div class="detail">+ ${fmtPct(settings.electricity_profit_pct)} profit: ${fmt(pr.electricityProfit * p.items_per_set)}</div></div>
    <div class="cost-card"><h4>Printer Usage Cost</h4><div class="value">${fmt(pi.printerUsageCost * p.items_per_set)}</div>
      <div class="detail" style="opacity:.6">excl. VAT</div>
      <div class="detail">+ ${fmtPct(settings.printer_cost_profit_pct)} profit: ${fmt(pr.printerCostProfit * p.items_per_set)}</div></div>
    <div class="cost-card"><h4>Total Print Time</h4><div class="value">${fmtTime(c.totalPrintTimeMinutes || 0)}</div>
      <div class="detail" style="opacity:.6">whole project</div></div>
  </div></div>${renderCalcExplanation(p)}`;
}

/**
 * "How these numbers are built" — below the cost boxes. States the plate mode in
 * plain words and, per enabled plate, how it counts (runs / share / once) and
 * what it adds to each total, so the boxes can be checked by hand.
 */
function renderCalcExplanation(p) {
  const c = p.calculation;
  const T = PlateModeText;
  const mode = c?.plateMode === 'batch' ? 'batch' : 'parts';
  const bds = (c?.plateBreakdowns || []).filter(b => b.enabled && !b.isTestPrint);
  if (!c || bds.length === 0) return '';
  const set = Number(p.items_per_set) || 1;
  const t = c.totals;
  const rows = bds.map(b => {
    const k = b.contribution;
    const cls = b.count.mode === 'share' ? ' class="calc-explain-override"' : '';
    return `<tr>
      <td>${esc(b.plateName || `Plate ${b.plateId}`)}</td>
      <td${cls}>${esc(T.countLabel(b.count))}</td>
      <td>${fmtTime(k.minutes)}</td><td>${fmtCents(k.materialCost)}</td><td>${fmtCents(k.processingCost)}</td>
      <td>${fmtCents(k.electricityCost)}</td><td>${fmtCents(k.printerUsageCost)}</td><td>${fmtCents(k.totalCost)}</td>
    </tr>`;
  }).join('');
  const overridePlates = bds.filter(b => b.count.mode === 'share').map(b => ({
    name: b.plateName || `Plate ${b.plateId}`, setSize: b.count.shareNum, ipp: b.count.shareDen,
    ...T.shareCosts(b, b.count.shareNum, b.count.shareDen) }));
  return `<details class="calc-explain"${calcExplainOpenId === p.id ? ' open' : ''} ontoggle="calcExplainOpenId = this.open ? ${Number(p.id)} : null">
    <summary>How these numbers are built</summary>
    <p>${esc(T.modeExplanation(mode, set))}</p>
    <div class="plates-table-wrap"><table>
      <thead><tr><th>Plate</th><th>How it counts</th><th>Time</th><th>Material</th><th>Processing</th><th>Electricity</th><th>Printer</th><th>Total</th></tr></thead>
      <tbody>${rows}
        <tr class="calc-explain-total"><td>Project total</td><td>${mode === 'batch' ? `\u00f7 ${set} = ${fmtCents(t.totalCost / set)} per item` : ''}</td>
          <td>${fmtTime(t.minutes)}</td><td>${fmtCents(t.materialCost)}</td><td>${fmtCents(t.processingCost)}</td>
          <td>${fmtCents(t.electricityCost)}</td><td>${fmtCents(t.printerUsageCost)}</td><td>${fmtCents(t.totalCost)}</td></tr>
      </tbody>
    </table></div>
    ${overridePlates.length ? `<div class="calc-explain-override"><p>${esc(`Per-plate override "${T.SHARE_LABEL}" is on:`)}</p><ul>${
      T.overrideParagraph(overridePlates, fmtCents).map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
    <p class="calc-explain-note">${esc(T.RISK_NOTE)}</p>
  </details>`;
}

/* ================================================================== */
/*  Material required (total filament per material for the project)    */
/* ================================================================== */
function renderMaterialRequirements(p) {
  const c = p.calculation;
  if (!c || !(p.plates || []).some(pl => !pl.is_test_print)) return '';
  const reqs = c.materialRequirements || [];
  if (reqs.length === 0) return '';
  const totalGrams = reqs.reduce((s, r) => s + (Number(r.grams) || 0), 0);

  const rows = reqs.map(r => {
    // Swatch — real colour for grams-split rows; a neutral placeholder for
    // legacy plates that carry no per-filament colour data.
    const swatch = r.colorHex
      ? `<span class="color-swatch" style="background:${esc(r.colorHex)}" title="${esc(r.materialColor || r.colorHex)}"></span>`
      : '<span class="color-swatch mr-swatch-none" title="No per-colour data — re-import this plate to split by colour"></span>';

    // Label: "Brand Type — Colour" for split rows, full material name for legacy.
    const nameBits = r.colorHex
      ? [r.brand, r.materialType].filter(Boolean).join(' ')
      : (r.materialName || [r.materialType].filter(Boolean).join(' '));
    let label;
    if (r.materialId == null && !r.colorHex) {
      label = '<span style="color:var(--text-muted)">No material assigned</span>';
    } else {
      label = esc(nameBits || 'Material');
      if (r.materialColor) label += ` — ${esc(r.materialColor)}`;
    }

    // Spools only when meaningful (>= 0.1 roll) — otherwise noise like "0.0 spools".
    const spools = (r.spools != null && r.spools >= 0.1)
      ? `<span class="mr-spools">≈ ${Number(r.spools).toFixed(1)} spools</span>` : '';

    return `<div class="mr-row">
      <span class="mr-label">${swatch}<span>${label}</span></span>
      <span class="mr-grams">${fmtGrams(r.grams)}${spools}</span>
    </div>`;
  }).join('');

  return `<div class="cost-section"><div class="mr-card">
    <div class="mr-card-head"><h4>Material Required</h4><span class="mr-total">${fmtGrams(totalGrams)}</span></div>
    <div class="mr-rows">${rows}</div>
  </div></div>`;
}

/* ================================================================== */
/*  Extra hours table (project-level human-time, no margin)           */
/* ================================================================== */
function renderExtraHoursSection(p) {
  const items = (p.extra_hours || []).slice().sort((a, b) => {
    const ao = a.sort_order ?? 0;
    const bo = b.sort_order ?? 0;
    if (ao !== bo) return ao - bo;
    return (a.id || 0) - (b.id || 0);
  });
  // effective_hours comes from the server (resolves "time per unit" rows x order quantity).
  const effHours = e => { const h = Number(e.effective_hours ?? e.hours); return Number.isFinite(h) ? h : 0; };
  const total = items.reduce((s, e) => s + effHours(e) * (Number(e.hourly_rate) || 0), 0);
  const defaultRate = Number(settings.extra_uren_default_rate);
  const safeDefault = Number.isFinite(defaultRate) ? defaultRate : 60;
  const orderQty = Number(p.items_per_set) > 0 ? Number(p.items_per_set) : 1;

  const rows = items.map((e, i) => {
    const decHours = effHours(e);
    const subtotal = decHours * (Number(e.hourly_rate) || 0);
    const perUnit = e.per_unit_value !== null && e.per_unit_value !== undefined;
    const unit = e.per_unit_unit || 'min';
    const hoursCell = perUnit
      ? `<span class="inline-edit" onfocusout="inlineEditFocusOut(event, () => commitExtraHours(${p.id}))" onkeydown="inlineEditKey(event)">
          <button type="button" class="ie-view" onclick="inlineEditOpen(this)" title="Time per unit &times; order quantity (${orderQty} items per set). Click to edit.">${Number(e.per_unit_value)} ${unit}/unit &times; ${orderQty} = ${formatHoursMinutes(decHours)}</button>
          <span class="ie-edit"><input type="text" inputmode="decimal" class="eh-input eh-input-perunit num" value="${Number(e.per_unit_value)}"
            title="Time per unit. Decimals allowed, comma or point (e.g. 0,75). Enter saves, Esc cancels." aria-label="Time per unit">
          <select class="eh-input eh-unit" title="Unit of the time per item" aria-label="Unit">
            ${['s', 'min', 'h'].map(u => `<option value="${u}"${u === unit ? ' selected' : ''}>${u}</option>`).join('')}
          </select></span>
        </span>`
      : `<input type="text" inputmode="numeric" class="eh-input eh-input-hours num" value="${formatHoursMinutes(decHours)}"
          title="H:MM (e.g. 0:45). Decimal (0.5) and bare integers (2) also accepted." onchange="commitExtraHours(${p.id})">`;
    return `<tr data-eh-row="${i}" data-eh-fixed="${Number(e.hours) || 0}">
      <td class="eh-desc"><input type="text" class="eh-input eh-input-desc" value="${esc(e.description || '')}" maxlength="200"
        onchange="commitExtraHours(${p.id})"></td>
      <td class="eh-hours num"><div class="eh-line">
        <input type="hidden" class="eh-mode" value="${perUnit ? 'unit' : 'fixed'}">
        <span class="seg" role="group" aria-label="Time mode">
          <button type="button" class="seg-btn${perUnit ? '' : ' active'}" aria-pressed="${perUnit ? 'false' : 'true'}" title="Fixed time" onclick="setExtraHoursMode(${p.id}, ${i}, 'fixed')">Fixed</button>
          <button type="button" class="seg-btn${perUnit ? ' active' : ''}" aria-pressed="${perUnit ? 'true' : 'false'}" title="Time per unit, multiplied by the order quantity" onclick="setExtraHoursMode(${p.id}, ${i}, 'unit')">Per unit</button>
        </span>
        ${hoursCell}
      </div></td>
      <td class="eh-rate num"><input type="number" class="eh-input num" min="0" step="0.01" value="${Number(e.hourly_rate) || 0}"
        onchange="commitExtraHours(${p.id})"></td>
      <td class="eh-subtotal num">${fmt(subtotal)}</td>
      <td class="eh-action"><button class="btn-icon" title="Remove" onclick="removeExtraHourRow(${p.id}, ${i})">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
      </button></td>
    </tr>`;
  }).join('');

  return `<div class="extras-section" data-extra-hours-panel="${p.id}">
    <div class="extras-section-header"><h3>Extra Hours</h3><span class="ec-total-badge">Total (excl. VAT): ${fmt(total)}</span></div>
    ${items.length > 0 ? `<div class="plates-table-wrap"><table class="ec-table">
      <thead><tr><th>Description</th><th>Hours</th><th>Rate (${settings.currency_symbol || '€'}/h) (excl. VAT)</th><th>Subtotal</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr><td colspan="3" style="text-align:right;font-weight:600">Total excl. VAT</td><td class="num" style="font-weight:700">${fmt(total)}</td><td></td></tr></tfoot>
    </table></div>` : '<p style="color:var(--text-muted);font-size:13px;padding:4px 0">No extra hours added yet.</p>'}
    <div class="ec-add-row">
      <button class="btn btn-sm btn-primary" onclick="addExtraHourRow(${p.id}, ${safeDefault})">+ Add row</button>
    </div>
  </div>`;
}

// Inline edit (#3946): a clickable summary that swaps to its inputs in place.
// The inputs stay in the DOM while closed, so collectExtraHoursItems still reads them.
function inlineEditOpen(btn) {
  const wrap = btn.closest('.inline-edit');
  if (!wrap) return;
  wrap.classList.add('editing');
  const input = wrap.querySelector('.ie-edit input');
  if (input) { input.focus(); input.select(); }
}
function inlineEditChanged(wrap) {
  const inputs = Array.from(wrap.querySelectorAll('.ie-edit input'));
  if (inputs.some(i => i.value !== i.defaultValue)) return true;
  return Array.from(wrap.querySelectorAll('.ie-edit select')).some(sel => {
    const o = sel.querySelector('option[selected]');
    return !!o && sel.value !== o.value;
  });
}
// Leaving the edit area (focus moves outside it) closes it and saves, but only when something
// changed. The inputs deliberately have no onchange: a commit on change could not be cancelled by Esc.
function inlineEditFocusOut(ev, commit) {
  const wrap = ev.currentTarget;
  if (wrap.contains(ev.relatedTarget)) return;
  wrap.classList.remove('editing');
  if (commit && inlineEditChanged(wrap)) commit(wrap);
}
// Enter = save (blur triggers the commit), Esc = restore the rendered values and cancel (nothing saved).
function inlineEditKey(ev) {
  const wrap = ev.currentTarget;
  if (ev.key === 'Enter') {
    ev.preventDefault();
    if (ev.target.blur) ev.target.blur();
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    wrap.querySelectorAll('.ie-edit input').forEach(i => { i.value = i.defaultValue; });
    wrap.querySelectorAll('.ie-edit select').forEach(sel => {
      const o = sel.querySelector('option[selected]');
      if (o) sel.value = o.value;
    });
    const view = wrap.querySelector('.ie-view');
    wrap.classList.remove('editing');
    if (view) view.focus();
  }
}

// Fixed | Per unit toggle on an extra-hours row. Switching to per unit opens the value for editing.
async function setExtraHoursMode(projectId, idx, mode) {
  const panel = document.querySelector(`[data-extra-hours-panel="${projectId}"]`);
  const row = panel && panel.querySelector(`tbody tr[data-eh-row="${idx}"]`);
  const modeInput = row && row.querySelector('.eh-mode');
  if (!modeInput || modeInput.value === mode) return;
  modeInput.value = mode;
  await commitExtraHours(projectId);
  if (mode !== 'unit') return;
  const view = document.querySelector(`[data-extra-hours-panel="${projectId}"] tbody tr[data-eh-row="${idx}"] .ie-view`);
  if (view) inlineEditOpen(view);
}

// Read every input row in the panel and PUT the full list. Replace-the-list semantics.
// The DOM is read NOW (when the edit happens), not when the queued write finally runs:
// an earlier write's reload re-renders the panel from server state and would
// otherwise wipe this edit before it is read. The snapshot holds every row as shown,
// so a later snapshot always includes the earlier edits too.
function commitExtraHours(projectId) {
  const items = collectExtraHoursItems(projectId);
  if (!items) return Promise.resolve();
  return serializeListWrite(`extra-hours-${projectId}`, async () => {
    await PUT(`/api/projects/${projectId}/extra-hours`, items);
    await reloadSingleProject(projectId);
  }, () => reloadSingleProject(projectId));
}
function collectExtraHoursItems(projectId) {
  const panel = document.querySelector(`[data-extra-hours-panel="${projectId}"]`);
  if (!panel) return null;
  const rows = panel.querySelectorAll('tbody tr[data-eh-row]');
  const items = [];
  let order = 0;
  for (const row of rows) {
    const desc = row.querySelector('.eh-input-desc')?.value || '';
    const rateStr = row.querySelector('.eh-rate .eh-input')?.value || '0';
    const perUnitMode = row.querySelector('.eh-mode')?.value === 'unit';
    const item = { description: desc, hours: 0, hourly_rate: parseFloat(rateStr) || 0, sort_order: order++ };
    if (perUnitMode) {
      // Time per unit: comma or point decimals. Garbage -> NaN -> clamp 0.
      const v = parsePerUnitInput(row.querySelector('.eh-input-perunit')?.value);
      item.per_unit_value = Number.isFinite(v) ? v : 0;
      item.per_unit_unit = row.querySelector('.eh-unit')?.value || 'min';
      // Keep the fixed hours the row had, so switching back is lossless.
      item.hours = Number(row.dataset.ehFixed) || 0;
    } else {
      const fixedInput = row.querySelector('.eh-input-hours');
      if (fixedInput) {
        // parseHoursMinutes accepts H:MM, bare ints, and decimal. Garbage -> NaN -> clamp 0.
        const parsedHours = parseHoursMinutes(fixedInput.value || '0');
        item.hours = Number.isFinite(parsedHours) ? parsedHours : 0;
      } else {
        item.hours = Number(row.dataset.ehFixed) || 0;   // just switched from per-unit
      }
    }
    items.push(item);
  }
  return items;
}

// Replace-the-list PUT payload for one stored row. Carries the per-unit fields:
// dropping them here would silently turn a "time per unit" row back into fixed hours.
function extraHourPayload(e, i) {
  const item = {
    description: e.description,
    hours: Number(e.hours) || 0,
    hourly_rate: Number(e.hourly_rate) || 0,
    sort_order: e.sort_order ?? i,
  };
  if (e.per_unit_value !== null && e.per_unit_value !== undefined) {
    item.per_unit_value = Number(e.per_unit_value) || 0;
    item.per_unit_unit = e.per_unit_unit || 'min';
  }
  return item;
}

async function addExtraHourRow(projectId, defaultRate) {
  await serializeListWrite(`extra-hours-${projectId}`, () => addExtraHourRowNow(projectId, defaultRate), () => reloadSingleProject(projectId));
  // The panel is inert while the write is pending; focus only once the lock settled.
  focusNewExtraHourRow(projectId);
}
function focusNewExtraHourRow(projectId) {
  const panel = document.querySelector(`[data-extra-hours-panel="${projectId}"]`);
  const rows = panel?.querySelectorAll('tbody tr[data-eh-row]') || [];
  const last = rows[rows.length - 1];
  const input = last?.querySelector('.eh-input-desc');
  if (input) { input.focus(); input.select(); }
}
async function addExtraHourRowNow(projectId, defaultRate) {
  const p = findProject(projectId);
  if (!p) return;
  const existing = (p.extra_hours || []).map(extraHourPayload);
  // Append a placeholder row. Server drops empty-description rows on PUT, so
  // we keep the new row purely client-side until the operator types something.
  // Default 1 hour (renders as "1:00") so the user sees a usable starting value.
  existing.push({
    description: 'New hours',
    hours: 1,
    hourly_rate: Number.isFinite(defaultRate) ? defaultRate : 60,
    sort_order: existing.length,
  });
  await PUT(`/api/projects/${projectId}/extra-hours`, existing);
  await reloadSingleProject(projectId);
}

function removeExtraHourRow(projectId, idx) {
  return serializeListWrite(`extra-hours-${projectId}`, () => removeExtraHourRowNow(projectId, idx), () => reloadSingleProject(projectId));
}
async function removeExtraHourRowNow(projectId, idx) {
  const p = findProject(projectId);
  if (!p) return;
  const items = (p.extra_hours || []).map(extraHourPayload);
  if (idx < 0 || idx >= items.length) return;
  items.splice(idx, 1);
  // Re-pack sort_order so the next add starts clean.
  items.forEach((e, i) => { e.sort_order = i; });
  await PUT(`/api/projects/${projectId}/extra-hours`, items);
  await reloadSingleProject(projectId);
}

/* ================================================================== */
/*  Design cost section (custom projects only)                        */
/* ================================================================== */
function renderDesignCostSection(p) {
  const dc = p.calculation?.designCosts || {};
  const designHoursItems = (p.design_hours || []).slice().sort((a, b) => {
    const ao = a.sort_order ?? 0;
    const bo = b.sort_order ?? 0;
    if (ao !== bo) return ao - bo;
    return (a.id || 0) - (b.id || 0);
  });
  const designExtrasItems = (p.design_extras || []).slice().sort((a, b) => {
    const ao = a.sort_order ?? 0;
    const bo = b.sort_order ?? 0;
    if (ao !== bo) return ao - bo;
    return (a.id || 0) - (b.id || 0);
  });

  const defaultDesignRate = Number(settings.design_hourly_rate);
  const safeDesignRate = Number.isFinite(defaultDesignRate) ? defaultDesignRate : 65;
  const currSym = settings.currency_symbol || '€';

  // ── Setup & Design notes ────────────────────────────────────────────
  const notesBlock = `<div class="project-notes-section">
    <div class="project-notes-label">Setup &amp; Design notes</div>
    <textarea class="project-notes-input" placeholder="Add setup &amp; design notes..." rows="2"
      onblur="saveDesignNotes(${p.id}, this.value)">${esc(p.design_notes || '')}</textarea>
  </div>`;

  // ── Design invoiced separately toggle ───────────────────────────────
  // Drives the all-in profit/margin figure (calc.calculateAllInMargin) and how
  // setup & design enters the suggested price (calc.calculateFinalPricing:
  // absorbed -> in the price, separately -> deducted from it). Default off.
  const invoicedSeparatelyBlock = `<div class="project-notes-section">
    <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
      <label class="toggle"><input type="checkbox" ${p.design_invoiced_separately ? 'checked' : ''}
        onchange="toggleDesignInvoicedSeparately(${p.id})"><span class="toggle-slider"></span></label>
      <span>Design invoiced separately (not folded into the unit price)</span>
    </label>
  </div>`;

  // ── Design hours sub-table rows ─────────────────────────────────────
  const dhRows = designHoursItems.map((e, i) => {
    const decHours = Number(e.hours) || 0;
    const subtotal = decHours * (Number(e.hourly_rate) || 0);
    const actualDec = (e.actual_hours != null && e.actual_hours !== '') ? (Number.isFinite(Number(e.actual_hours)) ? Number(e.actual_hours) : null) : null;
    const delta = actualDec !== null ? (actualDec - decHours) : null;
    let deltaCell;
    if (delta === null) {
      deltaCell = `<span style="color:var(--text-muted)">—</span>`;
    } else if (delta < 0) {
      deltaCell = `<span style="color:var(--success)">-${formatHoursMinutes(Math.abs(delta))}</span>`;
    } else if (delta > 0) {
      deltaCell = `<span style="color:var(--danger)">+${formatHoursMinutes(delta)}</span>`;
    } else {
      deltaCell = `<span>0:00</span>`;
    }
    return `<tr data-dh-row="${i}">
      <td class="eh-desc"><input type="text" class="eh-input dh-input-desc" value="${esc(e.description || '')}" maxlength="200"
        onchange="commitDesignHours(${p.id})"></td>
      <td class="eh-hours num"><input type="text" inputmode="numeric" class="eh-input dh-input-hours num" value="${formatHoursMinutes(decHours)}"
        title="H:MM (e.g. 0:45). Decimal (0.5) and bare integers (2) also accepted." onchange="commitDesignHours(${p.id})"></td>
      <td class="eh-rate num"><input type="number" class="eh-input num" min="0" step="0.01" value="${Number(e.hourly_rate) || 0}"
        onchange="commitDesignHours(${p.id})"></td>
      <td class="eh-subtotal num">${fmt(subtotal)}</td>
      <td class="eh-hours num"><input type="text" inputmode="numeric" class="eh-input dh-input-actual num" value="${actualDec !== null ? formatHoursMinutes(actualDec) : ''}"
        placeholder="0:00" title="Actual hours (H:MM)" onchange="commitDesignHours(${p.id})"></td>
      <td class="num">${deltaCell}</td>
      <td class="eh-action"><button class="btn-icon" title="Remove" onclick="removeDesignHourRow(${p.id}, ${i})">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
      </button></td>
    </tr>`;
  }).join('');

  // ── Test prints table ───────────────────────────────────────────────
  const testPrintsList = (p.test_prints || []);
  const tpRows = testPrintsList.map(tp => {
    const actual = (tp.attachmentBreakdowns || []).reduce((s, b) => s + (Number(b.totalPlateCost) || 0), 0);
    const est = Number(tp.estimated_cost) || 0;
    const hasAttachments = (tp.attachmentBreakdowns || []).length > 0;
    const delta = actual - est;
    let deltaCell;
    if (!hasAttachments) {
      deltaCell = `<span style="color:var(--text-muted)">—</span>`;
    } else if (delta < 0) {
      deltaCell = `<span style="color:var(--success)">-${fmt(Math.abs(delta))}</span>`;
    } else if (delta > 0) {
      deltaCell = `<span style="color:var(--danger)">+${fmt(delta)}</span>`;
    } else {
      deltaCell = `<span>€0.00</span>`;
    }

    // Attachment sub-rows (indented)
    const attachRows = (tp.attachmentBreakdowns || []).map(ab => {
      const plate = (p.test_print_plates || []).find(pl => pl.id === ab.plateId) || {};
      const printerOpts = '<option value="">--</option>' + printers.map(pr => `<option value="${pr.id}" ${pr.id == plate.printer_id ? 'selected' : ''}>${esc(pr.name)}</option>`).join('');
      const materialOpts = '<option value="">--</option>' + materials.map(m => `<option value="${m.id}" ${m.id == plate.material_id ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
      const timeGramsCaption = (ab.print_time_minutes != null || ab.plastic_grams != null) ? `<span style="font-size:11px;color:var(--text-muted)">${fmtTime(ab.print_time_minutes || 0)} · ${fmtGrams(ab.plastic_grams || 0)}</span>` : '';
      const dlLink = ab.file_id ? `<a href="/api/files/${ab.file_id}/download" title="Download ${esc(ab.filename || 'file')}" style="display:inline-flex;align-items:center;color:var(--text-muted)" target="_blank"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg></a>` : '';
      const preVal  = ab.pre_processing_minutes  ?? 0;
      const postVal = ab.post_processing_minutes ?? 0;
      return `<tr style="background:var(--surface-hover);font-size:12px">
        <td style="padding-left:24px;color:var(--text-muted)">${esc(ab.name || plate.name || 'Attached .3mf')} ${dlLink}</td>
        <td>${timeGramsCaption}</td>
        <td class="num">${fmt(ab.totalPlateCost)}</td>
        <td><select class="inline-input" onchange="patchPlateField(${p.id}, ${ab.plateId}, 'printer_id', parseInt(this.value) || null)">${printerOpts}</select></td>
        <td><select class="inline-input" onchange="patchPlateField(${p.id}, ${ab.plateId}, 'material_id', parseInt(this.value) || null)">${materialOpts}</select></td>
        <td><input type="number" class="inline-input num" min="0" step="1" value="${preVal}" style="width:52px" onchange="patchPlateField(${p.id}, ${ab.plateId}, 'pre_processing_minutes', Math.max(0, parseFloat(this.value) || 0))"></td>
        <td><input type="number" class="inline-input num" min="0" step="1" value="${postVal}" style="width:52px" onchange="patchPlateField(${p.id}, ${ab.plateId}, 'post_processing_minutes', Math.max(0, parseFloat(this.value) || 0))"></td>
        <td></td>
        <td style="white-space:nowrap"><button class="btn-icon" title="Remove attachment" onclick="deleteTestPrintAttachment(${p.id}, ${ab.plateId})">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button></td>
      </tr>`;
    }).join('');

    // Attach .3mf button (hidden for orphans)
    const attachBtn = tp.isOrphan ? '' : `<tr style="background:var(--surface-hover)">
      <td colspan="9" style="padding-left:24px">
        <label class="btn btn-sm" style="cursor:pointer;font-size:11px">
          + Attach .3mf
          <input type="file" accept=".3mf" style="display:none" onchange="attachTestPrint3mf(${p.id}, ${tp.id}, this)">
        </label>
      </td>
    </tr>`;

    if (tp.isOrphan) {
      // Orphan: read-only, delete via existing deleteTestPrint on the plate
      const plateId = tp.orphanPlateId || (tp.attachmentBreakdowns?.[0]?.plateId);
      return `<tr>
        <td><span style="color:var(--text-muted)">${esc(tp.description)}</span></td>
        <td class="num" style="color:var(--text-muted)">—</td>
        <td class="num">${fmt(actual)}</td>
        <td></td>
        <td></td>
        <td></td>
        <td></td>
        <td>${deltaCell}</td>
        <td>${plateId ? `<button class="btn-icon" title="Delete" onclick="deleteTestPrint(${plateId}, ${p.id})">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>` : ''}</td>
      </tr>${attachRows}`;
    }

    return `<tr>
      <td><input type="text" class="eh-input" value="${esc(tp.description || '')}" maxlength="200"
        onblur="patchTestPrint(${p.id}, ${tp.id}, 'description', this.value)"></td>
      <td class="num"><input type="number" class="eh-input num" min="0" step="0.01" value="${est}"
        onblur="patchTestPrint(${p.id}, ${tp.id}, 'estimated_cost', parseFloat(this.value) || 0)"></td>
      <td class="num">${fmt(actual)}</td>
      <td></td>
      <td></td>
      <td></td>
      <td></td>
      <td>${deltaCell}</td>
      <td><button class="btn-icon" title="Delete" onclick="deleteTestPrintEntry(${p.id}, ${tp.id})">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button></td>
    </tr>${attachRows}${attachBtn}`;
  }).join('');

  // ── Design extras rows ───────────────────────────────────────────────
  const deRows = designExtrasItems.map((e, i) => {
    return `<tr data-de-row="${i}">
      <td class="eh-desc"><input type="text" class="eh-input de-input-desc" value="${esc(e.description || '')}" maxlength="200"
        onchange="commitDesignExtras(${p.id})"></td>
      <td class="eh-rate num"><input type="number" class="eh-input num" min="0" step="0.01" value="${Number(e.amount) || 0}"
        onchange="commitDesignExtras(${p.id})"></td>
      <td class="eh-action"><button class="btn-icon" title="Remove" onclick="removeDesignExtraRow(${p.id}, ${i})">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
      </button></td>
    </tr>`;
  }).join('');

  return `<div class="extras-section" data-design-cost-panel="${p.id}">
    <div class="extras-section-header"><h3>Setup &amp; Design</h3></div>

    ${notesBlock}
    ${invoicedSeparatelyBlock}

    <h4 style="font-size:13px;margin:8px 0 4px;color:var(--text-muted)">Design Hours</h4>
    <div data-design-hours-panel="${p.id}">
      ${designHoursItems.length > 0 ? `<div class="plates-table-wrap"><table class="ec-table">
        <thead><tr><th>Description</th><th>Hours (billed)</th><th>Rate (${currSym}/h) (excl. VAT)</th><th>Subtotal</th><th>Actual</th><th>Δ</th><th></th></tr></thead>
        <tbody>${dhRows}</tbody>
        <tfoot><tr><td colspan="3" style="text-align:right;font-weight:600">Subtotal</td><td class="num" style="font-weight:700">${fmt(dc.designHoursSubtotal || 0)}</td><td colspan="3"></td></tr></tfoot>
      </table></div>` : '<p style="color:var(--text-muted);font-size:13px;padding:4px 0">No design hours added yet.</p>'}
      <div class="ec-add-row">
        <button class="btn btn-sm btn-primary" onclick="addDesignHourRow(${p.id}, ${safeDesignRate})">+ Add row</button>
      </div>
    </div>

    <h4 style="font-size:13px;margin:12px 0 4px;color:var(--text-muted)">Test Prints</h4>
    ${testPrintsList.length > 0 ? `<div class="plates-table-wrap"><table class="ec-table">
      <thead><tr><th>Description</th><th>Estimated (${currSym}) (excl. VAT)</th><th>Actual (${currSym})</th><th>Printer</th><th>Material</th><th>Pre (min)</th><th>Post (min)</th><th>Δ</th><th></th></tr></thead>
      <tbody>${tpRows}</tbody>
      <tfoot><tr><td style="text-align:right;font-weight:600">Subtotal (estimated)</td><td class="num" style="font-weight:700">${fmt(dc.testPrintsSubtotal || 0)}</td><td colspan="7"></td></tr></tfoot>
    </table></div>` : '<p style="color:var(--text-muted);font-size:13px;padding:4px 0">No test prints added yet.</p>'}
    <div class="ec-add-row">
      <button class="btn btn-sm btn-primary" onclick="addTestPrint(${p.id})">+ Add test print</button>
      <!-- uploadTestPrint is deprecated — use addTestPrint + attachTestPrint3mf instead -->
    </div>

    <h4 style="font-size:13px;margin:12px 0 4px;color:var(--text-muted)">Other Setup &amp; Design Costs</h4>
    <div data-design-extras-panel="${p.id}">
      ${designExtrasItems.length > 0 ? `<div class="plates-table-wrap"><table class="ec-table">
        <thead><tr><th>Description</th><th>Amount (${currSym}) (excl. VAT)</th><th></th></tr></thead>
        <tbody>${deRows}</tbody>
        <tfoot><tr><td style="text-align:right;font-weight:600">Subtotal</td><td class="num" style="font-weight:700">${fmt(dc.extrasSubtotal || 0)}</td><td></td></tr></tfoot>
      </table></div>` : '<p style="color:var(--text-muted);font-size:13px;padding:4px 0">No extra design costs added yet.</p>'}
      <div class="ec-add-row">
        <button class="btn btn-sm btn-primary" onclick="addDesignExtraRow(${p.id})">+ Add row</button>
      </div>
    </div>

    <div style="margin-top:12px;padding:10px;background:var(--bg);border-radius:6px;border:1px solid var(--border)">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <span style="font-weight:600">Setup &amp; Design Total (one-time, excl. VAT)</span>
        <span style="font-size:18px;font-weight:700">${fmt(dc.designTotal || 0)}</span>
      </div>
    </div>
  </div>`;
}

async function commitDesignHours(projectId) {
  const panel = document.querySelector(`[data-design-hours-panel="${projectId}"]`);
  if (!panel) return;
  const rows = panel.querySelectorAll('tbody tr[data-dh-row]');
  const items = [];
  let order = 0;
  for (const row of rows) {
    const desc = row.querySelector('.dh-input-desc')?.value || '';
    const hoursStr = row.querySelector('.dh-input-hours')?.value || '0';
    const rateStr  = row.querySelector('.eh-rate .eh-input')?.value || '0';
    const parsedHours = parseHoursMinutes(hoursStr);
    const actualStr = row.querySelector('.dh-input-actual')?.value?.trim() || '';
    const parsedActual = actualStr === '' ? null : parseHoursMinutes(actualStr);
    items.push({
      description: desc,
      hours: Number.isFinite(parsedHours) ? parsedHours : 0,
      hourly_rate: parseFloat(rateStr) || 0,
      actual_hours: (parsedActual !== null && Number.isFinite(parsedActual)) ? parsedActual : null,
      sort_order: order++,
    });
  }
  await PUT(`/api/projects/${projectId}/design-hours`, items);
  await reloadSingleProject(projectId);
}

async function addDesignHourRow(projectId, defaultRate) {
  const p = findProject(projectId);
  if (!p) return;
  const existing = (p.design_hours || []).map((e, i) => ({
    description: e.description,
    hours: Number(e.hours) || 0,
    hourly_rate: Number(e.hourly_rate) || 0,
    actual_hours: e.actual_hours ?? null,
    sort_order: e.sort_order ?? i,
  }));
  existing.push({
    description: 'Design work',
    hours: 1,
    hourly_rate: Number.isFinite(defaultRate) ? defaultRate : 65,
    actual_hours: null,
    sort_order: existing.length,
  });
  await PUT(`/api/projects/${projectId}/design-hours`, existing);
  await reloadSingleProject(projectId);
  const panel = document.querySelector(`[data-design-hours-panel="${projectId}"]`);
  const rows = panel?.querySelectorAll('tbody tr[data-dh-row]') || [];
  const last = rows[rows.length - 1];
  const input = last?.querySelector('.dh-input-desc');
  if (input) { input.focus(); input.select(); }
}

async function removeDesignHourRow(projectId, idx) {
  const p = findProject(projectId);
  if (!p) return;
  const items = (p.design_hours || []).map((e, i) => ({
    description: e.description,
    hours: Number(e.hours) || 0,
    hourly_rate: Number(e.hourly_rate) || 0,
    actual_hours: e.actual_hours ?? null,
    sort_order: e.sort_order ?? i,
  }));
  if (idx < 0 || idx >= items.length) return;
  items.splice(idx, 1);
  items.forEach((e, i) => { e.sort_order = i; });
  await PUT(`/api/projects/${projectId}/design-hours`, items);
  await reloadSingleProject(projectId);
}

async function commitDesignExtras(projectId) {
  const panel = document.querySelector(`[data-design-extras-panel="${projectId}"]`);
  if (!panel) return;
  const rows = panel.querySelectorAll('tbody tr[data-de-row]');
  const items = [];
  let order = 0;
  for (const row of rows) {
    const desc = row.querySelector('.de-input-desc')?.value || '';
    const amount = parseFloat(row.querySelector('.eh-input.num')?.value) || 0;
    items.push({ description: desc, amount, sort_order: order++ });
  }
  await PUT(`/api/projects/${projectId}/design-extras`, items);
  await reloadSingleProject(projectId);
}

async function addDesignExtraRow(projectId) {
  const p = findProject(projectId);
  if (!p) return;
  const existing = (p.design_extras || []).map((e, i) => ({
    description: e.description,
    amount: Number(e.amount) || 0,
    sort_order: e.sort_order ?? i,
  }));
  existing.push({ description: 'Extra cost', amount: 0, sort_order: existing.length });
  await PUT(`/api/projects/${projectId}/design-extras`, existing);
  await reloadSingleProject(projectId);
  const panel = document.querySelector(`[data-design-extras-panel="${projectId}"]`);
  const rows = panel?.querySelectorAll('tbody tr[data-de-row]') || [];
  const last = rows[rows.length - 1];
  const input = last?.querySelector('.de-input-desc');
  if (input) { input.focus(); input.select(); }
}

async function removeDesignExtraRow(projectId, idx) {
  const p = findProject(projectId);
  if (!p) return;
  const items = (p.design_extras || []).map((e, i) => ({
    description: e.description,
    amount: Number(e.amount) || 0,
    sort_order: e.sort_order ?? i,
  }));
  if (idx < 0 || idx >= items.length) return;
  items.splice(idx, 1);
  items.forEach((e, i) => { e.sort_order = i; });
  await PUT(`/api/projects/${projectId}/design-extras`, items);
  await reloadSingleProject(projectId);
}

async function uploadTestPrint(projectId, input) {
  const file = input?.files?.[0];
  if (!file) return;
  if (input.value) input.value = '';

  if (!file.name.toLowerCase().endsWith('.3mf')) {
    await showAlert({ title: 'Invalid file', message: 'Only .3mf files are allowed for test prints.' });
    return;
  }

  const buf = await file.arrayBuffer();
  const res = await fetch(`/api/projects/${projectId}/test-print`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': file.name },
    body: buf,
  });
  if (res.status === 401) { window.location.replace('/login'); return; }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    await showAlert({ title: 'Upload failed', message: e.error || 'Upload failed' });
    return;
  }
  await reloadSingleProject(projectId);
}

async function deleteTestPrint(plateId, projectId) {
  // Delete the plate (cascades to project_files via ON DELETE CASCADE)
  const confirmed = await showConfirm({ title: 'Delete test print', message: 'Remove this test print?' });
  if (!confirmed) return;
  await DEL(`/api/projects/${projectId}/plates/${plateId}`);
  await reloadSingleProject(projectId);
}

/* ================================================================== */
/*  Test prints CRUD (project_test_prints)                             */
/* ================================================================== */
async function addTestPrint(projectId) {
  await POST(`/api/projects/${projectId}/test-prints`, { description: 'Test print', estimated_cost: 0 });
  await reloadSingleProject(projectId);
}

async function patchTestPrint(projectId, tpId, field, value) {
  await PATCH(`/api/projects/${projectId}/test-prints/${tpId}`, { [field]: value });
  await reloadSingleProject(projectId);
}

async function deleteTestPrintEntry(projectId, tpId) {
  const confirmed = await showConfirm({ title: 'Delete test print', message: 'Remove this test print and all attached .3mf files?' });
  if (!confirmed) return;
  await DEL(`/api/projects/${projectId}/test-prints/${tpId}`);
  await reloadSingleProject(projectId);
}

async function attachTestPrint3mf(projectId, tpId, input) {
  const file = input?.files?.[0];
  if (!file) return;
  if (input.value) input.value = '';

  if (!file.name.toLowerCase().endsWith('.3mf')) {
    await showAlert({ title: 'Invalid file', message: 'Only .3mf files are allowed.' });
    return;
  }

  const buf = await file.arrayBuffer();
  const res = await fetch(`/api/projects/${projectId}/test-prints/${tpId}/attach`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': file.name },
    body: buf,
  });
  if (res.status === 401) { window.location.replace('/login'); return; }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    await showAlert({ title: 'Upload failed', message: e.error || 'Upload failed' });
    return;
  }
  await reloadSingleProject(projectId);
}

async function deleteTestPrintAttachment(projectId, plateId) {
  const confirmed = await showConfirm({ title: 'Remove .3mf', message: 'Remove this 3MF attachment from the test print?' });
  if (!confirmed) return;
  await DEL(`/api/projects/${projectId}/plates/${plateId}`);
  await reloadSingleProject(projectId);
}

/* ================================================================== */
/*  Extra costs table                                                  */
/* ================================================================== */
function renderExtrasSection(p) {
  const allItems = extraCostItems || [];
  const pExtras = {};
  (p.extras || []).forEach(e => { pExtras[e.extra_cost_id] = e; });
  const activeItems = allItems.filter(eci => pExtras[eci.id]?.quantity > 0);
  const availableItems = allItems.filter(eci => !pExtras[eci.id] || pExtras[eci.id].quantity === 0);
  // effective_quantity comes from the server (resolves order-quantity-linked lines).
  const effQty = e => Number(e?.effective_quantity ?? e?.quantity) || 0;
  const orderQty = Number(p.items_per_set) > 0 ? Number(p.items_per_set) : 1;
  const total = activeItems.reduce((s, eci) => s + eci.price_excl_vat * effQty(pExtras[eci.id]), 0);

  const rows = activeItems.map(eci => {
    const qty = pExtras[eci.id]?.quantity || 0;
    const linked = !!pExtras[eci.id]?.scales_with_order;
    const lineTotal = eci.price_excl_vat * effQty(pExtras[eci.id]);
    return `<tr>
      <td class="ec-name">${esc(eci.name)}</td>
      <td class="ec-price num">${fmt(eci.price_excl_vat)}</td>
      <td class="ec-qty"><div class="ec-qty-line">${linked
        ? `<span class="inline-edit" onfocusout="inlineEditFocusOut(event, w => updateExtraQty(${p.id}, ${eci.id}, w.querySelector('.ie-edit input').value))" onkeydown="inlineEditKey(event)">
            <button type="button" class="ie-view" onclick="inlineEditOpen(this)" title="Ratio: ${Number(qty)} per ordered item &times; ${orderQty} items per set = ${effQty(pExtras[eci.id])} pcs (rounded up). Click to edit.">Ratio ${Number(qty)} &rarr; ${effQty(pExtras[eci.id])}</button>
            <span class="ie-edit"><input type="text" inputmode="decimal" class="ec-qty-input" value="${Number(qty)}" aria-label="Quantity per ordered item" title="Per ordered item. Decimals allowed, comma or point (0,5 = one per two items). Enter saves, Esc cancels."></span>
          </span>`
        : `<input type="number" min="1" class="ec-qty-input" value="${qty}" onchange="updateExtraQty(${p.id}, ${eci.id}, this.value)">`}
        <label class="ec-linked" title="Follow the order quantity: Qty becomes the amount per ordered item, and the total quantity is Qty x ${orderQty} (items per set), rounded up to a whole piece. It adapts automatically when the order quantity changes.">
          <input type="checkbox" ${linked ? 'checked' : ''} onchange="toggleExtraLinked(${p.id}, ${eci.id}, this.checked)"> per item
        </label></div></td>
      <td class="ec-total num">${fmt(lineTotal)}</td>
      <td class="ec-action"><button class="btn-icon" title="Remove" onclick="updateExtraQty(${p.id}, ${eci.id}, 0)">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
      </button></td></tr>`;
  });

  const addSelect = availableItems.length > 0 ? `
    <div class="ec-add-row">
      <select id="ec-add-select-${p.id}" class="ec-add-select">
        <option value="">Add supply...</option>
        ${availableItems.map(eci => `<option value="${eci.id}">${esc(eci.name)} (${fmt(eci.price_excl_vat)})</option>`).join('')}
      </select>
      <button class="btn btn-sm btn-primary" onclick="addExtraFromSelect(${p.id})">Add</button>
    </div>` : '';

  // ── Custom one-off lines (project-specific, not saved to the supplies catalog) ──
  const customLines = (p.custom_lines || []).slice().sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id - b.id);
  const customTotal = customLines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const clRows = customLines.map((l, i) => `<tr data-cl-row="${i}">
    <td class="ec-name"><input type="text" class="eh-input cl-input-label" value="${esc(l.label || '')}" maxlength="200" onchange="commitCustomLines(${p.id})"></td>
    <td class="ec-total num"><input type="number" class="eh-input num" min="0" step="0.01" value="${Number(l.amount) || 0}" onchange="commitCustomLines(${p.id})"></td>
    <td class="ec-action"><button class="btn-icon" title="Remove" onclick="removeCustomLineRow(${p.id}, ${i})">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
    </button></td></tr>`).join('');

  return `<div class="extras-section" data-extras-panel="${p.id}">
    <div class="extras-section-header"><h3>Supplies &amp; Packaging</h3><span class="ec-total-badge">Total (excl. VAT): ${fmt(total)}</span></div>
    ${activeItems.length > 0 ? `<div class="plates-table-wrap"><table class="ec-table">
      <thead><tr><th>Item</th><th>Unit Price (excl. VAT)</th><th>Qty</th><th>Total</th><th></th></tr></thead>
      <tbody>${rows.join('')}</tbody>
      <tfoot><tr><td colspan="3" style="text-align:right;font-weight:600">Total excl. VAT</td><td class="num" style="font-weight:700">${fmt(total)}</td><td></td></tr></tfoot>
    </table></div>` : '<p style="color:var(--text-muted);font-size:13px;padding:4px 0">No supplies added yet.</p>'}
    ${addSelect}

    <h4 style="font-size:13px;margin:12px 0 4px;color:var(--text-muted)">Custom one-off lines</h4>
    <div data-custom-lines-panel="${p.id}">
      ${customLines.length > 0 ? `<div class="plates-table-wrap"><table class="ec-table">
        <thead><tr><th>Description</th><th>Amount (excl. VAT)</th><th></th></tr></thead>
        <tbody>${clRows}</tbody>
        <tfoot><tr><td style="text-align:right;font-weight:600">Total excl. VAT</td><td class="num" style="font-weight:700">${fmt(customTotal)}</td><td></td></tr></tfoot>
      </table></div>` : '<p style="color:var(--text-muted);font-size:13px;padding:4px 0">No custom lines added yet.</p>'}
      <div class="ec-add-row">
        <button class="btn btn-sm btn-primary" onclick="addCustomLineRow(${p.id})">+ Add custom line</button>
      </div>
    </div>
  </div>`;
}

async function commitCustomLines(projectId) {
  const panel = document.querySelector(`[data-custom-lines-panel="${projectId}"]`);
  if (!panel) return;
  const rows = panel.querySelectorAll('tbody tr[data-cl-row]');
  const items = [];
  let order = 0;
  for (const row of rows) {
    const label = row.querySelector('.cl-input-label')?.value || '';
    const amount = parseFloat(row.querySelector('.eh-input.num')?.value) || 0;
    items.push({ label, amount, sort_order: order++ });
  }
  await PUT(`/api/projects/${projectId}/custom-lines`, items);
  await reloadSingleProject(projectId);
}

async function addCustomLineRow(projectId) {
  const p = findProject(projectId);
  if (!p) return;
  const existing = (p.custom_lines || []).map((e, i) => ({
    label: e.label,
    amount: Number(e.amount) || 0,
    sort_order: e.sort_order ?? i,
  }));
  existing.push({ label: 'Custom line', amount: 0, sort_order: existing.length });
  await PUT(`/api/projects/${projectId}/custom-lines`, existing);
  await reloadSingleProject(projectId);
  const panel = document.querySelector(`[data-custom-lines-panel="${projectId}"]`);
  const rows = panel?.querySelectorAll('tbody tr[data-cl-row]') || [];
  const last = rows[rows.length - 1];
  const input = last?.querySelector('.cl-input-label');
  if (input) { input.focus(); input.select(); }
}

async function removeCustomLineRow(projectId, idx) {
  const p = findProject(projectId);
  if (!p) return;
  const items = (p.custom_lines || []).map((e, i) => ({
    label: e.label,
    amount: Number(e.amount) || 0,
    sort_order: e.sort_order ?? i,
  }));
  if (idx < 0 || idx >= items.length) return;
  items.splice(idx, 1);
  items.forEach((e, i) => { e.sort_order = i; });
  await PUT(`/api/projects/${projectId}/custom-lines`, items);
  await reloadSingleProject(projectId);
}

/* ================================================================== */
/*  Files section                                                      */
/* ================================================================== */
function renderImagesSection(p) {
  const images = p.images || [];
  const thumbs = images.map(img => `
    <div class="image-thumb ${img.is_primary ? 'image-thumb-primary' : ''}" data-image-id="${img.id}">
      <img src="/api/images/${img.id}" alt="${esc(img.filename)}" loading="lazy" draggable="false"
        title="Click to enlarge" onclick="openLightbox(${p.id}, ${img.id})">
      <div class="image-thumb-actions">
        <span class="btn-icon image-drag-handle" title="Drag to reorder">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/></svg>
        </span>
        ${!img.is_primary ? `<button class="btn-icon" title="Set as primary" onclick="setPrimaryImage(${img.id},${p.id})">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
        </button>` : ''}
        <button class="btn-icon" title="Delete" onclick="deleteImage(${img.id},${p.id},event)">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
    </div>`).join('');

  return `<div class="extras-section">
    <div class="extras-section-header"><h3>Images</h3></div>
    <div class="drop-zone" id="image-drop-${p.id}" data-project-id="${p.id}" data-drop-type="image">
      <div class="image-gallery" id="image-gallery-${p.id}" data-project-id="${p.id}">
        ${thumbs}
      </div>
      <div class="drop-zone-hint">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
        Drop images here or <label class="drop-zone-link">browse<input type="file" accept="image/*" style="display:none" onchange="uploadImage(${p.id}, this)" multiple></label>
      </div>
    </div>
  </div>`;
}

/* ================================================================== */
/*  Image lightbox (click a thumbnail to enlarge)                      */
/* ================================================================== */
let _lightboxState = null;

function openLightbox(projectId, imageId) {
  const p = findProject(projectId);
  const imgs = p?.images || [];
  if (!imgs.length) return;
  let idx = imgs.findIndex(im => im.id === imageId);
  if (idx < 0) idx = 0;
  const urls = imgs.map(im => ({ src: `/api/images/${im.id}`, name: im.filename || '' }));

  closeLightbox(); // ensure a single instance

  const overlay = document.createElement('div');
  overlay.className = 'lightbox-overlay';
  overlay.id = 'lightbox-overlay';
  overlay.innerHTML = `
    <button class="lightbox-close" title="Close" aria-label="Close">&times;</button>
    ${urls.length > 1 ? '<button class="lightbox-nav lightbox-prev" title="Previous" aria-label="Previous">&#8249;</button>' : ''}
    <img class="lightbox-img" src="" alt="">
    ${urls.length > 1 ? '<button class="lightbox-nav lightbox-next" title="Next" aria-label="Next">&#8250;</button>' : ''}`;
  document.body.appendChild(overlay);

  _lightboxState = { urls, idx };
  _renderLightbox();

  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeLightbox(); });
  overlay.querySelector('.lightbox-close').addEventListener('click', closeLightbox);
  overlay.querySelector('.lightbox-prev')?.addEventListener('click', (e) => { e.stopPropagation(); _lightboxStep(-1); });
  overlay.querySelector('.lightbox-next')?.addEventListener('click', (e) => { e.stopPropagation(); _lightboxStep(1); });
  document.addEventListener('keydown', _lightboxKeydown);
}

function _renderLightbox() {
  const overlay = document.getElementById('lightbox-overlay');
  if (!overlay || !_lightboxState) return;
  const cur = _lightboxState.urls[_lightboxState.idx];
  const imgEl = overlay.querySelector('.lightbox-img');
  imgEl.src = cur.src;
  imgEl.alt = cur.name;
}

function _lightboxStep(delta) {
  if (!_lightboxState) return;
  const n = _lightboxState.urls.length;
  _lightboxState.idx = (_lightboxState.idx + delta + n) % n;
  _renderLightbox();
}

function _lightboxKeydown(e) {
  if (e.key === 'Escape') closeLightbox();
  else if (e.key === 'ArrowLeft') _lightboxStep(-1);
  else if (e.key === 'ArrowRight') _lightboxStep(1);
}

function closeLightbox() {
  const overlay = document.getElementById('lightbox-overlay');
  if (overlay) overlay.remove();
  document.removeEventListener('keydown', _lightboxKeydown);
  _lightboxState = null;
}

async function extractAndUploadThumbnails(projectId, file3mfBlob) {
  const gallery = document.getElementById(`image-gallery-${projectId}`);
  const placeholderId = 'img-upload-' + Math.random().toString(36).slice(2, 8);
  if (gallery) {
    const ph = document.createElement('div');
    ph.className = 'image-thumb image-thumb-uploading';
    ph.id = placeholderId;
    ph.innerHTML = `<div class="image-upload-spinner"></div><span class="image-upload-label">Extracting 3MF thumbnails...</span>`;
    gallery.appendChild(ph);
  }
  try {
    const buf = await file3mfBlob.arrayBuffer();
    const res = await fetch(`/api/projects/${projectId}/images-from-3mf`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': file3mfBlob.name || '3mf.3mf' },
      body: buf,
    });
    if (res.status === 401) { window.location.replace('/login'); return; }
    if (!res.ok) {
      const ph = document.getElementById(placeholderId);
      if (ph) ph.innerHTML = `<span style="color:var(--danger);font-size:10px">Failed</span>`;
      return;
    }
  } catch {
    const ph = document.getElementById(placeholderId);
    if (ph) ph.innerHTML = `<span style="color:var(--danger);font-size:10px">Failed</span>`;
    return;
  }
  await reloadSingleProject(projectId);
}

async function uploadImage(projectId, input) {
  const files = input.files ? Array.from(input.files) : (input._files || []);
  if (!files.length) return;
  if (input.value) input.value = '';

  for (const file of files) {
    // Show placeholder immediately
    const gallery = document.getElementById(`image-gallery-${projectId}`);
    const placeholderId = 'img-upload-' + Math.random().toString(36).slice(2, 8);
    if (gallery) {
      const ph = document.createElement('div');
      ph.className = 'image-thumb image-thumb-uploading';
      ph.id = placeholderId;
      ph.innerHTML = `<div class="image-upload-spinner"></div><span class="image-upload-label">Processing...</span>`;
      gallery.appendChild(ph);
    }

    let uploadBuffer, uploadName;
    const ext = file.name.split('.').pop().toLowerCase();
    if (['heic', 'heif'].includes(ext)) {
      try {
        const ph = document.getElementById(placeholderId);
        if (ph) ph.querySelector('.image-upload-label').textContent = 'Converting HEIC...';
        if (!window.heic2any) {
          await new Promise((resolve, reject) => {
            const s = document.createElement('script'); s.src = '/heic2any.min.js';
            s.onload = resolve; s.onerror = reject; document.head.appendChild(s);
          });
        }
        const blob = await heic2any({ blob: file, toType: 'image/jpeg', quality: 0.85 });
        uploadBuffer = await blob.arrayBuffer();
        uploadName = file.name.replace(/\.[^.]+$/, '.jpg');
      } catch (e) {
        const ph = document.getElementById(placeholderId);
        if (ph) ph.innerHTML = `<span style="color:var(--danger);font-size:10px">Failed</span>`;
        continue;
      }
    } else {
      uploadBuffer = await file.arrayBuffer();
      uploadName = file.name;
    }

    const ph = document.getElementById(placeholderId);
    if (ph) ph.querySelector('.image-upload-label').textContent = 'Uploading...';

    const res = await fetch(`/api/projects/${projectId}/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': uploadName },
      body: uploadBuffer,
    });
    if (res.status === 401) { window.location.replace('/login'); return; }
  }
  await reloadSingleProject(projectId);
}

async function setPrimaryImage(imageId, projectId) {
  await PATCH(`/api/images/${imageId}/primary`);
  await reloadSingleProject(projectId);
}

async function deleteImage(imageId, projectId, e) {
  const anchor = e?.currentTarget || e?.target || document.body;
  if (!await inlineConfirm('Delete this image?', anchor)) return;
  await DEL(`/api/images/${imageId}`);
  await reloadSingleProject(projectId);
}

/* ================================================================== */
/*  Image reordering — pointer-based drag & drop (mouse + touch)       */
/* ================================================================== */
// Pointer events are used instead of the HTML5 drag API on purpose: HTML5 drag
// does not fire on touch, and the gallery already sits inside a `.drop-zone`
// whose dragover/drop handlers are reserved for file uploads.
let _imgDrag = null;

// The dragged thumb sits under the pointer, so elementFromPoint is useless here.
// Hit-test the siblings directly instead.
function imageDropTarget(drag, x, y) {
  for (const el of drag.gallery.querySelectorAll('.image-thumb[data-image-id]')) {
    if (el === drag.thumb) continue;
    const r = el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return el;
  }
  return null;
}

// A drag on the thumb body ends with a click on the <img>, which would open the
// lightbox. Swallow that one click.
function suppressNextClick() {
  const block = ev => { ev.stopPropagation(); ev.preventDefault(); };
  document.addEventListener('click', block, { capture: true, once: true });
  setTimeout(() => document.removeEventListener('click', block, { capture: true }), 300);
}

document.addEventListener('pointerdown', e => {
  const thumb = e.target.closest?.('.image-thumb[data-image-id]');
  if (!thumb) return;
  const fromHandle = !!e.target.closest('.image-drag-handle');
  // Touch/pen drags start from the handle only — dragging the thumb body there
  // would fight with page scrolling.
  if (!fromHandle && (e.pointerType !== 'mouse' || e.target.closest('.image-thumb-actions'))) return;
  const gallery = thumb.closest('.image-gallery');
  if (!gallery || gallery.querySelectorAll('.image-thumb[data-image-id]').length < 2) return;
  _imgDrag = {
    thumb, gallery,
    projectId: Number(gallery.dataset.projectId),
    pointerId: e.pointerId,
    startX: e.clientX, startY: e.clientY,
    active: false, moved: false,
  };
});

document.addEventListener('pointermove', e => {
  const drag = _imgDrag;
  if (!drag || e.pointerId !== drag.pointerId) return;
  if (!drag.active) {
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 5) return;
    drag.active = true;
    drag.thumb.classList.add('image-thumb-dragging');
    try { drag.thumb.setPointerCapture(drag.pointerId); } catch { /* capture is best-effort */ }
  }
  e.preventDefault();
  const target = imageDropTarget(drag, e.clientX, e.clientY);
  if (!target) return;
  const r = target.getBoundingClientRect();
  const insertBefore = e.clientX < r.left + r.width / 2;
  drag.gallery.insertBefore(drag.thumb, insertBefore ? target : target.nextElementSibling);
  drag.moved = true;
}, { passive: false });

async function endImageDrag(e) {
  const drag = _imgDrag;
  if (!drag || e.pointerId !== drag.pointerId) return;
  _imgDrag = null;
  if (!drag.active) return;
  drag.thumb.classList.remove('image-thumb-dragging');
  try { drag.thumb.releasePointerCapture(drag.pointerId); } catch { /* already released */ }
  suppressNextClick();
  if (!drag.moved) return;
  const order = Array.from(drag.gallery.querySelectorAll('.image-thumb[data-image-id]'))
    .map(el => Number(el.dataset.imageId));
  await PUT(`/api/projects/${drag.projectId}/images/order`, { order });
  await reloadSingleProject(drag.projectId);
}

document.addEventListener('pointerup', endImageDrag);
document.addEventListener('pointercancel', endImageDrag);

function renderFilesSection(p) {
  const files = p.files || [];
  const fileRows = files.map(f => {
    const is3mf = f.filename?.toLowerCase().endsWith('.3mf');
    const isSliced = is3mf && f.is_sliced === 1;
    const isModelFile = is3mf && f.is_sliced === 0;
    return `
    <div class="file-row">
      <svg class="file-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
      <a href="/api/files/${f.id}/download" class="file-name">${esc(f.filename)}</a>
      <span class="file-size">${fmtFileSize(f.size_bytes)}</span>
      ${isModelFile ? `<span class="file-tag" title="Unsliced 3MF — no plates or print data. Slice it first to map plates or schedule a print.">Model file</span>` : ''}
      ${isSliced ? `<button class="btn btn-sm" style="flex-shrink:0" onclick="mapPlatesToFile(${p.id}, ${f.id}, '${esc(f.filename)}')">Map Plates</button>` : ''}
      ${plannerAvailable && isSliced ? `<button class="btn btn-sm" style="flex-shrink:0" onclick="schedulePrint(${p.id}, ${f.id})">Schedule Print</button>` : ''}
      <button class="btn-icon" title="Delete" onclick="deleteFile(${f.id}, ${p.id})">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>`;
  }).join('');

  return `<div class="extras-section">
    <div class="extras-section-header"><h3>Files</h3></div>
    <div class="drop-zone" id="file-drop-${p.id}" data-project-id="${p.id}" data-drop-type="file">
      <div class="file-list" id="file-list-${p.id}">${fileRows}</div>
      <div class="drop-zone-hint">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
        Drop files here or <label class="drop-zone-link">browse<input type="file" accept=".3mf,.stl,.gcode,.scad" style="display:none" onchange="uploadFile(${p.id}, this)" multiple></label>
      </div>
    </div>
  </div>`;
}

/* ================================================================== */
/*  Pricing section                                                    */
/* ================================================================== */
function renderPricingSection(p) {
  const c = p.calculation;
  if (!c || !(p.plates || []).some(pl => !pl.is_test_print)) return '';
  const pr = c.pricing;
  const itemLabel = p.items_per_set > 1 ? `set of ${p.items_per_set}` : 'item';

  // Per-item breakdown: only shown for sets (set size > 1). Single-item view unchanged.
  const setSize = Number(p.items_per_set) || 1;
  const isSet = setSize > 1;
  const pi = (v) => `${fmt((Number(v) || 0) / setSize)} / item`;

  // This is a PRICE HINT, not a colour band — it must track the project's own
  // target or it contradicts the margin badge rendered beside it.
  const greenPct = c.targetMarginPct;
  const vatMult = 1 + (settings.vat_rate || 21) / 100;
  // Margin is measured excl. VAT: price_ex = cost / (1 - margin), then + VAT.
  const denominator = 1 - (greenPct / 100);
  // With setup & design the hint tracks the all-in basis the suggested price is
  // solved on (server-computed, same formula), else the production-cost basis.
  const allInSuggested = pr.suggestedBasis === 'all-in';
  const minPriceForGreen = allInSuggested
    ? (pr.minPriceForTarget || 0)
    : (denominator > 0 ? (pr.productionCost / denominator) * vatMult : 0);

  // Actual price section.
  //
  // The margin badge in THIS block is the one and only entry point for the
  // margin lock, and it is clickable in every state — no price yet, a price
  // with no lock, and locked. The suggested-price margin is display-only: it is
  // itself the output of a margin calculation, so pinning a target onto it
  // would mean a second target for the same project (Dirk 2026-07-22).
  const lock = c.marginLock;
  const isLocked = !!lock?.locked;
  const effPrice = c.effectiveSalesPrice;
  // The lock is on the all-in basis whenever setup & design > 0: say so.
  // A legacy lock (lock.basis === 'production', set before the all-in basis) keeps
  // its production-basis price, so its pin is worded as a production margin; the
  // card's actual profit/margin below stays all-in either way.
  const legacyLock = isLocked && lock.basis === 'production';
  const lockAllInBasis = (c.designCosts?.designTotal || 0) > 0 && !legacyLock;
  const marginWord = lockAllInBasis ? 'All-in margin' : legacyLock ? 'Production margin' : 'Margin';
  const marginWordA = lockAllInBasis ? 'An all-in margin' : legacyLock ? 'A production margin' : 'A margin';
  let actualBlock = '';
  if (isLocked && !effPrice) {
    // Locked but no price can be derived — say why instead of rendering a blank.
    const why = lock.reason === 'no-cost'
      ? 'No production cost yet, so there is nothing to apply the margin to. Add plates to get a price.'
      : lock.reason === null
        ? `${marginWordA} of ${fmtPct(lock.targetPct)} excl. VAT derives a price that rounds to 0.00. Pick a higher margin.`
        : `${marginWordA} of ${fmtPct(lock.targetPct)} excl. VAT is above the ${lock.maxMarginPct}% cap.`;
    actualBlock = `<div class="pricing-block pricing-block--locked">
      <h4>Actual Sales Price (incl. VAT) ${lockBadge(lock)}</h4>
      <div class="big-price" style="opacity:.4">&mdash;</div>
      <div class="sub" style="color:var(--danger)">${why}</div>
      <div class="sub" style="margin-top:4px">${marginWord} excl. VAT: <span class="margin-badge margin-badge--empty margin-badge--editable"
        title="Click to change the locked margin" onclick="promptTargetMargin(${p.id}, ${legacyLock ? 'null, null' : lock.targetPct})">Change target margin</span></div>
    </div>`;
  } else if (c.actualMargin) {
    const am = c.actualMargin;
    // With setup & design the profit/margin here are the all-in figures, same
    // formula as the suggested price (server: calc.calculateActualMargin).
    const amAllIn = am.basis === 'all-in';
    // Always the real computed margin, never the pinned target. The derived
    // price is exact to the cent, so above roughly a euro this equals the
    // target and agrees with the lock badge. On a sub-euro price the half cent
    // an invoice forces is still a few tenths of a point, so a 1.00% lock can
    // read 1.29% here — that gap is real and gets shown, not papered over.
    const marginTitle = amAllIn
      ? (isLocked
        ? `All-in margin excl. VAT (${allInBasisText(p.design_invoiced_separately)}) — click to change the locked margin`
        : `All-in margin excl. VAT (${allInBasisText(p.design_invoiced_separately)}) — click to lock a target margin`)
      : (isLocked
        ? `Margin on the price excl. VAT — click to change the locked margin`
        : `Margin on the price excl. VAT — click to lock a target margin`);
    // A recorded EUR 0 has no revenue, so its 0% is a sentinel, not an invertible
    // lock seed: blank prompt (locking must never silently replace a recorded 0).
    // A legacy production-basis lock seeds from the ALL-IN margin of its current
    // price (full precision), not its stored production pin: accepting the seed
    // re-locks the same price on the all-in basis, so the price cannot jump.
    const storedAllInLock = isLocked && !legacyLock;
    const marginArg = lockPromptArgs(storedAllInLock ? lock.targetPct : (am.actualExclVat > 0 ? am.marginPct : null), storedAllInLock);
    // When unlocked, the price value itself is the edit entry point — clicking
    // it opens the same prompt the margin badge uses. When locked, the price is
    // derived from the margin, so it stays plain and the margin badge is edited.
    const priceEditable = !isLocked;
    actualBlock = `<div class="pricing-block ${isLocked ? 'pricing-block--locked' : ''}">
      <h4>Actual Sales Price (incl. VAT) ${isLocked ? lockBadge(lock) : ''}</h4>
      <div class="big-price${priceEditable ? ' big-price--editable' : ''}"${priceEditable
        ? ` title="Click to change the actual sales price" onclick="promptActualPrice(${p.id}, ${p.actual_sales_price})"` : ''}>${fmt(effPrice)}</div>
      <div class="sub">${fmt(am.actualExclVat)} excl. VAT</div>
      <div class="sub">Profit excl. VAT: ${fmt(am.profitAmount)} <span class="margin-badge ${c.actualIndicator} margin-badge--editable"
        title="${marginTitle}" onclick="promptTargetMargin(${p.id}, ${marginArg})">${fmtPct(am.marginPct)}</span></div>
      ${isLocked ? `<div class="sub" style="opacity:.7">Price is derived from the locked margin and follows cost changes.</div>` : ''}
      ${isSet ? `<div class="sub" style="opacity:.6">${pi(am.actualExclVat)} excl. &middot; ${pi(effPrice)} incl. VAT</div>` : ''}
    </div>`;
  } else {
    // No price and no lock. The margin row still renders so the lock stays
    // reachable here — this block is the only entry point, so without it a
    // project without a sales price could not be locked at all. Seeded with the
    // suggested margin, which is the number the price would otherwise carry.
    actualBlock = `<div class="pricing-block">
      <h4>Actual Sales Price (incl. VAT)</h4>
      <div class="actual-price-wrap">
        <input type="number" class="actual-price-input" value="${p.actual_sales_price ?? ''}"
          placeholder="Enter price..." onchange="updateActualPrice(${p.id}, this.value)" step="0.01" min="0">
      </div>
      <div class="sub" style="margin-top:4px;opacity:.5">Set your selling price to see actual margin</div>
      <div class="sub" style="margin-top:4px">${marginWord} excl. VAT: <span class="margin-badge margin-badge--empty margin-badge--editable"
        title="No sales price yet — click to lock a target margin and let the price follow it"
        onclick="promptTargetMargin(${p.id}, ${lockPromptArgs(allInSuggested ? (pr.suggestedExclVat > 0 ? pr.suggestedMarginPct : null) : pr.suggestedProductionMarginPct, false)})">Lock margin</span></div>
    </div>`;
  }

  // The "All-in value / item" line and the Profit line were removed from this
  // card (Dirk 2026-10-06, task #2290, superseding the 2026-08-31 rule): the
  // Actual / Suggested cards now carry the all-in profit and margin themselves.

  // `designTotal` is an excl. VAT figure — every setup & design input is entered
  // excl. VAT (see the tab's table headers). This card sits directly beside
  // "Actual Sales Price (incl. VAT)", so an unlabelled big number on the other
  // basis reads as addable and is not (Dirk 2026-07-24: 539.83 + 200 is neither
  // basis). Lead with incl. VAT in the same shape as the sales-price card and
  // label both bases. VAT is still applied once, at the end.
  const designExclSet = c.designCosts?.designTotal || 0;
  const designInclSet = designExclSet * vatMult;

  const designCostBlock = p.is_custom && c.designCosts?.designTotal > 0 ? `
    <div class="pricing-block pricing-block--summary">
      <h4>Setup &amp; Design (one-time, incl. VAT)</h4>
      <div class="big-price">${fmt(designInclSet)}</div>
      <div class="sub">${fmt(designExclSet)} excl. VAT</div>
    </div>` : '';

  return `<div class="pricing-section"><div class="pricing-grid">
    <div class="pricing-block">
      <h4>Raw Production Cost (${itemLabel})</h4>
      <div class="big-price">${fmt(pr.productionCost)}</div>
      <div class="sub">excl. VAT, no margins</div>
      ${isSet ? `<div class="sub" style="opacity:.6">${pi(pr.productionCost)}</div>` : ''}
      ${minPriceForGreen > 0 ? `<div class="sub" style="margin-top:4px">Min. for ${greenPct}% ${allInSuggested ? 'all-in ' : ''}margin excl. VAT: <strong>${fmt(minPriceForGreen)}</strong> incl. VAT</div>` : ''}
    </div>
    <div class="pricing-block">
      <h4>Total excl. VAT (basic margins applied)</h4>
      <div class="big-price">${fmt(pr.totalExclVat)}</div>
      <div class="sub" style="opacity:.6">Material/labour/machine margins applied</div>
      ${pr.extraHoursCost > 0 ? `<div class="sub">Extra hours: ${fmt(pr.extraHoursCost)}</div>` : ''}
      <div class="sub">+ VAT (${settings.vat_rate}%): ${fmt(pr.vatAmount)}</div>
      <div class="sub">Total incl. VAT: ${fmt(pr.totalInclVat)}</div>
      ${isSet ? `<div class="sub" style="opacity:.6">${pi(pr.totalExclVat)} excl. &middot; ${pi(pr.totalInclVat)} incl. VAT</div>` : ''}
    </div>
    ${designCostBlock}
    <div class="pricing-block">
      <h4>Suggested Price (incl. VAT)</h4>
      <div class="big-price">${fmt(pr.suggestedPrice)}</div>
      <div class="sub">${fmt(pr.suggestedExclVat)} excl. VAT</div>
      <div class="sub">Profit excl. VAT: ${fmt(pr.suggestedProfitAmount)} <span class="margin-badge ${c.suggestedIndicator}"
        title="${allInSuggested ? `All-in margin excl. VAT (${allInBasisText(p.design_invoiced_separately)})` :'Margin on the price excl. VAT'}">${fmtPct(pr.suggestedMarginPct)}</span></div>
      ${isSet ? `<div class="sub" style="opacity:.6">${pi(pr.suggestedExclVat)} excl. &middot; ${pi(pr.suggestedPrice)} incl. VAT</div>` : ''}
    </div>
    ${actualBlock}
  </div>
  <div style="padding:8px 0 0;text-align:right">
    ${isLocked ? `<button class="btn btn-sm" onclick="setMarginLock(${p.id}, false)">Unlock margin</button>` : ''}
    ${(p.actual_sales_price != null || isLocked) ? `<button class="btn btn-sm" onclick="clearActualPrice(${p.id})">Clear actual price</button>` : ''}
    <button class="btn btn-sm" onclick="openVerifyModal(${p.id})">Verify batch</button>
  </div>
  </div>`;
}

/* ================================================================== */
/*  Project notes (inline editable)                                    */
/* ================================================================== */
function renderProjectNotes(p) {
  return `<div class="project-notes-section">
    <div class="project-notes-label">Notes</div>
    <textarea class="project-notes-input" placeholder="Add project notes..." rows="2"
      onblur="saveProjectNotes(${p.id}, this.value)">${esc(p.notes || '')}</textarea>
  </div>`;
}

async function saveProjectNotes(projectId, value) {
  const p = findProject(projectId);
  if (!p) return;
  if ((p.notes || '') === value) return; // no change
  await PUT(`/api/projects/${projectId}`, {
    name: p.name, customer_name: p.customer_name,
    items_per_set: p.items_per_set, tags: p.tags || '', notes: value || null,
    actual_sales_price: p.actual_sales_price,
  });
  p.notes = value || null; // update local state without full reload
}

async function saveDesignNotes(projectId, value) {
  const p = findProject(projectId);
  if (!p) return;
  if ((p.design_notes || '') === value) return; // no change
  await PUT(`/api/projects/${projectId}`, {
    name: p.name, customer_name: p.customer_name,
    items_per_set: p.items_per_set, tags: p.tags || '', notes: p.notes ?? null,
    actual_sales_price: p.actual_sales_price, design_notes: value || null,
  });
  p.design_notes = value || null; // update local state without full reload
}

/* ================================================================== */
/*  Context menu (project list)                                        */
/* ================================================================== */
function showProjectContextMenu(e, projectId, fromButton) {
  e.preventDefault();
  e.stopPropagation();
  const keyboard = fromButton && e.detail === 0;
  if (!keyboard && (isTouchDevice || window.innerWidth <= 480)) {
    closeContextMenu();
    showProjectBottomSheet(projectId, fromButton ? e.currentTarget.id : undefined);
    return;
  }
  const card = e.currentTarget.closest('.summary-card');
  const trigger = card.querySelector('.project-more');
  const wasOpen = trigger.getAttribute('aria-expanded') === 'true';
  closeContextMenu(fromButton && wasOpen);
  if (fromButton && wasOpen) return;
  const p = findProject(projectId);
  if (!p) return;
  const menu = document.createElement('div');
  menu.className = 'context-menu';
  menu.id = 'context-menu';
  const archiveLabel = p.archived ? 'Unarchive' : 'Archive';
  menu.innerHTML = `
    <button onclick="navigateToProject(${projectId})">Open</button>
    <button onclick="duplicateProject(${projectId})">Duplicate</button>
    <button onclick="closeContextMenu();openProjectModal(${projectId}, '${trigger.id}')">Edit</button>
    <button onclick="toggleArchive(${projectId})">${archiveLabel}</button>
    <button class="danger" onclick="closeContextMenu();deleteProject(${projectId}, '${trigger.id}')">Delete</button>
    ${projectCategoryPicker(p)}`;
  // Keep the popup beside its card in tab order.
  card.after(menu);
  trigger.setAttribute('aria-expanded', 'true');
  const rect = trigger.getBoundingClientRect();
  const x = fromButton ? rect.right : e.clientX;
  const y = fromButton ? rect.bottom : e.clientY;
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8)) + 'px';
  menu.querySelector('button').focus({ preventScroll: true });
}

function closeContextMenu(restoreFocus = false) {
  const menu = document.getElementById('context-menu');
  if (!menu) return;
  const trigger = menu.previousElementSibling.querySelector('.project-more');
  menu.remove();
  trigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus) trigger.focus({ preventScroll: true });
}

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !e.defaultPrevented && document.getElementById('context-menu')) {
    e.preventDefault();
    closeContextMenu(true);
  }
});

for (const event of ['click', 'focusin']) {
  document.addEventListener(event, e => {
    const menu = document.getElementById('context-menu');
    if (menu && !menu.contains(e.target) && !menu.previousElementSibling.contains(e.target)) {
      closeContextMenu();
    }
  });
}

function navigateToProject(id) { closeContextMenu(); navigate(`#/project/${id}`); }

function projectCategoryPicker(project) {
  return `<label class="project-category-picker" onclick="event.stopPropagation()">Category
    <select aria-label="Category" onchange="changeProjectCategory(${project.id}, Number(this.value))">
      ${projectCategories.map(({ id, name }) =>
        `<option value="${id}" ${id === project.category_id ? 'selected' : ''}>${esc(name)}</option>`).join('')}
    </select>
  </label>`;
}

async function changeProjectCategory(projectId, categoryId) {
  closeContextMenu(true);
  hideBottomSheet();
  let updated;
  try {
    updated = await PATCH(`/api/projects/${projectId}/category`, { category_id: categoryId });
  } catch (e) {
    showProjectError('Could not update project category', e.message);
    return;
  }
  if (updated) await reloadProjects();
}

async function toggleArchive(id) {
  closeContextMenu(true);
  let updated;
  try {
    updated = await PATCH(`/api/projects/${id}/archive`);
  } catch (e) {
    showProjectError('Could not update project archive status', e.message);
    return;
  }
  if (updated) await reloadProjects();
}

async function toggleCustomFlag(projectId) {
  const p = findProject(projectId);
  if (p?.is_custom && currentDetailTab === 'design') {
    currentDetailTab = 'print';
  }
  await PATCH(`/api/projects/${projectId}/custom`);
  await reloadSingleProject(projectId);
}

async function toggleDesignInvoicedSeparately(projectId) {
  await PATCH(`/api/projects/${projectId}/design-invoiced-separately`);
  await reloadSingleProject(projectId);
}

function switchDetailTab(tab, projectId) {
  currentDetailTab = tab;
  document.querySelectorAll(`#detail-tabs-${projectId} .tab`)
    .forEach(btn => btn.classList.toggle('active', btn.dataset.dtab === tab));
  document.querySelectorAll('.detail-tab-pane')
    .forEach(pane => pane.classList.toggle('hidden', pane.dataset.pane !== tab));
}

async function duplicateProject(id) {
  closeContextMenu();
  const dup = await POST(`/api/projects/${id}/duplicate`);
  if (dup) {
    projects.unshift(dup);
    navigate(`#/project/${dup.id}`);
  }
}

/* ================================================================== */
/*  Inline plate editing                                               */
/* ================================================================== */
function startInlineEdit(projectId, plateId, field, currentValue, el, type) {
  if (el.querySelector('input, select')) return; // already editing
  const display = el.textContent;
  let input;
  if (type === 'time') {
    const mins = parseFloat(currentValue) || 0;
    const h = Math.floor(mins / 60);
    const m = Math.round(mins % 60);
    input = document.createElement('div');
    input.className = 'inline-time-edit';
    input.innerHTML = `<input type="number" min="0" value="${h}" class="inline-input inline-input-sm">h
      <input type="number" min="0" max="59" value="${m}" class="inline-input inline-input-sm">m`;
    el.textContent = '';
    el.appendChild(input);
    const inputs = input.querySelectorAll('input');
    inputs[0].focus();
    inputs[0].select();
    const save = () => {
      const newH = parseInt(inputs[0].value) || 0;
      const newM = parseInt(inputs[1].value) || 0;
      const newMins = newH * 60 + newM;
      if (newMins !== mins) patchPlateField(projectId, plateId, field, newMins);
      else { el.textContent = display; }
    };
    inputs.forEach(inp => {
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') { el.textContent = display; } });
    });
    inputs[1].addEventListener('blur', e => { if (!input.contains(e.relatedTarget)) save(); });
    inputs[0].addEventListener('blur', e => { if (!input.contains(e.relatedTarget)) save(); });
  } else if (type === 'select-printer') {
    input = document.createElement('select');
    input.className = 'inline-input';
    input.innerHTML = '<option value="">--</option>' + printers.map(pr => `<option value="${pr.id}" ${pr.id == currentValue ? 'selected' : ''}>${esc(pr.name)}</option>`).join('');
    el.textContent = '';
    el.appendChild(input);
    input.focus();
    input.addEventListener('change', () => patchPlateField(projectId, plateId, field, parseInt(input.value) || null));
    input.addEventListener('blur', () => { el.textContent = display; });
  } else if (type === 'select-material') {
    input = document.createElement('select');
    input.className = 'inline-input';
    input.innerHTML = '<option value="">--</option>' + materials.map(m => `<option value="${m.id}" ${m.id == currentValue ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
    el.textContent = '';
    el.appendChild(input);
    input.focus();
    input.addEventListener('change', () => patchPlateField(projectId, plateId, field, parseInt(input.value) || null));
    input.addEventListener('blur', () => { el.textContent = display; });
  } else {
    input = document.createElement('input');
    input.type = 'number';
    input.className = 'inline-input';
    input.value = currentValue;
    input.step = type === 'int' ? '1' : '0.01';
    if (type === 'int') input.min = '1';
    el.textContent = '';
    el.appendChild(input);
    input.focus();
    input.select();
    const save = () => {
      const v = type === 'int' ? parseInt(input.value) : parseFloat(input.value);
      if (v != currentValue && !isNaN(v)) patchPlateField(projectId, plateId, field, v);
      else el.textContent = display;
    };
    input.addEventListener('keydown', e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') el.textContent = display; });
    input.addEventListener('blur', save);
  }
}

async function patchPlateField(projectId, plateId, field, value) {
  await PATCH(`/api/projects/${projectId}/plates/${plateId}`, { [field]: value });
  await reloadSingleProject(projectId);
}

/* ================================================================== */
/*  Tags widget — pure helpers + DOM controller                        */
/* ================================================================== */

// Pure helpers — DOM-free so they can be unit-tested in Node.
function parseTagsString(str) {
  return String(str || '').split(',').map(t => t.trim()).filter(Boolean);
}
function serializePills(pills) {
  return (pills || []).map(t => t.trim()).filter(Boolean).join(', ');
}
function commitPill(pills, raw) {
  const t = String(raw || '').trim();
  if (!t) return pills.slice();
  // Case-insensitive dedupe.
  const lower = t.toLowerCase();
  if (pills.some(p => p.toLowerCase() === lower)) return pills.slice();
  return pills.concat([t]);
}
function removePill(pills, index) {
  if (index < 0 || index >= pills.length) return pills.slice();
  const copy = pills.slice();
  copy.splice(index, 1);
  return copy;
}
function filterSuggestions(allTags, pills, query) {
  const q = String(query || '').toLowerCase().trim();
  const used = new Set((pills || []).map(p => p.toLowerCase()));
  const base = (allTags || []).filter(t => !used.has(t.toLowerCase()));
  if (!q) return base;
  return base.filter(t => t.toLowerCase().includes(q));
}

// DOM controller. Wraps the widget at #proj-tags-widget and exposes get/set.
const tagsWidget = (function createTagsWidget() {
  let pills = [];
  let allTags = [];
  let highlightedIdx = 0;

  function container()   { return document.getElementById('proj-tags-widget'); }
  function pillsEl()     { return document.getElementById('proj-tags-pills'); }
  function entryEl()     { return document.getElementById('proj-tags-entry'); }
  function suggestEl()   { return document.getElementById('proj-tags-suggestions'); }

  function renderPills() {
    const el = pillsEl();
    if (!el) return;
    el.innerHTML = pills.map((t, i) =>
      `<span class="tag-pill-edit" data-pill-idx="${i}">${esc(t)}<button type="button" aria-label="Remove" data-pill-remove="${i}">&times;</button></span>`
    ).join('');
  }

  function renderSuggestions() {
    const el = suggestEl();
    const entry = entryEl();
    if (!el || !entry) return;
    const list = filterSuggestions(allTags, pills, entry.value);
    if (!list.length) { el.hidden = true; el.innerHTML = ''; return; }
    if (highlightedIdx >= list.length) highlightedIdx = 0;
    el.innerHTML = list.map((t, i) =>
      `<li data-suggest-idx="${i}" class="${i === highlightedIdx ? 'active' : ''}">${esc(t)}</li>`
    ).join('');
    el.hidden = false;
  }

  async function refreshCatalog() {
    try { allTags = await GET('/api/tags'); }
    catch { allTags = []; }
  }

  function currentSuggestionList() {
    const entry = entryEl();
    return filterSuggestions(allTags, pills, entry ? entry.value : '');
  }

  function commitFromEntry(value) {
    pills = commitPill(pills, value);
    const entry = entryEl();
    if (entry) entry.value = '';
    highlightedIdx = 0;
    renderPills();
    renderSuggestions();
  }

  function bind() {
    const c = container();
    if (!c || c.dataset.bound === '1') return;
    c.dataset.bound = '1';

    c.addEventListener('click', e => {
      const rm = e.target.closest('[data-pill-remove]');
      if (rm) {
        const idx = parseInt(rm.dataset.pillRemove, 10);
        pills = removePill(pills, idx);
        renderPills();
        renderSuggestions();
        const entry = entryEl();
        if (entry) entry.focus();
        return;
      }
      const sug = e.target.closest('[data-suggest-idx]');
      if (sug) {
        const list = currentSuggestionList();
        const idx = parseInt(sug.dataset.suggestIdx, 10);
        if (list[idx]) commitFromEntry(list[idx]);
        const entry = entryEl();
        if (entry) entry.focus();
        return;
      }
      // Click anywhere inside the widget focuses the entry input.
      if (e.target === c || e.target === pillsEl()) {
        const entry = entryEl();
        if (entry) entry.focus();
      }
    });

    const entry = entryEl();
    if (!entry) return;

    entry.addEventListener('input', () => {
      highlightedIdx = 0;
      renderSuggestions();
    });
    entry.addEventListener('focus', renderSuggestions);
    entry.addEventListener('blur', () => {
      // Delay so suggestion clicks register before we hide the list.
      setTimeout(() => { const el = suggestEl(); if (el) el.hidden = true; }, 150);
    });
    entry.addEventListener('keydown', e => {
      const list = currentSuggestionList();
      if (e.key === 'Enter') {
        e.preventDefault();
        if (list.length && entry.value) {
          commitFromEntry(list[highlightedIdx] || entry.value);
        } else if (entry.value.trim()) {
          commitFromEntry(entry.value);
        }
      } else if (e.key === ',') {
        e.preventDefault();
        if (entry.value.trim()) commitFromEntry(entry.value);
      } else if (e.key === 'Backspace' && entry.value === '' && pills.length) {
        e.preventDefault();
        pills = removePill(pills, pills.length - 1);
        renderPills();
        renderSuggestions();
      } else if (e.key === 'ArrowDown') {
        if (list.length) { e.preventDefault(); highlightedIdx = Math.min(highlightedIdx + 1, list.length - 1); renderSuggestions(); }
      } else if (e.key === 'ArrowUp') {
        if (list.length) { e.preventDefault(); highlightedIdx = Math.max(highlightedIdx - 1, 0); renderSuggestions(); }
      } else if (e.key === 'Escape') {
        const el = suggestEl(); if (el) el.hidden = true;
      }
    });
  }

  return {
    get() { return pills.slice(); },
    set(next) {
      pills = Array.isArray(next) ? next.slice() : [];
      highlightedIdx = 0;
      bind();
      refreshCatalog().then(() => { renderPills(); renderSuggestions(); });
      renderPills();
      renderSuggestions();
    },
  };
})();

/* ================================================================== */
/*  Target margin — guidance + per-project field                       */
/* ================================================================== */

/**
 * Advisory target margins per segment.
 *
 * STATIC REFERENCE CONTENT — not configuration. A snapshot of the 2026-07-22
 * target-margin research (personal-assistant
 * `logs/2026-07-22-printseed-target-margin-research.md`, section 4), converted
 * to the ex-VAT basis this app has measured margin on since that same date:
 *
 *   floor        research 4.1, pin 33% incl-VAT -> 39.9% ex-VAT -> 40%
 *   small runs   research 4.2, pin 40% incl-VAT -> 48.4% ex-VAT -> 48%
 *   one-off      research 4.3, pin 50% incl-VAT -> 60.5% ex-VAT -> 60%
 *   own product  research 4.4, pin 55% incl-VAT -> 66.6% ex-VAT -> 65-70%
 *
 * Deliberately NOT stored in `settings`, NOT editable, and nothing is derived
 * from them. Revisit against the report, not against the code.
 */
const TARGET_MARGIN_GUIDANCE = [
  { segment: 'Floor — any job', target: '40%' },
  { segment: 'Small series', target: '48%' },
  { segment: 'One-off custom / prototyping', target: '60%' },
  { segment: 'Own product (B2C)', target: '65–70%' },
];

function renderTargetMarginGuidance() {
  const rows = TARGET_MARGIN_GUIDANCE.map(g => `
    <tr><td>${esc(g.segment)}</td><td class="reference-target">${esc(g.target)}</td></tr>`).join('');
  return `<div class="reference-block">
    <div class="reference-block-eyebrow">Reference</div>
    <h5>Recommended target margins (excl. VAT)</h5>
    <table>${rows}</table>
    <div class="reference-note">A floor set by cost, not a ceiling — the market may bear more, and
    for a product with no real alternative you should go above it.</div>
    <div class="reference-note">Guidance only: nothing here is a setting, and editing the fields
    above does not change these numbers.</div>
  </div>`;
}

/**
 * Warn — never block — when a project target sits under the global floor.
 *
 * Such a project has an empty orange band: everything below the floor is red
 * regardless of its own target, so the target stops meaning anything until it is
 * raised above the floor. Dirk may still have a reason, so this is a hint.
 */
function targetMarginHint(targetPct, lowestPct) {
  const t = Number(targetPct);
  const low = Number(lowestPct);
  if (!Number.isFinite(t) || !Number.isFinite(low)) return null;
  if (t >= low) return null;
  return `Below the lowest target margin (${fmtPct(low)}). Any margin under ${fmtPct(low)} shows red, `
    + `so this project has no orange band until its target is above that floor.`;
}

function updateTargetMarginHint() {
  const input = document.getElementById('proj-target-margin');
  const box = document.getElementById('proj-target-margin-hint');
  if (!input || !box) return;
  const msg = targetMarginHint(parseFloat(input.value), settings.lowest_target_margin_pct || 25);
  box.hidden = !msg;
  box.textContent = msg || '';
}

/* ================================================================== */
/*  Project actions                                                    */
/* ================================================================== */
function openProjectModal(id = null, returnFocusId) {
  editingProjectId = id;
  const p = id ? findProject(id) : null;
  document.getElementById('project-modal-title').textContent = p ? 'Edit Project' : 'New Project';
  document.getElementById('proj-name').value = p?.name || '';
  document.getElementById('proj-customer').value = p?.customer_name || '';
  document.getElementById('proj-items-per-set').value = p?.items_per_set || 1;
  // New projects default to "Parts of one item"; existing ones show their own stored mode.
  document.getElementById('proj-plate-mode').value = p?.plate_mode === 'batch' ? 'batch' : 'parts';
  updatePlateModeHint();
  // A new project starts at the settings default; an existing one always shows
  // its OWN stored target, never the default (changing the default must not
  // move existing projects).
  const tgt = document.getElementById('proj-target-margin');
  if (tgt) {
    // An existing project shows its OWN stored target and nothing else — every
    // project has one since #732, so there is nothing to substitute. Only a NEW
    // project takes the settings default, which is what "seed" means.
    tgt.value = p
      ? (p.target_margin_pct ?? '')
      : (settings.default_target_margin_pct ?? 40);
  }
  const guide = document.getElementById('proj-target-margin-guidance');
  if (guide) guide.innerHTML = renderTargetMarginGuidance();
  updateTargetMarginHint();
  // Seed the tags widget with the project's existing tags (if any).
  tagsWidget.set(parseTagsString(p?.tags || ''));
  openModal('project-modal', returnFocusId);
  document.getElementById('proj-name').focus();
}

function updatePlateModeHint() {
  const mode = document.getElementById('proj-plate-mode').value;
  const el = document.getElementById('proj-plate-mode-hint');
  el.className = 'field-hint field-hint--info';
  el.textContent = PlateModeText.modeHelp(mode);
}

// The edit modal has no inputs for actual_sales_price or notes, so a PUT has to
// carry the stored values through untouched. Returns null when the project can't
// be resolved — the caller must abort, because sending nulls wipes both fields.
// `??` not `||`: a sales price of exactly 0 is real data, not absence.
function preservedProjectFields(existing) {
  if (!existing) return null;
  return {
    actual_sales_price: existing.actual_sales_price ?? null,
    notes: existing.notes ?? null,
  };
}

document.getElementById('btn-save-project').addEventListener('click', async () => {
  const data = {
    name: document.getElementById('proj-name').value.trim(),
    customer_name: document.getElementById('proj-customer').value.trim() || null,
    items_per_set: parseInt(document.getElementById('proj-items-per-set').value) || 1,
    plate_mode: document.getElementById('proj-plate-mode').value === 'batch' ? 'batch' : 'parts',
    tags: serializePills(tagsWidget.get()),
  };
  const targetRaw = document.getElementById('proj-target-margin')?.value;
  const targetNum = parseFloat(String(targetRaw ?? '').replace(',', '.'));
  // The `max=` attribute alone does not hold: this handler reads `.value`
  // without consulting the field's validity, so a typed 150 would be sent and
  // stored (the server rejects it too, this is the readable half).
  if (Number.isFinite(targetNum) && targetNum >= MAX_MARGIN_PCT) {
    await showAlert({
      title: 'Target margin too high',
      message: `The target margin must be below ${MAX_MARGIN_PCT}%. Margin is profit as a share of the selling price, `
        + `so ${MAX_MARGIN_PCT}% would mean an infinite price. A markup on cost converts: 150% markup = 60% margin.`,
    });
    return;
  }
  if (Number.isFinite(targetNum)) data.target_margin_pct = targetNum;
  if (!data.name) return;
  if (editingProjectId) {
    const preserved = preservedProjectFields(findProject(editingProjectId));
    if (!preserved) {
      await showAlert({
        title: 'Could not save',
        message: 'This project is no longer loaded, so saving now would clear its actual sales price and notes. Reload the page and try again.',
      });
      return;
    }
    Object.assign(data, preserved);
    await PUT(`/api/projects/${editingProjectId}`, data);
    closeModal('project-modal');
    await reloadSingleProject(editingProjectId);
  } else {
    const created = await POST('/api/projects', data);
    closeModal('project-modal');
    if (created) {
      projects.unshift(created);
      navigate(`#/project/${created.id}`);
    }
  }
});

async function deleteProject(id, returnFocusId) {
  // Centered dialog — inline popover isn't reliable from context menus.
  if (!await showConfirm({ title: 'Delete project?', message: 'This will remove the project and all its plates. This cannot be undone.', okText: 'Delete' })) {
    if (returnFocusId) document.getElementById(returnFocusId)?.focus({ preventScroll: true });
    return;
  }
  // Remove from UI immediately
  projects = projects.filter(p => p.id !== id);
  if (detachedProject && detachedProject.id === id) detachedProject = null;
  window.location.hash = '#/';
  render();
  // Delete in background
  DEL(`/api/projects/${id}`);
}

async function updateActualPrice(projectId, value) {
  const p = findProject(projectId);
  if (!p) return;
  await PUT(`/api/projects/${projectId}`, {
    name: p.name, customer_name: p.customer_name,
    items_per_set: p.items_per_set, tags: p.tags || '', notes: p.notes || null,
    actual_sales_price: value ? parseFloat(value) : null,
  });
  await reloadSingleProject(projectId);
}

/* ================================================================== */
/*  Margin lock                                                        */
/* ================================================================== */
// Visible marker that the percentage — not the price — is the driving figure.
// What the all-in margin is measured against, per the project's toggle (HTML-safe).
// Absorbed: design is part of the cost base. Invoiced separately: design is billed
// on top and counted in revenue (profit = R + D - P over R + D), not added to cost.
function allInBasisText(separately) {
  return separately
    ? 'setup &amp; design invoiced on top, counted in revenue'
    : 'production cost + setup &amp; design';
}

function lockBadge(lock) {
  const legacy = lock.basis === 'production';
  const title = legacy
    ? `Margin locked at ${fmtPct(lock.targetPct)} of production cost excl. VAT (set before the all-in basis; price unchanged) — the price follows the margin`
    : `Margin locked at ${fmtPct(lock.targetPct)} excl. VAT — the price follows the margin`;
  return `<span class="lock-badge" title="${title}">
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>
    ${fmtPct(lock.targetPct)} locked</span>`;
}

async function setMarginLock(projectId, locked, lockedPct) {
  const body = { locked };
  // The LOCK's own pin — never the project's target_margin_pct (task #736).
  if (lockedPct != null) body.locked_margin_pct = lockedPct;
  const res = await PATCH(`/api/projects/${projectId}/margin-lock`, body);
  await reloadSingleProject(projectId);
  return res;
}

// Hard cap on a pinnable margin — mirrors calc.js `MAX_MARGIN_PCT`. An
// exclusive bound: at 100% the derived price is infinite (price = cost / (1 -
// margin)), above it negative. Not a house rule, and not a markup ceiling.
const MAX_MARGIN_PCT = 100;

// Seed for the "Lock margin" prompt from the margin on the lock's own basis (all-in
// with setup & design, else production; suggested or actual price). Returns null
// (blank field) when that value is not a number the lock accepts: not finite, or
// >= the cap once rounded to the 2 decimals shown (e.g. zero production cost
// gives 100%). Below -100 IS accepted: invoiced-separately design can need it.
function lockSeedMarginPct(raw) {
  if (!Number.isFinite(raw)) return null;
  // Eligibility on the full-precision value: 99.999 is a valid pin below the cap
  // even though its 2-decimal text rounds to 100.00.
  return raw < MAX_MARGIN_PCT ? raw.toFixed(2) : null;
}

// Args for `promptTargetMargin(id, shown, exact)`. `shown` is the 2-decimal text
// the field displays; `exact` is the full-precision value that is submitted when
// the field is left untouched, so accepting the prefilled seed locks exactly the
// price the margin came from (price inversion is steep near 100%; rounding the
// seed to 2 decimals moved a design-heavy price by EUR 14). Unlocked seeds use
// `lockSeedMarginPct` (always 2 decimals); a stored lock shows its own value
// as-is when it has <= 2 decimals. Both null when the lock cannot take it.
function lockPromptArgs(raw, isStoredLock) {
  const seed = lockSeedMarginPct(raw);
  if (seed === null) return 'null, null';
  if (isStoredLock && Math.abs(raw * 100 - Math.round(raw * 100)) < 1e-9) return `${raw}, ${raw}`;
  return `${seed}, ${raw}`;
}

// Mirror of calc.calculateLockedPrice (incl. VAT, rounded to cents) for the
// prompt only, ALL-IN basis when setup & design > 0: absorbed (P + D) / (1 - m),
// invoiced separately P / (1 - m) - D (clamped at 0). A margin far below -100 is
// finite yet derives a price that rounds to 0.00, which the lock cannot use.
// Null when there is nothing to price (no cost and no design).
function lockDerivedPrice(productionCost, marginPct, vatRate, designTotalExcl = 0, designInvoicedSeparately = false) {
  const cost = Number(productionCost) > 0 ? Number(productionCost) : 0;
  const design = Number(designTotalExcl) > 0 ? Number(designTotalExcl) : 0;
  if (!(cost > 0) && !(design > 0)) return null;
  const divisor = (100 - marginPct) / 100;
  let exVat;
  if (!(design > 0)) exVat = cost / divisor;
  else if (designInvoicedSeparately) exVat = Math.max(0, cost / divisor - design);
  else exVat = (cost + design) / divisor;
  const raw = exVat * (1 + (Number(vatRate) || 0) / 100);
  return Math.round((raw + Number.EPSILON) * 100) / 100;
}

async function promptTargetMargin(projectId, current, exact = null) {
  const maxPct = MAX_MARGIN_PCT;
  const proj = findProject(projectId);
  const lockCost = proj?.calculation?.pricing?.productionCost;
  const lockDesign = proj?.calculation?.designCosts?.designTotal || 0;
  const lockSeparate = !!proj?.design_invoiced_separately;
  const val = await showPrompt({
    title: 'Lock target margin',
    message: `Enter the margin you want to hold, measured on the price excl. VAT. ${lockDesign > 0
      ? (lockSeparate
        ? 'Setup & design is invoiced on top of the unit price and counted in revenue, so this is the all-in margin: (revenue + setup & design - production cost) / (revenue + setup & design).'
        : 'Setup & design is absorbed into the unit price, so this is the all-in margin: (revenue - production cost - setup & design) / revenue.')
      : 'The margin is measured against the production cost.'} The sales price is recalculated from it and follows it when costs change. Must be below ${maxPct}% — margin is profit as a share of the selling price, so ${maxPct}% would mean an infinite price.`,
    label: 'Target margin excl. VAT (%)',
    placeholder: '60',
    initialValue: current != null ? String(current) : '',
    validate: v => {
      const t = String(v || '').trim();
      if (!t) return 'Margin is required';
      const n = parseFloat(t.replace(',', '.'));
      if (!isFinite(n)) return 'Enter a valid number';
      if (n >= maxPct) return `Must be below ${maxPct}% — margin is profit as a share of the selling price, so ${maxPct}% is an infinite price. A markup on cost converts: 150% markup = 60% margin.`;
      const derived = lockDerivedPrice(lockCost, n, settings.vat_rate, lockDesign, lockSeparate);
      if (derived !== null && !(Number.isFinite(derived) && derived >= 0.01)) {
        return 'That margin is so far below zero that the derived price rounds to 0.00. Enter a higher margin.';
      }
      return null;
    },
  });
  if (val == null) return;
  const typed = parseFloat(String(val).replace(',', '.'));
  // Untouched prefilled seed -> submit its full-precision source, not the text.
  const useExact = exact != null && current != null && typed === Number(current);
  await setMarginLock(projectId, true, useExact ? Number(exact) : typed);
}

// Full reset — drops the manual price AND the lock in one call.
async function clearActualPrice(projectId) {
  await PATCH(`/api/projects/${projectId}/clear-price`);
  await reloadSingleProject(projectId);
}

async function promptActualPrice(projectId, current) {
  const val = await showPrompt({
    title: 'Actual sales price',
    message: 'Enter the sales price (incl. VAT) you actually charged.',
    label: 'Sales price (incl. VAT)',
    placeholder: '0.00',
    initialValue: current != null ? String(current) : '',
    validate: v => {
      const t = String(v || '').trim();
      if (!t) return 'Price is required';
      const n = parseFloat(t.replace(',', '.'));
      if (!isFinite(n) || n < 0) return 'Enter a valid non-negative number';
      return null;
    },
  });
  if (val !== null) updateActualPrice(projectId, val);
}

/* ================================================================== */
/*  Supplies & Packaging                                               */
/* ================================================================== */
async function addExtraFromSelect(projectId) {
  const sel = document.getElementById(`ec-add-select-${projectId}`);
  const ecId = parseInt(sel?.value);
  if (!ecId) return;
  await updateExtraQty(projectId, ecId, 1);
}

// Qty typed in a supplies row. Order-quantity-linked lines take a decimal ratio
// (comma or point, 0,5 = one per two items); fixed lines stay whole numbers.
// Garbage -> 0 (= remove, same as the old parseInt(...)||0).
function parseExtraQtyInput(raw, linked) {
  if (linked) {
    const v = parsePerUnitInput(raw);
    return Number.isFinite(v) ? v : 0;
  }
  return parseInt(raw, 10) || 0;
}

// Full replace-the-list payload for supplies. Carries every row's scales_with_order
// flag: rebuilding rows from quantity alone would silently un-link the other lines.
function buildExtrasPayload(extras, extraCostId, patch) {
  const current = {};
  (extras || []).forEach(e => {
    current[e.extra_cost_id] = { extra_cost_id: e.extra_cost_id, quantity: e.quantity, scales_with_order: e.scales_with_order ? 1 : 0 };
  });
  current[extraCostId] = { extra_cost_id: extraCostId, quantity: 1, scales_with_order: 0, ...(current[extraCostId] || {}), ...patch };
  return Object.values(current);
}

// Replace-the-list writes of one project run strictly one after another, and each
// rebuilds its payload from the project as it is AFTER the previous write was
// reloaded. Otherwise Qty-then-checkbox (two quick changes) both start from the same
// stale snapshot and the last PUT to land silently discards the other edit.
const _listWriteQueues = new Map();
// A task can reject AFTER its PUT committed (the reload GET failed), leaving the
// in-memory project stale. So when the previous task failed, `refresh` (a reload)
// must succeed before the next task builds a full replacement; if it fails too the
// next task fails without writing.
//
// While a list write is pending its panel is made inert. Queued writes carry state
// captured earlier (a DOM snapshot, a row index), so a second edit made before the
// first one's reload re-renders the panel could be applied on top of a changed list
// (removing the wrong row, resurrecting a removed one). Inert = no overlapping edits;
// the re-render after the reload replaces the panel with a fresh, editable one.
//
// The lock tracks FRESHNESS, not just pending promises: a task that fails (e.g. the
// PUT committed but the reload GET failed) marks the key stale. There is NO automatic
// retry: the panel stays inert and shows "Save state unknown, reload the page" with a
// reload button. A later queued task (already enqueued) still refreshes first and, if
// that succeeds, clears the stale mark. render() re-applies the lock + banner, so an
// unrelated re-render cannot swap in an unlocked panel.
const _listWritePending = new Map();
const _listWriteStale = new Map();      // key -> refresh fn (rendered list may be stale)
function listPanelMatch(key) {
  return /^(extras|extra-hours)-(.+)$/.exec(key);
}
function setListPanelInert(key, on) {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  const m = listPanelMatch(key);
  if (!m) return;
  document.querySelectorAll(`[data-${m[1]}-panel="${m[2]}"]`).forEach(el => { el.inert = on; });
}
// The banner sits OUTSIDE the inert panel (just before it) so its button stays clickable.
function syncListStaleBanner(key) {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  const m = listPanelMatch(key);
  if (!m) return;
  const attr = `[data-list-stale-banner="${key}"]`;
  const stale = _listWriteStale.has(key);
  if (!stale) {
    document.querySelectorAll(attr).forEach(b => { if (b.remove) b.remove(); });
    return;
  }
  document.querySelectorAll(`[data-${m[1]}-panel="${m[2]}"]`).forEach(el => {
    const prev = el.previousElementSibling;
    if (prev && prev.matches && prev.matches(attr)) return;
    if (el.insertAdjacentHTML) {
      el.insertAdjacentHTML('beforebegin', `<div class="list-stale-banner" data-list-stale-banner="${key}" role="alert"><strong>Save state unknown.</strong> Reload the page to see the saved data. <button type="button" class="btn btn-primary" onclick="location.reload()">Reload page</button></div>`);
    }
  });
}
function isListWriteLocked(key) {
  return (_listWritePending.get(key) || 0) > 0 || _listWriteStale.has(key);
}
// Called at the end of render(): freshly rendered panels are editable by default.
function applyListWriteLocks() {
  const keys = new Set([..._listWritePending.keys(), ..._listWriteStale.keys()]);
  keys.forEach(key => {
    if (isListWriteLocked(key)) setListPanelInert(key, true);
    syncListStaleBanner(key);
  });
}
function serializeListWrite(key, fn, refresh) {
  const prev = _listWriteQueues.get(key) || Promise.resolve();
  _listWritePending.set(key, (_listWritePending.get(key) || 0) + 1);
  setListPanelInert(key, true);
  const next = prev.then(() => {}, () => {}).then(async () => {
    if (refresh && _listWriteStale.has(key)) {
      await refresh();
      _listWriteStale.delete(key);
    }
    return fn();
  });
  const settle = (failed) => {
    const n = (_listWritePending.get(key) || 1) - 1;
    _listWritePending.set(key, n);
    if (failed && refresh) _listWriteStale.set(key, refresh);
    else if (!failed) _listWriteStale.delete(key);
    if (n === 0 && !isListWriteLocked(key)) setListPanelInert(key, false);
    syncListStaleBanner(key);
  };
  next.then(() => settle(false), () => settle(true));
  _listWriteQueues.set(key, next);
  return next;
}

function updateExtraQty(projectId, extraCostId, rawQuantity) {
  return serializeListWrite(`extras-${projectId}`, async () => {
    const p = findProject(projectId);
    if (!p) return;
    const row = (p.extras || []).find(e => e.extra_cost_id === extraCostId);
    const quantity = typeof rawQuantity === 'number' ? rawQuantity : parseExtraQtyInput(rawQuantity, !!row?.scales_with_order);
    await PUT(`/api/projects/${projectId}/extras`, buildExtrasPayload(p.extras, extraCostId, { quantity }));
    await reloadSingleProject(projectId);
  }, () => reloadSingleProject(projectId));
}

// Switching a supplies line between "fixed" and "per ordered item" keeps the line's
// TOTAL unchanged at the current order quantity: ON turns qty into a ratio
// (50 fixed at order 50 -> 1 per item), OFF turns the ratio back into the whole
// number of pieces it currently amounts to (rounded up, as calc.js does).
function toggleLinkedPatch(row, linked, itemsPerSet) {
  const orderQty = Number(itemsPerSet) > 0 ? Number(itemsPerSet) : 1;
  const q = Number(row && row.quantity) || 0;
  if (linked) return { scales_with_order: 1, quantity: q / orderQty };
  return { scales_with_order: 0, quantity: Math.ceil(Math.round(q * orderQty * 1e9) / 1e9) };
}

function toggleExtraLinked(projectId, extraCostId, linked) {
  return serializeListWrite(`extras-${projectId}`, async () => {
    const p = findProject(projectId);
    if (!p) return;
    const row = (p.extras || []).find(e => e.extra_cost_id === extraCostId);
    await PUT(`/api/projects/${projectId}/extras`, buildExtrasPayload(p.extras, extraCostId, toggleLinkedPatch(row, linked, p.items_per_set)));
    await reloadSingleProject(projectId);
  }, () => reloadSingleProject(projectId));
}

/* ================================================================== */
/*  File uploads                                                       */
/* ================================================================== */
function uploadFile(projectId, input) {
  const files = Array.from(input.files || []);
  if (!files.length) return;
  input.value = '';

  for (const file of files) {
    // Insert uploading placeholder immediately
    const fileList = document.getElementById(`file-list-${projectId}`);
    if (!fileList) continue;
    // Remove "no files" message if present
    const noFiles = fileList.querySelector('p');
    if (noFiles) noFiles.remove();

    const uploadId = 'upload-' + Math.random().toString(36).slice(2, 8);
    const row = document.createElement('div');
    row.className = 'file-row file-row-uploading';
    row.id = uploadId;
    row.innerHTML = `
      <svg class="file-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
      <span class="file-name" style="color:var(--text-muted)">${esc(file.name)}</span>
      <span class="file-size">${fmtFileSize(file.size)}</span>
      <div class="file-progress"><div class="file-progress-bar" id="${uploadId}-bar"></div></div>
      <span class="file-progress-pct" id="${uploadId}-pct">0%</span>`;
    fileList.appendChild(row);

    // Upload via XHR for progress tracking
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/projects/${projectId}/files`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', file.name);

    xhr.upload.addEventListener('progress', (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.round((e.loaded / e.total) * 100);
      const bar = document.getElementById(`${uploadId}-bar`);
      const label = document.getElementById(`${uploadId}-pct`);
      if (bar) bar.style.width = pct + '%';
      if (label) label.textContent = pct + '%';
    });

    xhr.addEventListener('load', () => {
      if (xhr.status === 401) { window.location.replace('/login'); return; }
      reloadSingleProject(projectId);
    });

    xhr.addEventListener('error', () => {
      const el = document.getElementById(uploadId);
      if (el) el.innerHTML = `<span style="color:var(--danger);font-size:13px">Upload failed: ${esc(file.name)}</span>`;
    });

    xhr.send(file);
  }
}

async function deleteFile(fileId, projectId) {
  await DEL(`/api/files/${fileId}`);
  await reloadSingleProject(projectId);
}

/* ================================================================== */
/*  3MF Import                                                         */
/* ================================================================== */
let import3mfProjectId = null;
let import3mfData = null;
let import3mfFile = null; // { name, buffer }

// Real error for a non-JSON reply (proxy 413/502/504 HTML page, empty body).
function describeNonJsonResponse(status, statusText, body) {
  const text = String(body || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  return `Server returned HTTP ${status}${statusText ? ' ' + statusText : ''}` + (text ? `: ${text}` : ' (empty response)');
}

let import3mfBusy = false;
function import3mf(projectId, input) {
  const file = input.files?.[0];
  if (!file || import3mfBusy) return;
  import3mfBusy = true;
  input.value = '';

  // Show progress in the edit dialog
  document.getElementById('edit-dialog-title').textContent = 'Importing 3MF...';
  document.getElementById('edit-dialog-body').innerHTML = `
    <div style="text-align:center;padding:24px 0">
      <p style="margin-bottom:12px">${esc(file.name)} (${fmtFileSize(file.size)})</p>
      <div class="file-progress" style="width:100%;height:8px;margin:0 auto 8px"><div class="file-progress-bar" id="import-progress-bar"></div></div>
      <span id="import-progress-pct" style="font-size:13px;color:var(--text-muted)">Uploading... 0%</span>
    </div>`;
  document.getElementById('btn-edit-dialog-save').style.display = 'none';
  openModal('edit-dialog');

  const fileBuffer = file;
  import3mfFile = { name: file.name };

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/parse-3mf');
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');

  xhr.upload.addEventListener('progress', e => {
    if (!e.lengthComputable) return;
    const pct = Math.round((e.loaded / e.total) * 100);
    const bar = document.getElementById('import-progress-bar');
    const label = document.getElementById('import-progress-pct');
    if (bar) bar.style.width = pct + '%';
    if (label) label.textContent = pct < 100 ? `Uploading... ${pct}%` : 'Parsing...';
  });

  xhr.addEventListener('load', async () => {
    document.getElementById('btn-edit-dialog-save').style.display = '';
    if (xhr.status === 401) { import3mfBusy = false; window.location.replace('/login'); return; }
    let parsed;
    try { parsed = JSON.parse(xhr.responseText); } catch { import3mfBusy = false; closeModal('edit-dialog'); showAlert({ title: 'Parse failed', message: describeNonJsonResponse(xhr.status, xhr.statusText, xhr.responseText) }); return; }
    if (xhr.status >= 400) { import3mfBusy = false; closeModal('edit-dialog'); showAlert({ title: 'Parse failed', message: 'Failed to parse 3MF: ' + (parsed.error || '') }); return; }
    if (!parsed.plates?.length) { import3mfBusy = false; closeModal('edit-dialog'); showAlert({ title: 'Import 3MF', message: 'No plates found in this 3MF file.' }); return; }
    if (!parsed.sliced) { import3mfBusy = false; closeModal('edit-dialog'); showAlert({ title: 'Import 3MF', message: 'This 3MF is not sliced. Please slice it first.' }); return; }

    // Store raw buffer for later file upload
    import3mfFile.buffer = file; // File blob: streamed from disk on upload, never copied into JS memory
    import3mfBusy = false;
    import3mfProjectId = projectId;
    import3mfData = parsed;
    show3mfPreview(parsed);
  });

  xhr.addEventListener('error', () => {
    import3mfBusy = false;
    showAlert({ title: 'Upload failed', message: 'Network error while uploading.' });
    closeModal('edit-dialog');
  });

  xhr.send(file);
}

function show3mfPreview(parsed) {
  const body = document.getElementById('edit-dialog-body');
  const printerLabel = parsed.printerName ? ` (${parsed.printerName})` : '';
  document.getElementById('edit-dialog-title').textContent = `Import from 3MF — ${parsed.plates.length} plate${parsed.plates.length > 1 ? 's' : ''}${printerLabel}`;

  const rows = parsed.plates.map((pl, i) => {
    const typeInfo = pl.filamentType || 'Unknown';
    const vendorInfo = pl.filamentVendors?.length ? pl.filamentVendors.join(', ') : '';
    const nameDefault = pl.plateName || pl.objects.join(', ') || `Plate ${pl.index}`;

    const thumb = parsed.thumbnails?.[pl.index];
    return `<div class="import-plate-row" data-plate-idx="${i}">
      <div class="import-plate-header">
        <label class="toggle"><input type="checkbox" checked data-import-check="${i}"><span class="toggle-slider"></span></label>
        <strong>Plate ${pl.index}</strong>
        <span style="color:var(--text-muted);font-size:12px">${typeInfo}${vendorInfo ? ` / ${vendorInfo}` : ''}</span>
      </div>
      <div class="form-grid" style="margin-top:8px">
        <div class="form-group import-name-group">
          ${thumb ? `<img src="${thumb}" class="import-plate-thumb" alt="" onclick="this.classList.toggle('expanded')">` : ''}
          <div class="import-name-field"><label>Name</label><input type="text" data-import-name="${i}" value="${esc(nameDefault)}"></div>
        </div>
        <div class="form-group"><label>Print Time</label><span style="font-size:14px;font-weight:600;padding:8px 0;display:block">${fmtTime(pl.printTimeMinutes)}</span></div>
        <div class="form-group"><label>Plastic</label><span style="font-size:14px;font-weight:600;padding:8px 0;display:block">${fmtGrams(pl.weightGrams)}</span></div>
        <div class="form-group"><label>Items per Plate</label><input type="number" min="1" value="${pl.objectCount || 1}" data-import-items="${i}"></div>
        <div class="form-group"></div>
        <div class="form-group"><label>Printer</label><select data-import-printer="${i}">
          <option value="">-- Select --</option>
          ${printers.map(pr => `<option value="${pr.id}">${esc(pr.name)}</option>`).join('')}
        </select></div>
        <div class="form-group"><label>Material</label><select data-import-material="${i}">
          <option value="">-- Select --</option>
          ${materials.map(m => `<option value="${m.id}">${esc(m.name)}${m.color ? ` (${esc(m.color)})` : ''}</option>`).join('')}
        </select></div>
      </div>
      ${pl.filaments.length > 1 ? `<div style="font-size:11px;color:var(--text-muted);margin-top:4px">Filaments: ${pl.filaments.map(f => `${f.color ? `<span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${f.color};vertical-align:middle;margin-right:2px"></span>` : ''}${fmtGrams(f.usedGrams)}`).join(', ')}</div>` : ''}
    </div>`;
  });

  body.innerHTML = `<div class="import-plates-list">${rows.join('')}</div>`;

  // Auto-select printer: fuzzy match by name (ignore spaces, case, "lab")
  if (parsed.printerName) {
    const norm = s => s.toLowerCase().replace(/[\s\-_]+/g, '').replace('lab', '');
    const pNorm = norm(parsed.printerName);
    const matchedPrinter = printers.find(pr => {
      const n = norm(pr.name);
      return pNorm.includes(n) || n.includes(pNorm);
    });
    if (matchedPrinter) {
      for (let i = 0; i < parsed.plates.length; i++) {
        body.querySelector(`[data-import-printer="${i}"]`).value = matchedPrinter.id;
      }
    }
  }

  // Auto-select material per plate: match by filament type
  for (let i = 0; i < parsed.plates.length; i++) {
    const pl = parsed.plates[i];
    if (pl.filamentType && pl.filamentType !== 'Mixed') {
      const matSel = body.querySelector(`[data-import-material="${i}"]`);
      const match = materials.find(m =>
        m.material_type.toLowerCase().includes(pl.filamentType.toLowerCase()) ||
        pl.filamentType.toLowerCase().includes(m.material_type.split(/\s/)[0].toLowerCase())
      );
      if (match) matSel.value = match.id;
    }
  }

  document.getElementById('btn-edit-dialog-save').style.display = '';
  document.getElementById('btn-edit-dialog-save').textContent = 'Import Plates';
  document.getElementById('btn-edit-dialog-save').onclick = () => confirm3mfImport();
  openModal('edit-dialog');
}

let importSaving = false;
async function confirm3mfImport() {
  if (importSaving) return;
  importSaving = true;

  // Disable button and show progress
  const saveBtn = document.getElementById('btn-edit-dialog-save');
  const origText = saveBtn.textContent;
  saveBtn.disabled = true;
  saveBtn.textContent = 'Importing...';

  // Best-effort: enrich color names from filament-manager. Falls back to
  // hexToName when the sibling app is unreachable or has no matching hex.
  const filamentCatalog = await fetchFilamentCatalog().catch(() => []);

  const platesToImport = [];
  for (let i = 0; i < import3mfData.plates.length; i++) {
    const check = document.querySelector(`[data-import-check="${i}"]`);
    if (!check?.checked) continue;
    const pl = import3mfData.plates[i];
    // Build colors from filament data — same catalog-match pattern as
    // the planner-dispatch path below so imported plates carry the
    // branded name/brand instead of a raw ntc fallback.
    const colors = pl.filaments.map(f => {
      const profile = import3mfData.filamentProfiles?.[f.id - 1];
      const hex   = f.color || '#888888';
      const brand = profile?.vendor && profile.vendor !== 'Generic' ? profile.vendor : '';
      const fmMatch = matchFilamentInCatalog({ color: hex, brand, type: f.type }, filamentCatalog);
      return {
        color: hex,
        name: fmMatch?.colorName || hexToName(hex),
        brand: fmMatch?.brand || brand,
        grams: f.usedGrams,   // per-filament grams — enables per-colour Material Required split
      };
    });
    platesToImport.push({
      name: document.querySelector(`[data-import-name="${i}"]`)?.value || `Plate ${pl.index}`,
      print_time_minutes: Math.round(pl.printTimeMinutes),
      plastic_grams: pl.weightGrams,
      items_per_plate: parseInt(document.querySelector(`[data-import-items="${i}"]`)?.value) || 1,
      printer_id: parseInt(document.querySelector(`[data-import-printer="${i}"]`)?.value) || null,
      material_id: parseInt(document.querySelector(`[data-import-material="${i}"]`)?.value) || null,
      source_plate_index: pl.index,
      source_file_id: import3mfFile?.name || null,
      colors,
    });
  }

  if (!platesToImport.length) { saveBtn.disabled = false; saveBtn.textContent = origText; importSaving = false; await showAlert({ title: 'Import 3MF', message: 'No plates selected.' }); return; }

  try {
    saveBtn.textContent = 'Creating plates...';
    await POST(`/api/projects/${import3mfProjectId}/import-3mf`, { plates: platesToImport });

    // ---- Plates are committed from here on. Nothing below may reach the outer
    // catch ("Import failed" + retryable modal would duplicate every plate).
    let uploadError = null;
    // Also upload the 3MF as a project file (with images extraction)
    if (import3mfFile?.buffer) {
      saveBtn.textContent = 'Uploading 3MF file & extracting images...';
      try {
        const upRes = await fetch(`/api/projects/${import3mfProjectId}/files`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': import3mfFile.name },
          body: import3mfFile.buffer,
        });
        if (!upRes.ok) uploadError = describeNonJsonResponse(upRes.status, upRes.statusText, await upRes.text());
      } catch (e) {
        uploadError = e.message || 'network error';
      }
      import3mfFile = null;
    }

    closeModal('edit-dialog');
    let reloadError = null;
    try { await reloadSingleProject(import3mfProjectId); } catch (e) { reloadError = e.message || 'reload failed'; }
    if (uploadError || reloadError) {
      const parts = [];
      if (uploadError) parts.push('storing the 3MF file failed (' + uploadError + ')');
      if (reloadError) parts.push('refreshing the project failed (' + reloadError + '); reload the page to see the plates');
      await showAlert({ title: 'Plates imported, with problems', message: 'The plates were created, but ' + parts.join(' and ') + '. Do not import again.' + (uploadError ? ' Attach the file separately.' : '') });
    }
  } catch (err) {
    await showAlert({ title: 'Import failed', message: err.message });
  } finally {
    importSaving = false;
    saveBtn.disabled = false;
    saveBtn.textContent = origText;
  }
}

/* ================================================================== */
/*  Plate actions                                                      */
/* ================================================================== */
function openPlateModal(projectId, plateId = null) {
  editingPlateProjectId = projectId;
  editingPlateId = plateId;
  const p = findProject(projectId);
  const plate = plateId ? p?.plates?.find(x => x.id === plateId) : null;

  document.getElementById('plate-modal-title').textContent = plate ? 'Edit Plate' : 'Add Plate';
  const printerSel = document.getElementById('plate-printer');
  printerSel.innerHTML = '<option value="">-- Select --</option>' +
    printers.map(pr => `<option value="${pr.id}">${esc(pr.name)}</option>`).join('');
  const matSel = document.getElementById('plate-material');
  matSel.innerHTML = '<option value="">-- Select --</option>' +
    materials.map(m => `<option value="${m.id}">${esc(m.name)}${m.color ? ` (${esc(m.color)})` : ''} - ${fmtWeight(m.roll_weight_g)}</option>`).join('');

  // Override is a parts-mode concept; in batch mode every plate counts once, so hide it.
  const shareGroup = document.getElementById('plate-share-group');
  shareGroup.hidden = p?.plate_mode === 'batch';
  document.getElementById('plate-share-label').textContent = PlateModeText.SHARE_LABEL;
  document.getElementById('plate-share-only').checked = !!plate?.charge_share_only;
  if (plate) {
    document.getElementById('plate-name').value = plate.name || '';
    document.getElementById('plate-hours').value = Math.floor(plate.print_time_minutes / 60);
    document.getElementById('plate-minutes').value = Math.round(plate.print_time_minutes % 60);
    document.getElementById('plate-plastic').value = plate.plastic_grams;
    document.getElementById('plate-items').value = plate.items_per_plate;
    document.getElementById('plate-risk').value = plate.risk_multiplier;
    document.getElementById('plate-waste').value = plate.material_waste_grams;
    document.getElementById('plate-pre').value = plate.pre_processing_minutes;
    document.getElementById('plate-post').value = plate.post_processing_minutes;
    document.getElementById('plate-notes').value = plate.notes || '';
    printerSel.value = plate.printer_id || '';
    matSel.value = plate.material_id || '';
    document.getElementById('plate-colors-editor').innerHTML = renderColorEditor(plate.colors || [], 'plate-colors');
  } else {
    const last = p?.plates?.[p.plates.length - 1];
    document.getElementById('plate-name').value = '';
    document.getElementById('plate-hours').value = 0;
    document.getElementById('plate-minutes').value = 0;
    document.getElementById('plate-plastic').value = 0;
    document.getElementById('plate-items').value = 1;
    document.getElementById('plate-risk').value = last?.risk_multiplier || 1;
    document.getElementById('plate-waste').value = last?.material_waste_grams || 0;
    document.getElementById('plate-pre').value = last?.pre_processing_minutes || 0;
    document.getElementById('plate-post').value = last?.post_processing_minutes ?? 2;
    document.getElementById('plate-notes').value = '';
    printerSel.value = last?.printer_id || '';
    matSel.value = last?.material_id || '';
    document.getElementById('plate-colors-editor').innerHTML = renderColorEditor([], 'plate-colors');
  }
  plateCostBaseline = plate ? PlateModeText.savedCostFields(plate) : null;
  updateShareHelp();
  openModal('plate-modal');
  document.getElementById('plate-name').focus();
}

let plateCostBaseline = null; // cost-driving values from the raw saved plate row (null for a new plate)
function readPlateCostFields() {
  const v = {};
  for (const k of ['hours', 'minutes', 'plastic', 'items', 'risk', 'waste', 'pre', 'post', 'printer', 'material']) {
    v[k] = document.getElementById('plate-' + k).value;
  }
  return PlateModeText.formCostFields(v);
}

/** Live help under the override checkbox, with THIS plate's numbers. */
function updateShareHelp() {
  const p = findProject(editingPlateProjectId);
  const el = document.getElementById('plate-share-help');
  if (!p || !el) return;
  // Same normalisation as calc.js effectiveRunInputs (no parseInt: a legacy REAL
  // #/plate must give the same run count here as at runtime).
  const { set: setSize, ipp } = PlateModeText.runInputs(p.items_per_set, document.getElementById('plate-items').value);
  const pb = editingPlateId
    ? (p.calculation?.plateBreakdowns || []).find(b => b.plateId === editingPlateId) : null;
  const o = { setSize, ipp, fmt: fmtCents };
  // Euro figures describe the SAVED plate: show them only while every cost-driving
  // field in the dialog still equals the saved value (time, plastic, #/plate, risk,
  // waste, processing, printer, material). Any edit -> no stale amounts.
  if (pb && plateCostBaseline && !PlateModeText.costFieldsChanged(plateCostBaseline, readPlateCostFields())) {
    Object.assign(o, PlateModeText.shareCosts(pb, setSize, ipp));
  }
  el.className = 'field-hint field-hint--info';
  el.textContent = PlateModeText.shareHelp(o);
}
['plate-hours', 'plate-minutes', 'plate-plastic', 'plate-items', 'plate-risk', 'plate-waste',
  'plate-pre', 'plate-post', 'plate-printer', 'plate-material'].forEach(id => {
  const el = document.getElementById(id);
  el.addEventListener('input', updateShareHelp);
  el.addEventListener('change', updateShareHelp);
});

document.getElementById('btn-save-plate').addEventListener('click', async () => {
  const hours = parseInt(document.getElementById('plate-hours').value) || 0;
  const mins = parseInt(document.getElementById('plate-minutes').value) || 0;
  const data = {
    name: document.getElementById('plate-name').value.trim() || null,
    print_time_minutes: hours * 60 + mins,
    plastic_grams: parseFloat(document.getElementById('plate-plastic').value) || 0,
    items_per_plate: parseInt(document.getElementById('plate-items').value) || 1,
    risk_multiplier: parseFloat(document.getElementById('plate-risk').value) || 1,
    material_waste_grams: parseFloat(document.getElementById('plate-waste').value) || 0,
    pre_processing_minutes: parseFloat(document.getElementById('plate-pre').value) || 0,
    post_processing_minutes: parseFloat(document.getElementById('plate-post').value) || 0,
    printer_id: parseInt(document.getElementById('plate-printer').value) || null,
    material_id: parseInt(document.getElementById('plate-material').value) || null,
    notes: document.getElementById('plate-notes').value.trim() || null,
    colors: collectColors('plate-colors'),
    charge_share_only: document.getElementById('plate-share-only').checked ? 1 : 0,
  };
  if (editingPlateId) {
    await PUT(`/api/projects/${editingPlateProjectId}/plates/${editingPlateId}`, data);
  } else {
    await POST(`/api/projects/${editingPlateProjectId}/plates`, data);
  }
  closeModal('plate-modal');
  await reloadSingleProject(editingPlateProjectId);
});

async function duplicatePlate(projectId, plateId) {
  // Server-side copy by plate id: the stored row is copied verbatim (#2146).
  await POST(`/api/projects/${projectId}/plates/${plateId}/duplicate`);
  await reloadSingleProject(projectId);
}

async function togglePlate(projectId, plateId) {
  await PATCH(`/api/projects/${projectId}/plates/${plateId}/toggle`);
  await reloadSingleProject(projectId);
}

async function deletePlate(projectId, plateId, e) {
  const anchor = e?.currentTarget || e?.target || document.body;
  if (!await inlineConfirm('Delete this plate?', anchor)) return;
  await DEL(`/api/projects/${projectId}/plates/${plateId}`);
  await reloadSingleProject(projectId);
}

/* ================================================================== */
/*  Settings (unchanged)                                               */
/* ================================================================== */
let activeSettingsTab = 'general';

document.getElementById('btn-settings').addEventListener('click', () => {
  renderSettingsTab(activeSettingsTab);
  openModal('settings-modal');
});

document.querySelector('.settings-tabs').addEventListener('click', e => {
  const tab = e.target.closest('.tab');
  if (!tab) return;
  activeSettingsTab = tab.dataset.tab;
  document.querySelectorAll('.settings-tabs .tab').forEach(t => t.classList.toggle('active', t.dataset.tab === activeSettingsTab));
  renderSettingsTab(activeSettingsTab);
});

function renderSettingsTab(tab) {
  const el = document.getElementById('settings-content');
  switch (tab) {
    case 'general': el.innerHTML = renderGeneralSettings(); break;
    case 'categories': el.innerHTML = renderProjectCategorySettings(); break;
    case 'printers': el.innerHTML = renderPrintersSettings(); break;
    case 'materials': el.innerHTML = renderMaterialsSettings(); break;
    case 'extras': el.innerHTML = renderExtrasSettings(); break;
    case 'margins': el.innerHTML = renderMarginsSettings(); break;
    case 'theme': el.innerHTML = renderThemeSettings(); break;
    case 'apps': el.innerHTML = '<p style="color:var(--text-muted)">Loading...</p>'; renderConnectedApps(el); break;
  }
}

function renderProjectCategorySettings() {
  return `${projectCategories.map(({ id, name }) => `<div class="settings-list-item">
      <div class="name">${esc(name)}</div>
      <button type="button" class="btn btn-sm" id="rename-category-${id}"
        aria-label="Rename ${escAttr(name)}" onclick="editProjectCategory(${id})">Rename</button>
    </div>`).join('')}
    <form class="settings-row project-category-form" onsubmit="addProjectCategory(event)">
      <label for="project-category-name">New category</label>
      <input type="text" id="project-category-name" name="name" required>
      <button type="submit" class="btn btn-primary">Add Category</button>
    </form>`;
}

function editProjectCategory(id) {
  const category = projectCategories.find(category => category.id === id);
  const body = document.getElementById('edit-dialog-body');
  const save = document.getElementById('btn-edit-dialog-save');
  save.style.display = '';
  save.disabled = false;
  save.textContent = 'Save';
  document.querySelector('#edit-dialog .modal-footer [data-close]').textContent = 'Cancel';
  document.getElementById('edit-dialog-title').textContent = 'Rename Category';
  body.innerHTML = `<label for="edit-category-name">Category name</label>
    <input type="text" id="edit-category-name" aria-describedby="edit-category-error">
    <div id="edit-category-error" class="dialog-input-error" role="alert" hidden></div>`;
  const input = body.querySelector('input');
  const error = body.querySelector('[role="alert"]');
  input.value = category.name;
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) save.click();
  });
  save.onclick = async () => {
    if (input.readOnly) return;
    input.readOnly = true;
    error.hidden = true;
    try {
      const updated = await PATCH(`/api/project-categories/${id}`, { name: input.value });
      if (!updated) return;
      categoryRenameVersion++;
      mergeProjectCategories([updated]);
      if (currentView === 'list') render();
      const renameButton = document.getElementById(`rename-category-${id}`);
      if (renameButton) {
        renameButton.closest('.settings-list-item').querySelector('.name').textContent = updated.name;
        renameButton.setAttribute('aria-label', `Rename ${updated.name}`);
      }
      if (input.isConnected && input.closest('.modal-overlay').classList.contains('open')) closeModal('edit-dialog');
    } catch (e) {
      error.textContent = e.message;
      error.hidden = false;
    } finally {
      input.readOnly = false;
    }
  };
  openModal('edit-dialog', `rename-category-${id}`);
  input.focus();
  input.select();
}

async function addProjectCategory(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button');
  if (submit.disabled) return;
  submit.disabled = true;
  try {
    const category = await POST('/api/project-categories', { name: form.elements.name.value });
    if (!category) return;
    mergeProjectCategories([category]);
    if (currentView === 'list') render();
    if (activeSettingsTab === 'categories') renderSettingsTab('categories');
  } catch (e) {
    showProjectError('Category not added', e.message);
  } finally {
    submit.disabled = false;
  }
}

function renderGeneralSettings() {
  return `
    <div class="settings-row"><label>Hourly Processing Rate (${settings.currency_symbol || '\u20ac'}) (excl. VAT)</label>
      <input type="number" value="${settings.hourly_rate || 40}" step="0.01" onchange="saveSetting('hourly_rate', this.value)"></div>
    <div class="settings-row"><label>Default Hour Rate (${settings.currency_symbol || '\u20ac'}/h) (excl. VAT)</label>
      <input type="number" value="${settings.extra_uren_default_rate ?? 60}" step="0.01" onchange="saveSetting('extra_uren_default_rate', this.value)"></div>
    <div class="settings-row"><label>Design Hourly Rate (${settings.currency_symbol || '\u20ac'}/h) (excl. VAT) \u2014 custom projects</label>
      <input type="number" value="${settings.design_hourly_rate ?? 65}" step="0.01" onchange="saveSetting('design_hourly_rate', this.value)"></div>
    <div class="settings-row"><label>Electricity Price (${settings.currency_symbol || '\u20ac'}/kWh) (excl. VAT)</label>
      <input type="number" value="${settings.electricity_price_kwh || 0.40}" step="0.01" onchange="saveSetting('electricity_price_kwh', this.value)"></div>
    <div class="settings-row"><label>VAT Rate (%)</label>
      <input type="number" value="${settings.vat_rate || 21}" step="0.1" onchange="saveSetting('vat_rate', this.value)"></div>
    <div class="settings-row"><label>Price Rounding</label>
      <input type="number" value="${settings.price_rounding || 0.99}" step="0.01" min="0" max="0.99" onchange="saveSetting('price_rounding', this.value)"></div>
    <div class="settings-row"><label>Currency Symbol</label>
      <input type="text" value="${settings.currency_symbol || '\u20ac'}" style="width:60px" onchange="saveSetting('currency_symbol', this.value)"></div>`;
}
function renderMarginsSettings() {
  return `
    <div class="settings-row"><label>Material Profit (%)</label>
      <input type="number" value="${settings.material_profit_pct || 0}" step="1" onchange="saveSetting('material_profit_pct', this.value)"></div>
    <div class="settings-row"><label>Processing Profit (%)</label>
      <input type="number" value="${settings.processing_profit_pct || 0}" step="1" onchange="saveSetting('processing_profit_pct', this.value)"></div>
    <div class="settings-row"><label>Electricity Margin (%)</label>
      <input type="number" value="${settings.electricity_profit_pct || 0}" step="1" onchange="saveSetting('electricity_profit_pct', this.value)"></div>
    <div class="settings-row"><label>Printer Cost Margin (%)</label>
      <input type="number" value="${settings.printer_cost_profit_pct || 0}" step="1" onchange="saveSetting('printer_cost_profit_pct', this.value)"></div>
    <hr style="border:none;border-top:1px solid var(--border);margin:16px 0">
    <div class="settings-row"><label>Default Target Margin (% excl. VAT)<br>
      <span style="font-size:12px;color:var(--text-muted)">Seeds new projects only — existing projects keep their own target</span></label>
      <input type="number" value="${settings.default_target_margin_pct ?? 40}" step="0.01" min="-100" max="99.99" onchange="saveSetting('default_target_margin_pct', this.value)"></div>
    <div class="settings-row"><label>Lowest Target Margin (% excl. VAT)<br>
      <span style="font-size:12px;color:var(--text-muted)">Global floor — any margin below this shows red</span></label>
      <input type="number" value="${settings.lowest_target_margin_pct ?? 25}" step="0.01" min="-100" max="99.99" onchange="saveSetting('lowest_target_margin_pct', this.value)"></div>
    ${renderTargetMarginGuidance()}`;
}
function renderThemeSettings() {
  const current = settings.theme || 'system';
  return `<div class="settings-row"><label>Theme</label><select onchange="saveTheme(this.value)">
    <option value="system" ${current === 'system' ? 'selected' : ''}>System</option>
    <option value="light" ${current === 'light' ? 'selected' : ''}>Light</option>
    <option value="dark" ${current === 'dark' ? 'selected' : ''}>Dark</option></select></div>`;
}
function renderPrintersSettings() {
  let html = printers.map(p => `<div class="settings-list-item"><div>
    <div class="name">${esc(p.name)}</div>
    <div class="meta">${fmt(p.purchase_price)} excl. VAT | ${p.expected_prints} prints | ${p.earn_back_months}mo payback${p.electricity?.map(e => ` | ${esc(e.material_type)}: ${e.kwh_per_hour} kWh per print hour`).join('') || ''}</div>
  </div><div style="display:flex;gap:4px">
    <button class="btn btn-sm" onclick="editPrinter(${p.id})">Edit</button>
    <button class="btn btn-sm btn-danger" onclick="deletePrinterItem(${p.id},event)">Del</button>
  </div></div>`).join('');
  html += `<div style="margin-top:12px"><button class="btn btn-sm btn-primary" onclick="editPrinter(null)">+ Add Printer</button></div>`;
  return html;
}
function kwhToWattsText(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) && n >= 0 ? `≈ ${Math.round(n * 1000)} W` : '';
}
function elecRowHtml(material, kwh) {
  return `<div class="elec-profile-row"><input type="text" value="${escAttr(material)}" placeholder="Material type"><input type="number" value="${kwh}" step="0.01" min="0" placeholder="kWh/h" title="kWh per print hour" oninput="this.parentElement.querySelector('.elec-watts').textContent=kwhToWattsText(this.value)"><span class="elec-unit">kWh/h</span><span class="elec-watts">${kwhToWattsText(kwh)}</span><button class="btn-icon" onclick="this.parentElement.remove()" title="Remove">&times;</button></div>`;
}
window.editPrinter = function(id) {
  const p = id ? printers.find(x => x.id === id) : null;
  const elecRows = (p?.electricity || [{ material_type: 'PLA', kwh_per_hour: 0.11 }])
    .map((e) => elecRowHtml(e.material_type, e.kwh_per_hour)).join('');
  document.getElementById('edit-dialog-title').textContent = p ? 'Edit Printer' : 'Add Printer';
  document.getElementById('edit-dialog-body').innerHTML = `<div class="form-grid">
    <div class="form-group"><label>Name</label><input type="text" id="pe-name" value="${esc(p?.name || '')}"></div>
    <div class="form-group"><label>Purchase Price (excl. VAT)</label><input type="number" id="pe-price" step="0.01" value="${p?.purchase_price || 0}"></div>
    <div class="form-group"><label>Expected Prints</label><input type="number" id="pe-prints" value="${p?.expected_prints || 5000}"></div>
    <div class="form-group"><label>Payback Months</label><input type="number" id="pe-months" value="${p?.earn_back_months || 24}"></div>
  </div><label style="margin-top:12px">Electricity Profiles</label>
  <div class="elec-help">Per material: <strong>kWh per print hour</strong> (= average power in kW, e.g. 0.20 = 200 W). Use the average draw over a whole print, including heat-up and AMS, not the printer's rated maximum. Measure with an energy plug: kWh used &divide; print hours. Materials not listed fall back to the PLA row, so keep a PLA row.</div>
  <div id="pe-elec">${elecRows}</div>
  <button class="btn btn-sm" style="margin-top:4px" onclick="addElecRow()">+ Profile</button>`;
  document.getElementById('btn-edit-dialog-save').onclick = () => savePrinter(id);
  openModal('edit-dialog');
};
window.addElecRow = function() { const t = document.createElement('template'); t.innerHTML = elecRowHtml('PLA', 0.11); document.getElementById('pe-elec').appendChild(t.content); };
window.savePrinter = async function(id) {
  const electricity = []; document.querySelectorAll('#pe-elec .elec-profile-row').forEach(row => { const inputs = row.querySelectorAll('input'); electricity.push({ material_type: inputs[0].value, kwh_per_hour: parseFloat(inputs[1].value) || 0 }); });
  const data = { name: document.getElementById('pe-name').value.trim(), purchase_price: parseFloat(document.getElementById('pe-price').value)||0, expected_prints: parseInt(document.getElementById('pe-prints').value)||5000, earn_back_months: parseInt(document.getElementById('pe-months').value)||24, electricity };
  if (!data.name) return;
  if (id) await PUT(`/api/printers/${id}`, data); else await POST('/api/printers', data);
  closeModal('edit-dialog'); printers = await GET('/api/printers'); renderSettingsTab('printers'); await reloadProjects();
};
window.deletePrinterItem = async function(id, e) { const a = e?.currentTarget||e?.target||document.body; if (!await inlineConfirm('Delete this printer?', a)) return; await DEL(`/api/printers/${id}`); printers = await GET('/api/printers'); renderSettingsTab('printers'); };

function renderMaterialsSettings() {
  let html = materials.map(m => `<div class="settings-list-item"><div>
    <div class="name">${esc(m.name)}${m.color ? ` <span style="color:var(--text-muted)">(${esc(m.color)})</span>`:''}</div>
    <div class="meta">${m.material_type} | ${fmt(m.price_per_kg)}/kg excl. VAT | ${fmtWeight(m.roll_weight_g)} roll</div>
  </div><div style="display:flex;gap:4px">
    <button class="btn btn-sm" onclick="showPriceImpact(${m.id})">What-if</button>
    <button class="btn btn-sm" onclick="editMaterial(${m.id})">Edit</button>
    <button class="btn btn-sm btn-danger" onclick="deleteMaterialItem(${m.id},event)">Del</button>
  </div></div>`).join('');
  html += `<div style="margin-top:12px"><button class="btn btn-sm btn-primary" onclick="editMaterial(null)">+ Add Material</button></div>`;
  return html;
}
window.editMaterial = function(id) {
  const m = id ? materials.find(x => x.id === id) : null;
  document.getElementById('edit-dialog-title').textContent = m ? 'Edit Material' : 'Add Material';
  document.getElementById('edit-dialog-body').innerHTML = `<div class="form-grid">
    <div class="form-group"><label>Name</label><input type="text" id="me-name" value="${esc(m?.name || '')}"></div>
    <div class="form-group"><label>Material Type</label><input type="text" id="me-type" value="${esc(m?.material_type || 'PLA')}"></div>
    <div class="form-group"><label>Color (empty = generic)</label><input type="text" id="me-color" value="${esc(m?.color || '')}"></div>
    <div class="form-group"><label>Price/kg (excl. VAT)</label><input type="number" id="me-price" step="0.01" value="${m?.price_per_kg || 0}"></div>
    <div class="form-group"><label>Roll Weight (g)</label><input type="number" id="me-weight" value="${m?.roll_weight_g || 1000}"></div>
  </div>`;
  document.getElementById('btn-edit-dialog-save').onclick = () => saveMaterial(id);
  openModal('edit-dialog');
};
window.saveMaterial = async function(id) {
  const data = { name: document.getElementById('me-name').value.trim(), material_type: document.getElementById('me-type').value.trim()||'PLA', color: document.getElementById('me-color').value.trim()||null, price_per_kg: parseFloat(document.getElementById('me-price').value)||0, roll_weight_g: parseInt(document.getElementById('me-weight').value)||1000 };
  if (!data.name) return;
  if (id) await PUT(`/api/materials/${id}`, data); else await POST('/api/materials', data);
  closeModal('edit-dialog'); materials = await GET('/api/materials'); renderSettingsTab('materials'); await reloadProjects();
};
window.showPriceImpact = async function(materialId) {
  const m = materials.find(x => x.id === materialId);
  if (!m) return;
  document.getElementById('edit-dialog-title').textContent = `Price Impact: ${m.name}`;
  document.getElementById('edit-dialog-body').innerHTML = `
    <div class="price-impact-form">
      <p style="margin-bottom:12px">Simulate a price change for <strong>${esc(m.name)}</strong> and see how it affects all projects using this material.</p>
      <div class="settings-row"><label>Current price/kg (excl. VAT)</label><span style="font-weight:600">${fmt(m.price_per_kg)}</span></div>
      <div class="settings-row"><label>New price/kg (excl. VAT)</label><input type="number" id="pi-new-price" step="0.01" value="${m.price_per_kg}"></div>
      <div style="margin-top:12px"><button class="btn btn-primary" onclick="runPriceImpact(${materialId})">Simulate</button></div>
    </div>
    <div id="pi-results"></div>`;
  document.getElementById('btn-edit-dialog-save').onclick = () => closeModal('edit-dialog');
  document.getElementById('btn-edit-dialog-save').textContent = 'Close';
  openModal('edit-dialog');
};

let priceImpactData = null;
let priceImpactShowArchived = false;

window.runPriceImpact = async function(materialId) {
  const newPrice = parseFloat(document.getElementById('pi-new-price').value);
  if (isNaN(newPrice)) return;
  priceImpactData = await POST(`/api/materials/${materialId}/price-impact`, { new_price_per_kg: newPrice });
  priceImpactShowArchived = false;
  renderPriceImpactResults();
};

window.togglePiArchived = function(checked) {
  priceImpactShowArchived = checked;
  renderPriceImpactResults();
};

function renderPriceImpactResults() {
  const el = document.getElementById('pi-results');
  const result = priceImpactData;
  if (!result) return;
  const filtered = priceImpactShowArchived ? result.impacts : result.impacts.filter(i => !i.archived);
  const archivedHidden = result.impacts.length - filtered.length;
  if (!filtered.length && !archivedHidden) {
    el.innerHTML = '<p style="color:var(--text-muted);margin-top:12px">No projects use this material.</p>';
    return;
  }
  const diff = result.material.newPrice - result.material.oldPrice;
  const diffLabel = diff > 0 ? `+${fmt(diff)}` : fmt(diff);
  el.innerHTML = `
    <div style="margin-top:16px;padding-top:12px;border-top:1px solid var(--border)">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
        <h4>${filtered.length} project${filtered.length !== 1 ? 's' : ''} affected (${diffLabel}/kg)</h4>
        ${archivedHidden || priceImpactShowArchived ? `<label class="archive-toggle"><input type="checkbox" ${priceImpactShowArchived ? 'checked' : ''} onchange="togglePiArchived(this.checked)"> Include archived (${archivedHidden})</label>` : ''}
      </div>
      ${filtered.length ? `<table class="ec-table">
        <thead><tr><th>Project</th><th>Production (excl. VAT)</th><th>Suggested (incl. VAT)</th><th>Margin excl. VAT</th><th>Change</th></tr></thead>
        <tbody>${filtered.map(i => {
          const marginDiff = (i.simulated.marginPct || 0) - (i.current.marginPct || 0);
          const indicator = marginDiff < -2 ? 'red' : marginDiff < 0 ? 'orange' : 'green';
          return `<tr${i.archived ? ' style="opacity:.5"' : ''}>
            <td>${esc(i.projectName)}${i.archived ? ' <span class="archived-badge">ARCHIVED</span>' : ''}</td>
            <td class="num">${fmt(i.current.productionCost)} → ${fmt(i.simulated.productionCost)}</td>
            <td class="num">${fmt(i.current.suggestedPrice)} → ${fmt(i.simulated.suggestedPrice)}</td>
            <td class="num"><span class="margin-badge ${indicator}">${fmtPct(i.simulated.marginPct)}</span></td>
            <td class="num" style="color:var(--${indicator})">${marginDiff > 0 ? '+' : ''}${marginDiff.toFixed(2)}%</td>
          </tr>`;
        }).join('')}</tbody>
      </table>` : '<p style="color:var(--text-muted)">No active projects affected.</p>'}
    </div>`;
}

window.deleteMaterialItem = async function(id, e) { const a = e?.currentTarget||e?.target||document.body; if (!await inlineConfirm('Delete this material?', a)) return; await DEL(`/api/materials/${id}`); materials = await GET('/api/materials'); renderSettingsTab('materials'); };

function renderExtrasSettings() {
  let html = extraCostItems.map(e => `<div class="settings-list-item"><div>
    <div class="name">${esc(e.name)}</div>
    <div class="meta">${fmt(e.price_excl_vat)} excl. VAT | Default: ${e.default_included ? `Yes (qty ${e.default_quantity})` : 'No'}</div>
  </div><div style="display:flex;gap:4px">
    <button class="btn btn-sm" onclick="editExtraCost(${e.id})">Edit</button>
    <button class="btn btn-sm btn-danger" onclick="deleteExtraCostItem(${e.id},event)">Del</button>
  </div></div>`).join('');
  html += `<div style="margin-top:12px"><button class="btn btn-sm btn-primary" onclick="editExtraCost(null)">+ Add Supply</button></div>`;
  return html;
}
window.editExtraCost = function(id) {
  const e = id ? extraCostItems.find(x => x.id === id) : null;
  document.getElementById('edit-dialog-title').textContent = e ? 'Edit Supply' : 'Add Supply';
  document.getElementById('edit-dialog-body').innerHTML = `<div class="form-grid">
    <div class="form-group"><label>Name</label><input type="text" id="ee-name" value="${esc(e?.name || '')}"></div>
    <div class="form-group"><label>Price excl. VAT</label><input type="number" id="ee-price" step="0.01" value="${e?.price_excl_vat || 0}"></div>
    <div class="form-group"><label>Default Included</label><label class="toggle"><input type="checkbox" id="ee-default" ${e?.default_included ? 'checked' : ''}><span class="toggle-slider"></span></label></div>
    <div class="form-group"><label>Default Quantity</label><input type="number" id="ee-qty" min="1" value="${e?.default_quantity || 1}"></div>
  </div>`;
  document.getElementById('btn-edit-dialog-save').onclick = () => saveExtraCost(id);
  openModal('edit-dialog');
};
window.saveExtraCost = async function(id) {
  const data = { name: document.getElementById('ee-name').value.trim(), price_excl_vat: parseFloat(document.getElementById('ee-price').value)||0, default_included: document.getElementById('ee-default').checked, default_quantity: parseInt(document.getElementById('ee-qty').value)||1 };
  if (!data.name) return;
  if (id) await PUT(`/api/extra-costs/${id}`, data); else await POST('/api/extra-costs', data);
  closeModal('edit-dialog'); extraCostItems = await GET('/api/extra-costs'); renderSettingsTab('extras');
};
window.deleteExtraCostItem = async function(id, e) { const a = e?.currentTarget||e?.target||document.body; if (!await inlineConfirm('Delete this item?', a)) return; await DEL(`/api/extra-costs/${id}`); extraCostItems = await GET('/api/extra-costs'); renderSettingsTab('extras'); };

/* ================================================================== */
/*  Connected Apps                                                     */
/* ================================================================== */
async function renderConnectedApps(el) {
  try {
    const data = await GET('/api/discover');
    const config = await GET('/api/config');
    let html = '';

    if (!config.sharedAuth) {
      html += `<div style="padding:12px;background:var(--warning-tint);border:1px solid var(--warning);border-radius:6px;margin-bottom:12px">
        <strong>Shared auth not configured</strong>
        <p style="font-size:13px;color:var(--text-muted);margin-top:4px">Set <code>SHARED_AUTH_SECRET</code> in your .env file to enable SSO and app discovery.</p>
      </div>`;
    } else {
      html += `<div style="padding:8px 12px;background:var(--success-tint);border:1px solid var(--success);border-radius:6px;margin-bottom:12px;font-size:13px">
        Shared authentication is <strong>enabled</strong>
      </div>`;
    }

    const appNames = { planner: 'PrintFarm Planner', calculator: '3D Project Calculator', filament: 'Filament Manager' };
    const appIcons = { planner: '\ud83d\udcc5', calculator: '\ud83e\uddee', filament: '\ud83e\uddf5' };
    const apps = data.apps || {};
    const keys = Object.keys(apps);

    if (!keys.length) {
      html += `<p style="color:var(--text-muted)">No sibling app URLs configured. Set <code>PLANNER_URL</code>, <code>FILAMENT_URL</code>, etc. in .env.</p>`;
    } else {
      for (const key of keys) {
        const app = apps[key];
        const name = app.appName || appNames[key] || key;
        const icon = appIcons[key] || '\ud83d\udce6';
        const dot = app.available ? '\ud83d\udfe2' : '\ud83d\udd34';
        const status = app.available ? `v${app.version || '?'}` : 'Unreachable';
        const displayUrl = app.publicUrl || app.url || '';
        html += `<div class="settings-list-item">
          <div>
            <div class="name">${dot} ${icon} ${esc(name)}</div>
            <div class="meta">${esc(status)}${displayUrl ? ` \u2014 <a href="${esc(displayUrl)}" target="_blank" style="color:var(--primary)">${esc(displayUrl)}</a>` : ''}</div>
          </div>
        </div>`;
      }
    }

    el.innerHTML = html;
  } catch (e) {
    el.innerHTML = `<p style="color:var(--danger)">Failed to load: ${esc(e.message)}</p>`;
  }
}

/* ================================================================== */
/*  Settings save helpers                                              */
/* ================================================================== */
async function saveSetting(key, value) {
  const numericKeys = ['hourly_rate', 'extra_uren_default_rate', 'electricity_price_kwh', 'vat_rate', 'price_rounding',
    'material_profit_pct', 'processing_profit_pct', 'electricity_profit_pct', 'printer_cost_profit_pct',
    'default_target_margin_pct', 'lowest_target_margin_pct'];
  const val = numericKeys.includes(key) ? parseFloat(value) : value;
  // The margin settings are validated server-side (they seed and floor every
  // project target), so a save can legitimately 400. Without this the rejection
  // was unhandled: the field kept the refused value and said nothing.
  try {
    await PUT(`/api/settings/${key}`, { value: val });
  } catch (e) {
    await showAlert({ title: 'Setting not saved', message: e.message });
    // Repaint the tab so the field falls back to the stored value instead of
    // showing a number the server refused.
    if (typeof renderSettingsTab === 'function' && typeof activeSettingsTab !== 'undefined') {
      try { renderSettingsTab(activeSettingsTab); } catch (_) { /* tab not open, no-op */ }
    }
    return;
  }
  settings[key] = val;
  await reloadProjects();
  // currency_symbol is referenced in setting labels themselves — re-render the
  // currently open settings tab so labels like "(€/h)" update without a reload.
  if (key === 'currency_symbol' && typeof renderSettingsTab === 'function' && typeof activeSettingsTab !== 'undefined') {
    try { renderSettingsTab(activeSettingsTab); } catch (_) { /* tab not open, no-op */ }
  }
}
async function saveTheme(value) { await PUT(`/api/settings/theme`, { value }); settings.theme = value; applyTheme(value); }

/* ================================================================== */
/*  Utility                                                            */
/* ================================================================== */
function esc(s) { if (!s) return ''; const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }
// Attribute-safe escape: like esc() but also encodes quotes so a value is safe inside "..." / '...'.
function escAttr(s) { return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

function inlineConfirm(message, anchorEl) {
  return new Promise(resolve => {
    document.querySelectorAll('.confirm-popover').forEach(e => e.remove());
    const pop = document.createElement('div');
    pop.className = 'confirm-popover';
    pop.innerHTML = `<div class="confirm-popover-msg">${esc(message)}</div>
      <div class="confirm-popover-actions">
        <button class="btn btn-sm btn-danger confirm-popover-yes">Delete</button>
        <button class="btn btn-sm confirm-popover-no">Cancel</button>
      </div>`;
    document.body.appendChild(pop);
    const rect = anchorEl.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - 110;
    let top = rect.bottom + 6;
    if (left + 220 > window.innerWidth - 8) left = window.innerWidth - 228;
    if (left < 8) left = 8;
    if (top + 80 > window.innerHeight) top = rect.top - 80;
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
    const cleanup = (result) => { pop.remove(); resolve(result); };
    pop.querySelector('.confirm-popover-yes').addEventListener('click', () => cleanup(true));
    pop.querySelector('.confirm-popover-no').addEventListener('click', () => cleanup(false));
    setTimeout(() => {
      const dismiss = (e) => { if (!pop.contains(e.target)) { cleanup(false); document.removeEventListener('click', dismiss); } };
      document.addEventListener('click', dismiss);
    }, 10);
  });
}

function renderColorSwatches(colors) {
  if (!colors || !colors.length) return '';
  return `<div class="color-swatches">${colors.map(c =>
    `<span class="color-swatch" style="background:${esc(c.color)}" title="${esc(c.name || c.color)}${c.brand ? ` (${esc(c.brand)})` : ''}"></span>`
  ).join('')}</div>`;
}

function renderColorEditor(colors, idPrefix) {
  const list = (colors || []).map((c, i) => renderColorRow(c, i, idPrefix)).join('');
  return `<div id="${idPrefix}-list">${list}</div>
    <button class="btn btn-sm" type="button" style="margin-top:4px" onclick="addColorRow('${idPrefix}')">+ Add Color</button>`;
}

function renderColorRow(c, i, idPrefix) {
  return `<div class="color-edit-row" data-color-idx="${i}">
    <input type="color" value="${c.color || '#888888'}" data-cfield="color" class="color-picker">
    <input type="text" value="${esc(c.name || '')}" placeholder="Name (auto)" data-cfield="name" class="color-name-input">
    <input type="text" value="${esc(c.brand || '')}" placeholder="Brand" data-cfield="brand" class="color-brand-input">
    <button class="btn-icon" type="button" onclick="this.closest('.color-edit-row').remove()" title="Remove">&times;</button>
  </div>`;
}

function addColorRow(idPrefix) {
  const list = document.getElementById(`${idPrefix}-list`);
  const i = list.children.length;
  const div = document.createElement('div');
  div.className = 'color-edit-row';
  div.dataset.colorIdx = i;
  div.innerHTML = `<input type="color" value="#888888" data-cfield="color" class="color-picker">
    <input type="text" value="" placeholder="Name (auto)" data-cfield="name" class="color-name-input">
    <input type="text" value="" placeholder="Brand" data-cfield="brand" class="color-brand-input">
    <button class="btn-icon" type="button" onclick="this.closest('.color-edit-row').remove()" title="Remove">&times;</button>`;
  list.appendChild(div);
}

function collectColors(idPrefix) {
  const rows = document.querySelectorAll(`#${idPrefix}-list .color-edit-row`);
  return Array.from(rows).map(row => {
    const color = row.querySelector('[data-cfield="color"]').value;
    const name = row.querySelector('[data-cfield="name"]').value.trim();
    const brand = row.querySelector('[data-cfield="brand"]').value.trim();
    return { color, name: name || hexToName(color), brand };
  });
}

// Color naming via ntc.js (Name that Color — 1566 colors, HSL-based matching)
function hexToName(hex) {
  if (!hex) return '';
  try {
    const result = ntc.name(hex);
    return result[1] || hex; // result[1] is the color name
  } catch { return hex; }
}

// =============================================================================
// Filament-manager catalog lookup (best-effort cross-app)
// =============================================================================
// Mirrors filament-match.js (server-side) on the planner. When the
// filament-manager sibling app is reachable we use its catalog to translate
// each printed hex into the matching brand-named filament. Falls back
// silently to hexToName when the sibling is unreachable or has no match.

let _filamentCatalogCache = null;
let _filamentCatalogTime = 0;
const FILAMENT_CATALOG_TTL_MS = 5 * 60 * 1000;

async function fetchFilamentCatalog() {
  const now = Date.now();
  if (_filamentCatalogCache && (now - _filamentCatalogTime) < FILAMENT_CATALOG_TTL_MS) {
    return _filamentCatalogCache;
  }
  try {
    // Use the server-side proxy which fetches from the filament-manager via
    // shared-auth. Direct browser-to-filament-manager requests fail because
    // of cross-origin restrictions (no CORS, auth cookies don't travel).
    const list = await GET('/api/filament-catalog');
    _filamentCatalogCache = Array.isArray(list) ? list : [];
    _filamentCatalogTime  = now;
    return _filamentCatalogCache;
  } catch { return []; }
}

function _normHex(s) {
  if (!s) return null;
  let h = String(s).trim().toLowerCase();
  if (!h.startsWith('#')) h = '#' + h;
  if (h.length === 4) h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
  return /^#[0-9a-f]{6}$/.test(h) ? h : null;
}
function _normKey(s) {
  return String(s || '').toLowerCase().replace(/[\s_\-]+/g, '');
}
// Tie-break: (brand+type) discriminator count → in-stock → lowest id.
function matchFilamentInCatalog(query, catalog) {
  const target = _normHex(query?.color);
  if (!target || !Array.isArray(catalog)) return null;
  const candidates = catalog.filter(f => _normHex(f.colorHex) === target);
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0];
  const qBrand = _normKey(query.brand);
  const qType  = _normKey(query.type);
  function score(f) {
    const bm = qBrand && _normKey(f.brand) === qBrand;
    const tm = qType  && _normKey(f.type)  === qType;
    return [(bm ? 1 : 0) + (tm ? 1 : 0), f.inStock ? 1 : 0, -f.id];
  }
  let best = candidates[0], bs = score(best);
  for (let i = 1; i < candidates.length; i++) {
    const s = score(candidates[i]);
    if (s[0] > bs[0] ||
        (s[0] === bs[0] && s[1] > bs[1]) ||
        (s[0] === bs[0] && s[1] === bs[1] && s[2] > bs[2])) {
      best = candidates[i]; bs = s;
    }
  }
  return best;
}

function renderTagsPills(tags) {
  if (!tags) return '';
  const list = tags.split(',').map(t => t.trim()).filter(Boolean);
  if (!list.length) return '';
  return `<div class="tags-list">${list.map(t => `<span class="tag-pill">${esc(t)}</span>`).join('')}</div>`;
}

/* ================================================================== */
/*  Map Plates to 3MF File                                             */
/* ================================================================== */
let mapAbortController = null;

async function mapPlatesToFile(projectId, fileId, filename) {
  // Cancel any previous in-flight mapping request
  if (mapAbortController) { mapAbortController.abort(); mapAbortController = null; }
  mapAbortController = new AbortController();
  const signal = mapAbortController.signal;

  let project = findProject(projectId);
  if (!project?._full) {
    const full = await GET(`/api/projects/${projectId}`);
    if (!full) return; // 401 — api() is redirecting to /login
    // The helper returns the stored object, so there is only ever one live copy.
    project = storeLoadedProject(full);
  }

  document.getElementById('edit-dialog-title').textContent = `Map Plates — ${esc(filename)}`;
  document.getElementById('edit-dialog-body').innerHTML = `
    <div style="text-align:center;padding:24px">
      <p>Parsing 3MF file on server...</p>
      <div class="image-upload-spinner" style="margin:12px auto"></div>
    </div>`;
  document.getElementById('btn-edit-dialog-save').style.display = 'none';
  openModal('edit-dialog');

  try {
    // Parse server-side — no download/re-upload needed
    const res = await fetch(`/api/files/${fileId}/parse-3mf`, { signal });
    if (signal.aborted) return;
    if (!res.ok) throw new Error('Failed to parse 3MF');
    const parsed = await res.json();

    if (!parsed.plates?.length) throw new Error('No plates found in 3MF');

    showPlateMapping(project, parsed, filename);
  } catch (e) {
    if (e.name === 'AbortError') return; // user cancelled
    document.getElementById('edit-dialog-body').innerHTML = `<p style="color:var(--danger);padding:12px">${esc(e.message)}</p>`;
    document.getElementById('btn-edit-dialog-save').style.display = '';
    document.getElementById('btn-edit-dialog-save').textContent = 'Close';
    document.getElementById('btn-edit-dialog-save').onclick = () => closeModal('edit-dialog');
  } finally {
    mapAbortController = null;
  }
}

function showPlateMapping(project, parsed, filename) {
  document.getElementById('edit-dialog-title').textContent = `Map Plates — ${esc(filename)}`;

  const plates = project.plates || [];
  const threeMfPlates = parsed.plates || [];

  // Build rows: one per project plate, each with a dropdown to select a 3MF plate
  const rows = plates.map((pl, i) => {
    const currentMatch = pl.source_file_id === filename ? pl.source_plate_index : null;
    const thumb3mf = currentMatch ? parsed.thumbnails?.[currentMatch] : null;

    return `<div style="display:flex;gap:12px;align-items:center;padding:10px;background:var(--bg);border:1px solid var(--border);border-radius:6px">
      <div style="flex:1;min-width:0">
        <div style="font-weight:600">${esc(pl.name || `Plate ${i + 1}`)}</div>
        <div style="font-size:12px;color:var(--text-muted)">${fmtTime(pl.print_time_minutes)} — ${fmtGrams(pl.plastic_grams)}</div>
      </div>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" stroke-width="2" style="flex-shrink:0"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
      <select data-map-plate="${pl.id}" style="width:200px;padding:6px 8px;font-size:13px">
        <option value="">— Not mapped —</option>
        ${threeMfPlates.map(tp => {
          const tpName = tp.plateName || tp.objects?.join(', ') || `Plate ${tp.index}`;
          const selected = currentMatch === tp.index ? 'selected' : '';
          return `<option value="${tp.index}" ${selected}>${esc(`Plate ${tp.index}: ${tpName}`)} (${fmtTime(tp.printTimeMinutes)})</option>`;
        }).join('')}
      </select>
      <div id="map-thumb-${pl.id}" style="width:48px;height:48px;flex-shrink:0;border-radius:4px;overflow:hidden;background:var(--border)">
        ${thumb3mf ? `<img src="${thumb3mf}" style="width:100%;height:100%;object-fit:cover">` : ''}
      </div>
    </div>`;
  });

  document.getElementById('edit-dialog-body').innerHTML = `
    <p style="font-size:13px;color:var(--text-muted);margin-bottom:12px">Link each project plate to a plate in the 3MF file. This enables correct name and data matching when scheduling prints.</p>
    <div style="display:flex;flex-direction:column;gap:8px">${rows.join('')}</div>`;

  // Update thumbnail preview on select change
  document.querySelectorAll('[data-map-plate]').forEach(sel => {
    sel.addEventListener('change', () => {
      const thumbEl = document.getElementById(`map-thumb-${sel.dataset.mapPlate}`);
      const idx = parseInt(sel.value);
      const thumb = idx ? parsed.thumbnails?.[idx] : null;
      thumbEl.innerHTML = thumb ? `<img src="${thumb}" style="width:100%;height:100%;object-fit:cover">` : '';
    });
  });

  // Store for confirm
  window._mapFilename = filename;
  window._mapProjectId = project.id;

  document.getElementById('btn-edit-dialog-save').style.display = '';
  document.getElementById('btn-edit-dialog-save').textContent = 'Save Mapping';
  document.getElementById('btn-edit-dialog-save').onclick = () => confirmPlateMapping();
}

async function confirmPlateMapping() {
  const btn = document.getElementById('btn-edit-dialog-save');
  btn.disabled = true;
  btn.textContent = 'Saving...';

  try {
    const mappings = [];
    document.querySelectorAll('[data-map-plate]').forEach(sel => {
      const plateId = parseInt(sel.dataset.mapPlate);
      const plateIndex = sel.value ? parseInt(sel.value) : null;
      mappings.push({ plateId, source_plate_index: plateIndex, source_file_id: plateIndex ? window._mapFilename : null });
    });

    // PATCH each plate
    for (const m of mappings) {
      await PATCH(`/api/projects/${window._mapProjectId}/plates/${m.plateId}`, {
        source_plate_index: m.source_plate_index,
        source_file_id: m.source_file_id,
      });
    }

    closeModal('edit-dialog');
    await reloadSingleProject(window._mapProjectId);
  } catch (e) {
    await showAlert({ title: 'Save failed', message: e.message });
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save Mapping';
  }
}

/* ================================================================== */
/*  Schedule Print to Planner (cross-app)                              */
/* ================================================================== */
// Fetch the planner's currently-OPEN projects for the schedule-dialog project
// suggestions. Cross-origin GET carrying the shared-auth cookie — same mechanism
// as the /api/printers fetch above. Fail-soft: any error (planner down, CORS,
// not logged in) yields [] so the project field silently degrades to plain
// free-text (a console warning is the only signal).
async function fetchOpenPlannerProjects() {
  try {
    const res = await fetch(`${plannerPublicUrl}/api/projects`, { credentials: 'include' });
    if (!res.ok) throw new Error(`projects fetch ${res.status}`);
    const all = await res.json();
    return (Array.isArray(all) ? all : []).filter(p => p && p.status !== 'closed');
  } catch (e) {
    console.warn('Could not fetch open PrintFarm projects for suggestions:', e);
    return [];
  }
}

async function schedulePrint(projectId, fileId) {
  if (!plannerAvailable || !plannerPublicUrl) { await showAlert({ title: 'Scheduler', message: 'PrintFarm Planner not available.' }); return; }

  const project = findProject(projectId);
  if (!project) { await showAlert({ title: 'Scheduler', message: 'Could not resolve this project. Reload the page and try again.' }); return; }
  document.getElementById('edit-dialog-title').textContent = 'Schedule Print...';
  document.getElementById('edit-dialog-body').innerHTML = `<div style="text-align:center;padding:24px"><p>Fetching 3MF file...</p></div>`;
  document.getElementById('btn-edit-dialog-save').style.display = 'none';
  openModal('edit-dialog');

  try {
    // 1. Parse 3MF server-side (no download needed for parsing)
    const parseRes = await fetch(`/api/files/${fileId}/parse-3mf`);
    if (!parseRes.ok) throw new Error('Could not parse 3MF (is it sliced?)');
    const parsed = await parseRes.json();
    if (!parsed.sliced || !parsed.plates?.length) throw new Error('3MF must be sliced with print data');

    // 2. Fetch printers from planner
    const printersRes = await fetch(`${plannerPublicUrl}/api/printers`, { credentials: 'include' });
    if (!printersRes.ok) throw new Error('Could not fetch printers from planner');
    const plannerPrinters = await printersRes.json();

    // 3. Fetch the planner's OPEN projects for the project-field suggestions
    //    (fail-soft — never blocks scheduling).
    const openProjects = await fetchOpenPlannerProjects();

    // 4. Show preview dialog
    const fileRecord = (project?.files || []).find(f => f.id === fileId);
    showSchedulePreview(parsed, plannerPrinters, fileId, project, fileRecord?.filename, openProjects);
  } catch (e) {
    document.getElementById('edit-dialog-body').innerHTML = `<p style="color:var(--danger);padding:12px">${esc(e.message)}</p>`;
    document.getElementById('btn-edit-dialog-save').style.display = '';
    document.getElementById('btn-edit-dialog-save').textContent = 'Close';
    document.getElementById('btn-edit-dialog-save').onclick = () => closeModal('edit-dialog');
  }
}

// direction: -1 = up, +1 = down. Returns a fresh copy of `order` with the
// entry at fromIdx swapped toward `direction`; an out-of-range target is a
// no-op (returns an unchanged copy). Mirrors tests/import-3mf-ordering.test.js.
function reorderPlates(order, fromIdx, direction) {
  const next = order.slice();
  const target = fromIdx + direction;
  if (target < 0 || target >= next.length) return next;
  [next[fromIdx], next[target]] = [next[target], next[fromIdx]];
  return next;
}

// Clamp a Copies input to an integer in [1, max]. Non-numeric or < 1 falls
// back to 1; anything above the cap is clamped down to the cap.
function sanitizeCopies(value, max = 50) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return 1;
  if (n > max) return max;
  return n;
}

// Build the ordered plate payload for the planner. `order` is the user-defined
// sequence of plate indices; `inputs` maps a plate index to its row values.
// Only checked rows are emitted, in `order`. `copies` is passed through as a
// count — the planner expands each plate into N back-to-back jobs in place.
function buildScheduleQueue(order, inputs) {
  return order
    .map(i => inputs[i])
    .filter(row => row && row.checked)
    .map(row => ({
      plateIndex: row.plateIndex,
      name: row.name,
      printerId: row.printerId,
      customerName: row.customerName,
      orderNr: row.orderNr,
      durationMins: row.durationMins,
      bedType: row.bedType,
      copies: row.copies,
      items: row.items ?? null,
      colors: row.colors,
    }));
}

// Scheduling mode -> payload fields for the planner. 'queue' puts the plates on
// the planner queue without a start time; 'first-available' lets the planner
// pick the slot; anything else is a manual date/time. Returns null when manual
// mode has no date (caller shows "Start date required").
function buildScheduleMeta(mode, dateStr, timeStr) {
  if (mode === 'queue') return { mode: 'queue', startISO: null };
  if (mode === 'first-available') return { mode: 'first-available', startISO: null };
  if (!dateStr) return null;
  return { mode: 'manual', startISO: new Date(`${dateStr}T${timeStr || '08:00'}:00`).toISOString() };
}

function scheduleButtonLabel(mode) {
  return mode === 'queue' ? 'Add to Queue' : 'Schedule Jobs';
}

// Swap a schedule-dialog row toward `direction` (-1 up / +1 down) and reflow
// the DOM to match, preserving each row's entered values (appendChild moves
// existing nodes rather than recreating them).
function moveScheduleRow(plateIdx, direction) {
  const order = window._spOrder || [];
  const pos = order.indexOf(plateIdx);
  if (pos < 0) return;
  window._spOrder = reorderPlates(order, pos, direction);
  applyScheduleRowOrder();
}

function applyScheduleRowOrder() {
  const container = document.getElementById('sp-rows');
  if (!container) return;
  (window._spOrder || []).forEach(i => {
    const row = container.querySelector(`[data-sp-row="${i}"]`);
    if (row) container.appendChild(row);
  });
}

function showSchedulePreview(parsed, plannerPrinters, fileId, project, sourceFilename, openProjects = []) {
  const printerLabel = parsed.printerName ? ` (${parsed.printerName})` : '';
  document.getElementById('edit-dialog-title').textContent = `Schedule Print${printerLabel} — ${parsed.plates.length} plate${parsed.plates.length > 1 ? 's' : ''}`;

  // Fuzzy match printer
  const norm = s => s.toLowerCase().replace(/[\s\-_]+/g, '').replace('lab', '');
  let matchedPrinterId = '';
  if (parsed.printerName) {
    const pNorm = norm(parsed.printerName);
    const match = plannerPrinters.find(pr => { const n = norm(pr.name); return pNorm.includes(n) || n.includes(pNorm); });
    if (match) matchedPrinterId = match.id;
  }

  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
  const totalMins = parsed.plates.reduce((s, pl) => s + (pl.printTimeMinutes || 0), 0);

  const rows = parsed.plates.map((pl, i) => {
    const thumb = parsed.thumbnails?.[pl.index];
    // Match project plate by source_file_id + source_plate_index, fall back to index match
    const projectPlate = (project?.plates || []).find(pp =>
      pp.source_plate_index === pl.index && (!pp.source_file_id || pp.source_file_id === sourceFilename)
    ) || (project?.plates || []).find(pp => pp.source_plate_index === pl.index) || project?.plates?.[i];
    const plateName = projectPlate?.name || pl.plateName || pl.objects?.join(', ') || `Plate ${pl.index}`;
    const nameDefault = project?.name ? `${project.name} — ${plateName}` : plateName;
    const typeInfo = pl.filamentType || '';
    const colorDots = (pl.filaments || []).map(f =>
      f.color ? `<span style="display:inline-block;width:12px;height:12px;border-radius:3px;background:${f.color};border:1px solid rgba(0,0,0,.15)" title="${hexToName(f.color)}"></span>` : ''
    ).join(' ');

    const reorderCtrl = parsed.plates.length > 1 ? `<span style="margin-left:auto;display:inline-flex;gap:2px">
            <button type="button" class="btn btn-sm" title="Move up" onclick="moveScheduleRow(${i},-1)" style="padding:2px 7px;line-height:1">&#9650;</button>
            <button type="button" class="btn btn-sm" title="Move down" onclick="moveScheduleRow(${i},1)" style="padding:2px 7px;line-height:1">&#9660;</button>
          </span>` : '';

    return `<div data-sp-row="${i}" style="display:flex;gap:12px;padding:12px;background:var(--bg);border:1px solid var(--border);border-radius:6px">
      ${thumb ? `<img src="${thumb}" style="width:64px;height:64px;object-fit:cover;border-radius:4px;border:1px solid var(--border);flex-shrink:0" alt="">` : ''}
      <div style="flex:1;min-width:0">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
          <label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;margin:0"><input type="checkbox" checked data-sp-check="${i}" style="width:auto"> <strong>Plate ${pl.index}</strong></label>
          <span style="color:var(--text-muted);font-size:12px">${typeInfo}${pl.bedType ? ` / ${pl.bedType.replace(/_/g,' ')}` : ''}</span>
          ${colorDots}
          ${reorderCtrl}
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px 12px;font-size:13px">
          <div><label style="font-size:11px;color:var(--text-muted)">Name</label><input type="text" value="${esc(nameDefault)}" data-sp-name="${i}" style="width:100%;padding:4px 8px;font-size:13px"></div>
          <div><label style="font-size:11px;color:var(--text-muted)">Duration</label><div style="font-weight:600;padding:4px 0">${Math.floor(pl.printTimeMinutes/60)}h ${Math.round(pl.printTimeMinutes%60)}m</div></div>
          <div><label style="font-size:11px;color:var(--text-muted)">Plastic</label><div style="padding:4px 0">${fmtGrams(pl.weightGrams || 0)}</div></div>
          <div><label style="font-size:11px;color:var(--text-muted)">Objects</label><div style="padding:4px 0">${pl.objectCount || pl.objects?.length || 1}</div></div>
          <div style="grid-column:1/-1"><label style="font-size:11px;color:var(--text-muted)">Printer</label><select data-sp-printer="${i}" style="width:100%;padding:4px 8px;font-size:13px">
            <option value="">-- Select --</option>
            ${plannerPrinters.map(pr => `<option value="${pr.id}" ${pr.id == matchedPrinterId ? 'selected' : ''}>${esc(pr.name)}</option>`).join('')}
          </select></div>
          <div><label style="font-size:11px;color:var(--text-muted)">Customer</label><input type="text" value="${esc(project?.customer_name || '')}" data-sp-customer="${i}" style="width:100%;padding:4px 8px;font-size:13px"></div>
          <div><label style="font-size:11px;color:var(--text-muted)">Order #</label><input type="text" value="" data-sp-ordernr="${i}" style="width:100%;padding:4px 8px;font-size:13px"></div>
          <div><label style="font-size:11px;color:var(--text-muted)">Copies</label><input type="number" min="1" max="50" value="1" data-sp-copies="${i}" style="width:100%;padding:4px 8px;font-size:13px"></div>
        </div>
      </div>
    </div>`;
  });

  document.getElementById('edit-dialog-body').innerHTML = `
    <div style="display:flex;flex-direction:column;gap:12px">
      <div style="padding:8px 0;border-bottom:1px solid var(--border)">
        <div style="display:flex;gap:16px;align-items:center;margin-bottom:8px">
          <label style="font-size:13px;cursor:pointer;margin:0"><input type="radio" name="sp-mode" value="manual" checked style="margin-right:4px"> Pick date/time</label>
          <label style="font-size:13px;cursor:pointer;margin:0"><input type="radio" name="sp-mode" value="first-available" style="margin-right:4px"> First available slot</label>
          <label style="font-size:13px;cursor:pointer;margin:0"><input type="radio" name="sp-mode" value="queue" style="margin-right:4px"> Add to queue only (don't schedule)</label>
          <div style="flex:1;text-align:right;font-size:13px;color:var(--text-muted)" id="sp-total">Total: ${Math.floor(totalMins/60)}h ${Math.round(totalMins%60)}m — ${parsed.plates.length} plate${parsed.plates.length > 1 ? 's' : ''}</div>
        </div>
        <div id="sp-manual" style="display:flex;gap:12px;align-items:end">
          <div><label style="font-size:12px;font-weight:600;color:var(--text-muted)">Start Date</label><input type="date" id="sp-date" value="${todayStr}" style="padding:6px 10px;font-size:14px"></div>
          <div><label style="font-size:12px;font-weight:600;color:var(--text-muted)">Start Time</label><input type="time" id="sp-time" value="08:00" style="padding:6px 10px;font-size:14px"></div>
        </div>
        <div style="margin-top:8px">
          <label style="font-size:12px;font-weight:600;color:var(--text-muted)">Project (in PrintFarm)</label>
          <input type="text" id="sp-project" list="sp-project-list" value="${esc(project?.name || '')}" placeholder="Optional — new or existing" style="width:100%;padding:6px 10px;font-size:14px">
          <datalist id="sp-project-list">${(openProjects || []).map(p => `<option value="${escAttr(p.label)}"></option>`).join('')}</datalist>
        </div>
        <div id="sp-auto" style="display:none;font-size:13px;color:var(--text-muted);padding:6px 0">
          Jobs will be scheduled at the first available moment per printer.
        </div>
        <div id="sp-queue" style="display:none;font-size:13px;color:var(--text-muted);padding:6px 0">
          Jobs will be added to the PrintFarm queue without a start time. Schedule them there later.
        </div>
      </div>
      <div id="sp-rows" style="display:flex;flex-direction:column;gap:12px">${rows.join('')}</div>
    </div>`;

  // Store data for confirm
  window._spParsed = parsed;
  window._spFileId = fileId;
  window._spProject = project;
  // User-defined scheduling order (plate indices); mutated by moveScheduleRow.
  window._spOrder = parsed.plates.map((_, i) => i);

  // Wire up mode toggle + total update
  document.querySelectorAll('input[name="sp-mode"]').forEach(r => {
    r.addEventListener('change', () => {
      if (!r.checked) return;
      document.getElementById('sp-manual').style.display = r.value === 'manual' ? 'flex' : 'none';
      document.getElementById('sp-auto').style.display = r.value === 'first-available' ? '' : 'none';
      document.getElementById('sp-queue').style.display = r.value === 'queue' ? '' : 'none';
      document.getElementById('btn-edit-dialog-save').textContent = scheduleButtonLabel(r.value);
    });
  });
  document.querySelectorAll('[data-sp-check]').forEach(cb => {
    cb.addEventListener('change', () => {
      let mins = 0, cnt = 0;
      parsed.plates.forEach((pl, i) => { if (document.querySelector(`[data-sp-check="${i}"]`)?.checked) { mins += pl.printTimeMinutes || 0; cnt++; } });
      document.getElementById('sp-total').textContent = `Total: ${Math.floor(mins/60)}h ${Math.round(mins%60)}m — ${cnt} plate${cnt !== 1 ? 's' : ''}`;
    });
  });

  document.getElementById('btn-edit-dialog-save').style.display = '';
  document.getElementById('btn-edit-dialog-save').textContent = 'Schedule Jobs';
  document.getElementById('btn-edit-dialog-save').onclick = () => confirmSchedulePrint();
}

// Mode radios are locked while a schedule request is in flight so the button
// label restored afterwards can never disagree with the selected mode.
function setScheduleModeLocked(locked) {
  document.querySelectorAll('input[name="sp-mode"]').forEach(r => { r.disabled = locked; });
}

async function confirmSchedulePrint() {
  const parsed = window._spParsed;
  if (!parsed) return;

  const btn = document.getElementById('btn-edit-dialog-save');
  btn.disabled = true;
  setScheduleModeLocked(true);
  const selectedMode = document.querySelector('input[name="sp-mode"]:checked')?.value || 'manual';
  btn.textContent = selectedMode === 'queue' ? 'Adding...' : 'Scheduling...';

  try {
    const meta = buildScheduleMeta(selectedMode, document.getElementById('sp-date').value, document.getElementById('sp-time').value);
    if (!meta) { await showAlert({ title: 'Scheduler', message: 'Start date required.' }); return; }
    const { mode, startISO } = meta;

    // Best-effort: enrich color names from filament-manager. Falls back to
    // hexToName when the sibling app is unreachable or has no matching hex.
    const filamentCatalog = await fetchFilamentCatalog().catch(() => []);

    const inputs = parsed.plates.map((pl, i) => {
      const isDual = pl.isDualExtruder || (pl.nozzleCount || 1) >= 2;
      const colors = (pl.filaments || []).map(f => {
        const profile = parsed.filamentProfiles?.[f.id - 1];
        const hex   = f.color || '#888888';
        const brand = profile?.vendor && profile.vendor !== 'Generic' ? profile.vendor : '';
        const fmMatch = matchFilamentInCatalog({ color: hex, brand, type: f.type }, filamentCatalog);
        return {
          color: hex,
          name: fmMatch?.colorName || hexToName(hex),
          brand: fmMatch?.brand || brand,
          extruder: isDual && f.extruder ? (f.extruder === 1 ? 'L' : 'R') : null,
          grams: f.usedGrams,   // per-filament grams — enables per-colour Material Required split
        };
      });
      return {
        checked: !!document.querySelector(`[data-sp-check="${i}"]`)?.checked,
        plateIndex: pl.index,
        name: document.querySelector(`[data-sp-name="${i}"]`)?.value || `Plate ${pl.index}`,
        printerId: parseInt(document.querySelector(`[data-sp-printer="${i}"]`)?.value) || null,
        customerName: document.querySelector(`[data-sp-customer="${i}"]`)?.value || null,
        orderNr: document.querySelector(`[data-sp-ordernr="${i}"]`)?.value || null,
        durationMins: Math.round(pl.printTimeMinutes || 0),
        bedType: pl.bedType || null,
        copies: sanitizeCopies(document.querySelector(`[data-sp-copies="${i}"]`)?.value),
        // Physical item count on this plate (objects excl. wipe tower). Forwarded
        // to the planner so each created job seeds its `items` from the 3MF.
        items: pl.objectCount ?? null,
        colors,
      };
    });

    // Emit checked plates in the user-defined order; the planner expands each
    // plate's `copies` into N sequential jobs on the plate's printer.
    const order = window._spOrder || parsed.plates.map((_, i) => i);
    const plates = buildScheduleQueue(order, inputs);

    if (!plates.length) { await showAlert({ title: 'Scheduler', message: 'No plates selected.' }); return; }

    // Download the 3MF file now for sending to the planner
    btn.textContent = 'Downloading 3MF...';
    const fileRes = await fetch(`/api/files/${window._spFileId}/download`);
    if (!fileRes.ok) throw new Error('Failed to fetch 3MF file');
    const fileBuffer = await fileRes.arrayBuffer();

    btn.textContent = 'Sending to planner...';
    const res = await fetch(`${plannerPublicUrl}/api/import-3mf-schedule`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Schedule': encodeURIComponent(JSON.stringify({ plates, startISO, mode, project: document.getElementById('sp-project')?.value?.trim() || null })),
      },
      body: fileBuffer,
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Scheduling failed');
    }

    const result = await res.json();
    // Show success dialog — replace body, hide save button, set cancel to "Close"
    document.getElementById('edit-dialog-title').textContent = mode === 'queue' ? 'Added to Queue!' : 'Print Scheduled!';
    document.getElementById('edit-dialog-body').innerHTML = `
      <div style="text-align:center;padding:20px">
        <p style="font-size:16px;margin-bottom:12px">${result.jobs?.length || plates.length} job${(result.jobs?.length || plates.length) > 1 ? 's' : ''} ${mode === 'queue' ? 'added to the queue' : 'scheduled successfully'}</p>
        <button class="btn btn-primary" onclick="window.open('${esc(plannerPublicUrl || plannerUrl)}', 'printfarm-planner'); closeModal('edit-dialog');">Open PrintFarm Planner</button>
      </div>`;
    document.getElementById('btn-edit-dialog-save').style.display = 'none';
    document.querySelector('#edit-dialog [data-close]').textContent = 'Close';
  } catch (e) {
    await showAlert({ title: 'Scheduler', message: 'Schedule failed: ' + e.message });
  } finally {
    btn.disabled = false;
    setScheduleModeLocked(false);
    btn.textContent = scheduleButtonLabel(document.querySelector('input[name="sp-mode"]:checked')?.value || 'manual');
    window._spParsed = null;
    window._spFileId = null;
  }
}

/* ================================================================== */
/*  Touch & bottom sheet                                               */
/* ================================================================== */
let isTouchDevice = false;
document.addEventListener('touchstart', () => { isTouchDevice = true; }, { once: true, passive: true });

function showBottomSheet(html) {
  const overlay = document.getElementById('bottom-sheet-overlay');
  const sheet = document.getElementById('bottom-sheet');
  document.getElementById('bottom-sheet-content').innerHTML = html;
  overlay.classList.add('open');
  sheet.offsetHeight; // force reflow
  sheet.classList.add('open');
  overlay.addEventListener('click', hideBottomSheet, { once: true });
}

function hideBottomSheet() {
  document.getElementById('bottom-sheet').classList.remove('open');
  document.getElementById('bottom-sheet-overlay').classList.remove('open');
}

// Swipe down to dismiss
(function() {
  const sheet = document.getElementById('bottom-sheet');
  let startY = 0;
  sheet.addEventListener('touchstart', e => { startY = e.touches[0].clientY; }, { passive: true });
  sheet.addEventListener('touchmove', e => {
    if (e.touches[0].clientY - startY > 60) hideBottomSheet();
  }, { passive: true });
})();

function addLongPress(el, callback, duration = 500) {
  let timer = null, triggered = false;
  el.addEventListener('touchstart', e => {
    triggered = false;
    timer = setTimeout(() => { triggered = true; if (navigator.vibrate) navigator.vibrate(30); callback(e); }, duration);
  }, { passive: true });
  el.addEventListener('touchmove', () => { if (timer) { clearTimeout(timer); timer = null; } }, { passive: true });
  el.addEventListener('touchend', e => { if (timer) { clearTimeout(timer); timer = null; } if (triggered) { e.preventDefault(); triggered = false; } });
  el.addEventListener('touchcancel', () => { if (timer) { clearTimeout(timer); timer = null; } triggered = false; }, { passive: true });
}

// After render, attach long-press to project cards
function attachLongPress() {
  document.querySelectorAll('.summary-card[data-project-id]').forEach(el => {
    addLongPress(el, () => {
      const id = parseInt(el.dataset.projectId);
      showProjectBottomSheet(id);
    });
  });
}

function showProjectBottomSheet(projectId, returnFocusId = '') {
  const p = findProject(projectId);
  if (!p) return;
  const archiveLabel = p.archived ? 'Unarchive' : 'Archive';
  showBottomSheet(`
    <div class="bottom-sheet-header">${esc(p.name)}</div>
    <button class="bottom-sheet-item" onclick="hideBottomSheet();navigateToProject(${projectId})">Open</button>
    <button class="bottom-sheet-item" onclick="hideBottomSheet();duplicateProject(${projectId})">Duplicate</button>
    <button class="bottom-sheet-item" onclick="hideBottomSheet();openProjectModal(${projectId}, '${returnFocusId}')">Edit</button>
    <button class="bottom-sheet-item" onclick="hideBottomSheet();toggleArchive(${projectId})">${archiveLabel}</button>
    <button class="bottom-sheet-item danger" onclick="hideBottomSheet();deleteProject(${projectId}, '${returnFocusId}')">Delete</button>
    ${projectCategoryPicker(p)}
  `);
}

/* ================================================================== */
/*  Topbar                                                             */
/* ================================================================== */
document.getElementById('btn-new-project').addEventListener('click', () => openProjectModal());
document.getElementById('btn-logout').addEventListener('click', async () => { await POST('/logout'); window.location.replace('/login'); });

/* ================================================================== */
/*  Drag & Drop                                                        */
/* ================================================================== */
document.addEventListener('dragover', e => {
  const zone = e.target.closest('.drop-zone');
  if (zone) { e.preventDefault(); zone.classList.add('drop-zone-active'); }
});
document.addEventListener('dragleave', e => {
  const zone = e.target.closest('.drop-zone');
  if (zone && !zone.contains(e.relatedTarget)) zone.classList.remove('drop-zone-active');
});
document.addEventListener('drop', e => {
  const zone = e.target.closest('.drop-zone');
  if (!zone) return;
  e.preventDefault();
  zone.classList.remove('drop-zone-active');
  const projectId = parseInt(zone.dataset.projectId);
  const type = zone.dataset.dropType;
  const files = e.dataTransfer?.files;
  if (!files?.length || !projectId) return;

  if (type === 'image') {
    // Pre-check: a .3mf dropped onto the photo strip means "use the
    // slicer thumbnails as reference images" — not an image upload.
    const fileArr = Array.from(files);
    const threeMf = fileArr.find(f => f.name.toLowerCase().endsWith('.3mf'));
    if (threeMf) {
      extractAndUploadThumbnails(projectId, threeMf);
      return;
    }
    const fakeInput = { files, value: '', _files: fileArr };
    uploadImage(projectId, fakeInput);
  } else if (type === 'file') {
    const fakeInput = { files, value: '' };
    uploadFile(projectId, fakeInput);
  } else if (type === '3mf') {
    const file = Array.from(files).find(f => f.name.toLowerCase().endsWith('.3mf'));
    if (file) {
      const fakeInput = { files: [file], value: '' };
      Object.defineProperty(fakeInput, 'files', { value: [file] });
      import3mf(projectId, { files: [file], value: '' });
    }
  }
});

/* ================================================================== */
/*  Verify Batch modal                                                 */
/* ================================================================== */

function openVerifyModal(projectId) {
  const p = findProject(projectId);
  if (!p) return;

  verifyProjectId = projectId;

  const pricing = p.calculation && p.calculation.pricing;
  const productionCost = pricing ? pricing.productionCost : 0;
  // A recorded EUR 0 is a price (actualMargin is set); a lock deriving no price is not.
  const actualPrice    = p.calculation?.actualMargin ? p.calculation.effectiveSalesPrice : null;
  const suggestedPrice = pricing ? pricing.suggestedPrice : 0;
  const sellingPrice      = actualPrice !== null ? actualPrice : suggestedPrice;
  // Label rename per task #352: project's stored/calculated price → "Calculated selling price"
  const sellingPriceLabel = actualPrice !== null ? 'Calculated selling price' : 'Suggested price';

  verifyProjectRef = {
    itemsPerSet:       p.items_per_set || 1,
    productionCost,
    sellingPrice,
    sellingPriceLabel,
    hourlyRate: Number(settings.hourly_rate) || 40,
  };

  // Reset state
  verifyPlates        = [];
  verifySupplies      = [];
  verifyPreMinutes    = 0;
  verifyPostMinutes   = 0;
  verifyHourlyRate    = verifyProjectRef.hourlyRate;
  verifyActualSelling = 0;

  renderVerifyModal();
  openModal('verify-modal');
}

function renderVerifyModal() {
  const ref = verifyProjectRef;
  if (!ref) return;

  // Build plates rows HTML — one file-level row + per-plate sub-rows per file
  let platesRows = '';
  let totalItemsAllFiles = 0;
  verifyPlates.forEach((file, fileIdx) => {
    const printerOptions = printers.map(pr =>
      `<option value="${pr.id}" ${file.printerId === pr.id ? 'selected' : ''}>${esc(pr.name)}</option>`
    ).join('');
    const materialOptions = materials.map(m =>
      `<option value="${m.id}" ${file.materialId === m.id ? 'selected' : ''}>${esc(m.name)}</option>`
    ).join('');
    const srcPlates = (file.parsedResult && file.parsedResult.plates && file.parsedResult.plates.length > 0)
      ? file.parsedResult.plates
      : [{ printTimeMinutes: 0, weightGrams: 0, index: 1 }];
    // File-level row: filename + printer/material selects + remove button
    platesRows += `<tr style="background:var(--surface-hover)">
      <td style="font-size:12px;word-break:break-all"><strong>${esc(file.filename)}</strong>
        <span style="font-size:11px;color:var(--text-muted);margin-left:4px">(${srcPlates.length} plate${srcPlates.length !== 1 ? 's' : ''})</span>
      </td>
      <td><select onchange="verifySetPlateField(${fileIdx},'printerId',+this.value);verifyScheduleRecompute()">
        <option value="">-- printer --</option>${printerOptions}
      </select></td>
      <td><select onchange="verifySetPlateField(${fileIdx},'materialId',+this.value);verifyScheduleRecompute()">
        <option value="">-- material --</option>${materialOptions}
      </select></td>
      <td></td><td></td><td></td>
      <td><button class="btn btn-icon btn-sm" onclick="verifyRemovePlate(${fileIdx})" title="Remove">&times;</button></td>
    </tr>`;
    // Per-plate sub-rows
    srcPlates.forEach((srcPlate, plateIdx) => {
      const itemCount = (file.plateItems && file.plateItems[plateIdx] != null) ? file.plateItems[plateIdx] : 1;
      totalItemsAllFiles += itemCount;
      const tMin = srcPlate.printTimeMinutes || 0;
      const wGr  = srcPlate.weightGrams      || 0;
      platesRows += `<tr>
        <td style="font-size:12px;padding-left:20px;color:var(--text-muted)">
          Plate ${srcPlate.index || (plateIdx + 1)}
        </td>
        <td></td><td></td>
        <td style="font-size:12px">${tMin > 0 ? Math.round(tMin) + ' min' : '—'}</td>
        <td style="font-size:12px">${wGr > 0 ? fmtGrams(wGr) : '—'}</td>
        <td><input type="number" min="1" value="${itemCount}" style="width:60px"
          onchange="verifySetPlateItemCount(${fileIdx},${plateIdx},+this.value||1);verifyScheduleRecompute()"></td>
        <td></td>
      </tr>`;
    });
  });

  // Build supplies rows HTML
  let suppliesRows = '';
  verifySupplies.forEach((s, idx) => {
    suppliesRows += `<tr>
      <td><input type="text" value="${esc(s.description)}" placeholder="Description"
        onchange="verifySetSupplyField(${idx},'description',this.value);verifyScheduleRecompute()"></td>
      <td><input type="number" min="0" step="0.01" value="${s.price_excl_vat}" style="width:80px"
        onchange="verifySetSupplyField(${idx},'price_excl_vat',+this.value||0);verifyScheduleRecompute()"></td>
      <td><input type="number" min="1" value="${s.quantity}" style="width:60px"
        onchange="verifySetSupplyField(${idx},'quantity',+this.value||1);verifyScheduleRecompute()"></td>
      <td><button class="btn btn-icon btn-sm" onclick="verifyRemoveSupply(${idx})" title="Remove">&times;</button></td>
    </tr>`;
  });

  document.getElementById('verify-modal-body').innerHTML = `
    <div style="margin-bottom:12px">
      <strong>Reference:</strong>
      Production cost: <strong>${fmt(ref.productionCost)}/set</strong> ·
      ${ref.sellingPriceLabel}: <strong>${fmt(ref.sellingPrice)}/set</strong> ·
      Items per set: <strong>${ref.itemsPerSet}</strong>
    </div>

    <h4 style="margin:0 0 6px">3MF Files</h4>
    <table class="eh-table" style="width:100%;margin-bottom:4px">
      <thead><tr>
        <th>File / Plate</th><th>Printer</th><th>Material</th><th>Print time</th><th>Weight</th><th>Items</th><th></th>
      </tr></thead>
      <tbody id="verify-plates-body">${platesRows}</tbody>
    </table>
    ${verifyPlates.length > 0 ? `<div style="text-align:right;font-size:12px;margin-bottom:8px;color:var(--text-muted)">
      <strong>Total items in print file(s): ${totalItemsAllFiles}</strong>
    </div>` : ''}
    <div style="margin-bottom:12px">
      <input type="file" id="verify-file-input" accept=".3mf" multiple style="display:none"
        onchange="verifyHandleFiles(this.files)">
      <button class="btn btn-sm btn-primary" onclick="document.getElementById('verify-file-input').click()">
        + Upload .3mf files
      </button>
      <span id="verify-upload-status" style="font-size:12px;margin-left:8px;color:var(--text-muted)"></span>
    </div>

    <h4 style="margin:0 0 6px">Processing Time</h4>
    <div class="form-grid" style="margin-bottom:12px">
      <div class="form-group">
        <label>Pre-processing time (minutes total)</label>
        <input type="number" min="0" value="${verifyPreMinutes}" class="eh-input"
          onchange="verifyPreMinutes=+this.value||0;verifyScheduleRecompute()">
      </div>
      <div class="form-group">
        <label>Post-processing time (minutes total)</label>
        <input type="number" min="0" value="${verifyPostMinutes}" class="eh-input"
          onchange="verifyPostMinutes=+this.value||0;verifyScheduleRecompute()">
      </div>
    </div>

    <h4 style="margin:0 0 6px">Hourly Rate Override</h4>
    <div class="form-group" style="max-width:180px;margin-bottom:12px">
      <label>€/h (time cost only) (excl. VAT)</label>
      <input type="number" min="0" step="0.01" value="${verifyHourlyRate}" class="eh-input"
        onchange="verifyHourlyRate=+this.value||0;verifyScheduleRecompute()">
    </div>

    <h4 style="margin:0 0 6px">My Actual Selling Price</h4>
    <div class="form-group" style="max-width:280px;margin-bottom:12px">
      <label>Whole batch, incl. VAT (€) — leave 0 to skip</label>
      <input type="number" min="0" step="0.01" value="${verifyActualSelling || ''}" placeholder="0.00" class="eh-input"
        onchange="verifyActualSelling=+this.value||0;verifyScheduleRecompute()">
    </div>

    <h4 style="margin:0 0 6px">Supplies &amp; Packaging</h4>
    <table class="eh-table" style="width:100%;margin-bottom:8px">
      <thead><tr>
        <th>Description</th><th>Price excl. VAT (€)</th><th>Qty</th><th></th>
      </tr></thead>
      <tbody id="verify-supplies-body">${suppliesRows}</tbody>
    </table>
    <div style="margin-bottom:16px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <button class="btn btn-sm btn-primary" onclick="verifyAddSupply()">+ Add line</button>
      ${(extraCostItems && extraCostItems.length > 0) ? `
      <select id="verify-catalog-select" class="ec-add-select">
        <option value="">Add supply from catalog...</option>
        ${extraCostItems.map(eci => `<option value="${eci.id}">${esc(eci.name)} (${fmt(eci.price_excl_vat)})</option>`).join('')}
      </select>
      <button class="btn btn-sm btn-primary" onclick="verifyAddFromCatalog()">Add</button>
      ` : ''}
    </div>

    <div id="verify-result" style="border-top:1px solid var(--border);padding-top:12px;margin-top:8px">
      <p style="color:var(--text-muted);font-size:13px">Add at least one .3mf file to see results.</p>
    </div>
  `;
}

function verifySetPlateField(idx, field, value) {
  if (verifyPlates[idx]) verifyPlates[idx][field] = value;
}

function verifySetPlateItemCount(fileIdx, plateIdx, value) {
  if (verifyPlates[fileIdx]) {
    if (!verifyPlates[fileIdx].plateItems) verifyPlates[fileIdx].plateItems = [];
    verifyPlates[fileIdx].plateItems[plateIdx] = value;
  }
}

function verifyRemovePlate(idx) {
  verifyPlates.splice(idx, 1);
  renderVerifyModal();
  verifyScheduleRecompute();
}

function verifyAddSupply() {
  verifySupplies.push({ description: '', price_excl_vat: 0, quantity: 1 });
  renderVerifyModal();
  verifyScheduleRecompute();
}

function verifyAddFromCatalog() {
  const sel = document.getElementById('verify-catalog-select');
  const ecId = parseInt(sel?.value);
  if (!ecId) return;
  const item = (extraCostItems || []).find(e => e.id === ecId);
  if (!item) return;
  verifySupplies.push({
    description:    item.name,
    price_excl_vat: item.price_excl_vat,
    quantity:       item.default_quantity || 1,
  });
  renderVerifyModal();
  verifyScheduleRecompute();
}

function verifySetSupplyField(idx, field, value) {
  if (verifySupplies[idx]) verifySupplies[idx][field] = value;
}

function verifyRemoveSupply(idx) {
  verifySupplies.splice(idx, 1);
  renderVerifyModal();
  verifyScheduleRecompute();
}

async function verifyHandleFiles(fileList) {
  const status = document.getElementById('verify-upload-status');
  const files = Array.from(fileList);
  if (!files.length) return;

  status.textContent = `Parsing ${files.length} file(s)…`;

  for (const file of files) {
    try {
      const buf = await file.arrayBuffer();
      const parsed = await fetch('/api/parse-3mf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
      }).then(r => r.json());

      // Auto-match printer
      const norm = s => String(s || '').toLowerCase().replace(/[\s\-_]+/g, '').replace('lab', '');
      let printerId = null;
      if (parsed.printerName) {
        const pNorm = norm(parsed.printerName);
        const match = printers.find(pr => { const n = norm(pr.name); return pNorm.includes(n) || n.includes(pNorm); });
        if (match) printerId = match.id;
      }

      // Auto-match material from first plate filamentType
      let materialId = null;
      const firstPlate = parsed.plates && parsed.plates[0];
      if (firstPlate && firstPlate.filamentType && firstPlate.filamentType !== 'Mixed') {
        const ft = firstPlate.filamentType.toLowerCase();
        const matchMat = materials.find(m => {
          const mt = m.material_type.toLowerCase();
          return mt.includes(ft) || ft.includes(mt.split(/\s/)[0]);
        });
        if (matchMat) materialId = matchMat.id;
      }

      // Seed plateItems from objectCount across all plates (multi-plate fix, task #352)
      const plateItems = (parsed.plates && parsed.plates.length > 0)
        ? parsed.plates.map(p => p.objectCount || 1)
        : [1];
      verifyPlates.push({ filename: file.name, parsedResult: parsed, printerId, materialId, plateItems });
    } catch (err) {
      status.textContent = `Parse error: ${err.message}`;
      return;
    }
  }

  status.textContent = '';
  renderVerifyModal();
  verifyScheduleRecompute();
}

function verifyScheduleRecompute() {
  clearTimeout(_verifyRecomputeTimer);
  _verifyRecomputeTimer = setTimeout(verifyRecompute, 250);
}

async function verifyRecompute() {
  if (!verifyProjectRef) return;
  const resultDiv = document.getElementById('verify-result');
  if (!resultDiv) return;

  if (verifyPlates.length === 0) {
    resultDiv.style.display = 'block';
    resultDiv.innerHTML = '<p style="color:var(--text-muted);font-size:13px">Add at least one .3mf file to see results.</p>';
    return;
  }

  resultDiv.style.display = 'block';
  resultDiv.innerHTML = '<em style="color:var(--text-muted);font-size:13px">Calculating…</em>';

  try {
    // Flatten all plates from all files (multi-plate fix, task #352)
    const platesPayload = verifyPlates.flatMap(p => {
      const srcPlates = (p.parsedResult && p.parsedResult.plates && p.parsedResult.plates.length > 0)
        ? p.parsedResult.plates
        : [{ printTimeMinutes: 0, weightGrams: 0 }];
      return srcPlates.map((srcPlate, plateIdx) => ({
        printer_id:         p.printerId  || null,
        material_id:        p.materialId || null,
        print_time_minutes: srcPlate.printTimeMinutes || 0,
        plastic_grams:      srcPlate.weightGrams      || 0,
        items_per_plate:    (p.plateItems && p.plateItems[plateIdx] != null) ? p.plateItems[plateIdx] : 1,
      }));
    });

    const suppliesPayload = verifySupplies.map(s => ({
      description:    s.description,
      price_excl_vat: s.price_excl_vat,
      quantity:       s.quantity,
    }));

    const body = {
      plates:                     platesPayload,
      preProcessingMinutes:       verifyPreMinutes,
      postProcessingMinutes:      verifyPostMinutes,
      hourlyRate:                 verifyHourlyRate,
      supplies:                   suppliesPayload,
      itemsPerSet:                verifyProjectRef.itemsPerSet,
      projectProductionCost:      verifyProjectRef.productionCost,
      projectSellingPrice:        verifyProjectRef.sellingPrice,
      actualSellingTotalInclVat:  verifyActualSelling || 0,
    };

    const result = await POST(`/api/projects/${verifyProjectId}/verify-batch`, body);
    if (!result) return;

    renderVerifyResult(result, verifyProjectRef);
  } catch (err) {
    if (resultDiv) resultDiv.innerHTML = `<span style="color:var(--danger)">Error: ${esc(err.message)}</span>`;
  }
}

async function runVerification() {
  const ref = verifyProjectRef;
  if (!ref) return;

  const resultDiv = document.getElementById('verify-result');
  if (resultDiv) { resultDiv.style.display = 'block'; resultDiv.innerHTML = '<em>Calculating…</em>'; }

  try {
    // Collect current input values from DOM before submitting
    // (onchange handlers update state, but we read fresh from DOM too)
    const preEl  = document.querySelector('#verify-modal-body input[onchange*="verifyPreMinutes"]');
    const postEl = document.querySelector('#verify-modal-body input[onchange*="verifyPostMinutes"]');
    const rateEl = document.querySelector('#verify-modal-body input[onchange*="verifyHourlyRate"]');
    if (preEl)  verifyPreMinutes  = +preEl.value  || 0;
    if (postEl) verifyPostMinutes = +postEl.value || 0;
    if (rateEl) verifyHourlyRate  = +rateEl.value || 0;

    // Flatten all plates from all files (multi-plate fix, task #352)
    const platesPayload = verifyPlates.flatMap(p => {
      const srcPlates = (p.parsedResult && p.parsedResult.plates && p.parsedResult.plates.length > 0)
        ? p.parsedResult.plates
        : [{ printTimeMinutes: 0, weightGrams: 0 }];
      return srcPlates.map((srcPlate, plateIdx) => ({
        printer_id:         p.printerId  || null,
        material_id:        p.materialId || null,
        print_time_minutes: srcPlate.printTimeMinutes || 0,
        plastic_grams:      srcPlate.weightGrams      || 0,
        items_per_plate:    (p.plateItems && p.plateItems[plateIdx] != null) ? p.plateItems[plateIdx] : 1,
      }));
    });

    const suppliesPayload = verifySupplies.map(s => ({
      description:   s.description,
      price_excl_vat: s.price_excl_vat,
      quantity:       s.quantity,
    }));

    const body = {
      plates:                     platesPayload,
      preProcessingMinutes:       verifyPreMinutes,
      postProcessingMinutes:      verifyPostMinutes,
      hourlyRate:                 verifyHourlyRate,
      supplies:                   suppliesPayload,
      itemsPerSet:                ref.itemsPerSet,
      projectProductionCost:      ref.productionCost,
      projectSellingPrice:        ref.sellingPrice,
      actualSellingTotalInclVat:  verifyActualSelling || 0,
    };

    const result = await POST(`/api/projects/${verifyProjectId}/verify-batch`, body);
    if (!result) return;

    renderVerifyResult(result, ref);
  } catch (err) {
    if (resultDiv) resultDiv.innerHTML = `<span style="color:var(--danger)">Error: ${esc(err.message)}</span>`;
  }
}

function renderVerifyResult(result, ref) {
  const resultDiv = document.getElementById('verify-result');
  if (!resultDiv) return;

  if (result.sellableUnits === 0) {
    resultDiv.innerHTML = `<div class="pricing-block" style="color:var(--danger)">
      <strong>Not enough pieces for a complete set.</strong>
      Got ${result.totalPieces} piece(s), need ${ref.itemsPerSet} per set.
    </div>`;
    return;
  }

  const cpu = result.actualCostPerUnit;
  const cpuFinite = Number.isFinite(cpu);

  // Margin-threshold indicator for vs-selling-price (mirrors project pricing thresholds)
  function sellingIndicator(deltaPct) {
    // NOTE (#729): this colours a COST DELTA against margin thresholds, which
    // is a pre-existing category error and is deliberately not fixed here. Only
    // the renamed settings keys are carried across.
    const green  = settings.default_target_margin_pct || 40;
    const orange = settings.lowest_target_margin_pct  || 25;
    if (deltaPct >= green)  return 'green';
    if (deltaPct >= orange) return 'orange';
    return 'red';
  }

  // Cost-coverage indicator for vs-production-cost (green ≥ 0, red < 0)
  function costIndicator(delta) {
    return (delta !== null && delta >= 0) ? 'green' : 'red';
  }

  function fmtSign(n) { return n >= 0 ? `+${fmt(n)}` : fmt(n); }
  function fmtSignPct(n) { return (n >= 0 ? '+' : '') + Number(n || 0).toFixed(1) + '%'; }

  const vpc  = result.vsProductionCost;
  const vsp  = result.vsSellingPrice;

  const vpcDelta    = vpc  && vpc.delta  !== null ? vpc.delta  : null;
  const vpcDeltaPct = vpc  && vpc.deltaPct !== null ? vpc.deltaPct : null;
  const vspDelta    = vsp  && vsp.delta  !== null ? vsp.delta  : null;
  const vspDeltaPct = vsp  && vsp.deltaPct !== null ? vsp.deltaPct : null;

  const vpcBadge = vpcDelta !== null
    ? `<span class="margin-badge ${costIndicator(vpcDelta)}">${fmtSignPct(vpcDeltaPct)}</span>`
    : `<span class="margin-badge red">—</span>`;

  const vspBadge = vspDelta !== null
    ? `<span class="margin-badge ${sellingIndicator(vspDeltaPct)}">${fmtSignPct(vspDeltaPct)}</span>`
    : `<span class="margin-badge red">—</span>`;

  // Actual margin on batch (when Dirk entered an actual selling price)
  const amb = result.actualMarginOnBatch;
  const actualMarginBlock = amb ? `
    <div class="pricing-block" style="border:2px solid var(--${amb.indicator === 'green' ? 'green' : amb.indicator === 'orange' ? 'orange' : 'red'},#ccc);margin-bottom:8px">
      <h4 style="margin:0 0 4px">Margin on actual selling price</h4>
      <div style="font-size:12px;margin-bottom:4px">
        Actual (incl. VAT): <strong>${fmt(amb.actualSellingInclVat)}</strong> &nbsp;·&nbsp;
        Net (excl. ${settings.vat_rate || 21}% VAT): <strong>${fmt(amb.netRevenue)}</strong>
      </div>
      <div class="big-price" style="color:var(--${amb.absoluteMargin >= 0 ? 'green' : 'red'})">
        ${fmtSign(amb.absoluteMargin)}
      </div>
      <div class="sub">
        <span class="margin-badge ${amb.indicator}">${fmtSignPct(amb.marginPct)}</span>
        Profit excl. VAT &middot; ${amb.absoluteMargin >= 0 ? 'margin positive' : 'loss — cost exceeds net revenue'}
      </div>
    </div>` : '';

  resultDiv.innerHTML = `
    <h4 style="margin:0 0 8px">Result</h4>
    ${actualMarginBlock}
    <div class="pricing-grid" style="margin-bottom:8px">
      <div class="pricing-block">
        <h4>Total pieces</h4>
        <div class="big-price">${result.totalPieces}</div>
        <div class="sub">Sellable sets of ${ref.itemsPerSet}: <strong>${result.sellableUnits}</strong></div>
      </div>
      <div class="pricing-block">
        <h4>Actual cost per unit</h4>
        <div class="big-price">${cpuFinite ? fmt(cpu) : '—'}</div>
        <div class="sub">Total batch: ${fmt(result.totalBatchCost)}</div>
        <div class="sub" style="font-size:11px;opacity:.7">
          Printing: ${fmt(result.printingCost)} ·
          Post-proc: ${fmt(result.postProcessingCost)} ·
          Supplies: ${fmt(result.suppliesCost)}
        </div>
      </div>
      <div class="pricing-block">
        <h4>vs. Production cost (${fmt(ref.productionCost)}/set)</h4>
        <div class="big-price">${vpcDelta !== null ? fmtSign(vpcDelta) : '—'}</div>
        <div class="sub">${vpcBadge} ${vpcDelta !== null && vpcDelta >= 0 ? 'Cheaper than reference' : 'More expensive than reference'}</div>
      </div>
      <div class="pricing-block">
        <h4>vs. ${esc(ref.sellingPriceLabel)} (${fmt(ref.sellingPrice)}/set)</h4>
        <div class="big-price">${vspDelta !== null ? fmtSign(vspDelta) : '—'}</div>
        <div class="sub">${vspBadge} ${vspDelta !== null && vspDelta >= 0 ? 'Margin intact' : 'Below selling price'}</div>
      </div>
    </div>
  `;
}

/* ================================================================== */
/*  Init                                                               */
/* ================================================================== */
loadAll();

(async () => {
  try {
    const config = await GET('/api/config');
    const v = document.getElementById('app-version');
    if (v && config.version) v.textContent = `v${config.version}`;
    const d = document.getElementById('app-deploy');
    if (d && config.deploy) {
      d.textContent = `${config.deploy.branch}.${config.deploy.sha} (${config.deploy.timestamp})`;
    }
  } catch (_) { /* ignore */ }
})();
