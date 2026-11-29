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

describe('queue-mode payload keeps plate fields', () => {
  test('selection, order, name, printer, customer, order#, copies survive', () => {
    const inputs = [
      { checked: true, plateIndex: 1, name: 'A', printerId: 3, customerName: 'C', orderNr: '#1', durationMins: 60, bedType: 'x', copies: 2, items: 4, colors: [] },
      { checked: false, plateIndex: 2, name: 'B', printerId: null, customerName: null, orderNr: null, durationMins: 5, bedType: null, copies: 1, colors: [] },
      { checked: true, plateIndex: 3, name: 'C3', printerId: null, customerName: null, orderNr: null, durationMins: 5, bedType: null, copies: 1, colors: [] },
    ];
    const plates = buildScheduleQueue([2, 0, 1], inputs);
    const header = JSON.parse(JSON.stringify({ plates, startISO: null, ...buildScheduleMeta('queue', '', '') }));
    expect(header.mode).toBe('queue');
    expect(header.startISO).toBeNull();
    expect(header.plates.map(p => p.plateIndex)).toEqual([3, 1]);
    expect(header.plates[1]).toMatchObject({ name: 'A', printerId: 3, customerName: 'C', orderNr: '#1', copies: 2, items: 4 });
  });
});

describe('dialog wiring (source)', () => {
  test('third radio + queue note + header uses mode from meta', () => {
    expect(APP_JS).toMatch(/name="sp-mode" value="queue"/);
    expect(APP_JS).toMatch(/id="sp-queue"/);
    expect(APP_JS).toMatch(/JSON\.stringify\(\{ plates, startISO, mode, project:/);
  });
});
