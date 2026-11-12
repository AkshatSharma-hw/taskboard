/**
 * Taskboard — Google Sheets database bridge.
 *
 * Paste this whole file into the spreadsheet's Apps Script editor
 * (Extensions → Apps Script), set TOKEN below, then
 * Deploy → New deployment → Web app
 *   Execute as:      Me
 *   Who has access:  Anyone
 * Copy the Web app URL into the local app's .env as APPS_SCRIPT_URL.
 *
 * Each table is one tab; row 1 holds the column headers. The script creates
 * missing tabs/columns automatically and never removes columns you add.
 */

// Must match SHEET_TOKEN in the local app's .env. Use a long random string.
var TOKEN = 'CHANGE_ME_TO_A_LONG_RANDOM_SECRET';

var SCHEMA = {
  Boards:    ['id', 'key', 'name', 'description', 'seq', 'createdAt', 'updatedAt', 'archived'],
  Lists:     ['id', 'boardId', 'name', 'position', 'wipLimit', 'createdAt', 'archived'],
  Cards:     ['id', 'key', 'boardId', 'listId', 'title', 'description', 'type', 'priority', 'assignee',
              'reporter', 'labels', 'dueDate', 'storyPoints', 'parentKey', 'position', 'createdAt',
              'updatedAt', 'archived'],
  Comments:  ['id', 'cardId', 'author', 'body', 'createdAt', 'updatedAt'],
  Checklist: ['id', 'cardId', 'text', 'done', 'position'],
  Activity:  ['id', 'boardId', 'cardId', 'actor', 'action', 'field', 'from', 'to', 'at'],
  Members:   ['id', 'name', 'email', 'color', 'createdAt']
};

function doGet(e) {
  return handle_((e && e.parameter) || {});
}

function doPost(e) {
  var req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'Request body is not valid JSON' });
  }
  return handle_(req);
}

function handle_(req) {
  if (TOKEN === 'CHANGE_ME_TO_A_LONG_RANDOM_SECRET') {
    return json_({ ok: false, error: 'Set TOKEN in Code.gs and redeploy' });
  }
  if (!req.token || req.token !== TOKEN) {
    return json_({ ok: false, error: 'Unauthorized: token does not match SHEET_TOKEN' });
  }
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return json_({ ok: false, error: 'Sheet is busy, retry' });
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var tables = ensureSchema_(ss);
    switch (req.action) {
      case 'ping':
        return json_({ ok: true, name: ss.getName() });
      case 'getAll':
        var data = {};
        Object.keys(tables).forEach(function (name) { data[name] = readTable_(tables[name]); });
        return json_({ ok: true, data: data });
      case 'batch':
        var ops = req.ops || [];
        applyBatch_(tables, ops);
        return json_({ ok: true, applied: ops.length });
      default:
        return json_({ ok: false, error: 'Unknown action: ' + req.action });
    }
  } catch (err) {
    return json_({ ok: false, error: String((err && err.stack) || err) });
  } finally {
    lock.releaseLock();
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** Creates missing tabs and header columns. Returns {name: {sheet, headers}}. */
function ensureSchema_(ss) {
  var out = {};
  Object.keys(SCHEMA).forEach(function (name) {
    var sh = ss.getSheetByName(name) || ss.insertSheet(name);
    var lastCol = sh.getLastColumn();
    var headers = lastCol ? sh.getRange(1, 1, 1, lastCol).getDisplayValues()[0] : [];
    while (headers.length && headers[headers.length - 1] === '') headers.pop();
    var missing = SCHEMA[name].filter(function (h) { return headers.indexOf(h) < 0; });
    if (missing.length) {
      headers = headers.concat(missing);
      if (headers.length > sh.getMaxColumns()) {
        sh.insertColumnsAfter(sh.getMaxColumns(), headers.length - sh.getMaxColumns());
      }
      sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
      sh.setFrozenRows(1);
    }
    out[name] = { sheet: sh, headers: headers };
  });
  return out;
}

function readTable_(t) {
  var n = t.sheet.getLastRow() - 1;
  if (n < 1) return [];
  var values = t.sheet.getRange(2, 1, n, t.headers.length).getDisplayValues();
  var rows = [];
  values.forEach(function (r) {
    var o = {};
    t.headers.forEach(function (h, i) { if (h) o[h] = r[i]; });
    if (o.id) rows.push(o);
  });
  return rows;
}

/**
 * ops: [{type:'upsert', table, row:{id, ...partial fields}} | {type:'delete', table, id}]
 * Upserts merge the given fields into the row with that id, or append a new row.
 */
function applyBatch_(tables, ops) {
  var byTable = {};
  ops.forEach(function (op) {
    if (!tables[op.table]) throw new Error('Unknown table: ' + op.table);
    (byTable[op.table] = byTable[op.table] || []).push(op);
  });

  Object.keys(byTable).forEach(function (name) {
    var t = tables[name], sh = t.sheet, H = t.headers, width = H.length;
    var idCol = H.indexOf('id');
    var existing = Math.max(sh.getLastRow() - 1, 0);
    var vals = existing ? sh.getRange(2, 1, existing, width).getValues() : [];
    var index = {};
    vals.forEach(function (r, i) { if (r[idCol] !== '') index[String(r[idCol])] = i; });

    var dirty = {}, deleted = false;
    byTable[name].forEach(function (op) {
      if (op.type === 'upsert') {
        var id = String(op.row.id);
        var i = index[id];
        if (i === undefined) {
          vals.push(H.map(function () { return ''; }));
          i = vals.length - 1;
          index[id] = i;
        } else if (i < existing) {
          dirty[i] = true;
        }
        Object.keys(op.row).forEach(function (k) {
          var c = H.indexOf(k);
          if (c >= 0) vals[i][c] = op.row[k] == null ? '' : String(op.row[k]);
        });
      } else if (op.type === 'delete') {
        var j = index[String(op.id)];
        if (j !== undefined) {
          vals[j] = null;
          delete index[String(op.id)];
          deleted = true;
        }
      }
    });

    if (deleted) {
      // Rewrite the whole table so rows stay contiguous.
      var rows = vals.filter(function (r) { return r !== null; });
      if (existing) sh.getRange(2, 1, existing, width).clearContent();
      if (rows.length) writeRows_(sh, 2, rows, width);
      return;
    }
    Object.keys(dirty).forEach(function (k) {
      var i = Number(k);
      writeRows_(sh, i + 2, [vals[i]], width);
    });
    var appended = vals.slice(existing);
    if (appended.length) writeRows_(sh, existing + 2, appended, width);
  });
}

function writeRows_(sh, startRow, rows, width) {
  var range = sh.getRange(startRow, 1, rows.length, width);
  range.setNumberFormat('@'); // store as plain text so Sheets doesn't reformat dates/numbers
  range.setValues(rows);
}

/** Run once from the editor to create the tabs and check permissions. */
function setup() {
  ensureSchema_(SpreadsheetApp.getActiveSpreadsheet());
}
