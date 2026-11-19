# Taskboard

A Trello-style task manager with Jira-style issue tracking. It runs on your own computer and stores all data in a Google Sheet.

- **Boards → lists → cards** with drag-and-drop for cards and lists
- **Jira-style issues**: keys (`PROJ-12`), type (Task/Bug/Story/Epic/Subtask), priority, assignee, reporter, due date, story points, labels, epics
- Checklists, comments, and a **full change history** for every issue
- Board, Table (sortable), and Activity views; filters and search
- WIP limits per list, archive/restore, team members
- Every change is written to the sheet. If the sheet can't be reached, changes are queued on disk and retried.
- Edits made directly in the sheet show up in the app within about 30 seconds.

Requires **Node.js 18+**. No `npm install` is needed because there are no dependencies.

---

## 1. Connect the Google Sheet (one time, about 5 minutes)

1. Open the spreadsheet → **Extensions → Apps Script**.
2. Delete what's in `Code.gs`, then paste in the full contents of [`apps-script/Code.gs`](apps-script/Code.gs).
3. On the line `var TOKEN = '...'`, replace the value with a long random secret. To generate one, run this in Terminal:
   ```
   openssl rand -hex 24
   ```
4. Click **Save**. Then choose `setup` in the function dropdown and click **Run**. Approve the permission prompt (*Advanced → Go to project* if Google warns that the app is unverified, which is normal for your own script). This creates the tabs `Boards`, `Lists`, `Cards`, `Comments`, `Checklist`, `Activity`, and `Members`.
5. **Deploy → New deployment →** gear icon → **Web app**
   - Execute as: **Me**
   - Who has access: **Anyone** (requests still have to include your secret token)
   - Click **Deploy** and copy the **Web app URL** (it ends in `/exec`).

## 2. Configure and run

```bash
cd "Task manager"
cp .env.example .env
# edit .env: set APPS_SCRIPT_URL to the URL from step 5, and SHEET_TOKEN to the same secret as TOKEN
npm start
```

Open **http://localhost:4000**.

If `APPS_SCRIPT_URL` is empty, the app runs in **local mode** and stores data in `data/db.json`. The first time you connect an empty sheet, anything you created in local mode is copied into it automatically.

To share with your team on the same network, set `HOST=0.0.0.0` and have them open `http://<your-computer-ip>:4000`.

**Same-origin writes.** The API refuses changes sent by another website open in your browser, so a page you visit can't edit your cards through localhost. The Taskboard UI, Ultron and command-line tools such as `curl` are unaffected.

**Tests.** `npm test` starts an isolated server in local mode with a temporary data folder (`TASKBOARD_DATA_DIR`) and checks the API. It never touches your sheet or `data/`.

---

## How data is stored

Each tab is a table, and row 1 holds the column names.

| Tab | What it holds |
|---|---|
| Boards | id, key, name, description, seq (last issue number), timestamps |
| Lists | the columns of each board (statuses), with order and WIP limit |
| Cards | the issues, with all their fields |
| Comments | comments on issues |
| Checklist | checklist items on issues |
| Activity | change history: who changed what, from what, to what, and when |
| Members | team members |

You can edit cells in the sheet directly (for example, retitle a card or change an assignee), and the app picks up the change on its next sync. Don't change the `id` columns. You can add your own extra columns; the app ignores them and keeps them.

## Ultron's lane

Ultron's own work shows as a lane below your lists on every board: one ticket per agent task, tagged with its agent
(`agent:<name>`), in six stages: Backlog, To Do, In Progress, In Review, Blocked, Done. The lane is a board of its own
(key `ULT`; set `ULTRON_LANE_KEY` to change it), so it is stored in the same Sheet tabs and your boards, lists and cards
are never moved or changed by it. Click a lane ticket to open it. `GET /api/lane` returns the lane as columns.
No trace or run detail is ever written here: Ultron keeps those on its own machine.

## Updating the Apps Script

After you change `Code.gs`, go to **Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy**. This keeps the same URL.

## Troubleshooting

The sync badge in the top bar shows the current state. Hover over it for details, or click it to sync now.

| Message | Fix |
|---|---|
| `Unauthorized: token does not match` | `SHEET_TOKEN` in `.env` must exactly match `TOKEN` in Code.gs. Redeploy after editing Code.gs. |
| `Set TOKEN in Code.gs and redeploy` | You haven't replaced the placeholder token yet. |
| `non-JSON reply` | The URL is wrong, or "Who has access" isn't set to **Anyone**. Use the `/exec` URL, not `/dev`. |
| Changes made in the sheet don't appear | Wait for `SYNC_INTERVAL_SECONDS`, or click the sync badge. |

Nothing is lost while the sheet is unreachable. Pending changes are kept in `data/pending.json` and sent once the connection works again.

## Keyboard shortcuts

`/` search · `Esc` close or cancel · `Enter` add card · `⌘/Ctrl+Enter` save comment
