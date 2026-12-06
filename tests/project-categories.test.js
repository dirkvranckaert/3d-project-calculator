'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const request = require('supertest');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-categories-'));
process.env.DB_PATH = path.join(dir, 'legacy.db');
process.env.ADMIN_USER = 'category-test';
process.env.ADMIN_PASS = 'category-test-pass';

// Open a database whose projects predate category support.
const legacy = new Database(process.env.DB_PATH);
legacy.exec(`
  CREATE TABLE projects (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    customer_name TEXT,
    items_per_set INTEGER NOT NULL DEFAULT 1,
    actual_sales_price REAL,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  INSERT INTO projects (id, name, archived)
  VALUES (1, 'Studio Bracket', 0), (2, 'Retired Jig', 1);
`);
legacy.close();

const { app, getDb } = require('../server');
const server = http.createServer(app).listen(0);
const api = request.agent(server);

beforeAll(async () => {
  await api.post('/login').send({ username: process.env.ADMIN_USER, password: process.env.ADMIN_PASS }).expect(200);
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
  getDb().close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const builtIns = [
  { id: 1, name: 'Default' },
  { id: 2, name: 'Archived' },
  { id: 3, name: 'Customer Request' },
];

test('legacy active and archived projects resolve immediately and keep list and detail semantics', async () => {
  await api.get('/api/project-categories').expect(200, builtIns);
  const active = await api.get('/api/projects?lite=1').expect(200);
  expect(active.body).toEqual([expect.objectContaining({ id: 1, category_id: 1, archived: 0 })]);
  const all = await api.get('/api/projects?archived=1').expect(200);
  expect(all.body).toEqual([
    expect.objectContaining({ id: 1, category_id: 1, archived: 0 }),
    expect.objectContaining({ id: 2, category_id: 2, archived: 1 }),
  ]);
  const archived = await api.get('/api/projects/2').expect(200);
  expect(archived.body).toMatchObject({ category_id: 2, archived: 1 });
  await api.get('/api/projects/archived-count').expect(200, { count: 1 });
  await api.patch('/api/projects/2/archive').expect(200, { ok: true, archived: false });
  expect((await api.get('/api/projects/2')).body.category_id).toBe(1);
});

test('catalogue persists names in creation order and rejects invalid, reserved and duplicate names', async () => {
  const zebra = await api.post('/api/project-categories').send({ name: '  Zebra Run  ' }).expect(201);
  const cafe = await api.post('/api/project-categories').send({ name: 'Cafe\u0301' }).expect(201);
  expect(zebra.body.name).toBe('Zebra Run');
  expect(cafe.body.name).toBe('Café');

  for (const name of ['', '  ', 3, 'a\nb', 'x'.repeat(61)]) {
    await api.post('/api/project-categories').send({ name }).expect(400);
  }
  for (const name of [' ALL ', 'default', 'archived', 'CUSTOMER REQUEST', 'zebra run', 'CAFÉ']) {
    await api.post('/api/project-categories').send({ name }).expect(409);
  }
  await api.get('/api/project-categories').expect(200, [...builtIns, zebra.body, cafe.body]);
});

test('category moves persist, reject unknown targets and preserve archive, copy and import behavior', async () => {
  const custom = (await api.post('/api/project-categories').send({ name: 'Prototypes' }).expect(201)).body;
  const { body: project } = await api.post('/api/projects')
    .send({ name: 'Fictional Fixture', category_id: custom.id }).expect(201);
  expect(project.category_id).toBe(1);
  const url = `/api/projects/${project.id}`;

  await api.patch(`${url}/category`).send({ category_id: custom.id })
    .expect(200, { ok: true, category_id: custom.id, archived: false });
  await api.patch(`${url}/category`).send({ category_id: String(custom.id) }).expect(400);
  await api.patch(`${url}/category`).send({ category_id: 999 }).expect(400);
  await api.patch('/api/projects/999/category').send({ category_id: 1 }).expect(404);
  expect((await api.get(url).expect(200)).body.category_id).toBe(custom.id);

  const imported = await api.post(`${url}/import-3mf`).send({ plates: [{ name: 'Fixture plate' }] }).expect(201);
  expect(imported.body).toMatchObject({ category_id: custom.id, plates: [{ name: 'Fixture plate' }] });
  await api.patch(`${url}/category`).send({ category_id: 2 })
    .expect(200, { ok: true, category_id: 2, archived: true });
  const active = await api.get('/api/projects?lite=1').expect(200);
  expect(active.body.some(p => p.id === project.id)).toBe(false);
  const all = await api.get('/api/projects?lite=1&archived=1').expect(200);
  expect(all.body).toContainEqual(expect.objectContaining({ id: project.id, category_id: 2, archived: 1 }));

  const copy = await api.post(`${url}/duplicate`).expect(201);
  expect(copy.body).toMatchObject({ category_id: 1, archived: 0 });
  await api.patch(`${url}/archive`).expect(200, { ok: true, archived: false });
  expect((await api.get(url)).body.category_id).toBe(custom.id);
  await api.patch(`${url}/archive`).expect(200, { ok: true, archived: true });
  await api.patch(`${url}/category`).send({ category_id: 3 })
    .expect(200, { ok: true, category_id: 3, archived: false });

  const backup = await api.get('/api/export').expect(200);
  expect(backup.body.project_categories).toContainEqual(custom);
  expect(backup.body.projects).toContainEqual(expect.objectContaining({ id: project.id, active_category_id: 3, archived: 0 }));
});

test('renaming preserves category order, project membership, archive restore and creation defaults', async () => {
  const { body: custom } = await api.post('/api/project-categories').send({ name: 'Production Queue' }).expect(201);
  const { body: project } = await api.post('/api/projects').send({ name: 'Fixture for Rename' }).expect(201);
  const url = `/api/projects/${project.id}`;
  await api.patch(`${url}/category`).send({ category_id: custom.id }).expect(200);
  await api.patch(`${url}/archive`).expect(200, { ok: true, archived: true });
  await api.patch('/api/projects/2/category').send({ category_id: 2 }).expect(200);
  const { body: before } = await api.get('/api/project-categories').expect(200);
  const names = { 1: 'In Production', 2: 'Retired', 3: 'Enquiries', [custom.id]: 'Queue' };
  const expected = before.map(category => ({ ...category, name: names[category.id] ?? category.name }));

  for (const [id, name] of Object.entries(names)) {
    await api.patch(`/api/project-categories/${id}`).send({ name }).expect(200, { id: Number(id), name });
  }
  await api.get('/api/project-categories').expect(200, expected);
  const backup = await api.get('/api/export').expect(200);
  expect(backup.body.project_categories).toEqual(expected);
  expect(backup.body.projects).toContainEqual(expect.objectContaining({ id: project.id, active_category_id: custom.id, archived: 1 }));
  expect((await api.get(url).expect(200)).body.category_id).toBe(2);
  await api.patch(`${url}/archive`).expect(200, { ok: true, archived: false });
  expect((await api.get(url).expect(200)).body.category_id).toBe(custom.id);
  await api.patch('/api/projects/2/archive').expect(200, { ok: true, archived: false });
  expect((await api.get('/api/projects/2').expect(200)).body.category_id).toBe(1);

  const created = await api.post('/api/projects').send({ name: 'New Fixture' }).expect(201);
  const copy = await api.post(`${url}/duplicate`).expect(201);
  expect([created.body, copy.body]).toEqual([
    expect.objectContaining({ category_id: 1, archived: 0 }),
    expect.objectContaining({ category_id: 1, archived: 0 }),
  ]);
  const { body: reused } = await api.post('/api/project-categories').send({ name: 'Default' }).expect(201);
  expect(reused.id).not.toBe(1);
});

test('rename requires auth, validates names and accepts exact, normalized and case-only self-renames', async () => {
  const { body: category } = await api.post('/api/project-categories').send({ name: 'Résumé' }).expect(201);
  await api.post('/api/project-categories').send({ name: 'Planning Café' }).expect(201);
  const url = `/api/project-categories/${category.id}`;
  await request(server).patch(url).send({ name: 'Unauthorized Rename' }).expect(401);
  for (const id of ['999', '1e0', '0', '1.2']) {
    await api.patch(`/api/project-categories/${id}`).send({ name: 'Missing category' }).expect(404);
  }
  for (const name of ['', '   ', 3, 'a\nb', 'x'.repeat(61)]) {
    await api.patch(url).send({ name }).expect(400);
  }
  for (const name of [' ALL ', ' PLANNING CAFE\u0301 ']) {
    await api.patch(url).send({ name }).expect(409, { error: 'That category name is already in use.' });
  }
  expect((await api.get('/api/project-categories').expect(200)).body).toContainEqual(category);
  await api.patch(url).send({ name: 'Résumé' }).expect(200, category);
  await api.patch(url).send({ name: '  RE\u0301SUME\u0301  ' }).expect(200, { id: category.id, name: 'RÉSUMÉ' });
  await api.post('/api/project-categories').send({ name: 'résumé' }).expect(409);
});
