// The Ultron lane (public/lane.js and GET /api/lane): Ultron's tickets on a board of their own, shown below your own
// lists; your boards, lists and cards are never moved or changed by it (D-444, D-442).
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lane = require('../public/lane');

function state() {
  return {
    Boards: [{ id: 'b1', key: 'PROJ', name: 'My Project', archived: false }, { id: 'b2', key: 'ULT', name: 'Ultron', archived: false }],
    Lists: [
      { id: 'l1', boardId: 'b1', name: 'To Do', position: 1024, archived: false },
      ...lane.STAGES.map((n, i) => ({ id: `u${i}`, boardId: 'b2', name: n, position: (i + 1) * 1024, archived: false })),
    ],
    Cards: [
      { id: 'c1', key: 'PROJ-1', boardId: 'b1', listId: 'l1', title: 'Book the dentist', labels: '', position: 1, archived: false },
      { id: 'c2', key: 'ULT-1', boardId: 'b2', listId: 'u2', title: 'Build the Work view', labels: 'ultron, agent:worker', position: 2, archived: false },
      { id: 'c3', key: 'ULT-2', boardId: 'b2', listId: 'u0', title: 'Apostille', labels: 'ultron', assignee: 'relocation', position: 1, archived: false },
      { id: 'c4', key: 'ULT-3', boardId: 'b2', listId: 'u5', title: 'Old job', labels: 'ultron', position: 1, archived: false },
      { id: 'c5', key: 'ULT-4', boardId: 'b2', listId: 'u0', title: 'Archived', labels: 'ultron', position: 3, archived: true },
    ],
  };
}

describe('ultron lane (pure)', () => {
  test('the lane is its own board in six stages with its open tickets and their agents', () => {
    const v = lane.laneView(state(), 'ULT');
    assert.strictEqual(v.board.key, 'ULT');
    assert.deepStrictEqual(v.stages.map((s) => s.name), lane.STAGES);
    assert.deepStrictEqual(v.stages[0].cards.map((c) => [c.key, c.agent]), [['ULT-2', 'relocation']]);
    assert.deepStrictEqual(v.stages[2].cards.map((c) => [c.key, c.agent]), [['ULT-1', 'worker']]);
    assert.strictEqual(v.open, 2);  // done and archived tickets are not open
    assert.ok(!JSON.stringify(v).includes('PROJ-1'));  // none of your cards
  });

  test('no lane board yet: an empty lane; your own boards are every board but the lane', () => {
    const s = state();
    s.Boards = s.Boards.filter((b) => b.key !== 'ULT');
    assert.deepStrictEqual(lane.laneView(s, 'ULT'), { board: null, stages: [], open: 0 });
    assert.deepStrictEqual(lane.ownBoards(state(), 'ULT').map((b) => b.key), ['PROJ']);
    assert.ok(lane.isLaneBoard({ key: 'ult' }, 'ULT') && !lane.isLaneBoard({ key: 'PROJ' }, 'ULT'));
  });

  test('the page loads the lane before the app, and the lane sits below the board', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(html.indexOf('/lane.js') > 0 && html.indexOf('/lane.js') < html.indexOf('/app.js'));
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.match(app, /<\/div><\/div>` \+ laneRow/);  // after your lists, never among them
    assert.ok(!/lane-card[^`]*draggable/.test(app));  // lane cards cannot be dragged into your lists
  });
});

const PORT = 4800 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
let proc, dir;
async function api(method, p, body) {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', 'X-User': 'Ultron' },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json() };
}

describe('ultron lane (api)', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskboard-lane-'));
    proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', APPS_SCRIPT_URL: '', SHEET_TOKEN: '', TASKBOARD_DATA_DIR: dir },
      stdio: 'ignore',
    });
    process.on('exit', () => proc.kill());
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(BASE + '/api/status')).ok) return; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('server did not start');
  });
  after(() => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

  test('the status names the lane key, and the lane is empty until Ultron opens its first ticket', async () => {
    const { data } = await api('GET', '/api/state');
    assert.strictEqual(data.status.laneKey, 'ULT');
    assert.deepStrictEqual((await api('GET', '/api/lane')).data.lane, { board: null, stages: [], open: 0 });
  });

  test('the lane fills from its own board; your lists and cards are untouched; no card crosses between them', async () => {
    const first = (await api('GET', '/api/state')).data.state;
    const mine = first.Boards[0];
    const myList = first.Lists.find((l) => l.boardId === mine.id && l.name === 'To Do');
    const myCard = (await api('POST', '/api/cards', { listId: myList.id, title: 'Book the dentist' })).data.result;
    const before = JSON.stringify((await api('GET', '/api/state')).data.state.Lists.filter((l) => l.boardId === mine.id));
    const ult = (await api('POST', '/api/boards', { name: 'Ultron', key: 'ULT', lists: lane.STAGES })).data;
    const stages = ult.state.Lists.filter((l) => l.boardId === ult.result.id);
    const t = (await api('POST', '/api/cards', { listId: stages[2].id, title: 'Build the Work view', labels: 'ultron, agent:worker', assignee: 'worker' })).data.result;
    const v = (await api('GET', '/api/lane')).data.lane;
    assert.deepStrictEqual(v.stages.map((s) => s.name), lane.STAGES);
    assert.deepStrictEqual(v.stages[2].cards.map((c) => [c.key, c.agent]), [['ULT-1', 'worker']]);
    assert.strictEqual(v.open, 1);
    const after = (await api('GET', '/api/state')).data.state;
    assert.strictEqual(JSON.stringify(after.Lists.filter((l) => l.boardId === mine.id)), before);
    assert.strictEqual(after.Cards.find((c) => c.id === myCard.id).listId, myList.id);
    // a lane ticket can't be moved into your lists, nor your card into the lane
    assert.strictEqual((await api('PATCH', `/api/cards/${t.id}`, { listId: myList.id })).status, 400);
    assert.strictEqual((await api('PATCH', `/api/cards/${myCard.id}`, { listId: stages[0].id })).status, 400);
  });

  test('the page serves the lane script', async () => {
    const r = await fetch(BASE + '/lane.js');
    assert.strictEqual(r.status, 200);
    assert.match(await r.text(), /laneView/);
  });
});
