'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
loadEnv(path.join(ROOT, '.env'));

const { Store, readJSON } = require('./lib/store');
const { SheetBackend, LocalBackend } = require('./lib/backends');
const lane = require('./public/lane');

const PORT = Number(process.env.PORT) || 4000;
const HOST = process.env.HOST || '127.0.0.1';
const SHEET_URL = (process.env.APPS_SCRIPT_URL || '').trim();
const SHEET_TOKEN = (process.env.SHEET_TOKEN || '').trim();
const SYNC_SECONDS = Number(process.env.SYNC_INTERVAL_SECONDS) || 30;
// Ultron's lane: a board of its own, shown below your own lists (D-444); your lists and cards are never moved.
const LANE_KEY = (process.env.ULTRON_LANE_KEY || 'ULT').trim().toUpperCase();
const DATA_DIR = process.env.TASKBOARD_DATA_DIR ? path.resolve(process.env.TASKBOARD_DATA_DIR) : path.join(ROOT, 'data');
const PUBLIC_DIR = path.join(ROOT, 'public');
const LOCAL_DB = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DEFAULT_LISTS = ['Backlog', 'To Do', 'In Progress', 'Review', 'Done'];
const TYPES = ['Task', 'Bug', 'Story', 'Epic', 'Subtask'];
const PRIORITIES = ['Highest', 'High', 'Medium', 'Low', 'Lowest'];
const COLORS = ['#0c66e4', '#1f845a', '#e2b203', '#c9372c', '#6e5dc6', '#227d9b', '#ae4787', '#a54800', '#5b7f24'];

const backend = SHEET_URL ? new SheetBackend(SHEET_URL, SHEET_TOKEN) : new LocalBackend(LOCAL_DB);
const store = new Store(backend, { dataDir: DATA_DIR, syncIntervalMs: SYNC_SECONDS * 1000 });

// ---------- helpers ----------
const S = () => store.state;
const now = () => new Date().toISOString();
const uid = () => crypto.randomBytes(6).toString('hex');
const up = (table, row) => ({ type: 'upsert', table, row });
const del = (table, id) => ({ type: 'delete', table, id });

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);

function find(table, id) {
  const row = S()[table].find((r) => r.id === id);
  if (!row) throw new HttpError(404, `${table.replace(/s$/, '')} not found`);
  return row;
}

function text(v, label, { required = false, max = 50000 } = {}) {
  const s = v == null ? '' : String(v).trim();
  if (required && !s) throw bad(`${label} is required`);
  if (s.length > max) throw bad(`${label} is too long (max ${max} characters)`);
  return s;
}

function activity(boardId, cardId, actor, action, field = '', from = '', to = '') {
  const clip = (v) => String(v ?? '').slice(0, 300);
  return up('Activity', { id: uid(), boardId, cardId, actor, action, field, from: clip(from), to: clip(to), at: now() });
}

function nextPosition(rows) {
  return rows.reduce((m, r) => Math.max(m, r.position), 0) + 1024;
}

function deriveKey(name) {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]/g, '').split(/\s+/).filter(Boolean);
  let key = words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] || 'BRD').slice(0, 4);
  if (!/^[A-Z]/.test(key)) key = 'B' + key;
  key = key.slice(0, 6).padEnd(2, 'X');
  let k = key, n = 2;
  while (S().Boards.some((b) => b.key === k)) k = key + n++;
  return k;
}

// ---------- domain operations ----------
function createBoard(body, actor) {
  const name = text(body.name, 'Board name', { required: true, max: 120 });
  let key = text(body.key, 'Key', { max: 10 }).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!key) key = deriveKey(name);
  if (!/^[A-Z][A-Z0-9]{1,9}$/.test(key)) throw bad('Key must be 2–10 letters/digits and start with a letter');
  if (S().Boards.some((b) => b.key === key)) throw bad(`Key ${key} is already used by another board`);
  const listNames = Array.isArray(body.lists) && body.lists.length
    ? body.lists.map((l) => text(l, 'List name', { max: 120 })).filter(Boolean)
    : DEFAULT_LISTS;
  const board = {
    id: uid(), key, name, description: text(body.description, 'Description'),
    seq: 0, createdAt: now(), updatedAt: now(), archived: false,
  };
  store.commit([
    up('Boards', board),
    ...listNames.map((n, i) =>
      up('Lists', { id: uid(), boardId: board.id, name: n, position: (i + 1) * 1024, wipLimit: '', createdAt: now(), archived: false })
    ),
    activity(board.id, '', actor, 'created board', '', '', name),
  ]);
  return board;
}

function updateBoard(id, body, actor) {
  const b = find('Boards', id);
  const patch = { id };
  const ops = [];
  if ('name' in body) patch.name = text(body.name, 'Board name', { required: true, max: 120 });
  if ('description' in body) patch.description = text(body.description, 'Description');
  if ('archived' in body) patch.archived = !!body.archived;
  for (const k of ['name', 'description', 'archived']) {
    if (k in patch && String(patch[k]) !== String(b[k])) {
      ops.push(activity(id, '', actor, 'updated board', k, k === 'description' ? '' : b[k], k === 'description' ? '' : patch[k]));
    }
  }
  if (!ops.length) return b;
  patch.updatedAt = now();
  store.commit([up('Boards', patch), ...ops]);
  return b;
}

function deleteBoard(id) {
  find('Boards', id);
  const s = S();
  const cardIds = new Set(s.Cards.filter((c) => c.boardId === id).map((c) => c.id));
  store.commit([
    ...s.Comments.filter((r) => cardIds.has(r.cardId)).map((r) => del('Comments', r.id)),
    ...s.Checklist.filter((r) => cardIds.has(r.cardId)).map((r) => del('Checklist', r.id)),
    ...s.Activity.filter((r) => r.boardId === id).map((r) => del('Activity', r.id)),
    ...[...cardIds].map((cid) => del('Cards', cid)),
    ...s.Lists.filter((l) => l.boardId === id).map((l) => del('Lists', l.id)),
    del('Boards', id),
  ]);
}

function createList(body, actor) {
  const board = find('Boards', body.boardId);
  const name = text(body.name, 'List name', { required: true, max: 120 });
  const list = {
    id: uid(), boardId: board.id, name,
    position: nextPosition(S().Lists.filter((l) => l.boardId === board.id)),
    wipLimit: '', createdAt: now(), archived: false,
  };
  store.commit([up('Lists', list), activity(board.id, '', actor, 'added list', '', '', name)]);
  return list;
}

function updateList(id, body, actor) {
  const l = find('Lists', id);
  const patch = { id };
  if ('name' in body) patch.name = text(body.name, 'List name', { required: true, max: 120 });
  if ('position' in body) patch.position = Number(body.position);
  if ('wipLimit' in body) {
    const w = body.wipLimit === '' || body.wipLimit == null ? '' : Number(body.wipLimit);
    if (w !== '' && (!Number.isInteger(w) || w < 1)) throw bad('WIP limit must be a positive whole number');
    patch.wipLimit = w;
  }
  if ('archived' in body) patch.archived = !!body.archived;
  const ops = [up('Lists', patch)];
  if (patch.name && patch.name !== l.name) ops.push(activity(l.boardId, '', actor, 'renamed list', 'name', l.name, patch.name));
  store.commit(ops);
  return l;
}

function deleteList(id, actor) {
  const l = find('Lists', id);
  const s = S();
  const cardIds = new Set(s.Cards.filter((c) => c.listId === id).map((c) => c.id));
  store.commit([
    ...s.Comments.filter((r) => cardIds.has(r.cardId)).map((r) => del('Comments', r.id)),
    ...s.Checklist.filter((r) => cardIds.has(r.cardId)).map((r) => del('Checklist', r.id)),
    ...[...cardIds].map((cid) => del('Cards', cid)),
    del('Lists', id),
    activity(l.boardId, '', actor, 'deleted list', '', l.name, cardIds.size ? `${cardIds.size} cards removed` : ''),
  ]);
}

function cleanCardField(k, v, card) {
  switch (k) {
    case 'title': return text(v, 'Title', { required: true, max: 500 });
    case 'description': return text(v, 'Description');
    case 'type':
      if (!TYPES.includes(v)) throw bad(`Type must be one of ${TYPES.join(', ')}`);
      return v;
    case 'priority':
      if (!PRIORITIES.includes(v)) throw bad(`Priority must be one of ${PRIORITIES.join(', ')}`);
      return v;
    case 'assignee': case 'reporter': return text(v, k, { max: 120 });
    case 'labels':
      return [...new Set(String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean))].join(', ');
    case 'dueDate': {
      const d = text(v, 'Due date', { max: 10 });
      if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw bad('Due date must be YYYY-MM-DD');
      return d;
    }
    case 'storyPoints': {
      if (v === '' || v == null) return '';
      const n = Number(v);
      if (!isFinite(n) || n < 0) throw bad('Story points must be a non-negative number');
      return n;
    }
    case 'parentKey': return text(v, 'Parent', { max: 20 });
    case 'listId': {
      const l = find('Lists', v);
      if (l.boardId !== card.boardId) throw bad('List belongs to another board');
      return v;
    }
    case 'position': {
      const n = Number(v);
      if (!isFinite(n)) throw bad('Invalid position');
      return n;
    }
    case 'archived': return !!v;
  }
}

const CARD_FIELDS = ['title', 'description', 'type', 'priority', 'assignee', 'reporter', 'labels', 'dueDate',
  'storyPoints', 'parentKey', 'listId', 'position', 'archived'];

function createCard(body, actor) {
  const list = find('Lists', body.listId);
  const board = find('Boards', list.boardId);
  const seq = board.seq + 1;
  const card = {
    id: uid(), key: `${board.key}-${seq}`, boardId: board.id, listId: list.id,
    title: '', description: '', type: 'Task', priority: 'Medium', assignee: '', reporter: actor,
    labels: '', dueDate: '', storyPoints: '', parentKey: '',
    position: nextPosition(S().Cards.filter((c) => c.listId === list.id)),
    createdAt: now(), updatedAt: now(), archived: false,
  };
  for (const k of CARD_FIELDS) {
    if (k in body && k !== 'listId' && body[k] !== undefined) card[k] = cleanCardField(k, body[k], card);
  }
  if (!card.title) throw bad('Title is required');
  store.commit([
    up('Boards', { id: board.id, seq, updatedAt: now() }),
    up('Cards', card),
    activity(board.id, card.id, actor, 'created', '', '', `${card.key} in ${list.name}`),
  ]);
  return card;
}

function updateCard(id, body, actor) {
  const c = find('Cards', id);
  const patch = {};
  for (const k of CARD_FIELDS) {
    if (!(k in body)) continue;
    const v = cleanCardField(k, body[k], c);
    if (String(v) !== String(c[k])) patch[k] = v;
  }
  if (!Object.keys(patch).length) return c;
  const ops = [];
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'position') continue;
    if (k === 'listId') {
      ops.push(activity(c.boardId, id, actor, 'moved', 'status', find('Lists', c.listId).name, find('Lists', v).name));
    } else if (k === 'description') {
      ops.push(activity(c.boardId, id, actor, 'updated', 'description'));
    } else if (k === 'archived') {
      ops.push(activity(c.boardId, id, actor, v ? 'archived' : 'restored'));
    } else {
      ops.push(activity(c.boardId, id, actor, 'updated', k, c[k], v));
    }
  }
  store.commit([up('Cards', { id, ...patch, updatedAt: now() }), ...ops]);
  return c;
}

function deleteCard(id, actor) {
  const c = find('Cards', id);
  const s = S();
  store.commit([
    ...s.Comments.filter((r) => r.cardId === id).map((r) => del('Comments', r.id)),
    ...s.Checklist.filter((r) => r.cardId === id).map((r) => del('Checklist', r.id)),
    del('Cards', id),
    activity(c.boardId, '', actor, 'deleted card', '', `${c.key} ${c.title}`),
  ]);
}

function touch(card) {
  return up('Cards', { id: card.id, updatedAt: now() });
}

function addComment(cardId, body, actor) {
  const c = find('Cards', cardId);
  const comment = { id: uid(), cardId, author: actor, body: text(body.body, 'Comment', { required: true }), createdAt: now(), updatedAt: '' };
  store.commit([up('Comments', comment), touch(c), activity(c.boardId, cardId, actor, 'commented', '', '', comment.body)]);
  return comment;
}

function updateComment(id, body) {
  find('Comments', id);
  store.commit([up('Comments', { id, body: text(body.body, 'Comment', { required: true }), updatedAt: now() })]);
}

function deleteComment(id, actor) {
  const cm = find('Comments', id);
  const c = S().Cards.find((x) => x.id === cm.cardId);
  store.commit([del('Comments', id), ...(c ? [activity(c.boardId, c.id, actor, 'deleted comment')] : [])]);
}

function addChecklistItem(cardId, body, actor) {
  const c = find('Cards', cardId);
  const item = {
    id: uid(), cardId, text: text(body.text, 'Item', { required: true, max: 500 }), done: false,
    position: nextPosition(S().Checklist.filter((i) => i.cardId === cardId)),
  };
  store.commit([up('Checklist', item), touch(c), activity(c.boardId, cardId, actor, 'added checklist item', '', '', item.text)]);
  return item;
}

function updateChecklistItem(id, body, actor) {
  const item = find('Checklist', id);
  const c = find('Cards', item.cardId);
  const patch = { id };
  const ops = [];
  if ('text' in body) patch.text = text(body.text, 'Item', { required: true, max: 500 });
  if ('done' in body) {
    patch.done = !!body.done;
    if (patch.done !== item.done) {
      ops.push(activity(c.boardId, c.id, actor, patch.done ? 'completed checklist item' : 'reopened checklist item', '', '', item.text));
    }
  }
  store.commit([up('Checklist', patch), touch(c), ...ops]);
}

function deleteChecklistItem(id) {
  find('Checklist', id);
  store.commit([del('Checklist', id)]);
}

function addMember(body) {
  const name = text(body.name, 'Name', { required: true, max: 120 });
  if (S().Members.some((m) => m.name.toLowerCase() === name.toLowerCase())) throw bad(`${name} is already a member`);
  const member = {
    id: uid(), name, email: text(body.email, 'Email', { max: 200 }),
    color: COLORS[S().Members.length % COLORS.length], createdAt: now(),
  };
  store.commit([up('Members', member)]);
  return member;
}

function updateMember(id, body) {
  find('Members', id);
  const patch = { id };
  if ('email' in body) patch.email = text(body.email, 'Email', { max: 200 });
  if ('color' in body) patch.color = text(body.color, 'Color', { max: 20 });
  store.commit([up('Members', patch)]);
}

function deleteMember(id) {
  find('Members', id);
  store.commit([del('Members', id)]);
}

/** Moves data from local mode into an empty sheet the first time it's connected. */
function migrateLocalData() {
  if (backend.mode !== 'sheet' || store.loadFailed || S().Boards.length) return false;
  const local = readJSON(LOCAL_DB, null);
  if (!local || !(local.Boards || []).length) return false;
  const ops = [];
  for (const [table, rows] of Object.entries(local)) for (const row of rows) ops.push(up(table, row));
  store.commit(ops);
  console.log(`  Copied ${ops.length} rows from local mode (data/db.json) into the Google Sheet.`);
  return true;
}

function seed() {
  if (store.loadFailed || S().Boards.length) return;
  createBoard({ name: 'My Project', key: 'PROJ', description: 'Your first board. Rename or delete it any time.' }, 'system');
}

// ---------- HTTP ----------
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, re, keys, handler });
};

const statusOut = () => ({ ...store.getStatus(), laneKey: LANE_KEY });
const snapshot = () => ({ state: S(), version: store.version, status: statusOut() });

route('GET', '/api/state', (req, url) => {
  if (url.searchParams.get('v') === String(store.version)) return { unchanged: true, status: statusOut() };
  return snapshot();
});
route('GET', '/api/status', () => ({ status: statusOut() }));
route('GET', '/api/lane', () => ({ lane: lane.laneView(S(), LANE_KEY) }));
route('POST', '/api/sync', async () => {
  try {
    await store.refresh();
  } catch (e) {
    store.status.lastError = e.message;
  }
  store.flush();
  return snapshot();
});

route('POST', '/api/boards', (r, u, p, body, actor) => ({ result: createBoard(body, actor) }));
route('PATCH', '/api/boards/:id', (r, u, p, body, actor) => ({ result: updateBoard(p.id, body, actor) }));
route('DELETE', '/api/boards/:id', (r, u, p) => (deleteBoard(p.id), {}));
route('POST', '/api/lists', (r, u, p, body, actor) => ({ result: createList(body, actor) }));
route('PATCH', '/api/lists/:id', (r, u, p, body, actor) => ({ result: updateList(p.id, body, actor) }));
route('DELETE', '/api/lists/:id', (r, u, p, body, actor) => (deleteList(p.id, actor), {}));
route('POST', '/api/cards', (r, u, p, body, actor) => ({ result: createCard(body, actor) }));
route('PATCH', '/api/cards/:id', (r, u, p, body, actor) => ({ result: updateCard(p.id, body, actor) }));
route('DELETE', '/api/cards/:id', (r, u, p, body, actor) => (deleteCard(p.id, actor), {}));
route('POST', '/api/cards/:id/comments', (r, u, p, body, actor) => ({ result: addComment(p.id, body, actor) }));
route('PATCH', '/api/comments/:id', (r, u, p, body) => (updateComment(p.id, body), {}));
route('DELETE', '/api/comments/:id', (r, u, p, body, actor) => (deleteComment(p.id, actor), {}));
route('POST', '/api/cards/:id/checklist', (r, u, p, body, actor) => ({ result: addChecklistItem(p.id, body, actor) }));
route('PATCH', '/api/checklist/:id', (r, u, p, body, actor) => (updateChecklistItem(p.id, body, actor), {}));
route('DELETE', '/api/checklist/:id', (r, u, p) => (deleteChecklistItem(p.id), {}));
route('POST', '/api/members', (r, u, p, body) => ({ result: addMember(body) }));
route('PATCH', '/api/members/:id', (r, u, p, body) => (updateMember(p.id, body), {}));
route('DELETE', '/api/members/:id', (r, u, p) => (deleteMember(p.id), {}));

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2e6) {
        reject(new HttpError(413, 'Request too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(bad('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { ok: false, error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

// Writes must come from this app's own pages or from non-browser clients (Ultron, curl).
// Without this, any website open in the browser could change cards through localhost (CSRF).
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (origin) {
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }
  const site = req.headers['sec-fetch-site'];
  return !site || site === 'same-origin' || site === 'none';
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (!url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { ok: false, error: 'Method not allowed' });
    return serveStatic(req, res, url.pathname);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) {
    return send(res, 403, { ok: false, error: 'Cross-origin request refused' });
  }
  try {
    const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
    if (!r) throw new HttpError(404, 'Not found');
    const m = url.pathname.match(r.re);
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    const body = req.method === 'GET' ? {} : await readBody(req);
    let actor = 'Anonymous';
    try {
      actor = decodeURIComponent(req.headers['x-user'] || '').trim().slice(0, 120) || 'Anonymous';
    } catch {}
    const out = await r.handler(req, url, params, body, actor);
    const payload = { ok: true, ...out };
    if (req.method !== 'GET' && !payload.state) Object.assign(payload, snapshot());
    send(res, 200, payload);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    send(res, e.status || 500, { ok: false, error: e.message || 'Server error' });
  }
});

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}

(async () => {
  if (SHEET_URL && !SHEET_TOKEN) {
    console.error('APPS_SCRIPT_URL is set but SHEET_TOKEN is empty. Set both in .env.');
    process.exit(1);
  }
  console.log(SHEET_URL ? 'Connecting to Google Sheet…' : 'No APPS_SCRIPT_URL set — running in local mode (data/db.json).');
  await store.init();
  migrateLocalData() || seed();
  server.listen(PORT, HOST, () => {
    const st = store.getStatus();
    console.log(`\nTaskboard running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    console.log(`Storage: ${st.mode === 'sheet' ? 'Google Sheet' : 'local file'}${st.lastError ? `  (⚠ ${st.lastError})` : ''}\n`);
  });
})();
