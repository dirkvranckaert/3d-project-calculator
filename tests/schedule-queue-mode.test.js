'use strict';

/**
 * "Add to queue only" mode of the Schedule Print dialog. The helpers live in
 * public/app.js (browser-only) and are DOM-free, so they are extracted and run
 * in a vm sandbox (same approach as schedule-copies-order.test.js). The
 * planner side (/api/import-3mf-schedule with mode:'queue') is covered by the
 * printfarm-planner repo's tests/import-3mf-queue.test.js.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

function extractFn(name) {
  const re = new RegExp('function ' + name + '\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\}', 'm');
  const m = APP_JS.match(re);
  if (!m) throw new Error('Could not locate function ' + name);
  return m[0];
}

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(
  extractFn('buildScheduleMeta') + '\n' +
  extractFn('scheduleButtonLabel') + '\n' +
  extractFn('buildScheduleQueue'),
  sandbox
);
const { buildScheduleMeta, scheduleButtonLabel, buildScheduleQueue } = sandbox;

describe('buildScheduleMeta', () => {
  test('queue mode: no start time, even when a date is filled in', () => {
    expect(buildScheduleMeta('queue', '2026-12-01', '09:00')).toEqual({ mode: 'queue', startISO: null });
  });

  test('queue mode does not require a date', () => {
    expect(buildScheduleMeta('queue', '', '')).toEqual({ mode: 'queue', startISO: null });
  });

  test('first-available: no start time', () => {
    expect(buildScheduleMeta('first-available', '', '')).toEqual({ mode: 'first-available', startISO: null });
  });

  test('manual: ISO start from date + time', () => {
    const meta = buildScheduleMeta('manual', '2026-12-01', '09:30');
    expect(meta.mode).toBe('manual');
    expect(meta.startISO).toBe(new Date('2026-12-01T09:30:00').toISOString());
  });

  test('manual: time defaults to 08:00', () => {
    expect(buildScheduleMeta('manual', '2026-12-01', '').startISO).toBe(new Date('2026-12-01T08:00:00').toISOString());
  });

  test('manual without date returns null (caller alerts)', () => {
    expect(buildScheduleMeta('manual', '', '08:00')).toBeNull();
  });
});

describe('scheduleButtonLabel', () => {
  test('queue mode says Add to Queue, others Schedule Jobs', () => {
    expect(scheduleButtonLabel('queue')).toBe('Add to Queue');
    expect(scheduleButtonLabel('manual')).toBe('Schedule Jobs');
    expect(scheduleButtonLabel('first-available')).toBe('Schedule Jobs');
  });
});

// ---- confirmSchedulePrint driven through a fake DOM + mocked fetch ----------

function extractAsyncFn(name) {
  const re = new RegExp('async function ' + name + '\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\}', 'm');
  const m = APP_JS.match(re);
  if (!m) throw new Error('Could not locate async function ' + name);
  return m[0];
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

// Minimal DOM: just the selectors confirmSchedulePrint / setScheduleModeLocked use.
function makeDom(mode) {
  const radios = ['manual', 'first-available', 'queue'].map(value => ({ value, checked: value === mode, disabled: false }));
  const btn = { disabled: false, textContent: '', style: {} };
  const byId = {
    'btn-edit-dialog-save': btn,
    'sp-date': { value: '2026-12-01' },
    'sp-time': { value: '09:30' },
    'sp-project': { value: ' My Project ' },
    'edit-dialog-title': { textContent: '' },
    'edit-dialog-body': { innerHTML: '' },
  };
  const document = {
    getElementById: id => byId[id] || null,
    querySelectorAll: sel => (sel === 'input[name="sp-mode"]' ? radios : []),
    querySelector: sel => {
      if (sel === 'input[name="sp-mode"]:checked') return radios.find(r => r.checked) || null;
      if (sel === '#edit-dialog [data-close]') return { textContent: '' };
      if (sel.startsWith('[data-sp-check=')) return { checked: true };
      return null; // other per-row inputs absent -> defaults in confirmSchedulePrint
    },
  };
  const select = value => radios.forEach(r => { r.checked = r.value === value; });
  return { document, radios, btn, select };
}

function makeConfirmEnv(mode, fetchImpl) {
  const dom = makeDom(mode);
  const alerts = [];
  const fetchCalls = [];
  const env = {
    document: dom.document,
    window: {
      _spParsed: { plates: [{ index: 1, printTimeMinutes: 60, objectCount: 2, filaments: [] }], filamentProfiles: [] },
      _spFileId: 7,
      _spOrder: [0],
    },
    plannerPublicUrl: 'http://planner.test',
    plannerUrl: 'http://planner.test',
    fetchFilamentCatalog: async () => [],
    matchFilamentInCatalog: () => null,
    hexToName: h => h,
    esc: s => String(s),
    closeModal: () => {},
    showAlert: async opts => { alerts.push(opts); if (env.onAlert) await env.onAlert(opts); },
    fetch: async (url, init) => { fetchCalls.push({ url, init }); return fetchImpl(url, init, fetchCalls); },
    encodeURIComponent,
    JSON,
    Math,
    parseInt,
  };
  vm.createContext(env);
  vm.runInContext(
    extractFn('buildScheduleMeta') + '\n' +
    extractFn('scheduleButtonLabel') + '\n' +
    extractFn('buildScheduleQueue') + '\n' +
    extractFn('sanitizeCopies') + '\n' +
    extractFn('setScheduleModeLocked') + '\n' +
    extractAsyncFn('confirmSchedulePrint') + '\n' +
    'this.confirmSchedulePrint = confirmSchedulePrint;',
    env
  );
  return { env, dom, alerts, fetchCalls };
}

const okFetch = (url, init) => (
  url.includes('/download')
    ? { ok: true, arrayBuffer: async () => new ArrayBuffer(4) }
    : { ok: true, json: async () => ({ jobs: [{}] }) }
);

function sentHeader(fetchCalls) {
  const post = fetchCalls.find(c => c.url.endsWith('/api/import-3mf-schedule'));
  expect(post).toBeDefined();
  return JSON.parse(decodeURIComponent(post.init.headers['X-Schedule']));
}

describe('buildScheduleQueue keeps plate fields', () => {
  test('selection, order, name, printer, customer, order#, copies survive', () => {
    const inputs = [
      { checked: true, plateIndex: 1, name: 'A', printerId: 3, customerName: 'C', orderNr: '#1', durationMins: 60, bedType: 'x', copies: 2, items: 4, colors: [] },
      { checked: false, plateIndex: 2, name: 'B', printerId: null, customerName: null, orderNr: null, durationMins: 5, bedType: null, copies: 1, colors: [] },
      { checked: true, plateIndex: 3, name: 'C3', printerId: null, customerName: null, orderNr: null, durationMins: 5, bedType: null, copies: 1, colors: [] },
    ];
    const plates = JSON.parse(JSON.stringify(buildScheduleQueue([2, 0, 1], inputs)));
    expect(plates.map(p => p.plateIndex)).toEqual([3, 1]);
    expect(plates[1]).toMatchObject({ name: 'A', printerId: 3, customerName: 'C', orderNr: '#1', copies: 2, items: 4 });
  });
});

describe('confirmSchedulePrint sends the selected mode (real request path)', () => {
  test('queue radio -> X-Schedule has mode queue, null start, plate fields', async () => {
    const { env, fetchCalls } = makeConfirmEnv('queue', okFetch);
    await env.confirmSchedulePrint();
    const header = sentHeader(fetchCalls);
    expect(header.mode).toBe('queue');
    expect(header.startISO).toBeNull();
    expect(header.project).toBe('My Project');
    expect(header.plates).toHaveLength(1);
    expect(header.plates[0]).toMatchObject({ plateIndex: 1, copies: 1, items: 2, durationMins: 60 });
  });

  test('manual radio -> mode manual with ISO start from date + time', async () => {
    const { env, fetchCalls } = makeConfirmEnv('manual', okFetch);
    await env.confirmSchedulePrint();
    const header = sentHeader(fetchCalls);
    expect(header.mode).toBe('manual');
    expect(header.startISO).toBe(new Date('2026-12-01T09:30:00').toISOString());
  });

  test('first-available radio -> mode first-available, null start', async () => {
    const { env, fetchCalls } = makeConfirmEnv('first-available', okFetch);
    await env.confirmSchedulePrint();
    const header = sentHeader(fetchCalls);
    expect(header.mode).toBe('first-available');
    expect(header.startISO).toBeNull();
  });
});

describe('confirmSchedulePrint keeps mode radios and button label consistent', () => {
  test('radios are locked while the request is in flight and unlocked after', async () => {
    const gate = deferred();
    const { env, dom } = makeConfirmEnv('queue', async url => {
      if (url.includes('/download')) await gate.promise;
      return okFetch(url);
    });
    const run = env.confirmSchedulePrint();
    await Promise.resolve();
    await Promise.resolve();
    expect(dom.radios.every(r => r.disabled)).toBe(true);
    expect(dom.btn.disabled).toBe(true);
    gate.resolve();
    await run;
    expect(dom.radios.every(r => !r.disabled)).toBe(true);
  });

  test('error path: label follows the radio checked at restore time, not the submitted mode', async () => {
    const gate = deferred();
    const { env, dom, alerts } = makeConfirmEnv('queue', async url => {
      if (url.includes('/download')) await gate.promise;
      return url.includes('/download')
        ? okFetch(url)
        : { ok: false, json: async () => ({ error: 'boom' }) };
    });
    const run = env.confirmSchedulePrint();
    await Promise.resolve();
    await Promise.resolve();
    // Defence in depth: even if the selection changed mid-request (radios are
    // locked in the UI, but state must not depend on that), the label tracks it.
    dom.select('manual');
    gate.resolve();
    await run;
    expect(alerts).toHaveLength(1);
    expect(alerts[0].message).toContain('boom');
    expect(dom.btn.textContent).toBe('Schedule Jobs');
    expect(dom.btn.disabled).toBe(false);
    expect(dom.radios.every(r => !r.disabled)).toBe(true);
  });

  test('error path with unchanged selection restores the queue label', async () => {
    const { env, dom } = makeConfirmEnv('queue', async url => (
      url.includes('/download') ? { ok: false } : okFetch(url)
    ));
    await env.confirmSchedulePrint();
    expect(dom.btn.textContent).toBe('Add to Queue');
    expect(dom.radios.find(r => r.checked).value).toBe('queue');
  });
});
