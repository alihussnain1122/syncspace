# SyncSpace

SyncSpace is a collaborative code editor that runs in the browser. Members of a
workspace can open the same file and edit it at the same time. Each person sees
the others' named, color-coded cursors and selections, and concurrent edits
merge without overwriting anyone's work.

Phase 1 provides the foundation. It includes local accounts, workspaces and
membership, a file explorer, Monaco editing with tabs, real-time sync built on
Yjs, presence, and MongoDB persistence with an accurate save indicator.

- Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Decisions: [docs/DECISIONS.md](docs/DECISIONS.md)
- Phase 1 report: [docs/PHASE_1_REPORT.md](docs/PHASE_1_REPORT.md)

## Stack

| Layer | Technology |
| --- | --- |
| Frontend | Next.js 16 (App Router, JavaScript), React 19, Tailwind CSS 4, Monaco Editor |
| Collaboration | Yjs, y-monaco, y-protocols (sync and awareness), y-websocket client |
| Backend | Node.js, with one process serving Next.js, the Express API (`/api`) and a `ws` WebSocket server (`/collab`) |
| Database | MongoDB 7 (users, sessions, workspaces, memberships, files, Yjs updates) |
| Tests | Vitest (unit, integration with in-memory MongoDB, React Testing Library), Playwright (two-browser E2E) |

## Prerequisites

- Node.js 20.9 or newer (developed on Node 24)
- npm 10 or newer
- MongoDB **running as a replica set** (transactions need one; the server refuses to start against a standalone `mongod` and prints how to fix it), through either option:
  - Docker Desktop, using the included `docker-compose.yml` (a single-node replica set `rs0`, initiated automatically), or
  - an existing local `mongod` started with `--replSet rs0` (or `replication.replSetName: rs0` in `mongod.conf`) and initiated once with `mongosh --eval "rs.initiate()"`; set `MONGODB_URI` if it lives elsewhere

> **Docker status:** `docker compose config` validates the compose file, but the
> full `npm run db:up` startup (pulling `mongo:7` and running the container) has
> **not** been verified: on the development machine the image download stalled
> (see `docs/PHASE_2_REPORT.md`). The same replica-set flags, init logic and
> connection string were verified against a real `mongod` 8.3 binary. If Docker
> is unavailable or slow, use an existing local MongoDB replica set instead.

The automated tests don't need Docker. They start an in-memory single-node
replica set through `mongodb-memory-server`, which downloads a MongoDB binary
on the first run.

## Setup

```bash
npm install
cp .env.example .env        # Windows PowerShell: Copy-Item .env.example .env
npm run db:up               # starts a MongoDB 7 replica set (rs0) in Docker on 127.0.0.1:27017 (not verified; see above)
# or, with an existing replica set: set MONGODB_URI in .env, e.g.
# MONGODB_URI=mongodb://127.0.0.1:27017/syncspace?replicaSet=rs0
```

`.env.example` lists every variable. The defaults work for local development.

`npm install` (and `npm ci`) also applies [`patches/yjs+13.6.33.patch`](patches/yjs+13.6.33.patch) through `patch-package`. It fixes a Yjs `UndoManager` bug that made undo leave text behind or delete another user's text (upstream [yjs#806](https://github.com/yjs/yjs/issues/806), fix from [yjs#810](https://github.com/yjs/yjs/pull/810)). The install fails if the patch can't be applied, and `tests/unit/yjs-undo-patch.test.js` fails if it is missing. Remove the patch only after upgrading to a Yjs release that contains the fix; details in [docs/PHASE_2_REPORT.md](docs/PHASE_2_REPORT.md#m3-yjs-undomanager-patch-yjs806-yjs810).

| Variable | Default (dev) | Notes |
| --- | --- | --- |
| `MONGODB_URI` | `mongodb://127.0.0.1:27017/syncspace?replicaSet=rs0` | Required in production |
| `PORT` | `3000` | |
| `APP_ORIGIN` | `http://localhost:3000` | The API and WebSocket server reject writes and upgrades from any other origin. Required in production |
| `SESSION_TTL_DAYS` | `7` | |
| `COOKIE_SECURE` | `false` in dev, `true` in prod | Production refuses `false` |
| `ALLOW_REGISTRATION` | `true` in dev, `false` in prod | Enforced by the API (`POST /api/auth/register` returns 403 when disabled; sign-in is unaffected). Set `true` explicitly to allow sign-ups in production. Any value other than `true`/`false` is rejected at startup |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`; anything else is rejected at startup. Server logs are one JSON object per line on stdout (`time`, `level`, `msg`, `event`, context). Cookies, tokens, passwords, sessions, document text, awareness data, Yjs updates and email addresses are redacted |
| `TRUST_PROXY` | `false` | `true` only behind your own reverse proxy: its `X-Request-Id` is then reused (if well formed) instead of a generated id. Every response echoes the id in `X-Request-Id`, and each HTTP request and WebSocket upgrade writes one access-log line (route pattern, status, duration; never raw paths or query strings) |
| `METRICS_TOKEN` | unset | Enables `GET /api/metrics` (Prometheus text format) for requests with `Authorization: Bearer <token>`; at least 16 characters. Unset, or a missing or wrong token, returns 404. Labels never contain ids |
| `MAX_FILE_TEXT_CHARS` | `1000000` | Largest file, in characters (UTF-16 code units). An edit that could exceed it is refused before it is applied: that tab becomes read-only and shows "Too large — not saved"; everyone else keeps editing. A warning appears at 90% |
| `BACKUP_DIR` | `backups` | Where `npm run db:backup` writes dumps and where very large orphan reports are written |
| `MAX_FILE_STATE_BYTES` | `8388608` (8 MiB) | Largest encoded document state; at most 12 MiB so a compacted file always fits in one MongoDB document. Files that were already larger stay readable and accept deletions, but refuse growth (they are never truncated) |

## Run

```bash
npm run dev                 # development mode: http://localhost:3000
```

```bash
npm run build               # production build
npm start                   # production server (needs MONGODB_URI and APP_ORIGIN; serve over HTTPS)
```

One command starts everything: the frontend, the REST API and the WebSocket
server all share one port. If MongoDB is down, the app still starts. The UI
then reports "database unavailable" and reconnects once MongoDB is back.

## Try it with two users

1. Start MongoDB (`npm run db:up`, or an existing local MongoDB) and the app (`npm run dev`). Registration is open by default in development; with `NODE_ENV=production` set `ALLOW_REGISTRATION=true` to sign up the two users.
2. **Alice**: open `http://localhost:3000` in a normal window. Choose **Create an account** and sign up as Alice.
3. **Bob**: open a private/incognito window, or another browser, so the cookies are separate. Register as Bob.
   - Bob must **verify his email address** before anyone can add him to a workspace (see "Verified identity" below). Locally, the quickest way is the operator command: `npm run admin:verify-email -- --email bob@example.com --reason "local testing" --operator dev`. With `MAIL_TRANSPORT=dev-outbox` in `.env`, Bob can instead click **Send verification email** on his workspace list and open the link from the file written to `.dev-outbox/`.
4. As Alice, create a workspace. The IDE opens with `README.md`.
5. As Alice, click **Members** in the top bar and add Bob's email, then click **Add**.
   - Command-line alternative (development only): `npm run dev:add-member -- --email bob@example.com --workspace "My workspace"`
   - Or invite him instead: **Members → Invite by email**, then open the link as Bob (see "Invitations" below).
6. As Alice, click **New file** in the Explorer, type `app.js` and press Enter.
7. As Bob, reload the workspace list, open the workspace and click `app.js`.
8. Type in both windows. Edits appear immediately on both sides. Each window shows the other person's colored cursor with a name label, and their avatar appears in the top bar.
9. Type at the same spot in both windows at once. Both windows end up with the same text, and both people's input is kept.
10. Reload either window. The content comes back from MongoDB.
11. Test going offline: in Bob's DevTools, open **Network** and set it to **Offline**. Keep typing; the status changes to *Offline*. Meanwhile Alice keeps typing. Switch Bob back to **No throttling**. Both edits merge and the status returns to *Saved*.
12. Test access control: register a third user and paste Alice's workspace URL. You get *Workspace unavailable*, and the server refuses the WebSocket connection.

### Moving around

- **Ctrl/⌘ + P** — *Go to file*: type any part of a file's name or path (letters in order, e.g. `utl` finds `src/lib/util.js`), ↑/↓ to choose, Enter to open. Open files are listed first.
- **Ctrl/⌘ + Shift + P** — *Command palette*: every IDE command (new file or folder, rename, move or delete the open file, close it, sidebar, members, trash, shortcuts, all workspaces). Commands a viewer can't use are not listed. Firefox reserves Ctrl+Shift+P for a private window; there, use the *Keyboard shortcuts* list or the buttons.
- **Ctrl/⌘ + Shift + F** — *Search in files*: the sidebar switches to **Search** (the **Explorer / Search** buttons at its top switch back). Type to search the saved text of every file in the workspace (literal, not case-sensitive); results list each file with its matching lines. ↓ moves into the results, ↑/↓ between them, Enter opens the file with the match selected; Esc returns to the box. Results are a snapshot: press Enter in the box to search again. Text appears in search within about 2 seconds of *Saved*. Viewers can search and open files read-only.
- **Move** a file or folder with the **Move…** button on its row in the Explorer (or *Move the open file…* in the palette), then pick the destination folder. A folder moves with everything in it, open files stay open and keep syncing, and other members see the new place immediately. Moving into the folder's own subfolders, into a folder being deleted, or onto a name already used there is refused.

### Status indicator

The top bar and status bar show the active file's state:

| State | Meaning |
| --- | --- |
| Connecting… | First connection attempt |
| Syncing… | Connected; loading the current document |
| Saving… | This browser has changes that MongoDB hasn't confirmed yet |
| Saved | Everything this browser knows about is stored in MongoDB |
| Reconnecting… | Connection lost; local edits are kept and sync when the connection returns |
| Offline | The browser is offline |
| Error | No access, file deleted, signed out, database unavailable, or saving is failing (the server keeps retrying) |

## Tests

```bash
npm test                    # Vitest: unit, integration (real server + in-memory MongoDB replica set), frontend
npm run lint                # ESLint (next/core-web-vitals)
npx playwright install chromium   # first time only
npm run test:e2e            # Playwright: two-browser collaboration + responsive layout (starts its own server + in-memory MongoDB replica set)
```

The first test run needs a MongoDB binary. On Windows the official archive is ~925 MB; `npm run test:fetch-mongod` downloads only `mongod.exe` from it (~33 MB, CRC-32 verified, retried in 2 MB chunks) into the cache mongodb-memory-server uses. To use an existing MongoDB replica set (local install, or the docker compose service) instead:

```bash
npm run test:fetch-mongod   # Windows only; elsewhere the library's own download is small
npm run db:up               # or skip this and point at any running replica set
TEST_MONGODB_URI=mongodb://127.0.0.1:27017/?replicaSet=rs0 npm test          # each run uses fresh, uniquely named databases
E2E_MONGODB_URI=mongodb://127.0.0.1:27017/?replicaSet=rs0 E2E_CHANNEL=chrome npm run test:e2e   # E2E_CHANNEL=chrome uses installed Chrome
```

Tests use MongoDB 8.3 by default; docker compose runs MongoDB 7. To run the suite on MongoDB 7: `MONGOMS_VERSION=7.0.41 npm run test:fetch-mongod`, then `MONGOMS_VERSION=7.0.41 npm test`.

**Current verification status:** lint, production build and all 115 Vitest tests (76 unit/frontend + 39 integration against a real `mongod` via mongodb-memory-server) pass locally, and both Playwright specs (two-browser collaboration, responsive layout at 1440/1024/768/390 px) pass against the production build. Phase 1 results (including 3 of 3 dev-server E2E runs) are in [docs/PHASE_1_REPORT.md](docs/PHASE_1_REPORT.md). The Docker startup path (`npm run db:up`) has not been verified; only `docker compose config` was checked.

### Database migrations

Schema migrations (`server/migrations/`) run automatically at startup, **before** the server listens, and are recorded in the `schema_migrations` collection. If one fails, startup stops with a logged error. Operators can run them manually with `npm run db:migrate` (`node scripts/migrate.js --dry-run` lists pending migrations without applying them). Because migrations exist, startup waits for MongoDB (up to 60 s) before listening.

Migrations that change stored data (currently M-006, which marks orphaned history) **refuse to run without a backup newer than 24 hours**, so the server will not start on an existing database until you take one (`npm run db:backup`, or `node scripts/migrate.js --backup <path-to-your-own-dump>`). A database with no users and no files (a fresh install) is exempt.

### Backup and restore

Requires the [MongoDB Database Tools](https://www.mongodb.com/docs/database-tools/) (`mongodump`, `mongorestore`; or set `MONGODUMP_PATH` / `MONGORESTORE_PATH`).

```bash
npm run db:backup                      # mongodump --archive=backups/syncspace-<time>.gz --gzip, then records a backup marker
# Restore: stop the app first; this REPLACES the database with the dump
mongorestore --uri "$MONGODB_URI" --drop --archive=backups/syncspace-<time>.gz --gzip
```

The connection string is passed to the tools in a temporary file readable only by you, never on the command line. `npm run db:backup` first checks that MongoDB answers within 5 s (mongodump itself can hang for minutes on an unreachable server) and removes a partial archive if the dump fails. Dumps contain user data: `backups/` is git-ignored; store them like the database itself.

To check a dump without touching the live database, restore it under another database name and compare:

```bash
mongorestore --uri "mongodb://127.0.0.1:27017/?replicaSet=rs0" --archive=backups/syncspace-<time>.gz --gzip \
  --nsFrom='syncspace.*' --nsTo='syncspace_verify.*'
```

`npm run test:backup` runs the automated acceptance check (backup with `scripts/backup.js`, restore into a fresh database, compare every collection, index and file text, failure cases). It does not search `PATH`: set `MONGODUMP_PATH` / `MONGORESTORE_PATH`, or extract the [Database Tools](https://www.mongodb.com/try/download/database-tools) under `node_modules/.cache/mongodb-tools/<version>/bin`. CI runs it on every push with a pinned, checksum-verified copy.

### Verified identity and email

Before someone can be **added to a workspace by another person**, their account needs a verified email address. This is checked in one place (`grantMembership`) for the Members dialog, invitation acceptance and `scripts/add-member.js`; ownership transfer will use the same check when it ships. An unverified account gets `409 email_unverified`, and the Members dialog shows the reason and an **Unverified** badge.

**Existing accounts and memberships are not affected.** All Phase 1 accounts start unverified, and no membership or role is revoked or changed by any migration or by this rule. Unverified users keep signing in, opening and editing their workspaces exactly as before. They see a banner, "Verify your email to be added to new workspaces", and need to verify only before someone adds them somewhere new. Creating your own workspace never needs verification. Migration M-008 records how many unverified accounts hold memberships (counts only) in `migration_reports`.

An address is verified in one of two ways, and each writes one durable `audit_events` record (no tokens, token hashes or IP addresses) in the same transaction:

- **By email** (`MAIL_TRANSPORT=smtp`): the user clicks **Send verification email** on the workspace list and opens the link while signed in to the same account. Links work once, expire after 24 hours and are stored only as hashes; each account can request 5 an hour. Any SMTP server works (`SMTP_URL`, `MAIL_FROM`; see `.env.example`). Plain `smtp://` to another host requires STARTTLS in production.
- **By an operator** (any deployment, including one without mail), after confirming the address out of band. This needs shell access to the server; there is no web route for it:

  ```bash
  npm run admin:verify-email -- --email <address> --reason "<how you confirmed it>" --operator <your name or label>
  npm run admin:audit -- --user <address>     # read an account's verification records
  ```

Without a mail transport (`MAIL_TRANSPORT=none`, the default), the banner tells users to ask an administrator. `MAIL_TRANSPORT=dev-outbox` writes messages to `.dev-outbox/` for local testing and is refused in production. Mail is never logged: log lines say only that a message was sent or failed.

### Invitations

Owners invite people who don't have an account yet, or who should join by email, from **Members → Invite by email**:

- An invitation is for **one email address** (compared after trimming and lowercasing) and one role (editor or viewer). Only someone **signed in with exactly that address, after verifying it**, can accept. Opening the link never verifies an address by itself.
- It works **once** and **expires after 7 days**. A new invitation to the same address replaces the pending one. The owner can **Revoke** a pending invitation, and see each one's status (pending, expired, accepted, revoked).
- **Delivery.** With mail configured, SyncSpace emails the link (**Send it by email**), or shows it once for the owner to share (**Give me a link to share**). Only a hash of the link's token is stored, so a lost link can't be shown again: use **Email it** / **Resend** (sends a new link; older ones stop working) or **Invite again** once it has expired.
- The link opens `/invite`, which shows the workspace, the inviter, the role and a masked address (`b•••@example.com`). The invitee signs in or creates an account, verifies the address if needed, and presses **Accept invitation**. Accepting with another account, or before verifying, is refused **without using up the invitation**. Someone who is already a member gets "already a member", and the invitation stays usable.
- **Closed registration.** When `ALLOW_REGISTRATION=false`, an invitation still lets its invitee register, but only with the invited address (anything else gets the usual "Registration is disabled", and no account is created). The new account starts unverified, like any other.
- The link's token travels only in the URL fragment and in request bodies, never in a URL the server sees, and is never logged. Creating, previewing and accepting invitations are rate limited.

**Without mail (`MAIL_TRANSPORT=none`, operator-assisted).** Invitations are always "a link to share", and both sides are told what happens next:

1. The owner creates the invitation and sends the link to the person through any channel they trust.
2. The invitee opens it and signs in, or registers with the invited address (also when registration is closed). The page tells them an administrator must verify their address.
3. The administrator confirms the address out of band and runs `npm run admin:verify-email -- --email <address> --reason "<how you confirmed it>" --operator <name>`. This writes an audit record.
4. The invitee opens the link again (or presses **Check again**) and accepts.

### Ownership transfer

A workspace has exactly one owner. The owner can hand it to another member from **Members → Make owner**:

- The new owner must already be a member and have a **verified email address** (the button is disabled for unverified members, and the server refuses them with "verify first").
- Each account can own at most **100 workspaces**, deleted ones included until they are purged. If the new owner is already at the limit, the transfer is refused with a message saying so, and nothing changes.
- The previous owner becomes an **editor**. Both see their new role immediately in open tabs. Only the new owner can transfer it back.
- The transfer is all or nothing: the workspace owner and both roles change in one database transaction, and it is recorded in the audit log under the new owner (`npm run admin:audit -- --user <their email>`). Deleting, restoring and purging a workspace are recorded under the owner who deleted it. Concurrent transfers never leave two owners.

### Deleting and restoring workspaces

The owner deletes a workspace from **Members → Delete workspace…** (typing its name to confirm). To leave a workspace you own without deleting it, make someone else the owner first.

- Every member loses access immediately: open tabs close with "Workspace deleted", the workspace disappears from everyone's list, and no one can join, edit or accept an invitation to it. Edits the server received before the deletion are kept.
- For **30 days** the owner sees it under **Deleted workspaces** on the workspace list and can **Restore** it, with all members, roles, files, trash, history and pending invitations as they were.
- After 30 days the background sweeper deletes it permanently: files, their history, invitations and memberships. Deletion, restore and the sweeper cannot run over each other: exactly one of them wins, and a deletion interrupted by a restart is finished by the sweeper.
- Back up first if you might need a workspace after its 30 days (see "Backup and restore"). Deleted workspaces are included in backups and keep their state when restored.

### Orphaned history

History rows whose file record is missing (left by Phase 1) are **marked, never deleted automatically**: migration M-006 and the lifecycle sweeper add `orphan: { detectedAt, runId }`, write a report to `migration_reports`, and expose `doc_updates_orphan_rows` in `/api/metrics`. Permanent cleanup is a separate, manual step that needs its own approval for each run:

```bash
node scripts/purge-orphaned-history.js --run <runId> --confirm <runId> [--dry-run]
```

It deletes only rows marked by that run whose file is still missing (rechecked at deletion time), requires a backup newer than 24 hours, and writes its own report.

### Search index

Search reads a derived collection, `search_index` (one entry per file with history: its saved text, a SHA-256 of it, and the id of the newest history row it reflects). The server keeps it current as files are saved; history (`doc_updates`) stays the source of truth and is never written by search tools. Migration M-007 creates the index and builds the entries at first startup. `SEARCH_INDEX=off` turns indexing off; the search API then answers `{ status: 'unavailable' }`.

Rebuild (safe while the server runs; nothing is dropped, and an entry is never replaced by an older one):

```bash
npm run search:rebuild                                   # whole database
node scripts/rebuild-search-index.js --workspace <id>    # one workspace
node scripts/rebuild-search-index.js --force             # recompute entries that look current too
```

Progress lines (`search.rebuild_progress`) and the final `search.rebuild_done` line carry counts only (`files`, `written`, `current`, `skipped`, `noHistory`, `gone`, `orphansRemoved`, `errors`). If a rebuild is interrupted, run it again: entries already current are skipped. Exit code 1 means some files failed (their ids are in `search.rebuild_file_failed` lines); re-run to retry.

Check (read-only unless `--repair`):

```bash
npm run search:check                                         # JSON report to stdout
node scripts/check-search-index.js --deep --out report.json  # also rebuild each file's text from history and compare
node scripts/check-search-index.js --repair                  # rewrite only the bad entries of the derived index
```

The report lists `missing`, `stale`, `ahead`, `corrupt`, `workspace_mismatch`, `content_mismatch` (`--deep`) and `orphan` entries by file id, with counts; it never contains file text. Exit code 0: no issues (or all repaired); 2: issues remain; 1: the check failed. To verify a rebuild, run `npm run search:check -- --deep` and expect `"issueCount": 0`. The server also runs a repairing check every 30 minutes (it leaves files open in a live room to the live indexer). Metrics: `search_index_writes_total`, `search_queries_total`, `search_verifier_runs_total`.

### Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push to `main` and every pull request: lint, all Vitest suites, the production build, and the Playwright E2E against the production build (Chromium on Ubuntu). The dev-server E2E runs nightly and on demand (*Run workflow* in the Actions tab). No secrets are needed.

After Vitest, `node scripts/ci/check-vitest-report.js <report.json>` reads Vitest's JSON report and fails the build if no tests were executed, any test or test file failed, or any test was skipped. That catches runs that exit successfully without testing anything. Reproduce it locally with:

```bash
npx vitest run --reporter=default --reporter=json --outputFile.json=vitest-report.json
node scripts/ci/check-vitest-report.js vitest-report.json
```

| Suite | Location | Covers |
| --- | --- | --- |
| Yjs collaboration | `tests/unit/yjs-collab.test.js` | Replica sync, concurrent and same-position inserts, duplicate delivery, offline merge, compaction |
| Caret anchoring | `tests/unit/caret-anchoring.test.js` | Simultaneous typing at one spot stays contiguous and converges across timings and tie-break orders |
| Awareness | `tests/unit/awareness.test.js` | Identity and cursor propagation, departure cleanup, server-enforced identity |
| Save status | `tests/unit/snapshot.test.js`, `status-and-validation.test.js` | Accurate Saved logic (including deletions), state mapping, input validation |
| API and authorization | `tests/integration/api.test.js` | Auth, cookies, CSRF and origin checks, membership checks, path traversal, database outage |
| Realtime | `tests/integration/collab.test.js` | Scenarios A–F, presence, room authorization, revocation, persistence, restart, crash after Saved, reconnect |
| Frontend | `tests/frontend/*.test.jsx` | IDE shell, explorer, tabs, status states, error states |
| Configuration | `tests/unit/config.test.js` | Registration default per environment, explicit override, invalid values rejected |
| Registration policy | `tests/integration/api.test.js` | Server enforces disabled registration (403) while sign-in keeps working |
| E2E | `tests/e2e/collab.spec.js` | Two real browsers: invite, edit both ways, concurrent typing, remote cursor label, presence, reload, non-member rejection |
| Search | `tests/integration/search.test.js`, `tests/unit/search-query.test.js`, `tests/e2e/search.spec.js` | Live indexing, conditional writes, rename/move/trash/restore/purge, drain and purge races, API authorization, isolation, validation, limits, rebuild (byte-identical history, interruption), checker and verifier, search panel |
| Responsive E2E | `tests/e2e/responsive.spec.js` | 1440/1024/768/390 px: no overflow, usable editor width, controls on screen, dialogs fit, mobile Explorer drawer keyboard behavior |

## Project layout

```
server.js                 entry: Next + API + WebSocket on one port
server/
  config.js db.js create-server.js
  http/app.js             REST API
  services/               auth, workspaces/files (authorization lives here)
  collab/                 WebSocket server, rooms, persistence, awareness sanitizing
  search/                 search index: live indexer, rebuild and checker, query (M5)
src/
  app/                    Next.js routes (/, /login, /register, /w/[workspaceId])
  components/             IDE UI (TopBar, FileExplorer, EditorTabs, MonacoHost, ...)
  lib/collab/             FileSession/WorkspaceSession, status logic, React hooks
  lib/monaco/             Monaco setup (local bundle, workers, theme)
  shared/                 code shared by client and server (protocol, validation, ...)
tests/                    unit, integration, frontend, e2e
scripts/add-member.js     development helper
```

## Privacy

People in a workspace see your edits as you make them, plus your cursor
position and text selection while you have a file open. Presence is kept only
in memory and is never saved. Document contents are stored in MongoDB. Typing
isn't recorded beyond the document's edit history, which Yjs needs to merge
changes.

## Security notes

- Passwords are hashed with scrypt. Session tokens are random, stored hashed, and sent in an httpOnly, SameSite=Lax cookie (Secure with the `__Host-` prefix in production).
- Every API call and every WebSocket upgrade checks the session and workspace membership on the server. Room names are only lookup keys.
- Removing a member, deleting a file, or logging out disconnects the affected live sockets immediately.
- Deleting a file or folder moves it to the trash (Phase 2). Before the rooms close, new connections are fenced, further edits are dropped, and edits already accepted are flushed, so nothing acknowledged is lost. Concurrent deletes, renames, moves and creates inside a folder being deleted are resolved by conditional updates: the loser gets `409`. Moves in one workspace run one at a time, so two moves can never combine into a folder cycle.
- **Trash:** members restore items from **Trash** in the top bar (a clashing name becomes `name (restored)`). Only the owner can delete items forever. Trash older than 30 days is purged automatically by a sweeper that also finishes any deletion or purge interrupted by a crash.
- Each user's name and color in presence come from the server, so they can't be spoofed.
- **Search** returns only active files of a workspace the caller belongs to: every hit is joined to that workspace's active files when the query runs, whatever the index holds. Results carry file ids, paths, positions and a short line preview; search text is never logged (query strings are not in access logs), and searches are rate-limited per account.
- Self-registration is off by default in production (`ALLOW_REGISTRATION`), enforced by the API.
- Login and registration are rate limited, and request bodies are size limited. Error responses never include stack traces or database details.
