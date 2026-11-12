'use strict';
const fs = require('fs');
const path = require('path');

// Keep in sync with apps-script/Code.gs
const SCHEMA = {
  Boards:    ['id', 'key', 'name', 'description', 'seq', 'createdAt', 'updatedAt', 'archived'],
  Lists:     ['id', 'boardId', 'name', 'position', 'wipLimit', 'createdAt', 'archived'],
  Cards:     ['id', 'key', 'boardId', 'listId', 'title', 'description', 'type', 'priority', 'assignee',
              'reporter', 'labels', 'dueDate', 'storyPoints', 'parentKey', 'position', 'createdAt',
              'updatedAt', 'archived'],
  Comments:  ['id', 'cardId', 'author', 'body', 'createdAt', 'updatedAt'],
  Checklist: ['id', 'cardId', 'text', 'done', 'position'],
  Activity:  ['id', 'boardId', 'cardId', 'actor', 'action', 'field', 'from', 'to', 'at'],
  Members:   ['id', 'name', 'email', 'color', 'createdAt'],
};

const NUMBER = new Set(['seq', 'position']);
const OPTIONAL_NUMBER = new Set(['wipLimit', 'storyPoints']);
const BOOL = new Set(['archived', 'done']);

function normField(k, v) {
  if (v == null) v = '';
  if (BOOL.has(k)) return v === true || String(v).toLowerCase() === 'true';
  if (NUMBER.has(k)) return Number(v) || 0;
  if (OPTIONAL_NUMBER.has(k)) return v === '' || isNaN(Number(v)) ? '' : Number(v);
  return String(v);
}

function normRow(table, row) {
  const o = {};
  for (const k of SCHEMA[table]) o[k] = normField(k, row[k]);
  return o;
}

function serialize(row) {
  const o = {};
  for (const [k, v] of Object.entries(row)) {
    o[k] = typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : v == null ? '' : String(v);
  }
  return o;
}

function emptyState() {
  const s = {};
  for (const t of Object.keys(SCHEMA)) s[t] = [];
  return s;
}

function fromRaw(raw) {
  const s = emptyState();
  for (const t of Object.keys(SCHEMA)) {
    for (const r of (raw && raw[t]) || []) if (r && r.id) s[t].push(normRow(t, r));
  }
  return s;
}

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJSON(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
}

/**
 * In-memory state with a write-behind queue to the backend.
 * Every change is applied locally first, appended to a queue persisted on
 * disk (data/pending.json), and flushed to the backend in batches.
 */
class Store {
  constructor(backend, { dataDir, syncIntervalMs, log = console.log }) {
    this.backend = backend;
    this.log = log;
    this.syncIntervalMs = syncIntervalMs;
    this.pendingFile = path.join(dataDir, 'pending.json');
    this.cacheFile = path.join(dataDir, 'cache.json');
    this.state = emptyState();
    this.version = 0;
    this.pending = readJSON(this.pendingFile, []);
    this.flushing = false;
    this.retryTimer = null;
    this.retryDelay = 2000;
    this.status = { mode: backend.mode, lastSyncAt: null, lastError: null };
  }

  async init() {
    try {
      this.state = fromRaw(await this.backend.load());
      this.status.lastSyncAt = new Date().toISOString();
    } catch (e) {
      this.status.lastError = e.message;
      this.log(`! Could not load from ${this.backend.mode}: ${e.message}`);
      const cache = readJSON(this.cacheFile, null);
      if (cache) {
        this.state = fromRaw(cache);
        this.log('  Using local cache until the sheet is reachable.');
      }
    }
    for (const op of this.pending) this._applyLocal(op);
    this.version++;
    this._saveCache();
    this.flush();
    if (this.syncIntervalMs > 0) setInterval(() => this.refresh().catch(() => {}), this.syncIntervalMs);
  }

  get loadFailed() {
    return !this.status.lastSyncAt;
  }

  /** Apply ops locally and queue them for the backend. */
  commit(ops) {
    if (!ops.length) return;
    for (const op of ops) {
      const q = op.type === 'upsert' ? { ...op, row: serialize(op.row) } : op;
      this._applyLocal(q);
      this.pending.push(q);
    }
    writeJSON(this.pendingFile, this.pending);
    this.version++;
    this._saveCache();
    this.flush();
  }

  _applyLocal(op) {
    const rows = this.state[op.table];
    if (!rows) return;
    if (op.type === 'upsert') {
      const existing = rows.find((r) => r.id === op.row.id);
      if (existing) {
        for (const [k, v] of Object.entries(op.row)) {
          if (SCHEMA[op.table].includes(k)) existing[k] = normField(k, v);
        }
      } else {
        rows.push(normRow(op.table, op.row));
      }
    } else if (op.type === 'delete') {
      const i = rows.findIndex((r) => r.id === op.id);
      if (i >= 0) rows.splice(i, 1);
    }
  }

  async flush() {
    if (this.flushing || !this.pending.length || this.retryTimer) return;
    this.flushing = true;
    const batch = this.pending.slice(0, 300);
    try {
      await this.backend.apply(batch);
      this.pending.splice(0, batch.length);
      writeJSON(this.pendingFile, this.pending);
      this.status.lastSyncAt = new Date().toISOString();
      this.status.lastError = null;
      this.retryDelay = 2000;
    } catch (e) {
      this.status.lastError = e.message;
      this.log(`! Write to ${this.backend.mode} failed (retrying in ${this.retryDelay / 1000}s): ${e.message}`);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.flush();
      }, this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, 60000);
    } finally {
      this.flushing = false;
    }
    if (this.pending.length && !this.retryTimer) this.flush();
  }

  /** Re-read the backend to pick up edits made directly in the sheet. */
  async refresh() {
    if (this.pending.length || this.flushing) return false;
    const startVersion = this.version;
    const raw = await this.backend.load();
    if (this.version !== startVersion || this.pending.length) return false; // local edits raced the read
    const next = fromRaw(raw);
    this.status.lastSyncAt = new Date().toISOString();
    this.status.lastError = null;
    if (JSON.stringify(next) === JSON.stringify(this.state)) return false;
    this.state = next;
    this.version++;
    this._saveCache();
    return true;
  }

  getStatus() {
    return { ...this.status, pending: this.pending.length, version: this.version };
  }

  _saveCache() {
    clearTimeout(this._cacheTimer);
    this._cacheTimer = setTimeout(() => {
      const raw = {};
      for (const [t, rows] of Object.entries(this.state)) raw[t] = rows.map(serialize);
      writeJSON(this.cacheFile, raw);
    }, 500);
  }
}

module.exports = { Store, SCHEMA, serialize, readJSON, writeJSON };
