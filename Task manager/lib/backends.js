'use strict';
const { readJSON, writeJSON } = require('./store');

/** Talks to the Apps Script web app bound to the Google Sheet. */
class SheetBackend {
  constructor(url, token) {
    this.mode = 'sheet';
    this.url = url;
    this.token = token;
  }

  async call(payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    let res, text;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ ...payload, token: this.token }),
        redirect: 'follow',
        signal: controller.signal,
      });
      text = await res.text();
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? 'Google Sheet request timed out' : `Network error: ${e.message}`);
    } finally {
      clearTimeout(timer);
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(
        `Apps Script returned HTTP ${res.status} with a non-JSON reply. Check the deployment URL and that ` +
          `"Who has access" is set to "Anyone".`
      );
    }
    if (!body.ok) throw new Error(body.error || 'Apps Script error');
    return body;
  }

  async load() {
    return (await this.call({ action: 'getAll' })).data;
  }

  async apply(ops) {
    await this.call({ action: 'batch', ops });
  }
}

/** Stores the same tables in a JSON file — used when no sheet is configured. */
class LocalBackend {
  constructor(file) {
    this.mode = 'local';
    this.file = file;
  }

  async load() {
    return readJSON(this.file, {});
  }

  async apply(ops) {
    const db = readJSON(this.file, {});
    for (const op of ops) {
      const rows = db[op.table] || (db[op.table] = []);
      if (op.type === 'upsert') {
        const r = rows.find((x) => x.id === op.row.id);
        if (r) Object.assign(r, op.row);
        else rows.push({ ...op.row });
      } else if (op.type === 'delete') {
        const i = rows.findIndex((x) => x.id === op.id);
        if (i >= 0) rows.splice(i, 1);
      }
    }
    writeJSON(this.file, db);
  }
}

module.exports = { SheetBackend, LocalBackend };
