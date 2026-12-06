'use strict';

require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { streamToFile } = require('./lib/stream-upload');
const express = require('express');
const { getDb, getSetting, setSetting, getAllSettings, DEFAULT_CATEGORY_ID, ARCHIVED_CATEGORY_ID } = require('./db');
const calc = require('./calc');
const { parse3mf, extractThumbnails } = require('./parse3mf');
const sharedAuth = require('./shared-auth');
const { readReleaseInfo } = require('./lib/release-info');

const deployInfo = readReleaseInfo(__dirname);

const UPLOADS_DIR = path.join(__dirname, 'data', 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const app = express();
app.use(express.json());

const SESSION_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days
const COOKIE_NAME = 'pc_session';

/* ------------------------------------------------------------------ */
/*  Auth middleware                                                     */
/* ------------------------------------------------------------------ */
function parseCookie(req) {
  const raw = req.headers.cookie || '';
  const match = raw.split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE_NAME + '='));
  return match ? match.split('=')[1] : null;
}

// DB health probe (no auth, no session; registered before requireAuth). Runs
// SELECT 1 on the real DB connection, so a broken native module (better-sqlite3
// built for another Node) shows up here. Never leaks error details.
app.get('/health', (_req, res) => {
  try {
    getDb().prepare('SELECT 1').get();
    res.json({ ok: true });
  } catch (_e) {
    res.status(503).json({ ok: false, error: 'db' });
  }
});

function requireAuth(req, res, next) {
  // Public paths
  const pub = ['/login', '/favicon.svg', '/favicon.ico', '/manifest.json', '/sw.js', '/apple-touch-icon.png', '/api/config'];
  if (pub.includes(req.path)) return next();

  const token = parseCookie(req);
  if (!token) {
    // Also accept shared JWT if enabled
    if (sharedAuth.validateSharedToken(req)) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
    return res.redirect('/login');
  }

  const db = getDb();
  const session = db.prepare('SELECT expires_at FROM sessions WHERE token = ?').get(token);
  if (!session || session.expires_at < Date.now()) {
    if (session) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly`);
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Session expired' });
    return res.redirect('/login');
  }

  next();
}

app.use(requireAuth);
app.use(express.static(path.join(__dirname, 'public')));

/* ------------------------------------------------------------------ */
/*  Auth routes                                                        */
/* ------------------------------------------------------------------ */
app.get('/login', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  if (username === process.env.ADMIN_USER && password === process.env.ADMIN_PASS) {
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + SESSION_TTL;
    getDb().prepare('INSERT INTO sessions (token, expires_at) VALUES (?, ?)').run(token, expiresAt);
    const cookies = [`${COOKIE_NAME}=${token}; Path=/; Max-Age=${SESSION_TTL / 1000}; HttpOnly`];
    const sharedCookie = sharedAuth.createSharedCookie(username);
    if (sharedCookie) cookies.push(sharedCookie);
    res.setHeader('Set-Cookie', cookies);
    return res.json({ ok: true });
  }
  res.status(401).json({ error: 'Invalid credentials' });
});

app.post('/logout', (_req, res) => {
  const token = parseCookie({ headers: { cookie: _req.headers.cookie } });
  if (token) getDb().prepare('DELETE FROM sessions WHERE token = ?').run(token);
  const cookies = [`${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly`];
  const clearShared = sharedAuth.clearSharedCookie();
  if (clearShared) cookies.push(clearShared);
  res.setHeader('Set-Cookie', cookies);
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/*  Settings API                                                       */
/* ------------------------------------------------------------------ */
app.get('/api/settings', (_req, res) => {
  res.json(getAllSettings(getDb()));
});

/**
 * Reject a margin setting at or above the cap.
 *
 * `default_target_margin_pct` SEEDS every new project's target, so an
 * out-of-range value there hands out targets the project routes themselves
 * refuse. Returns an error string, or null when the value is fine (including
 * for any key that is not a margin).
 */
function marginSettingError(key, value) {
  if (key !== 'default_target_margin_pct' && key !== 'lowest_target_margin_pct') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return `${key} must be a number`;
  const maxPct = calc.maxReachableMarginPct();
  if (n >= maxPct) return `${key} must be below ${maxPct}%`;
  return null;
}

app.put('/api/settings', (req, res) => {
  const db = getDb();
  const entries = req.body;
  if (typeof entries !== 'object') return res.status(400).json({ error: 'Expected object' });
  for (const [k, v] of Object.entries(entries)) {
    const err = marginSettingError(k, v);
    if (err) return res.status(400).json({ error: err, maxMarginPct: calc.maxReachableMarginPct() });
  }
  for (const [k, v] of Object.entries(entries)) {
    setSetting(db, k, v);
  }
  res.json(getAllSettings(db));
});

app.get('/api/settings/:key', (req, res) => {
  const val = getSetting(getDb(), req.params.key);
  res.json({ key: req.params.key, value: val });
});

app.put('/api/settings/:key', (req, res) => {
  const err = marginSettingError(req.params.key, req.body.value);
  if (err) return res.status(400).json({ error: err, maxMarginPct: calc.maxReachableMarginPct() });
  setSetting(getDb(), req.params.key, req.body.value);
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/*  Printers API                                                       */
/* ------------------------------------------------------------------ */
app.get('/api/printers', (_req, res) => {
  const db = getDb();
  const printers = db.prepare('SELECT * FROM printers ORDER BY name').all();
  for (const p of printers) {
    p.electricity = db.prepare('SELECT * FROM printer_electricity WHERE printer_id = ? ORDER BY material_type').all(p.id);
  }
  res.json(printers);
});

app.post('/api/printers', (req, res) => {
  const db = getDb();
  const { name, purchase_price = 0, expected_prints = 5000, earn_back_months = 24, electricity = [] } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });
  const r = db.prepare('INSERT INTO printers (name, purchase_price, expected_prints, earn_back_months) VALUES (?, ?, ?, ?)').run(name, purchase_price, expected_prints, earn_back_months);
  const pid = r.lastInsertRowid;
  const ins = db.prepare('INSERT INTO printer_electricity (printer_id, material_type, kwh_per_hour) VALUES (?, ?, ?)');
  for (const e of electricity) {
    ins.run(pid, e.material_type || 'PLA', e.kwh_per_hour || 0);
  }
  const printer = db.prepare('SELECT * FROM printers WHERE id = ?').get(pid);
  printer.electricity = db.prepare('SELECT * FROM printer_electricity WHERE printer_id = ?').all(pid);
  res.status(201).json(printer);
});

app.put('/api/printers/:id', (req, res) => {
  const db = getDb();
  const { name, purchase_price, expected_prints, earn_back_months, electricity } = req.body;
  db.prepare('UPDATE printers SET name=?, purchase_price=?, expected_prints=?, earn_back_months=? WHERE id=?')
    .run(name, purchase_price, expected_prints, earn_back_months, req.params.id);
  if (electricity) {
    db.prepare('DELETE FROM printer_electricity WHERE printer_id = ?').run(req.params.id);
    const ins = db.prepare('INSERT INTO printer_electricity (printer_id, material_type, kwh_per_hour) VALUES (?, ?, ?)');
    for (const e of electricity) {
      ins.run(req.params.id, e.material_type || 'PLA', e.kwh_per_hour || 0);
    }
  }
  const printer = db.prepare('SELECT * FROM printers WHERE id = ?').get(req.params.id);
  if (!printer) return res.status(404).json({ error: 'Not found' });
  printer.electricity = db.prepare('SELECT * FROM printer_electricity WHERE printer_id = ?').all(req.params.id);
  res.json(printer);
});

app.delete('/api/printers/:id', (req, res) => {
  getDb().prepare('DELETE FROM printers WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/*  Materials API                                                      */
/* ------------------------------------------------------------------ */
app.get('/api/materials', (_req, res) => {
  res.json(getDb().prepare('SELECT * FROM materials ORDER BY name').all());
});

app.post('/api/materials', (req, res) => {
  const { name, material_type = 'PLA', color = null, price_per_kg = 0, roll_weight_g = 1000 } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });
  const r = getDb().prepare('INSERT INTO materials (name, material_type, color, price_per_kg, roll_weight_g) VALUES (?,?,?,?,?)')
    .run(name, material_type, color, price_per_kg, roll_weight_g);
  res.status(201).json(getDb().prepare('SELECT * FROM materials WHERE id = ?').get(r.lastInsertRowid));
});

app.put('/api/materials/:id', (req, res) => {
  const { name, material_type, color, price_per_kg, roll_weight_g } = req.body;
  getDb().prepare('UPDATE materials SET name=?, material_type=?, color=?, price_per_kg=?, roll_weight_g=? WHERE id=?')
    .run(name, material_type, color, price_per_kg, roll_weight_g, req.params.id);
  const mat = getDb().prepare('SELECT * FROM materials WHERE id = ?').get(req.params.id);
  if (!mat) return res.status(404).json({ error: 'Not found' });
  res.json(mat);
});

app.delete('/api/materials/:id', (req, res) => {
  getDb().prepare('DELETE FROM materials WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/*  Extra Cost Items API                                               */
/* ------------------------------------------------------------------ */
app.get('/api/extra-costs', (_req, res) => {
  res.json(getDb().prepare('SELECT * FROM extra_cost_items ORDER BY name').all());
});

app.post('/api/extra-costs', (req, res) => {
  const { name, price_excl_vat = 0, default_included = 0, default_quantity = 1 } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });
  const r = getDb().prepare('INSERT INTO extra_cost_items (name, price_excl_vat, default_included, default_quantity) VALUES (?,?,?,?)')
    .run(name, price_excl_vat, default_included ? 1 : 0, default_quantity);
  res.status(201).json(getDb().prepare('SELECT * FROM extra_cost_items WHERE id = ?').get(r.lastInsertRowid));
});

app.put('/api/extra-costs/:id', (req, res) => {
  const { name, price_excl_vat, default_included, default_quantity } = req.body;
  getDb().prepare('UPDATE extra_cost_items SET name=?, price_excl_vat=?, default_included=?, default_quantity=? WHERE id=?')
    .run(name, price_excl_vat, default_included ? 1 : 0, default_quantity, req.params.id);
  const item = getDb().prepare('SELECT * FROM extra_cost_items WHERE id = ?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  res.json(item);
});

app.delete('/api/extra-costs/:id', (req, res) => {
  getDb().prepare('DELETE FROM extra_cost_items WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/*  Projects API                                                       */
/* ------------------------------------------------------------------ */

/** Normalize a printer/material name for fuzzy matching (mirrors client-side norm in app.js). */
function normName(s) { return String(s || '').toLowerCase().replace(/[\s\-_]+/g, '').replace('lab', ''); }

/**
 * Lazily backfill is_sliced for 3MF rows uploaded before the column existed.
 * Mutates each file object in place and persists the detected value.
 */
function backfillSliced(db, files) {
  for (const f of files) {
    if (f.is_sliced !== null && f.is_sliced !== undefined) continue;
    if (!f.filename || !f.filename.toLowerCase().endsWith('.3mf')) continue;
    try {
      const parsed = parse3mf(path.join(UPLOADS_DIR, f.filepath));
      f.is_sliced = parsed.sliced ? 1 : 0;
      db.prepare('UPDATE project_files SET is_sliced = ? WHERE id = ?').run(f.is_sliced, f.id);
    } catch { /* best-effort; leaves is_sliced NULL */ }
  }
}

/**
 * Resolve printer kwh_per_hour for a given printer_id + material_type.
 * Strategy: exact match → base type (first word) → PLA fallback.
 * Extracted at module scope so the verify-batch route can reuse it.
 */
/**
 * The settings default used to SEED a new project's target margin.
 *
 * `Number(x) || 40` would turn a deliberately stored 0 into 40, disagreeing with
 * calc.js, which treats 0 as a real target and only absence as absent. Absent
 * here means "no row / unparseable", not "zero".
 */
/** Valid `projects.plate_mode` values (#2135). */
const PLATE_MODES = ['parts', 'batch'];

/** Upper bound for a run count (#2146): far beyond any real print job, far below 2^53. */
const MAX_RUN_COUNT = 1000000;

/**
 * Validate a run-count input (items_per_set / items_per_plate, #2146): a whole
 * number 1..MAX_RUN_COUNT, JSON number or numeric string. The run maths divides
 * by it, so a fraction, 0, negative, unsafe or non-numeric value silently
 * corrupts every cost.
 *
 * THE null/omitted RULE, for every write path (POST, PUT, PATCH, import-3mf):
 * omitted (undefined) is handled by the CALLER (create/import default to 1,
 * update keeps the stored value: PUT and PATCH both initialise from the stored
 * row, tested on every route); explicit null is NOT omission and is rejected
 * here like any other non-number.
 *
 * `stored` = the value already in the row: an UNCHANGED legacy value (e.g. an old
 * REAL 2.5) is passed through so saving an unrelated field never gets blocked.
 * Copies of stored rows (plate/project duplicate) never go through here at all:
 * they copy the row server-side.
 * Returns { value } or { error }. No DB CHECK constraint on purpose (needs a
 * SQLite table rebuild on live data).
 */
function parseRunCount(raw, label, stored) {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (typeof n === 'number' && Number.isFinite(n)) {
    if (Number.isSafeInteger(n) && n >= 1 && n <= MAX_RUN_COUNT) return { value: n };
    if (stored !== undefined && stored !== null && Number(stored) === n) return { value: n };
  }
  return { error: `${label} must be a whole number between 1 and ${MAX_RUN_COUNT}` };
}

// SQLite identifier quoting: wrap in double quotes, double any embedded quote.
function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/**
 * Copy a project_plates row (#2146). The column list comes from the table itself
 * (PRAGMA table_info), so a column added later is copied automatically and can
 * never be dropped silently by a hand-written INSERT.
 *
 * Only `id` is never copied (identity, the database assigns a new one). Every
 * other column is copied from `src` unless the caller names it in `overrides`;
 * each caller states its overrides and why:
 *   - plate duplicate: project_id (same project, explicit), name (" (copy)"
 *     suffix), sort_order (appended at the end);
 *   - project duplicate: project_id (the new project), test_print_id (points at
 *     the OLD project's test print; re-wired to the new one afterwards).
 * Returns the new row id. Nothing about the row's kind (is_test_print), its 3MF
 * mapping (source_plate_index, source_file_id) or its share override
 * (charge_share_only) is ever reset by omission.
 */
function copyPlateRow(db, src, overrides) {
  const cols = db.prepare('PRAGMA table_info(project_plates)').all().map(c => c.name).filter(n => n !== 'id');
  const vals = cols.map(n => (Object.prototype.hasOwnProperty.call(overrides, n) ? overrides[n] : src[n]));
  return db.prepare(`INSERT INTO project_plates (${cols.map(quoteIdent).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...vals).lastInsertRowid;
}

function defaultTargetMargin(db) {
  const raw = getSetting(db, 'default_target_margin_pct');
  const n = Number(raw);
  return (raw === null || raw === undefined || raw === '' || !Number.isFinite(n)) ? 40 : n;
}

function resolveKwh(db, printerId, materialType) {
  if (!printerId) return 0;
  const mt = materialType || 'PLA';
  let elec = db.prepare('SELECT kwh_per_hour FROM printer_electricity WHERE printer_id = ? AND material_type = ?').get(printerId, mt);
  if (!elec) elec = db.prepare('SELECT kwh_per_hour FROM printer_electricity WHERE printer_id = ? AND material_type = ?').get(printerId, mt.split(/\s/)[0]);
  if (!elec) elec = db.prepare('SELECT kwh_per_hour FROM printer_electricity WHERE printer_id = ? AND material_type = ?').get(printerId, 'PLA');
  return elec ? elec.kwh_per_hour : 0;
}

/**
 * Build the test_prints and test_print_plates arrays for a project.
 * Returns real project_test_prints rows with attachmentBreakdowns,
 * plus synthetic orphan entries for is_test_print=1 plates with no test_print_id.
 */
function buildTestPrints(db, projectId, settings) {
  // Query all test-print plates for this project (for printer/material selects)
  const allTestPrintPlates = db.prepare(`
    SELECT pp.*,
      p.name as printer_name, p.purchase_price as printer_purchase_price,
      p.earn_back_months as printer_earn_back_months,
      m.name as material_name, m.material_type, m.price_per_kg as material_price_per_kg
    FROM project_plates pp
    LEFT JOIN printers p ON pp.printer_id = p.id
    LEFT JOIN materials m ON pp.material_id = m.id
    WHERE pp.project_id = ? AND pp.is_test_print = 1
    ORDER BY pp.sort_order, pp.id
  `).all(projectId);

  for (const pl of allTestPrintPlates) {
    pl.printer_kwh_per_hour = resolveKwh(db, pl.printer_id, pl.material_type);
  }

  // Helper: compute plate cost-only (no margin), mirroring calculateProject's plateBreakdowns path.
  function computePlateCost(plate) {
    const printer = {
      purchase_price: plate.printer_purchase_price || 0,
      earn_back_months: plate.printer_earn_back_months || 24,
      kwh_per_hour: plate.printer_kwh_per_hour || 0,
    };
    const material = { price_per_kg: plate.material_price_per_kg || 0 };
    const effectiveSettings = {
      ...settings,
      hourly_rate: Number(settings.hourly_rate) || 40,
      electricity_price_kwh: Number(settings.electricity_price_kwh) || 0.40,
    };
    return calc.calculatePlateCosts(plate, printer, material, effectiveSettings).totalPlateCost;
  }

  // Real test prints from project_test_prints
  const tpRows = db.prepare('SELECT * FROM project_test_prints WHERE project_id = ? ORDER BY sort_order, id').all(projectId);
  const testPrints = tpRows.map(tp => {
    const attachedPlates = allTestPrintPlates.filter(pl => pl.test_print_id == tp.id);
    const attachmentBreakdowns = attachedPlates.map(pl => {
      const fileRow = db.prepare('SELECT id, filename FROM project_files WHERE plate_id = ? LIMIT 1').get(pl.id);
      return {
        plateId: pl.id,
        name: pl.name,
        printer_id: pl.printer_id,
        material_id: pl.material_id,
        totalPlateCost: computePlateCost(pl),
        print_time_minutes: pl.print_time_minutes,
        plastic_grams: pl.plastic_grams,
        pre_processing_minutes: pl.pre_processing_minutes ?? 0,
        post_processing_minutes: pl.post_processing_minutes ?? 0,
        file_id: fileRow?.id ?? null,
        filename: fileRow?.filename ?? null,
      };
    });
    return {
      id: tp.id,
      description: tp.description,
      estimated_cost: tp.estimated_cost,
      sort_order: tp.sort_order,
      attachmentBreakdowns,
      isOrphan: false,
    };
  });

  // Orphan plates: is_test_print=1 AND test_print_id IS NULL
  const orphanPlates = allTestPrintPlates.filter(pl => pl.test_print_id == null);
  for (const pl of orphanPlates) {
    const computedCost = computePlateCost(pl);
    const orphanFileRow = db.prepare('SELECT id, filename FROM project_files WHERE plate_id = ? LIMIT 1').get(pl.id);
    testPrints.push({
      id: null,
      description: pl.name || 'Test print',
      estimated_cost: computedCost,
      sort_order: pl.sort_order || 0,
      attachmentBreakdowns: [{
        totalPlateCost: computedCost,
        plateId: pl.id,
        print_time_minutes: pl.print_time_minutes,
        plastic_grams: pl.plastic_grams,
        file_id: orphanFileRow?.id ?? null,
        filename: orphanFileRow?.filename ?? null,
      }],
      isOrphan: true,
      orphanPlateId: pl.id,
      orphanPlate: pl,
    });
  }

  return { testPrints, testPrintPlates: allTestPrintPlates };
}

function projectWithCategory({ active_category_id, ...project }) {
  const category_id = project.archived ? ARCHIVED_CATEGORY_ID : (active_category_id ?? DEFAULT_CATEGORY_ID);
  return { ...project, category_id };
}

function enrichProject(db, project) {
  // Plates with printer + material info
  const plates = db.prepare(`
    SELECT pp.*,
      p.name as printer_name, p.purchase_price as printer_purchase_price,
      p.earn_back_months as printer_earn_back_months, p.expected_prints as printer_expected_prints,
      m.name as material_name, m.material_type, m.price_per_kg as material_price_per_kg,
      m.color as material_color, m.roll_weight_g as material_roll_weight_g
    FROM project_plates pp
    LEFT JOIN printers p ON pp.printer_id = p.id
    LEFT JOIN materials m ON pp.material_id = m.id
    WHERE pp.project_id = ?
    ORDER BY pp.sort_order, pp.id
  `).all(project.id);

  // Add kwh_per_hour for each plate based on printer + material type
  // Tries: exact match → base type (first word) → "PLA" fallback
  for (const plate of plates) {
    plate.printer_kwh_per_hour = 0;
    if (plate.printer_id) {
      const mt = plate.material_type || 'PLA';
      let elec = db.prepare(
        'SELECT kwh_per_hour FROM printer_electricity WHERE printer_id = ? AND material_type = ?'
      ).get(plate.printer_id, mt);
      if (!elec) {
        const baseType = mt.split(/\s/)[0];
        elec = db.prepare(
          'SELECT kwh_per_hour FROM printer_electricity WHERE printer_id = ? AND material_type = ?'
        ).get(plate.printer_id, baseType);
      }
      if (!elec) {
        elec = db.prepare(
          'SELECT kwh_per_hour FROM printer_electricity WHERE printer_id = ? AND material_type = ?'
        ).get(plate.printer_id, 'PLA');
      }
      if (elec) plate.printer_kwh_per_hour = elec.kwh_per_hour;
    }
    // Parse colors JSON
    try { plate.colors = plate.colors ? JSON.parse(plate.colors) : []; } catch { plate.colors = []; }
  }

  // Project extra costs
  const extras = db.prepare(`
    SELECT pec.*, eci.name, eci.price_excl_vat
    FROM project_extra_costs pec
    JOIN extra_cost_items eci ON pec.extra_cost_id = eci.id
    WHERE pec.project_id = ?
    ORDER BY eci.name
  `).all(project.id);

  // Project extra hours — production only (is_design_cost=0)
  const extraHours = db.prepare(
    'SELECT * FROM project_extra_hours WHERE project_id = ? AND is_design_cost = 0 ORDER BY sort_order, id'
  ).all(project.id);

  // Design hours (is_design_cost=1) — only used when is_custom=1
  const designHours = db.prepare(
    'SELECT * FROM project_extra_hours WHERE project_id = ? AND is_design_cost = 1 ORDER BY sort_order, id'
  ).all(project.id);

  // Design extras
  const designExtras = db.prepare(
    'SELECT * FROM project_design_extras WHERE project_id = ? ORDER BY sort_order, id'
  ).all(project.id);

  // Custom one-off lines (project-specific, not in the supplies catalog)
  const customLines = db.prepare(
    'SELECT * FROM project_custom_lines WHERE project_id = ? ORDER BY sort_order, id'
  ).all(project.id);

  // Files & images — exclude test-print files
  const files = db.prepare(`
    SELECT pf.* FROM project_files pf
    LEFT JOIN project_plates pp ON pf.plate_id = pp.id
    WHERE pf.project_id = ? AND (pf.plate_id IS NULL OR pp.is_test_print = 0)
    ORDER BY pf.uploaded_at DESC
  `).all(project.id);
  backfillSliced(db, files);
  const images = db.prepare('SELECT * FROM project_images WHERE project_id = ? ORDER BY sort_order ASC, id ASC').all(project.id);

  // Calculate
  const settings = getAllSettings(db);
  const { testPrints, testPrintPlates } = buildTestPrints(db, project.id, settings);

  const calculation = calc.calculateProject({
    plates,
    extras,
    extraHours,
    designHours,
    designExtras,
    customLines,
    testPrints,
    isCustom: !!project.is_custom,
    settings,
    itemsPerSet: project.items_per_set,
    plateMode: project.plate_mode,
    actualSalesPrice: project.actual_sales_price,
    marginLocked: !!project.margin_locked,
    targetMarginPct: project.target_margin_pct,
    lockedMarginPct: project.locked_margin_pct,
    lockedMarginBasis: project.locked_margin_basis,
    designInvoicedSeparately: !!project.design_invoiced_separately,
  });

  return {
    ...projectWithCategory(project),
    plates,
    // effective_* = what the totals use (order-quantity-linked lines resolved), so
    // the UI never re-derives it and cannot drift from calc.js.
    extras: extras.map(e => ({ ...e, effective_quantity: calc.effectiveExtraQuantity(e, project.items_per_set) })),
    extra_hours: extraHours.map(e => ({ ...e, effective_hours: calc.effectiveExtraHours(e, project.items_per_set) })),
    design_hours: designHours,
    design_extras: designExtras,
    custom_lines: customLines,
    test_prints: testPrints,
    test_print_plates: testPrintPlates,
    files,
    images,
    calculation,
  };
}

function listProjectCategories(db) {
  return db.prepare('SELECT id, name FROM project_categories ORDER BY id').all();
}

app.get('/api/project-categories', (_req, res) => {
  res.json(listProjectCategories(getDb()));
});

function categoryName(rawName) {
  const name = typeof rawName === 'string' ? rawName.trim().normalize('NFC') : '';
  return name && [...name].length <= 60 && !/\p{Cc}/u.test(name) ? name : null;
}

const invalidCategoryName = 'Enter a category name of 1–60 characters with no control characters.';
const unavailableCategoryName = 'That category name is already in use.';

app.post('/api/project-categories', (req, res) => {
  const name = categoryName(req.body?.name);
  if (!name) return res.status(400).json({ error: invalidCategoryName });
  const nameKey = name.toLowerCase();
  const db = getDb();
  const category = nameKey === 'all' ? null : db.prepare(`
    INSERT INTO project_categories (name, name_key) VALUES (?, ?)
    ON CONFLICT(name_key) DO NOTHING RETURNING id, name
  `).get(name, nameKey);
  if (!category) return res.status(409).json({ error: unavailableCategoryName });
  res.status(201).json(category);
});

app.patch('/api/project-categories/:id', (req, res) => {
  const id = Number(req.params.id);
  const db = getDb();
  if (!/^\d+$/.test(req.params.id) || !Number.isSafeInteger(id) ||
      !db.prepare('SELECT 1 FROM project_categories WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'Project category not found.' });
  }
  const name = categoryName(req.body?.name);
  if (!name) return res.status(400).json({ error: invalidCategoryName });
  const nameKey = name.toLowerCase();
  const category = nameKey === 'all' ? null : db.prepare(`
    UPDATE project_categories SET name = @name, name_key = @nameKey
    WHERE id = @id AND NOT EXISTS (
      SELECT 1 FROM project_categories WHERE name_key = @nameKey AND id <> @id
    )
    RETURNING id, name
  `).get({ id, name, nameKey });
  if (!category) return res.status(409).json({ error: unavailableCategoryName });
  res.json(category);
});

app.get('/api/projects/archived-count', (_req, res) => {
  const c = getDb().prepare('SELECT COUNT(*) as count FROM projects WHERE archived = 1').get();
  res.json({ count: c.count });
});

app.get('/api/projects', (req, res) => {
  const db = getDb();
  const includeArchived = req.query.archived === '1';
  const sql = includeArchived
    ? 'SELECT * FROM projects ORDER BY archived ASC, name COLLATE NOCASE ASC'
    : 'SELECT * FROM projects WHERE archived = 0 ORDER BY name COLLATE NOCASE ASC';
  const projects = db.prepare(sql).all();
  const lite = req.query.lite === '1';
  const result = projects.map(p => lite ? enrichProjectLite(db, p) : enrichProject(db, p));
  res.json(result);
});

function enrichProjectLite(db, project) {
  // Lightweight enrichment for list view — no plate-level details, just totals
  const plates = db.prepare(`
    SELECT pp.*,
      m.material_type, m.price_per_kg as material_price_per_kg,
      p.purchase_price as printer_purchase_price,
      p.earn_back_months as printer_earn_back_months
    FROM project_plates pp
    LEFT JOIN printers p ON pp.printer_id = p.id
    LEFT JOIN materials m ON pp.material_id = m.id
    WHERE pp.project_id = ?
    ORDER BY pp.sort_order, pp.id
  `).all(project.id);

  // Add kwh lookup
  for (const plate of plates) {
    plate.printer_kwh_per_hour = 0;
    if (plate.printer_id) {
      const mt = plate.material_type || 'PLA';
      let elec = db.prepare('SELECT kwh_per_hour FROM printer_electricity WHERE printer_id = ? AND material_type = ?').get(plate.printer_id, mt);
      if (!elec) elec = db.prepare('SELECT kwh_per_hour FROM printer_electricity WHERE printer_id = ? AND material_type = ?').get(plate.printer_id, mt.split(/\s/)[0]);
      if (!elec) elec = db.prepare('SELECT kwh_per_hour FROM printer_electricity WHERE printer_id = ? AND material_type = ?').get(plate.printer_id, 'PLA');
      if (elec) plate.printer_kwh_per_hour = elec.kwh_per_hour;
    }
  }

  const extras = db.prepare(`
    SELECT pec.*, eci.price_excl_vat FROM project_extra_costs pec
    JOIN extra_cost_items eci ON pec.extra_cost_id = eci.id WHERE pec.project_id = ?
  `).all(project.id);

  const extraHours = db.prepare(
    'SELECT * FROM project_extra_hours WHERE project_id = ? AND is_design_cost = 0 ORDER BY sort_order, id'
  ).all(project.id);

  const designHours = db.prepare(
    'SELECT * FROM project_extra_hours WHERE project_id = ? AND is_design_cost = 1 ORDER BY sort_order, id'
  ).all(project.id);

  const designExtras = db.prepare(
    'SELECT * FROM project_design_extras WHERE project_id = ? ORDER BY sort_order, id'
  ).all(project.id);

  const customLines = db.prepare(
    'SELECT * FROM project_custom_lines WHERE project_id = ? ORDER BY sort_order, id'
  ).all(project.id);

  const images = db.prepare('SELECT id, is_primary FROM project_images WHERE project_id = ? ORDER BY is_primary DESC, sort_order ASC, id ASC LIMIT 1').all(project.id);

  const settings = getAllSettings(db);
  const { testPrints } = buildTestPrints(db, project.id, settings);

  const calculation = calc.calculateProject({
    plates,
    extras,
    extraHours,
    designHours,
    designExtras,
    customLines,
    testPrints,
    isCustom: !!project.is_custom,
    settings,
    itemsPerSet: project.items_per_set,
    plateMode: project.plate_mode,
    actualSalesPrice: project.actual_sales_price,
    marginLocked: !!project.margin_locked,
    targetMarginPct: project.target_margin_pct,
    lockedMarginPct: project.locked_margin_pct,
    lockedMarginBasis: project.locked_margin_basis,
    designInvoicedSeparately: !!project.design_invoiced_separately,
  });

  return {
    ...projectWithCategory(project),
    plates: plates.map(p => ({ id: p.id, name: p.name, enabled: p.enabled })),
    extra_hours: extraHours.map(e => ({
      id: e.id,
      description: e.description,
      hours: e.hours,
      hourly_rate: e.hourly_rate,
      per_unit_value: e.per_unit_value,
      per_unit_unit: e.per_unit_unit,
      effective_hours: calc.effectiveExtraHours(e, project.items_per_set),
    })),
    design_hours: designHours,
    design_extras: designExtras,
    images,
    calculation,
  };
}

app.get('/api/projects/:id', (req, res) => {
  const db = getDb();
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
  if (!project) return res.status(404).json({ error: 'Not found' });
  res.json(enrichProject(db, project));
});

app.post('/api/projects', (req, res) => {
  const db = getDb();
  const { name, customer_name = null, items_per_set = 1, tags = '', notes = null, is_custom = 0, design_notes = null } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });
  const setCount = parseRunCount(items_per_set, 'Items per set');
  if (setCount.error) return res.status(400).json({ error: setCount.error });
  const plateMode = req.body.plate_mode === undefined ? 'parts' : req.body.plate_mode;
  if (!PLATE_MODES.includes(plateMode)) return res.status(400).json({ error: "plate_mode must be 'parts' or 'batch'" });

  // Seed the project's own target margin from the settings default. Stored, not
  // referenced: changing the default later must never move an existing project
  // (Dirk 2026-07-22). `/duplicate` already copies the source project's target.
  const seededTarget = defaultTargetMargin(db);

  const r = db.prepare('INSERT INTO projects (name, customer_name, items_per_set, tags, notes, is_custom, design_notes, target_margin_pct, plate_mode) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(name, customer_name, setCount.value, tags, notes, is_custom ? 1 : 0, design_notes, seededTarget, plateMode);
  const projectId = r.lastInsertRowid;

  // Auto-add default extra cost items
  const defaults = db.prepare('SELECT id, default_quantity FROM extra_cost_items WHERE default_included = 1').all();
  const insEC = db.prepare('INSERT INTO project_extra_costs (project_id, extra_cost_id, quantity) VALUES (?,?,?)');
  for (const d of defaults) {
    insEC.run(projectId, d.id, d.default_quantity);
  }

  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  res.status(201).json(enrichProject(db, project));
});

app.put('/api/projects/:id', (req, res) => {
  const db = getDb();
  const { name, customer_name, items_per_set, actual_sales_price, tags, notes, is_custom, design_notes,
    margin_locked, target_margin_pct } = req.body;
  // Read current is_custom / margin lock if not supplied in body, to avoid resetting them on ordinary edits
  const existing = db.prepare('SELECT is_custom, margin_locked, target_margin_pct, plate_mode, items_per_set FROM projects WHERE id = ?').get(req.params.id);
  // Omitted = keep the stored count (same rule as plate_mode / is_custom below).
  if (!existing) return res.status(404).json({ error: 'Not found' });
  let setVal = existing.items_per_set;
  if (items_per_set !== undefined) {
    const setCount = parseRunCount(items_per_set, 'Items per set', existing?.items_per_set);
    if (setCount.error) return res.status(400).json({ error: setCount.error });
    setVal = setCount.value;
  }
  // Absent = keep what is stored, so ordinary edits from older clients never flip the mode.
  const plateModeVal = req.body.plate_mode !== undefined ? req.body.plate_mode : (existing?.plate_mode ?? 'parts');
  if (!PLATE_MODES.includes(plateModeVal)) return res.status(400).json({ error: "plate_mode must be 'parts' or 'batch'" });
  const isCustomVal = is_custom !== undefined ? (is_custom ? 1 : 0) : (existing?.is_custom ?? 0);
  const marginLockedVal = margin_locked !== undefined ? (margin_locked ? 1 : 0) : (existing?.margin_locked ?? 0);
  // Every project always carries a target. An explicit null is not a way to
  // clear it (that would resume tracking the global default); it falls back to
  // what is already stored, and only a project with nothing stored at all takes
  // the seed. Keeps the "no row may be NULL" invariant the backfill established.
  const targetMarginRaw = target_margin_pct !== undefined && target_margin_pct !== null
    ? Number(target_margin_pct)
    : NaN;
  // The same exclusive cap the margin-lock route enforces. Without it the
  // `max=` attribute on the modal input was the only guard, and the save
  // handler reads the field's value without consulting its validity — so a
  // typed 150 was stored and then silently fell back to the legacy component
  // pricing, showing a price that had nothing to do with the target.
  if (Number.isFinite(targetMarginRaw) && targetMarginRaw >= calc.maxReachableMarginPct()) {
    return res.status(400).json({
      error: `Target margin (excl. VAT) must be below ${calc.maxReachableMarginPct()}%`,
      maxMarginPct: calc.maxReachableMarginPct(),
    });
  }
  const targetMarginVal = Number.isFinite(targetMarginRaw)
    ? targetMarginRaw
    : (existing?.target_margin_pct ?? defaultTargetMargin(db));
  db.prepare(`UPDATE projects SET name=?, customer_name=?, items_per_set=?, actual_sales_price=?, tags=?, notes=?,
    is_custom=?, design_notes=?, margin_locked=?, target_margin_pct=?, plate_mode=?, updated_at=datetime('now') WHERE id=?`)
    .run(name, customer_name, setVal, actual_sales_price ?? null, tags ?? '', notes ?? null,
      isCustomVal, design_notes ?? null, marginLockedVal, targetMarginVal, plateModeVal, req.params.id);
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
  if (!project) return res.status(404).json({ error: 'Not found' });
  res.json(enrichProject(db, project));
});

/**
 * Lock or unlock the actual-sales-price margin.
 * Body: `{ locked: boolean, locked_margin_pct?: number }`.
 *
 * This is the LOCK's own pin, held in `locked_margin_pct` — never
 * `target_margin_pct` (task #736: the two used to share that column, so
 * locking silently overwrote the project's target and the suggested price
 * followed the lock instead of staying on the target). Editing the project
 * target from the edit-project dialog goes through `PUT /api/projects/:id`
 * and never touches this column or `margin_locked`.
 *
 * The pin is an **ex-VAT** margin — (price_ex - cost) / price_ex — and must
 * stay below the hard cap (see `calc.maxReachableMarginPct`); the price runs
 * away towards infinity as it approaches 100%.
 * Unlocking keeps the stored percentage so re-locking is one click.
 */
app.patch('/api/projects/:id/margin-lock', (req, res) => {
  const db = getDb();
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
  if (!project) return res.status(404).json({ error: 'Not found' });

  const locked = !!req.body?.locked;
  let pct = project.locked_margin_pct;
  if (req.body?.locked_margin_pct !== undefined && req.body.locked_margin_pct !== null) {
    pct = Number(req.body.locked_margin_pct);
  }

  if (locked) {
    const maxPct = calc.maxReachableMarginPct();
    if (!Number.isFinite(pct)) {
      return res.status(400).json({ error: 'A margin percentage is required to lock' });
    }
    if (pct >= maxPct) {
      return res.status(400).json({
        error: `Locked margin (excl. VAT) must be below ${maxPct}%`,
        maxMarginPct: maxPct,
      });
    }
  }

  // Every write of a pct stamps the all-in basis: a new pin is the all-in margin
  // the user typed/accepted, so re-locking a legacy 'production' row converts it.
  // A write that keeps the STORED pct (plain unlock, or lock without a pct) keeps
  // its basis too: pct and basis always travel together, so a legacy pin is never
  // silently re-read on the new basis (that would move the price).
  const explicitPct = req.body?.locked_margin_pct !== undefined && req.body.locked_margin_pct !== null;
  const basis = explicitPct ? 'all-in' : project.locked_margin_basis;
  db.prepare("UPDATE projects SET margin_locked=?, locked_margin_pct=?, locked_margin_basis=?, updated_at=datetime('now') WHERE id=?")
    .run(locked ? 1 : 0, Number.isFinite(pct) ? pct : null, basis, req.params.id);

  const updated = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
  res.json(enrichProject(db, updated));
});

/**
/**
 * Full reset of the PRICE state: clears the manual actual sales price and
 * releases the margin lock.
 *
 * It deliberately does NOT touch `target_margin_pct`. That column used to be the
 * lock's pin, so clearing it here was right when this route was written (#726).
 * Since #732 it is a permanent per-project setting that also drives the
 * suggested price and the colour bands, and nulling it would silently discard
 * Dirk's pricing decision and leave the project tracking the global default
 * live — which is exactly what he ruled out. Clearing a price is not a decision
 * to abandon the project's target.
 */
app.patch('/api/projects/:id/clear-price', (req, res) => {
  const db = getDb();
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id);
  if (!project) return res.status(404).json({ error: 'Not found' });

  db.prepare(`UPDATE projects SET actual_sales_price=NULL, margin_locked=0,
    updated_at=datetime('now') WHERE id=?`).run(req.params.id);

  const updated = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
  res.json(enrichProject(db, updated));
});

app.post('/api/projects/:id/duplicate', (req, res) => {
  const db = getDb();
  const src = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
  if (!src) return res.status(404).json({ error: 'Not found' });

  // The margin lock is a pricing policy, not a recorded sale, so it follows the
  // copy — unlike actual_sales_price, which stays empty on a duplicate.
  // Deliberately NOT copied: id, created_at/updated_at (new row), actual_sales_price
  // (a recorded sale), archived and active_category_id (a copy starts in Default).
  // Every other projects column is listed below. The duplication regression test
  // requires new columns to be copied or explicitly excluded.
  // One transaction: a failure anywhere (project row, plates, dependent rows, test
  // prints, re-wiring) rolls the whole copy back, never a partial duplicate.
  const newId = db.transaction(() => {
    const r = db.prepare(`INSERT INTO projects
      (name, customer_name, items_per_set, tags, notes, is_custom, design_notes, margin_locked, target_margin_pct, locked_margin_pct, locked_margin_basis, design_invoiced_separately, plate_mode)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(`${src.name} (copy)`, src.customer_name, src.items_per_set, src.tags || '', src.notes, src.is_custom || 0,
        src.design_notes || null, src.margin_locked || 0,
        src.target_margin_pct ?? defaultTargetMargin(db),
        src.locked_margin_pct ?? null,
        src.locked_margin_basis || 'production',
        src.design_invoiced_separately || 0,
        src.plate_mode || 'parts');
    const newId = r.lastInsertRowid;

    // Copy plates (including test-print plates — orphan plates copied as orphans with test_print_id=null)
    const plates = db.prepare('SELECT * FROM project_plates WHERE project_id = ? ORDER BY sort_order').all(src.id);
    // Map old plate id -> new plate id for test_print_id linkage
    const plateIdMap = {};
    for (const pl of plates) {
      // Every stored column is copied (copyPlateRow); overrides: project_id, and
      // test_print_id (re-wired below once the new test prints exist).
      plateIdMap[pl.id] = copyPlateRow(db, pl, { project_id: newId, test_print_id: null });
    }

    // Copy extras
    const extras = db.prepare('SELECT extra_cost_id, quantity, scales_with_order FROM project_extra_costs WHERE project_id = ?').all(src.id);
    const insEC = db.prepare('INSERT INTO project_extra_costs (project_id, extra_cost_id, quantity, scales_with_order) VALUES (?,?,?,?)');
    for (const e of extras) insEC.run(newId, e.extra_cost_id, e.quantity, e.scales_with_order);

    // Copy production extra hours (is_design_cost=0), incl. time-per-unit rows (#3928)
    const prodHours = db.prepare('SELECT * FROM project_extra_hours WHERE project_id = ? AND is_design_cost = 0 ORDER BY sort_order, id').all(src.id);
    const insProdHour = db.prepare(
      'INSERT INTO project_extra_hours (project_id, description, hours, hourly_rate, sort_order, is_design_cost, per_unit_value, per_unit_unit) VALUES (?,?,?,?,?,0,?,?)'
    );
    for (const h of prodHours) {
      insProdHour.run(newId, h.description, h.hours, h.hourly_rate, h.sort_order, h.per_unit_value ?? null, h.per_unit_unit ?? null);
    }

    // Copy design hours (is_design_cost=1)
    const designHours = db.prepare('SELECT * FROM project_extra_hours WHERE project_id = ? AND is_design_cost = 1 ORDER BY sort_order, id').all(src.id);
    const insDesignHour = db.prepare(
      'INSERT INTO project_extra_hours (project_id, description, hours, hourly_rate, actual_hours, sort_order, is_design_cost) VALUES (?,?,?,?,?,?,1)'
    );
    for (const dh of designHours) {
      insDesignHour.run(newId, dh.description, dh.hours, dh.hourly_rate, dh.actual_hours ?? null, dh.sort_order);
    }

    // Copy design extras
    const designExtras = db.prepare('SELECT * FROM project_design_extras WHERE project_id = ? ORDER BY sort_order, id').all(src.id);
    const insDE = db.prepare('INSERT INTO project_design_extras (project_id, description, amount, sort_order) VALUES (?,?,?,?)');
    for (const de of designExtras) {
      insDE.run(newId, de.description, de.amount, de.sort_order);
    }

    // Copy test prints and their attached plates
    const testPrints = db.prepare('SELECT * FROM project_test_prints WHERE project_id = ? ORDER BY sort_order, id').all(src.id);
    const insTP = db.prepare('INSERT INTO project_test_prints (project_id, description, estimated_cost, sort_order) VALUES (?,?,?,?)');
    for (const tp of testPrints) {
      const tpr = insTP.run(newId, tp.description, tp.estimated_cost, tp.sort_order);
      const newTpId = tpr.lastInsertRowid;
      // Wire attached plates to new test_print_id
      const attachedPlates = db.prepare('SELECT * FROM project_plates WHERE project_id = ? AND test_print_id = ?').all(src.id, tp.id);
      for (const ap of attachedPlates) {
        if (plateIdMap[ap.id]) {
          db.prepare('UPDATE project_plates SET test_print_id = ? WHERE id = ?').run(newTpId, plateIdMap[ap.id]);
        }
      }
    }
    return newId;
  })();

  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(newId);
  res.status(201).json(enrichProject(db, project));
});

app.patch('/api/projects/:id/archive', (req, res) => {
  const db = getDb();
  const project = db.prepare('SELECT archived FROM projects WHERE id = ?').get(req.params.id);
  if (!project) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE projects SET archived = ? WHERE id = ?').run(project.archived ? 0 : 1, req.params.id);
  res.json({ ok: true, archived: !project.archived });
});

app.patch('/api/projects/:id/category', (req, res) => {
  const db = getDb();
  const categoryId = req.body?.category_id;
  if (!Number.isSafeInteger(categoryId) || !db.prepare('SELECT 1 FROM project_categories WHERE id = ?').get(categoryId)) {
    return res.status(400).json({ error: 'Select an existing project category.' });
  }

  const archived = categoryId === ARCHIVED_CATEGORY_ID;
  const result = archived
    ? db.prepare('UPDATE projects SET archived = 1 WHERE id = ?').run(req.params.id)
    : db.prepare('UPDATE projects SET archived = 0, active_category_id = ? WHERE id = ?')
      .run(categoryId === DEFAULT_CATEGORY_ID ? null : categoryId, req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true, category_id: categoryId, archived });
});

app.patch('/api/projects/:id/custom', (req, res) => {
  const db = getDb();
  const project = db.prepare('SELECT is_custom FROM projects WHERE id = ?').get(req.params.id);
  if (!project) return res.status(404).json({ error: 'Not found' });
  const newVal = project.is_custom ? 0 : 1;
  db.prepare("UPDATE projects SET is_custom = ?, updated_at = datetime('now') WHERE id = ?").run(newVal, req.params.id);
  res.json({ ok: true, is_custom: newVal });
});

// Toggle whether setup & design is invoiced separately (drives the
// all-in profit/margin figure and how design enters the suggested price — see
// calc.calculateAllInMargin / calculateFinalPricing). Default false.
app.patch('/api/projects/:id/design-invoiced-separately', (req, res) => {
  const db = getDb();
  const project = db.prepare('SELECT design_invoiced_separately FROM projects WHERE id = ?').get(req.params.id);
  if (!project) return res.status(404).json({ error: 'Not found' });
  const newVal = project.design_invoiced_separately ? 0 : 1;
  db.prepare("UPDATE projects SET design_invoiced_separately = ?, updated_at = datetime('now') WHERE id = ?").run(newVal, req.params.id);
  res.json({ ok: true, design_invoiced_separately: newVal });
});

app.delete('/api/projects/:id', (req, res) => {
  getDb().prepare('DELETE FROM projects WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/*  Project Plates API                                                 */
/* ------------------------------------------------------------------ */
app.post('/api/projects/:projectId/plates', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Project not found' });

  // Copy defaults from last plate if exists
  const lastPlate = db.prepare('SELECT * FROM project_plates WHERE project_id = ? ORDER BY sort_order DESC, id DESC LIMIT 1').get(pid);

  const {
    name = req.body.name || null,
    print_time_minutes = 0,
    plastic_grams = 0,
    items_per_plate = 1,
    risk_multiplier = lastPlate ? lastPlate.risk_multiplier : 1,
    pre_processing_minutes = lastPlate ? lastPlate.pre_processing_minutes : 0,
    post_processing_minutes = lastPlate ? lastPlate.post_processing_minutes : 2,
    printer_id = lastPlate ? lastPlate.printer_id : null,
    material_id = lastPlate ? lastPlate.material_id : null,
    material_waste_grams = lastPlate ? lastPlate.material_waste_grams : 0,
  } = req.body;

  const perPlate = parseRunCount(items_per_plate, 'Items per plate');
  if (perPlate.error) return res.status(400).json({ error: perPlate.error });

  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order),0) as m FROM project_plates WHERE project_id = ?').get(pid).m;

  const notes = req.body.notes || null;
  const enabled = req.body.enabled !== undefined ? (req.body.enabled ? 1 : 0) : 1;
  const colors = req.body.colors ? JSON.stringify(req.body.colors) : null;

  db.transaction(() => {
    db.prepare(`INSERT INTO project_plates
      (project_id, name, print_time_minutes, plastic_grams, items_per_plate,
       risk_multiplier, pre_processing_minutes, post_processing_minutes,
       printer_id, material_id, material_waste_grams, notes, colors, enabled, sort_order, charge_share_only)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(pid, name, print_time_minutes, plastic_grams, perPlate.value,
        risk_multiplier, pre_processing_minutes, post_processing_minutes,
        printer_id, material_id, material_waste_grams, notes, colors, enabled, maxOrder + 1,
        req.body.charge_share_only ? 1 : 0);

    db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  })();
  const updatedProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  res.status(201).json(enrichProject(db, updatedProject));
});

// Duplicate a plate server-side: the stored row is copied verbatim (a legacy
// items_per_plate such as 2.5 stays 2.5), so it never re-enters validation and
// no client-supplied value can bypass it.
app.post('/api/projects/:projectId/plates/:plateId/duplicate', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const src = db.prepare('SELECT * FROM project_plates WHERE id = ? AND project_id = ?').get(req.params.plateId, pid);
  if (!src) return res.status(404).json({ error: 'Not found' });
  // Test-print plates are owned by a project_test_prints row (cost estimate,
  // attach/detach); the UI offers Duplicate on production plates only, so a
  // copy here would be an unmanaged extra cost line. Refuse, never turn it into
  // a production plate.
  if (src.is_test_print) return res.status(400).json({ error: 'Test-print plates cannot be duplicated' });
  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order),0) as m FROM project_plates WHERE project_id = ?').get(pid).m;
  // All other columns copied from the source (copyPlateRow); overrides: name, sort_order.
  // Copy + project touch in one transaction (all-or-nothing).
  db.transaction(() => {
    copyPlateRow(db, src, { name: src.name ? `${src.name} (copy)` : null, sort_order: maxOrder + 1 });
    db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  })();
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  res.status(201).json(enrichProject(db, project));
});

app.put('/api/projects/:projectId/plates/:plateId', (req, res) => {
  const db = getDb();
  const { name, print_time_minutes, plastic_grams, items_per_plate,
    risk_multiplier, pre_processing_minutes, post_processing_minutes,
    printer_id, material_id, material_waste_grams, notes, colors, enabled, sort_order } = req.body;

  const storedPlate = db.prepare('SELECT items_per_plate FROM project_plates WHERE id=? AND project_id=?')
    .get(req.params.plateId, req.params.projectId);
  // Omitted = keep the stored count (same rule as charge_share_only below).
  if (!storedPlate) return res.status(404).json({ error: 'Not found' });
  let perPlateVal = storedPlate.items_per_plate;
  if (items_per_plate !== undefined) {
    const perPlate = parseRunCount(items_per_plate, 'Items per plate', storedPlate?.items_per_plate);
    if (perPlate.error) return res.status(400).json({ error: perPlate.error });
    perPlateVal = perPlate.value;
  }

  // Absent = keep the stored per-plate override (this route replaces the whole row).
  const shareOnly = req.body.charge_share_only !== undefined
    ? (req.body.charge_share_only ? 1 : 0)
    : (db.prepare('SELECT charge_share_only FROM project_plates WHERE id=? AND project_id=?')
      .get(req.params.plateId, req.params.projectId)?.charge_share_only ?? 0);

  db.transaction(() => {
    db.prepare(`UPDATE project_plates SET
      name=?, print_time_minutes=?, plastic_grams=?, items_per_plate=?,
      risk_multiplier=?, pre_processing_minutes=?, post_processing_minutes=?,
      printer_id=?, material_id=?, material_waste_grams=?, notes=?, colors=?, enabled=?, sort_order=?,
      charge_share_only=?
      WHERE id=? AND project_id=?`)
      .run(name, print_time_minutes, plastic_grams, perPlateVal,
        risk_multiplier, pre_processing_minutes, post_processing_minutes,
        printer_id, material_id, material_waste_grams, notes || null,
        colors ? JSON.stringify(colors) : null,
        enabled !== undefined ? (enabled ? 1 : 0) : 1,
        sort_order || 0, shareOnly, req.params.plateId, req.params.projectId);

    db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(req.params.projectId);
  })();
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.projectId);
  if (!project) return res.status(404).json({ error: 'Not found' });
  res.json(enrichProject(db, project));
});

app.patch('/api/projects/:projectId/plates/:plateId', (req, res) => {
  const db = getDb();
  const plate = db.prepare('SELECT * FROM project_plates WHERE id = ? AND project_id = ?')
    .get(req.params.plateId, req.params.projectId);
  if (!plate) return res.status(404).json({ error: 'Not found' });
  if (plate.is_test_print) { req.body.risk_multiplier = 1; }
  const allowed = ['name', 'print_time_minutes', 'plastic_grams', 'items_per_plate',
    'risk_multiplier', 'pre_processing_minutes', 'post_processing_minutes',
    'printer_id', 'material_id', 'material_waste_grams', 'notes', 'colors', 'enabled',
    'source_plate_index', 'source_file_id', 'charge_share_only'];
  if (req.body.items_per_plate !== undefined) {
    const perPlate = parseRunCount(req.body.items_per_plate, 'Items per plate', plate.items_per_plate);
    if (perPlate.error) return res.status(400).json({ error: perPlate.error });
    req.body.items_per_plate = perPlate.value;
  }
  const updates = [];
  const values = [];
  for (const [k, v] of Object.entries(req.body)) {
    if (k === 'colors') { updates.push('colors=?'); values.push(v ? JSON.stringify(v) : null); continue; }
    if (k === 'charge_share_only') { updates.push('charge_share_only=?'); values.push(v ? 1 : 0); continue; }
    if (allowed.includes(k)) { updates.push(`${k}=?`); values.push(v); }
  }
  if (updates.length === 0) return res.status(400).json({ error: 'No valid fields' });
  values.push(req.params.plateId);
  db.transaction(() => {
    db.prepare(`UPDATE project_plates SET ${updates.join(', ')} WHERE id=?`).run(...values);
    db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(req.params.projectId);
  })();
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.projectId);
  res.json(enrichProject(db, project));
});

app.patch('/api/projects/:projectId/plates/:plateId/toggle', (req, res) => {
  const db = getDb();
  const plate = db.prepare('SELECT enabled FROM project_plates WHERE id = ? AND project_id = ?')
    .get(req.params.plateId, req.params.projectId);
  if (!plate) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE project_plates SET enabled = ? WHERE id = ?')
    .run(plate.enabled ? 0 : 1, req.params.plateId);
  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(req.params.projectId);
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.projectId);
  res.json(enrichProject(db, project));
});

app.delete('/api/projects/:projectId/plates/:plateId', (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM project_plates WHERE id = ? AND project_id = ?')
    .run(req.params.plateId, req.params.projectId);
  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(req.params.projectId);
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.projectId);
  if (!project) return res.status(404).json({ error: 'Not found' });
  res.json(enrichProject(db, project));
});

/* ------------------------------------------------------------------ */
/*  Project Extra Costs API                                            */
/* ------------------------------------------------------------------ */
app.put('/api/projects/:projectId/extras', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const items = req.body; // Array of { extra_cost_id, quantity, scales_with_order }
  if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(pid)) return res.status(404).json({ error: 'Not found' });
  if (!Array.isArray(items)) return res.status(400).json({ error: 'Expected an array' });

  // Validate every row BEFORE the destructive replace, so a 400 leaves the list untouched.
  // Linked rows: finite ratio (decimals ok). Fixed rows: whole pieces only.
  const rows = [];
  for (const item of items) {
    const quantity = Number(item && item.quantity);
    if (!item || !Number.isInteger(Number(item.extra_cost_id)) || !Number.isFinite(quantity)) {
      return res.status(400).json({ error: 'Invalid supplies row' });
    }
    const linked = item.scales_with_order ? 1 : 0;
    if (!linked && !Number.isInteger(quantity)) {
      return res.status(400).json({ error: 'Fixed supplies quantity must be a whole number' });
    }
    if (quantity > 0) rows.push([Number(item.extra_cost_id), quantity, linked]);
  }
  // Relational constraints too (FK + UNIQUE(project, extra_cost)), still before any write.
  const seen = new Set();
  const exists = db.prepare('SELECT 1 FROM extra_cost_items WHERE id = ?');
  for (const [ecId] of rows) {
    if (seen.has(ecId)) return res.status(400).json({ error: 'Duplicate supplies row' });
    seen.add(ecId);
    if (!exists.get(ecId)) return res.status(400).json({ error: 'Unknown supplies item' });
  }

  // One transaction: whatever happens, the old list is either kept or fully replaced.
  const ins = db.prepare('INSERT INTO project_extra_costs (project_id, extra_cost_id, quantity, scales_with_order) VALUES (?,?,?,?)');
  db.transaction(() => {
    db.prepare('DELETE FROM project_extra_costs WHERE project_id = ?').run(pid);
    for (const [ecId, quantity, linked] of rows) ins.run(pid, ecId, quantity, linked);
  })();

  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Not found' });
  res.json(enrichProject(db, project));
});

/* ------------------------------------------------------------------ */
/*  Project Extra Hours API                                            */
/* ------------------------------------------------------------------ */
app.put('/api/projects/:projectId/extra-hours', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Not found' });

  const items = Array.isArray(req.body) ? req.body : [];

  // Validate every row BEFORE touching the table, so a 400 never leaves a half-replaced list.
  const rows = [];
  let order = 0;
  for (const it of items) {
    const desc = String(it.description || '').trim();
    if (!desc) continue;                     // skip empty-description rows
    const hours = Math.max(0, Number(it.hours) || 0);
    const rate  = Math.max(0, Number(it.hourly_rate) || 0);
    if (!Number.isFinite(hours) || !Number.isFinite(rate)) continue;
    // "Time per unit" mode (#3928): per_unit_value null/absent = fixed hours row.
    let perUnitValue = null;
    let perUnitUnit = null;
    if (it.per_unit_value !== null && it.per_unit_value !== undefined && it.per_unit_value !== '') {
      perUnitValue = Number(it.per_unit_value);
      perUnitUnit = it.per_unit_unit || 'min';
      if (!Number.isFinite(perUnitValue) || perUnitValue < 0) {
        return res.status(400).json({ error: 'per_unit_value must be a number >= 0' });
      }
      if (!['h', 'min', 's'].includes(perUnitUnit)) {
        return res.status(400).json({ error: "per_unit_unit must be 'h', 'min' or 's'" });
      }
    }
    const sortOrder = Number.isFinite(Number(it.sort_order)) ? Number(it.sort_order) : order;
    rows.push([desc.slice(0, 200), hours, rate, sortOrder, perUnitValue, perUnitUnit]);
    order++;
  }

  // Only touch production extra-hours (is_design_cost=0); leave design-cost rows intact
  db.prepare('DELETE FROM project_extra_hours WHERE project_id = ? AND is_design_cost = 0').run(pid);
  const ins = db.prepare(
    'INSERT INTO project_extra_hours (project_id, description, hours, hourly_rate, sort_order, is_design_cost, per_unit_value, per_unit_unit) VALUES (?,?,?,?,?,0,?,?)'
  );
  for (const r of rows) ins.run(pid, ...r);

  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  const fullProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  res.json(enrichProject(db, fullProject));
});

/* ------------------------------------------------------------------ */
/*  Design hours API (is_design_cost=1 rows)                          */
/* ------------------------------------------------------------------ */
app.put('/api/projects/:projectId/design-hours', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Not found' });

  const items = Array.isArray(req.body) ? req.body : [];

  db.prepare('DELETE FROM project_extra_hours WHERE project_id = ? AND is_design_cost = 1').run(pid);
  const ins = db.prepare(
    'INSERT INTO project_extra_hours (project_id, description, hours, hourly_rate, actual_hours, sort_order, is_design_cost) VALUES (?,?,?,?,?,?,1)'
  );
  let order = 0;
  for (const it of items) {
    const desc = String(it.description || '').trim();
    if (!desc) continue;
    const hours = Math.max(0, Number(it.hours) || 0);
    const rate = Math.max(0, Number(it.hourly_rate) || 0);
    if (!Number.isFinite(hours) || !Number.isFinite(rate)) continue;
    const sortOrder = Number.isFinite(Number(it.sort_order)) ? Number(it.sort_order) : order;
    const rawActual = it.actual_hours;
    const actualHours = (rawActual === null || rawActual === undefined || rawActual === '') ? null :
      (Number.isFinite(Number(rawActual)) ? Number(rawActual) : null);
    ins.run(pid, desc.slice(0, 200), hours, rate, actualHours, sortOrder);
    order++;
  }

  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  const fullProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  res.json(enrichProject(db, fullProject));
});

/* ------------------------------------------------------------------ */
/*  Design extras API                                                  */
/* ------------------------------------------------------------------ */
app.put('/api/projects/:projectId/design-extras', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Not found' });

  const items = Array.isArray(req.body) ? req.body : [];

  db.prepare('DELETE FROM project_design_extras WHERE project_id = ?').run(pid);
  const ins = db.prepare(
    'INSERT INTO project_design_extras (project_id, description, amount, sort_order) VALUES (?,?,?,?)'
  );
  let order = 0;
  for (const it of items) {
    const desc = String(it.description || '').trim();
    if (!desc) continue;
    const amount = Number(it.amount) || 0;
    const sortOrder = Number.isFinite(Number(it.sort_order)) ? Number(it.sort_order) : order;
    ins.run(pid, desc.slice(0, 200), amount, sortOrder);
    order++;
  }

  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  const fullProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  res.json(enrichProject(db, fullProject));
});

/**
 * Replace-all custom one-off cost lines for a project. These are project-specific
 * lines (label + amount) billed like supplies but NOT saved to the supplies catalog.
 */
app.put('/api/projects/:projectId/custom-lines', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Not found' });

  const items = Array.isArray(req.body) ? req.body : [];

  db.prepare('DELETE FROM project_custom_lines WHERE project_id = ?').run(pid);
  const ins = db.prepare(
    'INSERT INTO project_custom_lines (project_id, label, amount, sort_order) VALUES (?,?,?,?)'
  );
  let order = 0;
  for (const it of items) {
    const label = String(it.label || '').trim();
    if (!label) continue;
    const amount = Number(it.amount) || 0;
    const sortOrder = Number.isFinite(Number(it.sort_order)) ? Number(it.sort_order) : order;
    ins.run(pid, label.slice(0, 200), amount, sortOrder);
    order++;
  }

  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  const fullProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  res.json(enrichProject(db, fullProject));
});

/* ------------------------------------------------------------------ */
/*  Test-print upload                                                  */
/* ------------------------------------------------------------------ */
app.post('/api/projects/:projectId/test-print', express.raw({ type: 'application/octet-stream', limit: '500mb' }), (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Project not found' });

  const filename = req.headers['x-filename'] || 'test-print.3mf';
  const ext = path.extname(filename).toLowerCase();
  if (ext !== '.3mf') {
    return res.status(400).json({ error: 'Only .3mf files allowed for test prints' });
  }

  const fileId = crypto.randomBytes(8).toString('hex');
  const storedName = `${fileId}${ext}`;
  const filepath = path.join(UPLOADS_DIR, storedName);
  fs.writeFileSync(filepath, req.body);

  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order),0) as m FROM project_plates WHERE project_id = ?').get(pid).m;

  // Create a test-print plate row
  const plateResult = db.prepare(`INSERT INTO project_plates
    (project_id, name, print_time_minutes, plastic_grams, items_per_plate,
     risk_multiplier, pre_processing_minutes, post_processing_minutes,
     enabled, sort_order, is_test_print)
    VALUES (?,?,0,0,1,1,0,0,1,?,1)`)
    .run(pid, filename, maxOrder + 1);
  const plateId = plateResult.lastInsertRowid;

  // Parse the 3mf for time and plastic
  try {
    const result = parse3mf(req.body);
    if (result.plates && result.plates.length > 0) {
      // A test-print 3MF is a single test print spanning ALL its plates — sum
      // every plate's print time and weight for the total cost (not just plate 1).
      const totalTime = result.plates.reduce((sum, p) => sum + (p.printTimeMinutes || 0), 0);
      const totalGrams = result.plates.reduce((sum, p) => sum + (p.weightGrams || 0), 0);
      db.prepare('UPDATE project_plates SET print_time_minutes=?, plastic_grams=? WHERE id=?')
        .run(totalTime, totalGrams, plateId);
    }
  } catch { /* parsing is best-effort */ }

  // Insert file row (linked to the test-print plate) — NO thumbnail extraction
  const fileResult = db.prepare('INSERT INTO project_files (project_id, plate_id, filename, filepath, size_bytes) VALUES (?,?,?,?,?)')
    .run(pid, plateId, filename, storedName, req.body.length);

  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  res.status(201).json(db.prepare('SELECT * FROM project_files WHERE id = ?').get(fileResult.lastInsertRowid));
});

/* ------------------------------------------------------------------ */
/*  Test prints CRUD (project_test_prints)                             */
/* ------------------------------------------------------------------ */
app.post('/api/projects/:projectId/test-prints', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const { description = 'Test print', estimated_cost = 0 } = req.body;
  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order),0) as m FROM project_test_prints WHERE project_id = ?').get(pid).m;
  db.prepare('INSERT INTO project_test_prints (project_id, description, estimated_cost, sort_order) VALUES (?,?,?,?)')
    .run(pid, String(description).slice(0, 200), Number(estimated_cost) || 0, maxOrder + 1);
  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  res.status(201).json(enrichProject(db, db.prepare('SELECT * FROM projects WHERE id = ?').get(pid)));
});

app.patch('/api/projects/:projectId/test-prints/:tpId', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const tpId = req.params.tpId;
  const tp = db.prepare('SELECT * FROM project_test_prints WHERE id = ? AND project_id = ?').get(tpId, pid);
  if (!tp) return res.status(404).json({ error: 'Not found' });
  const allowed = ['description', 'estimated_cost'];
  const updates = [];
  const values = [];
  for (const [k, v] of Object.entries(req.body)) {
    if (allowed.includes(k)) { updates.push(`${k}=?`); values.push(v); }
  }
  if (updates.length === 0) return res.status(400).json({ error: 'No valid fields' });
  values.push(tpId);
  db.prepare(`UPDATE project_test_prints SET ${updates.join(', ')} WHERE id=?`).run(...values);
  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  res.json(enrichProject(db, db.prepare('SELECT * FROM projects WHERE id = ?').get(pid)));
});

app.delete('/api/projects/:projectId/test-prints/:tpId', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const tpId = req.params.tpId;
  const tp = db.prepare('SELECT * FROM project_test_prints WHERE id = ? AND project_id = ?').get(tpId, pid);
  if (!tp) return res.status(404).json({ error: 'Not found' });
  // Delete attached plates first (cascades to project_files)
  db.prepare('DELETE FROM project_plates WHERE test_print_id = ? AND project_id = ?').run(tpId, pid);
  db.prepare('DELETE FROM project_test_prints WHERE id = ?').run(tpId);
  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  res.json(enrichProject(db, db.prepare('SELECT * FROM projects WHERE id = ?').get(pid)));
});

app.post('/api/projects/:projectId/test-prints/:tpId/attach', express.raw({ type: 'application/octet-stream', limit: '500mb' }), (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const tpId = req.params.tpId;
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const tp = db.prepare('SELECT * FROM project_test_prints WHERE id = ? AND project_id = ?').get(tpId, pid);
  if (!tp) return res.status(404).json({ error: 'Test print not found' });

  const filename = req.headers['x-filename'] || 'test-print.3mf';
  const ext = path.extname(filename).toLowerCase();
  if (ext !== '.3mf') {
    return res.status(400).json({ error: 'Only .3mf files allowed' });
  }

  const fileId = crypto.randomBytes(8).toString('hex');
  const storedName = `${fileId}${ext}`;
  const filepath = path.join(UPLOADS_DIR, storedName);
  fs.writeFileSync(filepath, req.body);

  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order),0) as m FROM project_plates WHERE project_id = ?').get(pid).m;

  // Create a test-print plate linked to the test_print entry
  const plateResult = db.prepare(`INSERT INTO project_plates
    (project_id, name, print_time_minutes, plastic_grams, items_per_plate,
     risk_multiplier, pre_processing_minutes, post_processing_minutes,
     enabled, sort_order, is_test_print, test_print_id)
    VALUES (?,?,0,0,1,1,0,0,1,?,1,?)`)
    .run(pid, filename, maxOrder + 1, tpId);
  const plateId = plateResult.lastInsertRowid;

  // Parse the 3mf for time, plastic, printer, and material (all best-effort)
  let parsedResult = null;
  try {
    parsedResult = parse3mf(req.body);
    if (parsedResult.plates && parsedResult.plates.length > 0) {
      // A test-print 3MF is a single test print spanning ALL its plates — sum
      // every plate's print time and weight for the total cost (not just plate 1).
      const totalTime = parsedResult.plates.reduce((sum, p) => sum + (p.printTimeMinutes || 0), 0);
      const totalGrams = parsedResult.plates.reduce((sum, p) => sum + (p.weightGrams || 0), 0);
      db.prepare('UPDATE project_plates SET print_time_minutes=?, plastic_grams=? WHERE id=?')
        .run(totalTime, totalGrams, plateId);
    }
    // Auto-fill printer_id
    if (parsedResult.printerName) {
      const pNorm = normName(parsedResult.printerName);
      const allPrinters = db.prepare('SELECT id, name FROM printers').all();
      const matchedPrinter = allPrinters.find(pr => { const n = normName(pr.name); return pNorm.includes(n) || n.includes(pNorm); });
      if (matchedPrinter) db.prepare('UPDATE project_plates SET printer_id = ? WHERE id = ?').run(matchedPrinter.id, plateId);
    }
    // Auto-fill material_id from first plate's filamentType
    const firstPlate = parsedResult.plates?.[0];
    if (firstPlate?.filamentType && firstPlate.filamentType !== 'Mixed') {
      const ft = firstPlate.filamentType.toLowerCase();
      const allMaterials = db.prepare('SELECT id, material_type FROM materials').all();
      const matchedMaterial = allMaterials.find(m => { const mt = m.material_type.toLowerCase(); return mt.includes(ft) || ft.includes(mt.split(/\s/)[0]); });
      if (matchedMaterial) db.prepare('UPDATE project_plates SET material_id = ? WHERE id = ?').run(matchedMaterial.id, plateId);
    }
  } catch { /* parsing is best-effort */ }

  // Insert file row — NO thumbnail extraction
  const fileResult = db.prepare('INSERT INTO project_files (project_id, plate_id, filename, filepath, size_bytes) VALUES (?,?,?,?,?)')
    .run(pid, plateId, filename, storedName, req.body.length);

  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  res.status(201).json(db.prepare('SELECT * FROM project_files WHERE id = ?').get(fileResult.lastInsertRowid));
});

/* ------------------------------------------------------------------ */
/*  File uploads                                                       */
/* ------------------------------------------------------------------ */
app.post('/api/projects/:projectId/files', async (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Project not found' });

  const filename = req.headers['x-filename'] || 'upload.3mf';
  const plateId = req.headers['x-plate-id'] ? parseInt(req.headers['x-plate-id']) : null;
  const ext = path.extname(filename).toLowerCase();
  if (!['.3mf', '.stl', '.gcode', '.scad'].includes(ext)) {
    return res.status(400).json({ error: 'Only .3mf, .stl, .gcode, .scad files allowed' });
  }

  const fileId = crypto.randomBytes(8).toString('hex');
  const storedName = `${fileId}${ext}`;
  const filepath = path.join(UPLOADS_DIR, storedName);
  let size;
  try {
    size = await streamToFile(req, filepath, MAX_3MF_BYTES);
  } catch (err) {
    console.error('File upload error:', err.message);
    if (res.headersSent) return;
    return res.status(err.status || 400).json({ error: err.message });
  }
  if (!size) { fs.rmSync(filepath, { force: true }); return res.status(400).json({ error: 'Empty body — no file received' }); }

  const r = db.prepare('INSERT INTO project_files (project_id, plate_id, filename, filepath, size_bytes) VALUES (?,?,?,?,?)')
    .run(pid, plateId, filename, storedName, size);

  // Detect whether the 3MF is sliced (has plate/slice data) or just a model file
  if (ext === '.3mf') {
    try {
      const parsed = parse3mf(filepath);
      db.prepare('UPDATE project_files SET is_sliced = ? WHERE id = ?')
        .run(parsed.sliced ? 1 : 0, r.lastInsertRowid);
    } catch { /* sliced detection is best-effort; leaves is_sliced NULL */ }
  }

  // Auto-extract thumbnails from 3MF files
  if (ext === '.3mf') {
    try {
      const thumbs = extractThumbnails(filepath);
      if (thumbs.length > 0) {
        const hasImages = db.prepare('SELECT COUNT(*) as c FROM project_images WHERE project_id = ?').get(pid).c;
        const insImg = db.prepare('INSERT INTO project_images (project_id, filename, filepath, is_primary, sort_order) VALUES (?,?,?,?,?)');
        let sortOrder = nextImageSortOrder(db, pid);
        for (let i = 0; i < thumbs.length; i++) {
          const imgId = crypto.randomBytes(8).toString('hex');
          const imgName = `${imgId}.png`;
          fs.writeFileSync(path.join(UPLOADS_DIR, imgName), thumbs[i].buffer);
          insImg.run(pid, thumbs[i].filename, imgName, (!hasImages && i === 0) ? 1 : 0, sortOrder++);
        }
      }
    } catch { /* thumbnail extraction is best-effort */ }
  }

  res.status(201).json(db.prepare('SELECT * FROM project_files WHERE id = ?').get(r.lastInsertRowid));
});

app.get('/api/projects/:projectId/files', (req, res) => {
  const db = getDb();
  const files = db.prepare(`
    SELECT pf.* FROM project_files pf
    LEFT JOIN project_plates pp ON pf.plate_id = pp.id
    WHERE pf.project_id = ? AND (pf.plate_id IS NULL OR pp.is_test_print = 0)
    ORDER BY pf.uploaded_at DESC
  `).all(req.params.projectId);

  backfillSliced(db, files);
  res.json(files);
});

app.get('/api/files/:fileId/download', (req, res) => {
  const file = getDb().prepare('SELECT * FROM project_files WHERE id = ?').get(req.params.fileId);
  if (!file) return res.status(404).json({ error: 'File not found' });
  const filepath = path.join(UPLOADS_DIR, file.filepath);
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: 'File missing from disk' });
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.sendFile(filepath);
});

app.delete('/api/files/:fileId', (req, res) => {
  const db = getDb();
  const file = db.prepare('SELECT * FROM project_files WHERE id = ?').get(req.params.fileId);
  if (file) {
    const filepath = path.join(UPLOADS_DIR, file.filepath);
    if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
    db.prepare('DELETE FROM project_files WHERE id = ?').run(req.params.fileId);
  }
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/*  Project images                                                     */
/* ------------------------------------------------------------------ */

// Next free position in a project's manual image order. New images always land
// at the end of the strip so an upload never disturbs an order Dirk set.
function nextImageSortOrder(db, projectId) {
  const row = db.prepare('SELECT MAX(sort_order) AS m FROM project_images WHERE project_id = ?').get(projectId);
  return (row && row.m !== null ? row.m : -1) + 1;
}

app.post('/api/projects/:projectId/images', express.raw({ type: 'application/octet-stream', limit: '500mb' }), async (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const filename = req.headers['x-filename'] || 'image.png';
  const imgId = crypto.randomBytes(8).toString('hex');
  const ext = path.extname(filename).toLowerCase() || '.png';

  // Convert HEIC/HEIF and other non-web formats to JPEG via sharp
  let storedName, imageBuffer;
  const needsConvert = ['.heic', '.heif', '.tiff', '.tif', '.bmp', '.webp'].includes(ext);
  try {
    if (needsConvert) {
      const sharp = require('sharp');
      imageBuffer = await sharp(req.body).jpeg({ quality: 85 }).toBuffer();
      storedName = `${imgId}.jpg`;
    } else {
      imageBuffer = req.body;
      storedName = `${imgId}${ext}`;
    }
  } catch (err) {
    return res.status(400).json({ error: 'Failed to process image: ' + err.message });
  }

  fs.writeFileSync(path.join(UPLOADS_DIR, storedName), imageBuffer);
  const hasImages = db.prepare('SELECT COUNT(*) as c FROM project_images WHERE project_id = ?').get(pid).c;
  db.prepare('INSERT INTO project_images (project_id, filename, filepath, is_primary, sort_order) VALUES (?,?,?,?,?)')
    .run(pid, filename, storedName, hasImages === 0 ? 1 : 0, nextImageSortOrder(db, pid));
  const updated = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  res.status(201).json(enrichProject(db, updated));
});

app.get('/api/images/:imageId', (req, res) => {
  const img = getDb().prepare('SELECT * FROM project_images WHERE id = ?').get(req.params.imageId);
  if (!img) return res.status(404).json({ error: 'Not found' });
  const filepath = path.join(UPLOADS_DIR, img.filepath);
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: 'File missing' });
  const imgExt = path.extname(img.filepath).toLowerCase();
  const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
  res.setHeader('Content-Type', mimeMap[imgExt] || 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(filepath);
});

app.delete('/api/images/:imageId', (req, res) => {
  const db = getDb();
  const img = db.prepare('SELECT * FROM project_images WHERE id = ?').get(req.params.imageId);
  if (img) {
    const filepath = path.join(UPLOADS_DIR, img.filepath);
    if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
    db.prepare('DELETE FROM project_images WHERE id = ?').run(req.params.imageId);
  }
  res.json({ ok: true });
});

/**
 * Replace the manual order of a project's images. Body: `{ order: [imageId, ...] }`.
 * Ids that do not belong to the project are ignored; images missing from the
 * payload keep their relative order and are appended after the listed ones.
 */
app.put('/api/projects/:projectId/images/order', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Not found' });

  const existing = db.prepare(
    'SELECT id FROM project_images WHERE project_id = ? ORDER BY sort_order ASC, id ASC'
  ).all(pid).map(r => r.id);

  const requested = Array.isArray(req.body?.order) ? req.body.order : [];
  const known = new Set(existing);
  const ordered = [];
  const seen = new Set();
  for (const raw of requested) {
    const id = Number(raw);
    if (!known.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  for (const id of existing) {
    if (!seen.has(id)) ordered.push(id);
  }

  const upd = db.prepare('UPDATE project_images SET sort_order = ? WHERE id = ?');
  db.transaction(() => {
    ordered.forEach((id, i) => upd.run(i, id));
  })();

  db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  const fullProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  res.json(enrichProject(db, fullProject));
});

app.patch('/api/images/:imageId/primary', (req, res) => {
  const db = getDb();
  const img = db.prepare('SELECT * FROM project_images WHERE id = ?').get(req.params.imageId);
  if (!img) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE project_images SET is_primary = 0 WHERE project_id = ?').run(img.project_id);
  db.prepare('UPDATE project_images SET is_primary = 1 WHERE id = ?').run(req.params.imageId);
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/*  3MF parsing & import                                               */
/* ------------------------------------------------------------------ */

// Parse a 3MF and return extracted plate data (no persistence)
// Parse an already-uploaded file by its ID (no re-upload needed)
app.get('/api/files/:fileId/parse-3mf', (req, res) => {
  try {
    const db = getDb();
    const file = db.prepare('SELECT * FROM project_files WHERE id = ?').get(req.params.fileId);
    if (!file) return res.status(404).json({ error: 'File not found' });
    const filepath = path.join(UPLOADS_DIR, file.filepath);
    if (!fs.existsSync(filepath)) return res.status(404).json({ error: 'File missing from disk' });
    // Pass the path: both helpers read only small zip entries via `unzip -p`.
    const result = parse3mf(filepath);
    const thumbs = extractThumbnails(filepath);
    result.thumbnails = {};
    for (const t of thumbs) result.thumbnails[t.plateIndex] = 'data:image/png;base64,' + t.buffer.toString('base64');
    res.json(result);
  } catch (err) {
    console.error('3MF parse error:', err.message);
    res.status(400).json({ error: 'Failed to parse 3MF: ' + err.message });
  }
});

// Streams the upload to a temp file (a sliced .gcode.3mf is ~300 MB; buffering
// it in RAM exceeded PM2 max_memory_restart and killed the process mid-request).
// parse3mf/extractThumbnails then read only the small Metadata entries via
// `unzip -p`, never the huge plate gcode.
const MAX_3MF_BYTES = 500 * 1024 * 1024;
app.post('/api/parse-3mf', async (req, res) => {
  const tmp = path.join(os.tmpdir(), `parse3mf_${crypto.randomBytes(8).toString('hex')}.3mf`);
  try {
    const size = await streamToFile(req, tmp, MAX_3MF_BYTES);
    if (!size) return res.status(400).json({ error: 'Empty body — no file received' });
    const result = parse3mf(tmp);
    // Also extract thumbnails as base64 for preview
    const thumbs = extractThumbnails(tmp);
    result.thumbnails = {};
    for (const t of thumbs) {
      result.thumbnails[t.plateIndex] = 'data:image/png;base64,' + t.buffer.toString('base64');
    }
    res.json(result);
  } catch (err) {
    console.error('3MF parse error:', err.message);
    if (res.headersSent) return;
    if (err.status === 413) return res.status(413).json({ error: err.message });
    res.status(400).json({ error: 'Failed to parse 3MF: ' + err.message });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

// Import plates from parsed 3MF data into a project
app.post('/api/projects/:projectId/import-3mf', (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  if (!project) return res.status(404).json({ error: 'Project not found' });

  const { plates = [] } = req.body;
  // plates is an array of: { name, print_time_minutes, plastic_grams, items_per_plate, printer_id, material_id }

  // Validate every plate before inserting any (all-or-nothing). Omitted = 1; explicit null is rejected (see parseRunCount).
  const perPlateCounts = [];
  for (const pl of plates) {
    const raw = pl.items_per_plate === undefined ? 1 : pl.items_per_plate;
    const c = parseRunCount(raw, 'Items per plate');
    if (c.error) return res.status(400).json({ error: c.error });
    perPlateCounts.push(c.value);
  }

  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order),0) as m FROM project_plates WHERE project_id = ?').get(pid).m;
  const ins = db.prepare(`INSERT INTO project_plates
    (project_id, name, print_time_minutes, plastic_grams, items_per_plate,
     risk_multiplier, pre_processing_minutes, post_processing_minutes,
     printer_id, material_id, material_waste_grams, notes, colors, enabled, sort_order, source_plate_index, source_file_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

  db.transaction(() => {
    for (let i = 0; i < plates.length; i++) {
      const pl = plates[i];
      ins.run(pid, pl.name || `Plate ${maxOrder + i + 1}`,
        pl.print_time_minutes || 0, pl.plastic_grams || 0,
        perPlateCounts[i], pl.risk_multiplier || 1,
        pl.pre_processing_minutes || 0, pl.post_processing_minutes || 2,
        pl.printer_id || null, pl.material_id || null,
        pl.material_waste_grams || 0, pl.notes || null,
        pl.colors ? JSON.stringify(pl.colors) : null, 1, maxOrder + i + 1,
        pl.source_plate_index || null, pl.source_file_id || null);
    }

    db.prepare("UPDATE projects SET updated_at=datetime('now') WHERE id=?").run(pid);
  })();
  const updated = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  res.status(201).json(enrichProject(db, updated));
});

// Extract 3MF thumbnails and insert them as project images. Does NOT create
// a project_files row and does NOT parse plates — this is the "drag a 3MF
// into the photos strip" shortcut for visual reference.
app.post('/api/projects/:projectId/images-from-3mf', async (req, res) => {
  const db = getDb();
  const pid = req.params.projectId;
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
  if (!project) { req.resume(); return res.status(404).json({ error: 'Project not found' }); }

  // Stream to disk (same OOM class as /api/parse-3mf).
  const tmp = path.join(os.tmpdir(), `img3mf_${crypto.randomBytes(8).toString('hex')}.3mf`);
  let thumbs;
  try {
    const size = await streamToFile(req, tmp, MAX_3MF_BYTES);
    if (!size) return res.status(400).json({ error: 'Empty body — no 3MF received' });
    thumbs = extractThumbnails(tmp);
  } catch (err) {
    if (res.headersSent) return;
    return res.status(err.status || 400).json({ error: 'Failed to extract thumbnails: ' + err.message });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  if (!thumbs.length) return res.json({ count: 0 });

  const hasImages = db.prepare('SELECT COUNT(*) as c FROM project_images WHERE project_id = ?').get(pid).c;
  const insImg = db.prepare('INSERT INTO project_images (project_id, filename, filepath, is_primary, sort_order) VALUES (?,?,?,?,?)');
  let sortOrder = nextImageSortOrder(db, pid);
  let sharp;
  try { sharp = require('sharp'); } catch { sharp = null; }

  let count = 0;
  for (let i = 0; i < thumbs.length; i++) {
    const imgId = crypto.randomBytes(8).toString('hex');
    const storedName = `${imgId}.jpg`;
    let imageBuffer = thumbs[i].buffer;
    try {
      if (sharp) imageBuffer = await sharp(thumbs[i].buffer).jpeg({ quality: 85 }).toBuffer();
    } catch { /* fall back to raw PNG bytes if sharp chokes on the thumbnail */ }
    fs.writeFileSync(path.join(UPLOADS_DIR, storedName), imageBuffer);
    insImg.run(pid, thumbs[i].filename, storedName, (!hasImages && i === 0) ? 1 : 0, sortOrder++);
    count++;
  }
  res.status(201).json({ count });
});

/* ------------------------------------------------------------------ */
/*  Price impact simulation                                            */
/* ------------------------------------------------------------------ */
app.post('/api/materials/:id/price-impact', (req, res) => {
  const db = getDb();
  const material = db.prepare('SELECT * FROM materials WHERE id = ?').get(req.params.id);
  if (!material) return res.status(404).json({ error: 'Material not found' });
  const newPrice = parseFloat(req.body.new_price_per_kg);
  if (isNaN(newPrice)) return res.status(400).json({ error: 'new_price_per_kg required' });

  const oldPrice = material.price_per_kg;
  const allSettings = getAllSettings(db);

  // Find all projects that use this material
  const projectIds = db.prepare(
    'SELECT DISTINCT project_id FROM project_plates WHERE material_id = ?'
  ).all(req.params.id).map(r => r.project_id);

  const impacts = [];
  for (const pid of projectIds) {
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
    if (!project) continue;
    const enriched = enrichProject(db, project);

    // Calculate with current price
    const currentPricing = enriched.calculation?.pricing;
    if (!currentPricing) continue;

    // Calculate with new price: re-enrich with overridden material price
    // Temporarily override the material price
    db.prepare('UPDATE materials SET price_per_kg = ? WHERE id = ?').run(newPrice, req.params.id);
    const newEnriched = enrichProject(db, db.prepare('SELECT * FROM projects WHERE id = ?').get(pid));
    // Restore original price
    db.prepare('UPDATE materials SET price_per_kg = ? WHERE id = ?').run(oldPrice, req.params.id);

    const newPricing = newEnriched.calculation?.pricing;
    if (!newPricing) continue;

    impacts.push({
      projectId: pid,
      projectName: project.name,
      customerName: project.customer_name,
      archived: !!project.archived,
      actualSalesPrice: enriched.calculation.effectiveSalesPrice,
      current: {
        productionCost: currentPricing.productionCost,
        suggestedPrice: currentPricing.suggestedPrice,
        // One basis per project: actualMargin and suggestedMarginPct are both
        // all-in when the project carries setup & design, production otherwise.
        marginPct: enriched.calculation.actualMargin
          ? enriched.calculation.actualMargin.marginPct
          : currentPricing.suggestedMarginPct,
      },
      simulated: {
        productionCost: newPricing.productionCost,
        suggestedPrice: newPricing.suggestedPrice,
        marginPct: newEnriched.calculation.actualMargin
          ? newEnriched.calculation.actualMargin.marginPct
          : newPricing.suggestedMarginPct,
      },
    });
  }

  res.json({
    material: { id: material.id, name: material.name, oldPrice, newPrice },
    affectedProjects: impacts.length,
    impacts: impacts.sort((a, b) => (a.simulated.marginPct || 0) - (b.simulated.marginPct || 0)),
  });
});

/* ------------------------------------------------------------------ */
/*  Calculation-only endpoint (no persistence)                         */
/* ------------------------------------------------------------------ */
app.post('/api/calculate', (req, res) => {
  const settings = getAllSettings(getDb());
  const result = calc.calculateProject({ ...req.body, settings });
  res.json(result);
});

/* ------------------------------------------------------------------ */
/*  Production Verification endpoint (ephemeral, no persistence)       */
/* ------------------------------------------------------------------ */
app.post('/api/projects/:projectId/verify-batch', (req, res) => {
  const db = getDb();
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.projectId);
  if (!project) return res.status(404).json({ error: 'Not found' });

  const {
    plates = [],
    preProcessingMinutes = 0,
    postProcessingMinutes = 0,
    hourlyRate,
    supplies = [],
    projectProductionCost = 0,
    projectSellingPrice = 0,
    actualSellingTotalInclVat = 0,
    itemsPerSet = project.items_per_set || 1,
  } = req.body;

  const settings = getAllSettings(db);
  const effectiveHourlyRate = hourlyRate !== undefined ? Number(hourlyRate) : (Number(settings.hourly_rate) || 40);

  // Enrich each plate with printer + material data from DB, using same resolveKwh logic
  const enrichedPlates = plates.map(pl => {
    const printer_id  = pl.printer_id  ? Number(pl.printer_id)  : null;
    const material_id = pl.material_id ? Number(pl.material_id) : null;

    let printer_purchase_price   = 0;
    let printer_earn_back_months = 24;
    let printer_kwh_per_hour     = 0;
    let material_price_per_kg    = 0;
    let material_type            = 'PLA';

    if (printer_id) {
      const pr = db.prepare('SELECT purchase_price, earn_back_months FROM printers WHERE id = ?').get(printer_id);
      if (pr) {
        printer_purchase_price   = pr.purchase_price   || 0;
        printer_earn_back_months = pr.earn_back_months || 24;
      }
    }
    if (material_id) {
      const mat = db.prepare('SELECT price_per_kg, material_type FROM materials WHERE id = ?').get(material_id);
      if (mat) {
        material_price_per_kg = mat.price_per_kg  || 0;
        material_type         = mat.material_type || 'PLA';
      }
    }
    if (printer_id) {
      printer_kwh_per_hour = resolveKwh(db, printer_id, material_type);
    }

    return {
      print_time_minutes:   Number(pl.print_time_minutes)  || 0,
      plastic_grams:        Number(pl.plastic_grams)        || 0,
      items_per_plate:      Number(pl.items_per_plate)      || 1,
      risk_multiplier:      1,
      material_waste_grams: 0,
      printer_purchase_price,
      printer_earn_back_months,
      printer_kwh_per_hour,
      material_price_per_kg,
    };
  });

  const result = calc.calculateVerification({
    plates: enrichedPlates,
    preProcessingMinutes: Number(preProcessingMinutes) || 0,
    postProcessingMinutes: Number(postProcessingMinutes) || 0,
    hourlyRate: effectiveHourlyRate,
    supplies: supplies.map(s => ({ price_excl_vat: Number(s.price_excl_vat) || 0, quantity: Number(s.quantity) || 0 })),
    itemsPerSet: Number(itemsPerSet) || 1,
    projectProductionCost: Number(projectProductionCost) || 0,
    projectSellingPrice: Number(projectSellingPrice) || 0,
    actualSellingTotalInclVat: Number(actualSellingTotalInclVat) || 0,
    // The batch margin badge is coloured against THIS project's target, not the
    // global default — the default only seeds new projects.
    targetMarginPct: project.target_margin_pct != null
      ? Number(project.target_margin_pct)
      : defaultTargetMargin(db),
    settings,
  });

  res.json(result);
});

/* ------------------------------------------------------------------ */
/*  Export / Import                                                     */
/* ------------------------------------------------------------------ */
app.get('/api/export', (_req, res) => {
  const db = getDb();
  const data = {
    settings: getAllSettings(db),
    printers: db.prepare('SELECT * FROM printers').all().map(p => ({
      ...p,
      electricity: db.prepare('SELECT material_type, kwh_per_hour FROM printer_electricity WHERE printer_id = ?').all(p.id),
    })),
    materials: db.prepare('SELECT * FROM materials').all(),
    extra_cost_items: db.prepare('SELECT * FROM extra_cost_items').all(),
    project_categories: listProjectCategories(db),
    projects: db.prepare('SELECT * FROM projects').all().map(p => ({
      ...p,
      plates: db.prepare('SELECT * FROM project_plates WHERE project_id = ?').all(p.id),
      extras: db.prepare('SELECT extra_cost_id, quantity, scales_with_order FROM project_extra_costs WHERE project_id = ?').all(p.id),
      extra_hours: db.prepare('SELECT * FROM project_extra_hours WHERE project_id = ? ORDER BY sort_order, id').all(p.id),
    })),
    exported_at: new Date().toISOString(),
  };
  res.setHeader('Content-Disposition', `attachment; filename=project-calculator-backup-${new Date().toISOString().slice(0,10)}.json`);
  res.json(data);
});

/* ------------------------------------------------------------------ */
/*  Config endpoint                                                    */
/* ------------------------------------------------------------------ */
// Union of all tags across all projects — powers the autocomplete widget
// on the project create/edit modal. Sorted case-insensitive, dedup is
// case-sensitive (so "Gift" + "gift" both surface — operator can decide).
app.get('/api/tags', (_req, res) => {
  const db = getDb();
  const rows = db.prepare("SELECT tags FROM projects WHERE tags IS NOT NULL AND tags != ''").all();
  const set = new Set();
  for (const r of rows) {
    for (const raw of String(r.tags).split(',')) {
      const t = raw.trim();
      if (t) set.add(t);
    }
  }
  const list = Array.from(set).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  res.json(list);
});

app.get('/api/config', (_req, res) => {
  res.json({
    version: require('./package.json').version,
    appName: '3D Project Calculator',
    appId: 'project-calculator',
    publicUrl: process.env.PUBLIC_URL || null,
    sharedAuth: sharedAuth.isEnabled(),
    deploy: deployInfo,
  });
});

app.get('/api/discover', async (_req, res) => {
  const apps = {};
  const plannerUrl = process.env.PLANNER_URL || '';
  const filamentUrl = process.env.FILAMENT_URL || '';
  if (plannerUrl) apps.planner = await sharedAuth.discoverApp(plannerUrl);
  if (filamentUrl) apps.filament = await sharedAuth.discoverApp(filamentUrl);
  res.json({ sharedAuth: sharedAuth.isEnabled(), apps });
});

// Server-side proxy for the filament-manager catalog. The browser cannot fetch
// the sibling app directly (cross-origin, no CORS, auth cookies don't travel).
app.get('/api/filament-catalog', async (req, res) => {
  const filamentUrl = process.env.FILAMENT_URL || '';
  if (!filamentUrl) return res.json([]);
  try {
    const headers = {};
    const setCookie = sharedAuth.createSharedCookie('catalog-proxy');
    if (setCookie) headers.Cookie = setCookie.split(';')[0];
    const r = await fetch(`${filamentUrl}/api/filaments`, { headers });
    if (!r.ok) return res.json([]);
    const list = await r.json();
    res.json(Array.isArray(list) ? list : []);
  } catch {
    res.json([]);
  }
});

/* ------------------------------------------------------------------ */
/*  Start server                                                       */
/* ------------------------------------------------------------------ */
const PORT = process.env.PORT || 3003;

let server;
if (process.env.NODE_ENV !== 'test') {
  server = app.listen(PORT, () => {
    console.log(`Project Calculator running on http://localhost:${PORT}`);
  });
}

module.exports = { app, getDb, quoteIdent, enrichProject };
