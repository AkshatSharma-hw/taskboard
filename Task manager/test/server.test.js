// Taskboard API tests: run an isolated server (temp data dir, local mode) and exercise it over HTTP.
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 4400 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
let proc, dir;

async function api(method, p, body, headers = {}) {
  const r = await fetch(BASE + p, {
    method, headers: { 'Content-Type': 'application/json', 'X-User': 'Ultron', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json() };
}

describe('taskboard api', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskboard-test-'));
    proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', APPS_SCRIPT_URL: '', SHEET_TOKEN: '', TASKBOARD_DATA_DIR: dir },
      stdio: 'ignore',
    });
    // Never leave an orphaned server behind, even if the runner exits early.
    process.on('exit', () => proc.kill());
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(BASE + '/api/status')).ok) return; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('server did not start');
  });

  after(() => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

  test('local mode seeds a board with default lists', async () => {
    const { data } = await api('GET', '/api/state');
    assert.ok(data.ok && data.state.Boards.length >= 1);
    assert.ok(data.state.Lists.some((l) => l.name === 'Done'));
  });

  test('create a board, card, move it and record history under the actor', async () => {
    const b = (await api('POST', '/api/boards', { name: 'Ultron', key: 'ULT' })).data;
    assert.ok(b.ok, b.error);
    const lists = b.state.Lists.filter((l) => l.boardId === b.result.id);
    const todo = lists.find((l) => l.name === 'To Do');
    const done = lists.find((l) => l.name === 'Done');
    const c = (await api('POST', '/api/cards', { listId: todo.id, title: 'Research CRMs', labels: 'ultron' })).data;
    assert.strictEqual(c.result.key, 'ULT-1');
    assert.strictEqual(c.result.reporter, 'Ultron');
    const m = (await api('PATCH', `/api/cards/${c.result.id}`, { listId: done.id })).data;
    assert.ok(m.ok);
    assert.strictEqual(m.state.Cards.find((x) => x.id === c.result.id).listId, done.id);
    assert.ok(m.state.Activity.some((a) => a.cardId === c.result.id && a.actor === 'Ultron'));
  });

  test('validation rejects bad input', async () => {
    const { status, data } = await api('POST', '/api/boards', { name: '' });
    assert.strictEqual(status, 400);
    assert.ok(!data.ok);
  });

  test('cross-origin writes are refused (CSRF)', async () => {
    const { status } = await api('POST', '/api/boards', { name: 'Evil' }, { Origin: 'https://evil.example' });
    assert.strictEqual(status, 403);
    const site = await api('POST', '/api/boards', { name: 'Evil2' }, { 'Sec-Fetch-Site': 'cross-site' });
    assert.strictEqual(site.status, 403);
    const { data } = await api('GET', '/api/state');
    assert.ok(!data.state.Boards.some((b) => b.name.startsWith('Evil')));
  });

  test('same-origin browser writes still work', async () => {
    const { status } = await api('POST', '/api/boards', { name: 'Mine', key: 'MINE' }, { Origin: BASE, 'Sec-Fetch-Site': 'same-origin' });
    assert.strictEqual(status, 200);
  });
});
