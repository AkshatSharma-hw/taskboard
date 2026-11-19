'use strict';

// ---------- constants ----------
const TYPES = {
  Task: { color: '#4bade8', glyph: '✓' },
  Bug: { color: '#e5493a', glyph: '●' },
  Story: { color: '#63ba3c', glyph: '❙' },
  Epic: { color: '#904ee2', glyph: 'ϟ' },
  Subtask: { color: '#4bade8', glyph: '↳' },
};
const PRIORITIES = {
  Highest: { glyph: '⇈', color: '#c9372c' },
  High: { glyph: '↑', color: '#e2483d' },
  Medium: { glyph: '=', color: '#d97008' },
  Low: { glyph: '↓', color: '#2684ff' },
  Lowest: { glyph: '⇊', color: '#0065ff' },
};
const PRIORITY_ORDER = Object.keys(PRIORITIES);
const PALETTE = ['#1f845a', '#946f00', '#c25100', '#c9372c', '#6e5dc6', '#0c66e4', '#227d9b', '#ae4787', '#5b7f24', '#626f86'];
const FIELD_LABEL = {
  title: 'title', description: 'description', type: 'type', priority: 'priority', assignee: 'assignee',
  reporter: 'reporter', labels: 'labels', dueDate: 'due date', storyPoints: 'story points', parentKey: 'epic',
  status: 'status', name: 'name', archived: 'archived',
};
const DONE_RE = /\b(done|closed|complete[d]?|resolved|shipped)\b/i;

// ---------- helpers ----------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const byPos = (a, b) => a.position - b.position;
const store = (k, v) => {
  try {
    if (v === undefined) return localStorage.getItem(k);
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch { return null; }
};
const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
const hashColor = (s) => PALETTE[hash(s) % PALETTE.length];
const splitLabels = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
const todayStr = () => new Date().toLocaleDateString('en-CA');

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
function fmtDay(ymd) {
  const d = new Date(ymd + 'T00:00:00');
  return isNaN(d) ? ymd : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}
function relTime(iso) {
  const s = (Date.now() - new Date(iso)) / 1000;
  if (isNaN(s)) return '';
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}
function between(a, b) {
  if (a == null && b == null) return 1024;
  if (a == null) return b - 1024;
  if (b == null) return a + 1024;
  return (a + b) / 2;
}

// ---------- state ----------
let D = null; // data from server: { Boards, Lists, Cards, Comments, Checklist, Activity, Members }
let V = 0; // server version
let status = {};
let me = store('tb.me') || '';
const ui = {
  boardId: store('tb.board'),
  view: store('tb.view') || 'board',
  q: '',
  f: { assignee: '', type: '', priority: '', label: '' },
  showArchived: false,
  cardId: null,
  tab: 'comments',
  sort: { key: 'key', dir: 1 },
  addingIn: null,
  addDraft: '',
  addingList: false,
  dragging: false,
  saving: 0,
  dialog: null,
};
const dialogRoot = document.createElement('div');
document.body.appendChild(dialogRoot);

// ---------- server ----------
async function api(method, url, body) {
  ui.saving++;
  renderSync();
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-User': encodeURIComponent(me || 'Anonymous') },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await res.json().catch(() => ({ ok: false, error: `Server error (HTTP ${res.status})` }));
    if (!j.ok) throw new Error(j.error || 'Request failed');
    applyResponse(j);
    return j.result ?? true;
  } catch (e) {
    toast(e.message, true);
    load(true).catch(() => {}); // undo optimistic changes
    return null;
  } finally {
    ui.saving--;
    renderSync();
  }
}

function applyResponse(j) {
  if (j.status) status = j.status;
  if (j.state) {
    D = j.state;
    V = j.version;
    render();
  } else {
    renderSync();
  }
}

async function load(force) {
  const res = await fetch('/api/state' + (D && !force ? `?v=${V}` : ''));
  applyResponse(await res.json());
}

let pollTimer;
function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (!document.hidden && !ui.dragging) {
      try { await load(); } catch { status = { ...status, lastError: 'Cannot reach the local server' }; renderSync(); }
    }
    schedulePoll();
  }, status.pending ? 2000 : 10000);
}

// ---------- selectors ----------
const currentBoard = () => D.Boards.find((b) => b.id === ui.boardId);
const boardLists = (boardId) => D.Lists.filter((l) => l.boardId === boardId).sort(byPos);
const cardById = (id) => D.Cards.find((c) => c.id === id);
const listById = (id) => D.Lists.find((l) => l.id === id);
const memberByName = (n) => D.Members.find((m) => m.name === n);

function matches(c) {
  if (!ui.showArchived && c.archived) return false;
  const f = ui.f;
  if (f.assignee === '__me' && c.assignee !== me) return false;
  if (f.assignee === '__none' && c.assignee) return false;
  if (f.assignee && !f.assignee.startsWith('__') && c.assignee !== f.assignee) return false;
  if (f.type && c.type !== f.type) return false;
  if (f.priority && c.priority !== f.priority) return false;
  if (f.label && !splitLabels(c.labels).includes(f.label)) return false;
  if (ui.q) {
    const q = ui.q.toLowerCase();
    const hay = `${c.key} ${c.title} ${c.description} ${c.labels} ${c.assignee}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

// ---------- small renderers ----------
function avatar(name, sm) {
  if (!name) return `<span class="avatar empty ${sm ? 'sm' : ''}" title="Unassigned">?</span>`;
  const m = memberByName(name);
  const initials = name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('');
  return `<span class="avatar ${sm ? 'sm' : ''}" style="background:${esc(m?.color || hashColor(name))}" title="${esc(name)}">${esc(initials)}</span>`;
}
const typeIcon = (t) => {
  const x = TYPES[t] || TYPES.Task;
  return `<span class="type-icon" style="background:${x.color}" title="${esc(t)}">${x.glyph}</span>`;
};
const prioIcon = (p) => {
  const x = PRIORITIES[p] || PRIORITIES.Medium;
  return `<span class="prio" style="color:${x.color}" title="${esc(p)} priority">${x.glyph}</span>`;
};
const labelChip = (l) => `<span class="label" style="background:${hashColor(l)}">${esc(l)}</span>`;

function dueBadge(c) {
  if (!c.dueDate) return '';
  const list = listById(c.listId);
  const done = list && DONE_RE.test(list.name);
  const days = (new Date(c.dueDate + 'T00:00:00') - new Date(todayStr() + 'T00:00:00')) / 86400000;
  const cls = done ? 'done' : days < 0 ? 'overdue' : days <= 2 ? 'soon' : '';
  const tip = done ? 'Done' : days < 0 ? 'Overdue' : days === 0 ? 'Due today' : `Due in ${days} day${days === 1 ? '' : 's'}`;
  return `<span class="badge ${cls}" title="${tip}">◷ ${esc(fmtDay(c.dueDate))}</span>`;
}

function activityHTML(a, withKey) {
  const card = a.cardId ? cardById(a.cardId) : null;
  const key = withKey && card ? `<span class="link" data-open="${card.id}">${esc(card.key)}</span>` : '';
  const val = (v) => `<span class="val">${esc(v)}</span>`;
  const field = FIELD_LABEL[a.field] || a.field;
  let text;
  switch (a.action) {
    case 'created': text = `created ${key || 'this issue'}`; break;
    case 'moved': text = `moved ${key} from ${val(a.from)} to ${val(a.to)}`; break;
    case 'updated':
      if (a.field === 'description') text = `updated the description${key ? ' of ' + key : ''}`;
      else if (!a.from) text = `set ${field}${key ? ' of ' + key : ''} to ${val(a.to)}`;
      else if (!a.to) text = `cleared ${field}${key ? ' of ' + key : ''} (was ${val(a.from)})`;
      else text = `changed ${field}${key ? ' of ' + key : ''} from ${val(a.from)} to ${val(a.to)}`;
      break;
    case 'commented': text = `commented${key ? ' on ' + key : ''}: “${esc(a.to.length > 140 ? a.to.slice(0, 140) + '…' : a.to)}”`; break;
    case 'updated board': text = a.field === 'description' ? 'updated the board description' : `changed board ${field} from ${val(a.from)} to ${val(a.to)}`; break;
    case 'deleted card': text = `deleted ${val(a.from)}`; break;
    case 'renamed list': text = `renamed list ${val(a.from)} to ${val(a.to)}`; break;
    case 'deleted list': text = `deleted list ${val(a.from)}${a.to ? ' (' + esc(a.to) + ')' : ''}`; break;
    default: text = `${esc(a.action)} ${key}${a.to ? ' ' + val(a.to) : ''}`;
  }
  return `<li>${avatar(a.actor, true)}<div><b>${esc(a.actor)}</b> ${text}<div class="when" title="${esc(fmtDate(a.at))}">${relTime(a.at)}</div></div></li>`;
}

// ---------- render ----------
function render() {
  if (!D) return;
  if (!D.Boards.some((b) => b.id === ui.boardId)) ui.boardId = D.Boards[0]?.id || null;
  store('tb.board', ui.boardId);
  renderTop();
  renderBoardbar();
  if (!ui.dragging) renderMain();
  renderCardModal();
}

function renderTop() {
  $('#boardSelect').innerHTML = D.Boards.length
    ? D.Boards.map((b) => `<option value="${b.id}" ${b.id === ui.boardId ? 'selected' : ''}>${esc(b.name)} (${esc(b.key)})</option>`).join('')
    : '<option>No boards</option>';
  $('#meBtn').innerHTML = avatar(me || 'Anonymous');
  $('#meBtn').title = `You are ${me || 'Anonymous'} — click to change`;
  renderSync();
}

function renderSync() {
  const el = $('#syncBadge');
  let cls = '', txt = 'Synced';
  if (ui.saving || status.pending) {
    cls = 'saving';
    txt = status.pending ? `Saving ${status.pending}…` : 'Saving…';
  } else if (status.lastError) {
    cls = 'error';
    txt = 'Sync error';
  } else if (status.mode === 'local') {
    cls = 'local';
    txt = 'Local file';
  }
  el.className = 'sync ' + cls;
  el.innerHTML = `<span class="dot"></span>${txt}`;
  el.title = status.lastError
    ? `${status.lastError}\n\nChanges are kept and retried automatically. Click to retry now.`
    : status.mode === 'sheet'
      ? `Saved to Google Sheet${status.lastSyncAt ? ' · last sync ' + fmtDate(status.lastSyncAt) : ''}. Click to pull changes from the sheet.`
      : 'Stored in data/db.json. Set APPS_SCRIPT_URL in .env to use the Google Sheet.';
}

function renderBoardbar() {
  const bar = $('#boardbar');
  const b = currentBoard();
  if (!b) {
    bar.innerHTML = `<h1>No boards yet</h1><button class="btn" data-act="new-board">Create a board</button>`;
    return;
  }
  const cards = D.Cards.filter((c) => c.boardId === b.id);
  const visible = cards.filter(matches);
  const points = visible.reduce((s, c) => s + (Number(c.storyPoints) || 0), 0);
  const labels = [...new Set(cards.flatMap((c) => splitLabels(c.labels)))].sort();
  const opt = (v, label, cur) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(label)}</option>`;
  bar.innerHTML = `
    <h1>${esc(b.name)}</h1><span class="key">${esc(b.key)}</span>
    <div class="seg">
      ${['board', 'table', 'activity'].map((v) => `<button data-view="${v}" class="${ui.view === v ? 'on' : ''}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}
    </div>
    <select data-filter="assignee" aria-label="Assignee filter">
      ${opt('', 'All assignees', ui.f.assignee)}${opt('__me', 'Assigned to me', ui.f.assignee)}${opt('__none', 'Unassigned', ui.f.assignee)}
      ${D.Members.map((m) => opt(m.name, m.name, ui.f.assignee)).join('')}
    </select>
    <select data-filter="type" aria-label="Type filter">${opt('', 'All types', ui.f.type)}${Object.keys(TYPES).map((t) => opt(t, t, ui.f.type)).join('')}</select>
    <select data-filter="priority" aria-label="Priority filter">${opt('', 'All priorities', ui.f.priority)}${PRIORITY_ORDER.map((p) => opt(p, p, ui.f.priority)).join('')}</select>
    ${labels.length ? `<select data-filter="label" aria-label="Label filter">${opt('', 'All labels', ui.f.label)}${labels.map((l) => opt(l, l, ui.f.label)).join('')}</select>` : ''}
    <label><input type="checkbox" data-act="toggle-archived" ${ui.showArchived ? 'checked' : ''}> Archived</label>
    ${Object.values(ui.f).some(Boolean) || ui.q ? '<button class="btn" data-act="clear-filters">Clear filters</button>' : ''}
    <span class="spacer"></span>
    <span class="stats">${visible.length} issue${visible.length === 1 ? '' : 's'}${points ? ` · ${points} pts` : ''}</span>
    <button class="btn" data-act="board-settings">Board settings</button>`;
}

function renderMain() {
  const main = $('#main');
  const b = currentBoard();
  const scroll = { left: main.scrollLeft, top: main.scrollTop, lists: {} };
  $$('.cards', main).forEach((el) => (scroll.lists[el.dataset.drop] = el.scrollTop));

  if (!b) {
    main.innerHTML = `<div class="panel"><div class="empty">Create your first board to get started.<br><br><button class="btn btn-primary" data-act="new-board">+ New board</button></div></div>`;
    return;
  }
  if (ui.view === 'table') main.innerHTML = tableHTML(b);
  else if (ui.view === 'activity') main.innerHTML = activityViewHTML(b);
  else main.innerHTML = boardHTML(b);

  main.scrollLeft = scroll.left;
  main.scrollTop = scroll.top;
  $$('.cards', main).forEach((el) => (el.scrollTop = scroll.lists[el.dataset.drop] || 0));
  const add = $('#addCardInput') || $('#addListInput');
  if (add) {
    add.focus();
    add.setSelectionRange(add.value.length, add.value.length);
  }
}

function boardHTML(b) {
  const counts = { checklist: {}, done: {}, comments: {} };
  for (const i of D.Checklist) {
    counts.checklist[i.cardId] = (counts.checklist[i.cardId] || 0) + 1;
    if (i.done) counts.done[i.cardId] = (counts.done[i.cardId] || 0) + 1;
  }
  for (const c of D.Comments) counts.comments[c.cardId] = (counts.comments[c.cardId] || 0) + 1;

  const lists = boardLists(b.id).map((l) => {
    const active = D.Cards.filter((c) => c.listId === l.id && !c.archived).length;
    const cards = D.Cards.filter((c) => c.listId === l.id && matches(c)).sort(byPos);
    const over = l.wipLimit && active > l.wipLimit;
    return `
      <div class="list ${over ? 'over-wip' : ''}" data-list="${l.id}">
        <div class="list-head" draggable="true" data-list-drag="${l.id}">
          <span class="list-name">${esc(l.name)}</span>
          <span class="list-count ${over ? 'over' : ''}" title="${l.wipLimit ? `WIP limit ${l.wipLimit}` : 'Cards in list'}">${active}${l.wipLimit ? '/' + l.wipLimit : ''}</span>
          <button class="icon-btn" data-act="list-menu" data-id="${l.id}" title="List settings">⋯</button>
        </div>
        <div class="cards" data-drop="${l.id}">${cards.map((c) => cardHTML(c, counts)).join('')}</div>
        <div class="add-card">
          ${ui.addingIn === l.id
            ? `<textarea id="addCardInput" rows="3" placeholder="What needs to be done? (Enter to add)">${esc(ui.addDraft)}</textarea>
               <div class="row"><button class="btn btn-primary btn-sm" data-act="add-card-save" data-id="${l.id}">Add card</button>
               <button class="icon-btn" data-act="add-card-cancel" title="Cancel">✕</button></div>`
            : `<button class="btn" data-act="add-card" data-id="${l.id}">+ Add a card</button>`}
        </div>
      </div>`;
  });
  const addList = ui.addingList
    ? `<form data-form="add-list"><input id="addListInput" name="name" placeholder="List name" autocomplete="off">
        <div class="row"><button class="btn btn-primary btn-sm">Add list</button><button type="button" class="icon-btn" data-act="add-list-cancel" style="color:#fff">✕</button></div></form>`
    : `<button class="btn" data-act="add-list">+ Add another list</button>`;
  const laneRow = laneHTML(b);
  return `<div class="board${laneRow ? ' with-lane' : ''}" id="board">${lists.join('')}<div class="list add-list">${addList}</div></div>` + laneRow;
}

// Ultron's lane, below your own lists (D-444): its tickets in their stages, read here and opened by a click. Its cards
// are not draggable, so nothing dragged here can land among your lists, and your own cards never move into it.
function laneHTML(b) {
  const L = window.TaskboardLane;
  if (!L || L.isLaneBoard(b, status.laneKey)) return '';
  const v = L.laneView(D, status.laneKey);
  if (!v.board) return '';
  const cols = v.stages.map((s) => `
    <div class="lane-stage">
      <div class="list-head"><span class="list-name">${esc(s.name)}</span><span class="list-count">${s.cards.length}</span></div>
      ${s.cards.map((c) => `
        <div class="card lane-card" data-open="${esc(c.id)}" tabindex="0">
          <div class="title">${esc(c.title)}</div>
          <div class="meta"><span class="card-key">${esc(c.key)}</span>${prioIcon(c.priority)}${c.agent ? `<span class="badge">${esc(c.agent)}</span>` : ''}</div>
        </div>`).join('')}
    </div>`).join('');
  return `<section class="ultron-lane" aria-label="Ultron lane">
    <h2>${esc(v.board.name)} lane <span class="sub">${v.open} open · Ultron's work, kept apart from your lists</span></h2>
    <div class="lane-stages">${cols}</div></section>`;
}

function cardHTML(c, counts) {
  const labels = splitLabels(c.labels);
  const total = counts.checklist[c.id] || 0;
  const done = counts.done[c.id] || 0;
  const comments = counts.comments[c.id] || 0;
  return `
    <div class="card ${c.archived ? 'archived' : ''}" draggable="true" data-card="${c.id}">
      ${labels.length ? `<div class="labels">${labels.map(labelChip).join('')}</div>` : ''}
      <div class="title">${esc(c.title)}</div>
      <div class="meta">
        ${typeIcon(c.type)}<span class="card-key">${esc(c.key)}</span>${prioIcon(c.priority)}
        ${dueBadge(c)}
        ${total ? `<span class="badge ${done === total ? 'done' : ''}" title="Checklist">☑ ${done}/${total}</span>` : ''}
        ${comments ? `<span class="badge" title="Comments">💬 ${comments}</span>` : ''}
        ${c.description ? '<span class="badge" title="Has a description">≡</span>' : ''}
        <span class="grow"></span>
        ${c.storyPoints !== '' ? `<span class="badge points" title="Story points">${c.storyPoints}</span>` : ''}
        ${c.assignee ? avatar(c.assignee, true) : ''}
      </div>
    </div>`;
}

const TABLE_COLS = [
  ['key', 'Key'], ['type', 'Type'], ['title', 'Summary'], ['status', 'Status'], ['priority', 'Priority'],
  ['assignee', 'Assignee'], ['dueDate', 'Due'], ['storyPoints', 'Pts'], ['labels', 'Labels'], ['updatedAt', 'Updated'],
];

function tableHTML(b) {
  const lists = boardLists(b.id);
  const listPos = Object.fromEntries(lists.map((l, i) => [l.id, i]));
  const cards = D.Cards.filter((c) => c.boardId === b.id && matches(c));
  const { key, dir } = ui.sort;
  const val = (c) => {
    switch (key) {
      case 'key': return Number(c.key.split('-').pop()) || 0;
      case 'status': return listPos[c.listId] ?? 99;
      case 'priority': return PRIORITY_ORDER.indexOf(c.priority);
      case 'storyPoints': return c.storyPoints === '' ? -1 : c.storyPoints;
      default: return String(c[key] || '').toLowerCase();
    }
  };
  cards.sort((a, z) => (val(a) > val(z) ? 1 : val(a) < val(z) ? -1 : 0) * dir);
  if (!cards.length) return `<div class="panel"><div class="empty">No issues match.</div></div>`;
  return `<div class="panel"><table>
    <thead><tr>${TABLE_COLS.map(([k, l]) => `<th data-sort="${k}">${l}${k === key ? (dir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr></thead>
    <tbody>${cards.map((c) => `
      <tr data-open="${c.id}">
        <td><span class="card-key">${esc(c.key)}</span></td>
        <td>${typeIcon(c.type)} ${esc(c.type)}</td>
        <td class="wrap">${esc(c.title)}${c.archived ? ' <span class="badge overdue">archived</span>' : ''}</td>
        <td>${esc(listById(c.listId)?.name || '')}</td>
        <td>${prioIcon(c.priority)} ${esc(c.priority)}</td>
        <td>${c.assignee ? `${avatar(c.assignee, true)} ${esc(c.assignee)}` : '<span style="color:var(--muted)">Unassigned</span>'}</td>
        <td>${dueBadge(c)}</td>
        <td>${c.storyPoints === '' ? '' : c.storyPoints}</td>
        <td><div class="labels">${splitLabels(c.labels).map(labelChip).join('')}</div></td>
        <td title="${esc(fmtDate(c.updatedAt))}">${relTime(c.updatedAt)}</td>
      </tr>`).join('')}
    </tbody></table></div>`;
}

function activityViewHTML(b) {
  const items = D.Activity.filter((a) => a.boardId === b.id).sort((a, z) => z.at.localeCompare(a.at)).slice(0, 300);
  if (!items.length) return `<div class="panel"><div class="empty">No activity yet.</div></div>`;
  return `<div class="panel"><ul class="feed">${items.map((a) => activityHTML(a, true)).join('')}</ul></div>`;
}

// ---------- card modal ----------
function renderCardModal() {
  const root = $('#modalRoot');
  const c = ui.cardId && D && cardById(ui.cardId);
  if (!c) {
    if (ui.cardId) closeCard();
    root.innerHTML = '';
    return;
  }
  // Keep whatever the user is typing across re-renders.
  const a = document.activeElement;
  let keep = null;
  if (root.contains(a) && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && a.type !== 'checkbox') {
    const form = a.closest('form[data-form]');
    const sel = a.dataset.field ? `[data-field="${a.dataset.field}"]` : form ? `form[data-form="${form.dataset.form}"] [name="${a.name}"]` : null;
    keep = { sel, value: a.value, start: a.selectionStart, end: a.selectionEnd };
  }
  const draft = $('form[data-form="comment-add"] textarea', root)?.value;
  const scroll = $('.modal-back', root)?.scrollTop || 0;

  root.innerHTML = cardModalHTML(c);

  if (draft) $('form[data-form="comment-add"] textarea', root).value = draft;
  if (keep?.sel) {
    const el = $(keep.sel, root);
    if (el) {
      el.value = keep.value;
      el.focus();
      try { el.setSelectionRange(keep.start, keep.end); } catch {}
    }
  }
  $('.modal-back', root).scrollTop = scroll;
  autosize($('.title-input', root));
}

function cardModalHTML(c) {
  const lists = boardLists(c.boardId);
  const items = D.Checklist.filter((i) => i.cardId === c.id).sort(byPos);
  const done = items.filter((i) => i.done).length;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;
  const comments = D.Comments.filter((x) => x.cardId === c.id).sort((a, z) => z.createdAt.localeCompare(a.createdAt));
  const history = D.Activity.filter((x) => x.cardId === c.id).sort((a, z) => z.at.localeCompare(a.at));
  const epics = D.Cards.filter((x) => x.boardId === c.boardId && x.type === 'Epic' && x.id !== c.id);
  const children = c.type === 'Epic' ? D.Cards.filter((x) => x.boardId === c.boardId && x.parentKey === c.key) : [];
  const people = [...new Set([...D.Members.map((m) => m.name), c.assignee, c.reporter].filter(Boolean))];
  const opt = (v, label, cur) => `<option value="${esc(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(label)}</option>`;
  const parent = c.parentKey && D.Cards.find((x) => x.key === c.parentKey);

  return `
  <div class="modal-back">
    <div class="modal" role="dialog" aria-label="${esc(c.key)}">
      <div class="modal-head">
        ${parent ? `<span class="link" data-open="${parent.id}">${typeIcon('Epic')} ${esc(parent.key)}</span> /` : ''}
        ${typeIcon(c.type)} <span class="card-key">${esc(c.key)}</span>
        ${c.archived ? '<span class="badge overdue">Archived</span>' : ''}
        <span class="grow"></span>
        <button class="icon-btn" data-act="copy-link" title="Copy link">🔗</button>
        <button class="icon-btn" data-act="close-card" title="Close (Esc)">✕</button>
      </div>
      <div class="modal-body">
        <div>
          <textarea class="title-input" rows="1" data-field="title" aria-label="Title">${esc(c.title)}</textarea>
          <h4>Description</h4>
          <textarea class="desc" data-field="description" placeholder="Add a more detailed description…">${esc(c.description)}</textarea>

          ${c.type === 'Epic' ? `
            <h4>Issues in this epic <span class="sub">${children.length}</span></h4>
            ${children.length ? `<ul class="feed" style="padding:0">${children.map((x) => `
              <li>${typeIcon(x.type)}<span class="link" data-open="${x.id}">${esc(x.key)}</span> ${esc(x.title)}
              <span class="grow"></span><span class="val">${esc(listById(x.listId)?.name || '')}</span></li>`).join('')}</ul>`
              : '<div class="sub" style="color:var(--muted)">Set another issue\'s Epic field to link it here.</div>'}` : ''}

          <h4>Checklist <span class="sub">${items.length ? `${done}/${items.length}` : ''}</span></h4>
          ${items.length ? `<div class="progress ${pct === 100 ? 'full' : ''}"><div style="width:${pct}%"></div></div>` : ''}
          ${items.map((i) => `
            <div class="check-item ${i.done ? 'done' : ''}" data-item="${i.id}">
              <input type="checkbox" data-act="check-toggle" ${i.done ? 'checked' : ''} aria-label="Done">
              <span class="txt" data-act="check-edit" title="Click to edit">${esc(i.text)}</span>
              <button class="icon-btn" data-act="check-del" title="Delete item">✕</button>
            </div>`).join('')}
          <form data-form="check-add" class="row" style="margin-top:6px">
            <input name="text" placeholder="Add an item" autocomplete="off" style="flex:1">
            <button class="btn btn-sm">Add</button>
          </form>

          <div class="tabs">
            <button data-tab="comments" class="${ui.tab === 'comments' ? 'on' : ''}">Comments (${comments.length})</button>
            <button data-tab="history" class="${ui.tab === 'history' ? 'on' : ''}">History (${history.length})</button>
          </div>
          ${ui.tab === 'comments' ? `
            <form data-form="comment-add" style="margin-top:12px">
              <textarea name="body" rows="2" placeholder="Add a comment…  (⌘/Ctrl + Enter to save)"></textarea>
              <div class="row" style="margin-top:6px"><button class="btn btn-primary btn-sm">Save comment</button></div>
            </form>
            ${comments.map((cm) => `
              <div class="comment" data-comment="${cm.id}">
                ${avatar(cm.author)}
                <div class="bubble">
                  <span class="who">${esc(cm.author)}</span><span class="when" title="${esc(fmtDate(cm.createdAt))}">${relTime(cm.createdAt)}${cm.updatedAt ? ' (edited)' : ''}</span>
                  <div class="body">${esc(cm.body)}</div>
                  <div class="acts"><button data-act="comment-edit">Edit</button><button data-act="comment-del">Delete</button></div>
                </div>
              </div>`).join('')}`
            : `<ul class="feed" style="padding:8px 0">${history.map((a) => activityHTML(a, false)).join('') || '<li>No history yet.</li>'}</ul>`}
        </div>

        <div>
          <label class="field"><span>Status</span>
            <select data-field="listId">${lists.map((l) => opt(l.id, l.name, c.listId)).join('')}</select></label>
          <label class="field"><span>Type</span>
            <select data-field="type">${Object.keys(TYPES).map((t) => opt(t, t, c.type)).join('')}</select></label>
          <label class="field"><span>Priority</span>
            <select data-field="priority">${PRIORITY_ORDER.map((p) => opt(p, `${PRIORITIES[p].glyph}  ${p}`, c.priority)).join('')}</select></label>
          <label class="field"><span>Assignee</span>
            <select data-field="assignee">${opt('', 'Unassigned', c.assignee)}${people.map((n) => opt(n, n, c.assignee)).join('')}</select></label>
          <label class="field"><span>Reporter</span>
            <select data-field="reporter">${opt('', '—', c.reporter)}${people.map((n) => opt(n, n, c.reporter)).join('')}</select></label>
          <label class="field"><span>Due date</span>
            <input type="date" data-field="dueDate" value="${esc(c.dueDate)}"></label>
          <label class="field"><span>Story points</span>
            <input type="number" min="0" step="0.5" data-field="storyPoints" value="${esc(c.storyPoints)}"></label>
          <label class="field"><span>Labels <small style="font-weight:400">(comma separated)</small></span>
            <input data-field="labels" value="${esc(c.labels)}" placeholder="frontend, urgent" list="labelList" autocomplete="off"></label>
          <datalist id="labelList">${[...new Set(D.Cards.filter((x) => x.boardId === c.boardId).flatMap((x) => splitLabels(x.labels)))].map((l) => `<option value="${esc(l)}">`).join('')}</datalist>
          ${c.type !== 'Epic' ? `<label class="field"><span>Epic</span>
            <select data-field="parentKey">${opt('', 'None', c.parentKey)}${epics.map((e) => opt(e.key, `${e.key} ${e.title}`, c.parentKey)).join('')}</select></label>` : ''}
          <div class="side-info">
            Created ${esc(fmtDate(c.createdAt))}<br>
            Updated <span title="${esc(fmtDate(c.updatedAt))}">${relTime(c.updatedAt)}</span>
          </div>
          <div class="side-actions">
            <button class="btn" data-act="card-archive">${c.archived ? 'Restore' : 'Archive'}</button>
            <button class="btn btn-danger" data-act="card-delete">Delete issue</button>
          </div>
        </div>
      </div>
    </div>
  </div>`;
}

function autosize(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}

function openCard(id) {
  const c = cardById(id);
  if (!c) return;
  if (c.boardId !== ui.boardId) {
    ui.boardId = c.boardId;
    render();
  }
  ui.cardId = id;
  history.replaceState(null, '', '#' + c.key);
  renderCardModal();
}

function closeCard() {
  const a = document.activeElement;
  if (a && $('#modalRoot').contains(a)) a.blur(); // triggers change → save
  ui.cardId = null;
  $('#modalRoot').innerHTML = '';
  history.replaceState(null, '', location.pathname);
}

// ---------- dialogs ----------
function openDialog(kind, arg) {
  ui.dialog = { kind, arg };
  renderDialog();
  const first = $('input:not([type=checkbox]), textarea', dialogRoot);
  if (first) first.focus();
}

function closeDialog() {
  ui.dialog = null;
  dialogRoot.innerHTML = '';
}

function renderDialog() {
  const d = ui.dialog;
  if (!d) return;
  let title = '', body = '';
  if (d.kind === 'board-new') {
    title = 'Create board';
    body = `<form data-form="board-new" class="form-grid">
      <label>Board name <input name="name" required maxlength="120" placeholder="e.g. Website Redesign" autocomplete="off"></label>
      <label>Key <input name="key" maxlength="10" placeholder="WEB" style="text-transform:uppercase" autocomplete="off">
        <small style="font-weight:400">Prefix for issue numbers, like WEB-1. Can't be changed later.</small></label>
      <label>Description <textarea name="description" rows="2"></textarea></label>
      <label>Lists <input name="lists" value="Backlog, To Do, In Progress, Review, Done"></label>
      <div class="form-actions"><button type="button" class="btn" data-act="close-dialog">Cancel</button><button class="btn btn-primary">Create</button></div>
    </form>`;
  } else if (d.kind === 'board-settings') {
    const b = currentBoard();
    if (!b) return closeDialog();
    title = 'Board settings';
    body = `<form data-form="board-settings" class="form-grid">
      <label>Board name <input name="name" required maxlength="120" value="${esc(b.name)}"></label>
      <label>Key <input value="${esc(b.key)}" disabled></label>
      <label>Description <textarea name="description" rows="3">${esc(b.description)}</textarea></label>
      <div class="form-actions" style="justify-content:space-between">
        <button type="button" class="btn btn-danger" data-act="board-delete">Delete board</button>
        <span><button type="button" class="btn" data-act="close-dialog">Cancel</button> <button class="btn btn-primary">Save</button></span>
      </div>
    </form>`;
  } else if (d.kind === 'list') {
    const l = listById(d.arg);
    if (!l) return closeDialog();
    const count = D.Cards.filter((c) => c.listId === l.id).length;
    title = 'List settings';
    body = `<form data-form="list" class="form-grid">
      <label>Name <input name="name" required maxlength="120" value="${esc(l.name)}"></label>
      <label>WIP limit <input name="wipLimit" type="number" min="1" step="1" value="${esc(l.wipLimit)}" placeholder="No limit">
        <small style="font-weight:400">The list turns red when it holds more active cards than this.</small></label>
      <div class="form-actions" style="justify-content:space-between">
        <button type="button" class="btn btn-danger" data-act="list-delete" data-count="${count}">Delete list</button>
        <span><button type="button" class="btn" data-act="close-dialog">Cancel</button> <button class="btn btn-primary">Save</button></span>
      </div>
    </form>`;
  } else if (d.kind === 'members') {
    title = 'Team members';
    body = `${D.Members.length ? D.Members.map((m) => `
      <div class="member-row">${avatar(m.name)}<div class="grow">${esc(m.name)}${m.name === me ? ' <small>(you)</small>' : ''}<br><small>${esc(m.email)}</small></div>
      <button class="icon-btn" data-act="member-del" data-id="${m.id}" title="Remove">✕</button></div>`).join('')
      : '<div class="empty" style="padding:12px">No members yet.</div>'}
      <form data-form="member-add" class="form-grid" style="margin-top:14px">
        <div class="row"><input name="name" placeholder="Name" required style="flex:1" autocomplete="off"><input name="email" type="email" placeholder="Email (optional)" style="flex:1"></div>
        <div class="form-actions" style="margin-top:0"><button class="btn btn-primary">Add member</button></div>
      </form>`;
  } else if (d.kind === 'me') {
    title = 'Who are you?';
    body = `<form data-form="me" class="form-grid">
      <label>Your name <input name="name" list="memberList" required maxlength="120" value="${esc(me)}" placeholder="Pick or type your name" autocomplete="off">
        <small style="font-weight:400">Used as the author of your changes and comments. Saved in this browser.</small></label>
      <datalist id="memberList">${D.Members.map((m) => `<option value="${esc(m.name)}">`).join('')}</datalist>
      <div class="form-actions"><button class="btn btn-primary">Continue</button></div>
    </form>`;
  }
  dialogRoot.innerHTML = `
    <div class="modal-back" style="z-index:15">
      <div class="modal small" role="dialog" aria-label="${esc(title)}">
        <div class="modal-head"><b style="color:var(--text);font-size:16px">${esc(title)}</b><span class="grow"></span>
          <button class="icon-btn" data-act="close-dialog" title="Close">✕</button></div>
        <div class="modal-body">${body}</div>
      </div>
    </div>`;
}

// ---------- actions ----------
const patchCard = (id, patch) => api('PATCH', `/api/cards/${id}`, patch);

async function addCard(listId) {
  const title = ui.addDraft.trim();
  if (!title) return;
  ui.addDraft = '';
  const f = ui.f;
  const extra = {};
  if (f.assignee && !f.assignee.startsWith('__')) extra.assignee = f.assignee;
  if (f.assignee === '__me' && me) extra.assignee = me;
  if (f.type) extra.type = f.type;
  if (f.priority) extra.priority = f.priority;
  if (f.label) extra.labels = f.label;
  await api('POST', '/api/cards', { listId, title, ...extra });
}

function toast(msg, isErr) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show' + (isErr ? ' err' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = ''), isErr ? 6000 : 2500);
}

let downTarget = null;
document.addEventListener('mousedown', (e) => (downTarget = e.target));

document.addEventListener('click', async (e) => {
  // Backdrop clicks close the topmost overlay (only if the press also started there).
  if (e.target.classList.contains('modal-back') && downTarget === e.target) {
    if (dialogRoot.contains(e.target)) closeDialog();
    else closeCard();
    return;
  }
  const t = e.target.closest('[data-act],[data-card],[data-open],[data-view],[data-tab],[data-sort]');
  if (!t) return;

  if (t.dataset.view) {
    ui.view = t.dataset.view;
    store('tb.view', ui.view);
    renderBoardbar();
    return renderMain();
  }
  if (t.dataset.tab) {
    ui.tab = t.dataset.tab;
    return renderCardModal();
  }
  if (t.dataset.sort) {
    ui.sort = { key: t.dataset.sort, dir: ui.sort.key === t.dataset.sort ? -ui.sort.dir : 1 };
    return renderMain();
  }
  if (t.dataset.open) return openCard(t.dataset.open);
  if (t.dataset.card && !t.dataset.act) return openCard(t.dataset.card);

  const act = t.dataset.act;
  const card = ui.cardId && cardById(ui.cardId);
  switch (act) {
    case 'new-board': return openDialog('board-new');
    case 'board-settings': return openDialog('board-settings');
    case 'close-dialog': return closeDialog();
    case 'close-card': return closeCard();
    case 'clear-filters':
      ui.f = { assignee: '', type: '', priority: '', label: '' };
      ui.q = '';
      $('#search').value = '';
      return render();
    case 'add-card':
      ui.addingIn = t.dataset.id;
      ui.addDraft = '';
      ui.addingList = false;
      return renderMain();
    case 'add-card-cancel':
      ui.addingIn = null;
      return renderMain();
    case 'add-card-save':
      return addCard(t.dataset.id);
    case 'add-list':
      ui.addingList = true;
      ui.addingIn = null;
      return renderMain();
    case 'add-list-cancel':
      ui.addingList = false;
      return renderMain();
    case 'list-menu': return openDialog('list', t.dataset.id);
    case 'list-delete': {
      const n = Number(t.dataset.count);
      if (!confirm(n ? `Delete this list and its ${n} card${n === 1 ? '' : 's'}? This cannot be undone.` : 'Delete this list?')) return;
      const id = ui.dialog.arg;
      closeDialog();
      return api('DELETE', `/api/lists/${id}`);
    }
    case 'board-delete': {
      const b = currentBoard();
      const typed = prompt(`This permanently deletes "${b.name}" and all its issues, comments and history.\n\nType the board key (${b.key}) to confirm:`);
      if (typed == null) return;
      if (typed.trim().toUpperCase() !== b.key) return toast('Key did not match — board not deleted', true);
      closeDialog();
      return api('DELETE', `/api/boards/${b.id}`);
    }
    case 'member-del': {
      const m = D.Members.find((x) => x.id === t.dataset.id);
      if (!m || !confirm(`Remove ${m.name}? Their assigned issues keep their name.`)) return;
      await api('DELETE', `/api/members/${m.id}`);
      return renderDialog();
    }
    case 'copy-link':
      if (!card) return;
      try {
        await navigator.clipboard.writeText(location.origin + '/#' + card.key);
        toast('Link copied');
      } catch {
        toast(location.origin + '/#' + card.key);
      }
      return;
    case 'card-archive':
      return card && patchCard(card.id, { archived: !card.archived });
    case 'card-delete':
      if (!card || !confirm(`Delete ${card.key} permanently? Archive it instead if you might need it later.`)) return;
      closeCard();
      return api('DELETE', `/api/cards/${card.id}`);
    case 'check-edit': {
      const item = D.Checklist.find((i) => i.id === t.closest('[data-item]').dataset.item);
      const text = item && prompt('Edit checklist item', item.text);
      if (text && text.trim() && text !== item.text) api('PATCH', `/api/checklist/${item.id}`, { text });
      return;
    }
    case 'check-del':
      return api('DELETE', `/api/checklist/${t.closest('[data-item]').dataset.item}`);
    case 'comment-edit': {
      const cm = D.Comments.find((x) => x.id === t.closest('[data-comment]').dataset.comment);
      const body = cm && prompt('Edit comment', cm.body);
      if (body && body.trim() && body !== cm.body) api('PATCH', `/api/comments/${cm.id}`, { body });
      return;
    }
    case 'comment-del':
      if (confirm('Delete this comment?')) api('DELETE', `/api/comments/${t.closest('[data-comment]').dataset.comment}`);
      return;
  }
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.id === 'boardSelect') {
    ui.boardId = t.value;
    ui.f.label = '';
    return render();
  }
  if (t.dataset.filter) {
    ui.f[t.dataset.filter] = t.value;
    renderBoardbar();
    return renderMain();
  }
  if (t.dataset.act === 'toggle-archived') {
    ui.showArchived = t.checked;
    renderBoardbar();
    return renderMain();
  }
  if (t.dataset.act === 'check-toggle') {
    const id = t.closest('[data-item]').dataset.item;
    return api('PATCH', `/api/checklist/${id}`, { done: t.checked });
  }
  if (t.dataset.field && ui.cardId) {
    const c = cardById(ui.cardId);
    if (!c) return;
    let v = t.value;
    if (t.dataset.field === 'title') {
      v = v.trim();
      if (!v) {
        t.value = c.title;
        return toast('Title cannot be empty', true);
      }
    }
    if (String(v) !== String(c[t.dataset.field])) patchCard(c.id, { [t.dataset.field]: v });
  }
});

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'search') {
    ui.q = t.value.trim();
    renderBoardbar();
    renderMain();
    $('#search').focus();
  } else if (t.id === 'addCardInput') {
    ui.addDraft = t.value;
  } else if (t.classList.contains('title-input')) {
    autosize(t);
  } else if (t.form?.dataset.form === 'board-new' && t.name === 'name' && !t.form.key.dataset.touched) {
    const words = t.value.toUpperCase().replace(/[^A-Z0-9 ]/g, '').split(/\s+/).filter(Boolean);
    t.form.key.value = (words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] || '').slice(0, 4)).slice(0, 6);
  } else if (t.form?.dataset.form === 'board-new' && t.name === 'key') {
    t.dataset.touched = '1';
  }
});

document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  const fd = Object.fromEntries(new FormData(form));
  switch (form.dataset.form) {
    case 'add-list': {
      const name = (fd.name || '').trim();
      if (!name) return;
      form.reset();
      return api('POST', '/api/lists', { boardId: ui.boardId, name });
    }
    case 'check-add': {
      const text = (fd.text || '').trim();
      if (!text || !ui.cardId) return;
      form.text.value = '';
      return api('POST', `/api/cards/${ui.cardId}/checklist`, { text });
    }
    case 'comment-add': {
      const body = (fd.body || '').trim();
      if (!body || !ui.cardId) return;
      form.body.value = '';
      if (await api('POST', `/api/cards/${ui.cardId}/comments`, { body }) == null) form.body.value = body;
      return;
    }
    case 'board-new': {
      const lists = String(fd.lists || '').split(',').map((s) => s.trim()).filter(Boolean);
      const b = await api('POST', '/api/boards', { name: fd.name, key: fd.key, description: fd.description, lists });
      if (b) {
        ui.boardId = b.id;
        closeDialog();
        render();
      }
      return;
    }
    case 'board-settings':
      if (await api('PATCH', `/api/boards/${ui.boardId}`, { name: fd.name, description: fd.description })) closeDialog();
      return;
    case 'list':
      if (await api('PATCH', `/api/lists/${ui.dialog.arg}`, { name: fd.name, wipLimit: fd.wipLimit })) closeDialog();
      return;
    case 'member-add':
      if (await api('POST', '/api/members', { name: fd.name, email: fd.email })) {
        renderDialog();
        $('form[data-form="member-add"] input', dialogRoot)?.focus();
      }
      return;
    case 'me': {
      const name = String(fd.name || '').trim();
      if (!name) return;
      me = name;
      store('tb.me', me);
      closeDialog();
      if (!D.Members.some((m) => m.name.toLowerCase() === name.toLowerCase())) await api('POST', '/api/members', { name });
      return render();
    }
  }
});

document.addEventListener('keydown', (e) => {
  const t = e.target;
  const typing = t.matches('input, textarea, select');
  if (e.key === 'Escape') {
    if (ui.dialog) return closeDialog();
    if (ui.cardId) return closeCard();
    if (ui.addingIn || ui.addingList) {
      ui.addingIn = null;
      ui.addingList = false;
      return renderMain();
    }
    if (t.id === 'search' && t.value) {
      t.value = '';
      ui.q = '';
      return render();
    }
  }
  if (t.id === 'addCardInput' && e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    addCard(ui.addingIn);
  }
  if (t.classList.contains('title-input') && e.key === 'Enter') {
    e.preventDefault();
    t.blur();
  }
  if (t.name === 'body' && t.form?.dataset.form === 'comment-add' && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    t.form.requestSubmit();
  }
  if (!typing && e.key === '/' && !ui.cardId && !ui.dialog) {
    e.preventDefault();
    $('#search').focus();
  }
});

$('#newBoardBtn').onclick = () => openDialog('board-new');
$('#membersBtn').onclick = () => openDialog('members');
$('#meBtn').onclick = () => openDialog('me');
$('#syncBadge').onclick = async () => {
  ui.saving++;
  renderSync();
  try {
    const res = await fetch('/api/sync', { method: 'POST' });
    applyResponse(await res.json());
    toast(status.lastError ? 'Sync failed — see the badge tooltip' : 'Up to date with the sheet', !!status.lastError);
  } catch {
    toast('Cannot reach the local server', true);
  } finally {
    ui.saving--;
    renderSync();
  }
};

// ---------- drag & drop ----------
let drag = null;
const ph = document.createElement('div');

document.addEventListener('dragstart', (e) => {
  const cardEl = e.target.closest?.('.card[data-card]');
  const head = e.target.closest?.('[data-list-drag]');
  if (cardEl) {
    drag = { kind: 'card', id: cardEl.dataset.card, el: cardEl };
    ph.className = 'placeholder';
    ph.style.height = cardEl.offsetHeight + 'px';
  } else if (head) {
    drag = { kind: 'list', id: head.dataset.listDrag, el: head.closest('.list') };
    ph.className = 'list-placeholder';
    ph.style.height = '';
  } else return;
  ui.dragging = true;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', drag.id);
  requestAnimationFrame(() => drag && drag.el.classList.add('dragging'));
});

document.addEventListener('dragover', (e) => {
  if (!drag) return;
  if (drag.kind === 'card') {
    const listEl = e.target.closest?.('.list[data-list]');
    const zone = listEl && $('.cards', listEl);
    if (!zone) return;
    e.preventDefault();
    const after = $$('.card:not(.dragging)', zone).find((el) => {
      const r = el.getBoundingClientRect();
      return e.clientY < r.top + r.height / 2;
    });
    if (after) zone.insertBefore(ph, after);
    else zone.appendChild(ph);
  } else {
    const boardEl = $('#board');
    if (!boardEl || !boardEl.contains(e.target)) return;
    e.preventDefault();
    const after = $$('.list[data-list]:not(.dragging)', boardEl).find((el) => {
      const r = el.getBoundingClientRect();
      return e.clientX < r.left + r.width / 2;
    });
    boardEl.insertBefore(ph, after || $('.add-list', boardEl));
  }
});

document.addEventListener('drop', (e) => {
  if (!drag || !ph.parentNode) return endDrag();
  e.preventDefault();
  const unmoved = ph.previousElementSibling === drag.el || ph.nextElementSibling === drag.el;
  const attr = drag.kind === 'card' ? 'card' : 'list';
  const sibling = (el, dir) => {
    while (el && (el === drag.el || !el.dataset[attr])) el = el[dir];
    return el;
  };
  const prev = sibling(ph.previousElementSibling, 'previousElementSibling');
  const next = sibling(ph.nextElementSibling, 'nextElementSibling');

  if (drag.kind === 'card') {
    const listId = ph.parentNode.dataset.drop;
    const c = cardById(drag.id);
    if (c && !(unmoved && c.listId === listId)) {
      const position = between(prev && cardById(prev.dataset.card).position, next && cardById(next.dataset.card).position);
      c.listId = listId; // optimistic
      c.position = position;
      patchCard(c.id, { listId, position });
    }
  } else if (!unmoved) {
    const l = listById(drag.id);
    const position = between(prev && listById(prev.dataset.list).position, next && listById(next.dataset.list).position);
    l.position = position;
    api('PATCH', `/api/lists/${l.id}`, { position });
  }
  endDrag();
});

document.addEventListener('dragend', endDrag);

function endDrag() {
  if (!drag) return;
  drag.el.classList.remove('dragging');
  ph.remove();
  drag = null;
  ui.dragging = false;
  renderMain();
}

// ---------- boot ----------
window.addEventListener('hashchange', () => {
  const key = decodeURIComponent(location.hash.slice(1));
  const c = key && D?.Cards.find((x) => x.key === key);
  if (c && c.id !== ui.cardId) openCard(c.id);
});

(async function boot() {
  try {
    await load(true);
  } catch {
    $('#main').innerHTML = '<div class="panel"><div class="empty">Cannot reach the Taskboard server. Is it running?</div></div>';
  }
  if (D) {
    const key = decodeURIComponent(location.hash.slice(1));
    const c = key && D.Cards.find((x) => x.key === key);
    if (c) openCard(c.id);
    if (!me) openDialog('me');
  }
  schedulePoll();
})();
