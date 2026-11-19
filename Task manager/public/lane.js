// The Ultron lane: Ultron's own work, one ticket per agent task, shown below your own lists and never among them.
// It is a board of its own (key ULT by default, ULTRON_LANE_KEY to change it) with six stages: Backlog, To Do,
// In Progress, In Review, Blocked, Done. Your boards, lists and cards are never moved or changed by it.
// Plain functions, used by the server (GET /api/lane) and by the page (app.js); no dependencies.
(function (root) {
  'use strict';

  const STAGES = ['Backlog', 'To Do', 'In Progress', 'In Review', 'Blocked', 'Done'];
  const AGENT_LABEL = 'agent:';
  const truthy = (v) => v === true || String(v).toLowerCase() === 'true';

  /** The lane's board, or null until Ultron opens its first ticket. */
  function laneBoard(state, key) {
    const want = String(key || 'ULT').toUpperCase();
    return (state.Boards || []).find((b) => !truthy(b.archived) && String(b.key).toUpperCase() === want) || null;
  }

  const isLaneBoard = (board, key) => Boolean(board) && String(board.key).toUpperCase() === String(key || 'ULT').toUpperCase();

  /** Your own boards: every board but the lane. */
  function ownBoards(state, key) {
    return (state.Boards || []).filter((b) => !isLaneBoard(b, key));
  }

  /** The agent a ticket is tagged with ("agent:<name>"), else its assignee. */
  function agentOf(card) {
    const tag = String(card.labels || '').split(',').map((x) => x.trim()).find((x) => x.startsWith(AGENT_LABEL));
    return tag ? tag.slice(AGENT_LABEL.length) : String(card.assignee || '');
  }

  /** The lane as columns: each list of the lane's board in its order, with its open (not archived) tickets. */
  function laneView(state, key) {
    const board = laneBoard(state, key);
    if (!board) return { board: null, stages: [], open: 0 };
    const lists = (state.Lists || []).filter((l) => l.boardId === board.id && !truthy(l.archived))
      .sort((a, z) => a.position - z.position);
    const stages = lists.map((l) => ({
      id: l.id, name: l.name,
      cards: (state.Cards || []).filter((c) => c.listId === l.id && !truthy(c.archived))
        .sort((a, z) => a.position - z.position)
        .map((c) => ({ id: c.id, key: c.key, title: c.title, agent: agentOf(c), priority: c.priority, dueDate: c.dueDate,
          labels: c.labels })),
    }));
    const done = (name) => /^\s*done\s*$/i.test(name);
    return { board: { id: board.id, key: board.key, name: board.name }, stages,
      open: stages.filter((s) => !done(s.name)).reduce((n, s) => n + s.cards.length, 0) };
  }

  const api = { STAGES, laneBoard, isLaneBoard, ownBoards, agentOf, laneView };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TaskboardLane = api;
})(typeof self !== 'undefined' ? self : this);
