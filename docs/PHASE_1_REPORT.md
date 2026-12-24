# Phase 1 report: collaborative IDE foundation

SyncSpace Phase 1 is a browser IDE in which workspace members edit the same files in real time, with named cursors, presence and MongoDB persistence. This report summarizes what was built, how it was verified, and what remains unverified. Repository: https://github.com/alihussnain1122/syncspace

## Architecture and key decisions

Detailed references: [ARCHITECTURE.md](ARCHITECTURE.md) (modules, data model, authorization, WebSocket lifecycle, Yjs sync, persistence, client status model) and [DECISIONS.md](DECISIONS.md) (D1–D15 with reasons and trade-offs).

- **One Node process, one port** (D1): `server.js` serves Next.js 16 (App Router, JavaScript), the Express 5 REST API under `/api`, and a `ws` WebSocket server under `/collab`.
- **One transport for collaboration** (D2): the y-websocket client protocol (sync + awareness) plus three small SyncSpace messages: the persisted snapshot (for the save indicator), persistence status, and file-tree changes. One `Y.Doc` with one `Y.Text` per file, bound to Monaco with y-monaco. No polling, no full-document replacement, no last-write-wins.
- **Persistence** (D3, D4): Yjs updates go to an append-only `doc_updates` collection and are compacted. "Saved" is shown only when the server's persisted snapshot covers the client's state vector and delete set.
- **Security** (D5–D8): opaque random session tokens hashed at rest in an httpOnly cookie; scrypt password hashes; origin + JSON-body checks instead of CSRF tokens; every REST call and WebSocket upgrade checks session and membership server-side, and ids from the client are lookup keys only (workspace ids come from stored records). Unknown and forbidden ids both return 404.
- **Scope limits** (D9–D15): MongoDB driver without an ODM, no Redis (single instance), workspace presence channel, Monaco bundled locally, one model per open tab, tests on mongodb-memory-server, JavaScript only.

## Implemented features

**Application and IDE shell**
- Next.js 16 App Router (JavaScript), Tailwind 4, dark charcoal theme with one restrained accent color, and visible keyboard focus.
- Top bar: SyncSpace logo, workspace name, connection and save status, avatars of online collaborators, Members dialog, and account menu (all workspaces, sign out).
- Explorer: folder tree with expand/collapse, collapse all, new file and new folder (at the root or inside the focused folder), inline rename (F2), and delete (Delete key) with a confirmation that shows how many items are inside. It supports full keyboard navigation (ARIA treeview), shows colored dots for collaborators who have a file open, refreshes live when anyone changes the tree, and has loading, error and empty states. The sidebar collapses with Ctrl/⌘+B.
- Editor: Monaco bundled locally (no CDN) with web workers, syntax highlighting for about 30 languages detected from the file extension, a custom dark theme, line numbers, multiple tabs (active tab underlined, unsaved/error dot, middle-click or Alt+W to close, Alt+1…9 to switch, arrow-key navigation), cursor and scroll position kept per tab, open tabs restored per workspace, and a keyboard shortcuts dialog.
- Status bar: detailed save status, who else is in the file, line/column/selection, language, encoding.
- Responsive layout, checked at 1440, 1024, 768 and 390 px. From 768 px up, the Explorer is an inline sidebar. Below 768 px it is a modal drawer: focus moves into it, Tab is trapped, Escape or the backdrop closes it, focus returns to the toggle, and it closes after a file is opened. On narrow screens the top bar hides secondary text (wordmark, status label, "Members" label) behind accessible names, shows at most 3 avatars plus a "+n" count while the group's label still names everyone, and never overflows. The tab strip scrolls the whole active tab (including its close button) into view, also after a resize. Dialogs are capped to the viewport and scroll inside.
- Every visible control works. Ctrl/⌘+S doesn't fake a save; it shows the real save state and explains that saving is automatic.

**Authentication and workspaces**
- Register, log in, log out, and a profile endpoint (`/api/auth/me`). Self-registration is on by default in development and **off by default in production**; `ALLOW_REGISTRATION=true` enables it explicitly and any value other than `true`/`false` stops startup. The API enforces it (`POST /api/auth/register` returns 403 `registration_disabled`); login is unaffected, and the sign-up page shows a notice instead of the form. Passwords are hashed with scrypt. Session tokens are random, stored hashed, and sent in an httpOnly, SameSite=Lax cookie (Secure with the `__Host-` prefix in production). Sessions expire through a TTL index.
- Workspace creation (seeded with a welcome `README.md`), listing, and owner/editor membership. The owner adds members by email. The owner can remove members; members can leave. A command-line `dev:add-member` script is available for development.
- File and folder records live in MongoDB with unique names per folder, validated names, and recursive delete.

**Real-time collaboration**
- One Y.Doc and one Y.Text per file. Monaco is bound to it with y-monaco. There is a single WebSocket transport using the y-websocket protocol, plus three SyncSpace message types.
- Yjs Awareness carries presence: server-enforced name, stable color per user id, and cursor and selection. Remote cursors are colored 2 px bars with name labels and tinted selections; your own cursor stays Monaco's standard caret.
- A workspace-level presence channel shows who is online and which file they have open, and pushes file-tree changes.
- Presence is cleaned up on leave, on a dropped socket, and on tab switch. Background tabs stay connected, so edits made offline are not lost.

**Persistence**
- Yjs updates are batched into an append-only log in MongoDB and compacted after 100 writes. Compaction inserts the merged update first, then deletes the old rows, so a crash in between is safe.
- A room's stored state is restored before the WebSocket upgrade completes. Rooms are created once even when several clients join at the same moment. The editor stays read-only until the first sync.
- "Saved" is shown only after MongoDB has acknowledged the write. The check covers both the state vector and the delete set.
- Failed writes are put back in the queue and retried with backoff, and clients see "Not saved" in the meantime. Rooms with unsaved data stay in memory instead of being dropped. A graceful shutdown flushes every room.
- The server keeps running while MongoDB is down and reconnects on its own once it is back (health monitor plus client replacement).

**Security**
- Every REST route checks membership on the server. Unknown and unauthorized ids both return 404. Workspace ids are always taken from the stored file record, never from the client.
- WebSocket upgrades are checked for origin, session and membership before they complete. Bad room names get 404.
- Removing a member, deleting a file, logging out, or a session expiring closes the affected live sockets immediately.
- Writes must come from the app's own origin with a JSON body (CSRF protection). Login and registration are rate limited. Request bodies are limited to 32 KB and WebSocket frames to 4 MB. Responses carry security headers, and error messages are safe (no stack traces or database details).

## Testing with two browser sessions

Full walkthrough: [README, "Try it with two users"](../README.md#try-it-with-two-users). In short:

1. Start MongoDB (Docker `npm run db:up`, or an existing local MongoDB via `MONGODB_URI`) and run `npm run dev`.
2. Open `http://localhost:3000` in a normal window and register **Alice**; open a private window (separate cookies) and register **Bob**.
3. As Alice, create a workspace, open **Members**, add Bob's email, and create `app.js`.
4. As Bob, open the workspace and `app.js`. Type in both windows: edits, colored cursors with name labels and avatars appear on both sides. Type at the same spot at once: both inputs are kept and both windows converge.
5. Reload either window: content comes back from MongoDB. Set Bob offline in DevTools, type on both sides, go back online: edits merge and the status returns to *Saved*.
6. Register a third user and open Alice's workspace URL: *Workspace unavailable*, and the WebSocket is refused.

The same flow is automated in `tests/e2e/collab.spec.js` (two isolated browser contexts plus a non-member).

## Setup and execution commands

```bash
npm install
cp .env.example .env                 # PowerShell: Copy-Item .env.example .env
npm run db:up                        # Docker MongoDB (startup path not verified; see below)
# or use an existing MongoDB: set MONGODB_URI=mongodb://127.0.0.1:27017/syncspace in .env
npm run dev                          # http://localhost:3000
npm run build && npm start           # production (needs MONGODB_URI, APP_ORIGIN, HTTPS)

npm run lint
npm run test:fetch-mongod            # Windows: fetches only mongod.exe (~33 MB) for the tests
npm test                             # all Vitest suites (in-memory MongoDB)
npm run test:e2e                     # Playwright, dev server
E2E_PROD=1 npm run test:e2e          # Playwright, production build (run npm run build first)
E2E_CHANNEL=chrome npm run test:e2e  # use the installed Chrome instead of Playwright's Chromium
TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npm test                 # tests against an existing MongoDB
E2E_MONGODB_URI=mongodb://127.0.0.1:27017 npm run test:e2e
```

## Tests

| Suite | File | Tests |
| --- | --- | --- |
| Yjs replicas (A–E, duplicates, ordering, compaction) | `tests/unit/yjs-collab.test.js` | 8 |
| Caret anchoring during simultaneous typing (timing sweep, tie-break orders, control) | `tests/unit/caret-anchoring.test.js` | 5 |
| Awareness (identity, cursor, departure, spoofing) | `tests/unit/awareness.test.js` | 7 |
| Save-status coverage (incl. deletions) | `tests/unit/snapshot.test.js` | 5 |
| Status mapping, validation, redirects, languages | `tests/unit/status-and-validation.test.js` | 10 |
| Configuration: registration default per environment, override, invalid values | `tests/unit/config.test.js` | 5 |
| Explorer, tabs, status indicator | `tests/frontend/components.test.jsx` | 14 |
| IDE shell with mocked network/sessions | `tests/frontend/ide-shell.test.jsx` | 8 |
| Auth form follows the server's registration policy | `tests/frontend/auth-form.test.jsx` | 3 |
| REST API, authorization, CSRF, rate limit, DB outage, registration policy (dev default, prod default incl. login still working, prod explicit) | `tests/integration/api.test.js` | 20 |
| Realtime scenarios A–F, presence, revocation, persistence, restart, crash, reconnect | `tests/integration/collab.test.js` | 19 |
| Two-browser collaboration E2E | `tests/e2e/collab.spec.js` | 1 (multi-step) |
| Responsive layout E2E at 1440/1024/768/390 px, mobile drawer keyboard behavior | `tests/e2e/responsive.spec.js` | 1 (multi-step) |

## Verified results (final code)

Run on Windows 11, Node 24.14.1, npm 11.19.0, Chrome via Playwright `channel: chrome`. Every result below comes from a real run of the final code. Integration tests and E2E ran against a real `mongod` 8.3.16 started by mongodb-memory-server.

| Command | Result |
| --- | --- |
| `npx eslint .` | **Pass**: 0 errors, 0 warnings |
| `npx vitest run` | **Pass**: 104 of 104 (40 unit, 25 frontend, 39 integration), 11 files |
| `npm run build` | **Pass**: routes `/`, `/login`, `/register`, `/w/[workspaceId]` |
| `E2E_PROD=1 E2E_CHANNEL=chrome npx playwright test` | **Pass**: 2 of 2 tests, 3 consecutive runs |
| `E2E_CHANNEL=chrome npx playwright test` (dev server) | **Pass**: 2 of 2 tests, 3 consecutive runs |
| Scripted responsive audit (production build, 2 users, 6 files, 4 widths) | **Pass**: see below |
| `docker compose config` | **Valid** (the compose file parses; nothing was started) |

**Responsive audit.** A Playwright script (not part of the repository) logged in as Alice with Bob present, opened six files and both dialogs, and measured each width. It checked horizontal page overflow, top-bar overflow, status-bar wrapping, editor width, whether the active tab is visible, whether dialogs fit, and whether any header, footer, dialog or sidebar element was off-screen. It also checked the workspace list, `/login` and `/register`, and the keyboard behavior of the Explorer. Screenshots were inspected by eye.

| Width | Explorer | Editor width (Explorer open) | Overflow / off-screen | Dialogs fit | Keyboard |
| --- | --- | --- | --- | --- | --- |
| 1440 desktop | inline, 288 px | 1152 px | none | yes | unchanged desktop behavior |
| 1024 laptop | inline, 288 px | 736 px | none | yes | unchanged desktop behavior |
| 768 tablet | inline, 256 px | 512 px | none | yes | unchanged desktop behavior |
| 390 mobile | drawer | 390 px (drawer overlays; closes on file open) | none | yes (352 px wide) | focus moves in, Tab stays inside, Escape closes, focus returns to toggle |

`tests/e2e/responsive.spec.js` keeps the main checks in the suite, resizing one page through all four widths. Not verified: real touch devices, iOS/Android browsers, screen readers, and on-screen keyboards. Monaco itself is a desktop-oriented editor; on phones it works for viewing and light edits.

**Vitest startup note.** Occasionally a full `npx vitest run` fails before any test executes: every file reports "Cannot read properties of undefined (reading 'config')" and the summary says "no tests". It happened in a few full runs during this pass, and an immediate rerun of the same code passed (for example, 5 consecutive full runs with 11 and with 4 workers all passed 104/104). The cause has not been identified: the results cache, the compile cache, the TEMP location, drive-letter case and duplicate installs were ruled out. It has never produced a false pass, because no test executes and the run exits non-zero.

**Disk note.** Each in-memory `mongod` needs 500 MB free in its temp directory. With the C: drive nearly full, the integration tests are reported as *skipped*; the verification runs used `TEMP`/`TMP` on another drive. No test was changed for this.

History, for transparency: before the E2E oracle fix described below, the collaboration E2E passed 7 of 7 against the production build and 5 of 6 against the dev server. The dev failure was traced to the test's text oracle, not the application. On the previous commit both modes then passed 5 of 5.

## Problems found and fixed during verification

- `y-monaco` imports `monaco-editor/esm/vs/editor/editor.api.js`, which monaco-editor 0.58 no longer exposes. Fixed with a resolve alias in `next.config.mjs`. Monaco 0.58 also moved the TypeScript defaults to `monaco.typescript`; the worker paths now match the new exports map.
- The MongoDB driver never recovers after an initial connection failure (`MongoTopologyClosedError`). `server/db.js` now uses proxied collection handles and a health monitor that replaces the client.
- "New file" with no row selected created the file inside the first folder. It now creates it at the root.
- The status no longer reports "error" when the server is merely unreachable; it shows "Reconnecting…". A stale "Not saved" flag is cleared when the connection comes back.

Found by the integration and E2E suites once a MongoDB binary was available (no assertion was weakened; one E2E locator was made stricter):
- **"Saved" shown for an unsent edit.** An edit made within 120 ms of the initial sync kept showing "Saved" until a pending check ran; a crash in that window lost the edit while the UI claimed it was stored. `FileSession.scheduleCheck()` now marks the document dirty on every change. (Caught by the restart/crash test.)
- **Editors diverged between Windows clients.** y-monaco calls `model.setValue()` when it binds to a non-empty document, and Monaco then resets the model's line ending to the platform default (CRLF on Windows). The next Enter put `\r\n` into the shared Y.Text, and collaborators with LF models applied every later edit at shifted offsets. `MonacoHost` now loads the content and pins LF *before* binding (an EOL change after binding would be reported as a whole-document replace). (Caught by the E2E concurrent-typing step.)
- **Simultaneous typing at one spot interleaved character by character.** y-monaco re-anchors the local caret to the right of remote text inserted at the caret, so each user's next keystroke landed after the other's. `src/lib/monaco/anchorCursor.js` re-anchors the caret to the user's own text after remote transactions only, using the editor-independent rule in `src/lib/collab/caret.js`, which `tests/unit/caret-anchoring.test.js` covers (including a control showing that right-anchoring interleaves).
- **Unknown WebSocket paths were dropped without a response** when no Next.js handler was attached; they now get a clean HTTP 404.
- The E2E heading locator `Workspaces` also matched "Your workspaces"; it is now exact.
- **The E2E compared rendered `innerText`, which is not the document text.** In the reproduced dev failure both users' Y.Text and Monaco models were byte-identical, but `innerText` dropped the empty line on one page and added a line break at the collaborator's remote-cursor decoration on the other, and it stayed that way. The test now reads each rendered line's `textContent` in on-screen order, which keeps empty lines and ignores decorations. The assertion and timeout are unchanged.
- **Responsive audit (final pass).** Before the fixes, at 390 px the page and top bar overflowed horizontally, the Members button and account menu were off-screen, the open Explorer left the editor 134 px wide, and the status bar wrapped. At 1024 and 768 px the active tab could sit outside the scrolled tab strip. All fixed as described under the IDE shell features; desktop layout is unchanged.
- **Explorer drawer focus trap let Tab escape** (found by the audit's keyboard check). The trap counted row-action buttons with `tabIndex=-1` as the last Tab stop, but the browser skips them. It now only counts real Tab stops, and initial focus lands on the tree's current row.
- **Active tab's close button stayed off-screen** on narrow strips, because only the label button was scrolled into view and only when the active tab changed. The whole tab is now revealed, also when the strip is resized (device rotation, sidebar opening). `tests/e2e/responsive.spec.js` failed against the previous code and passes now.
- In dev mode the first compile of the Monaco route (~11 s server-side plus client chunks) exceeded the 15 s expect timeout. `tests/e2e/global-setup.js` now requests each route and its scripts once before the test; timeouts are unchanged.

### Getting a MongoDB binary without the 925 MB download

On Windows the MongoDB archive that mongodb-memory-server downloads is ~925 MB, almost all of it debug symbols. `npm run test:fetch-mongod` (`scripts/fetch-mongod.js`) reads the zip's central directory with HTTP range requests and downloads only `bin/mongod.exe` (~33 MB compressed). On other platforms the library's own download is already small.

- **Verification:** the inflated binary must match the size and CRC-32 recorded in the archive's central directory. That catches corrupted or truncated transfers; authenticity rests on HTTPS to fastdl.mongodb.org, as with mongodb-memory-server's own download. MongoDB's published SHA-256 covers the whole archive and cannot be checked for a single entry.
- **Failure handling:** the HEAD request and every 2 MB range are retried up to 5 times with increasing delays. Nothing is written unless verification passes: the data is held in memory, written to a temporary file, renamed into place, and only then is the `.md5` sidecar that mongodb-memory-server requires added. Zip64 entries and malformed archives fail with a clear error.
- **How it was tested:** against a local HTTP range server serving the official archive bytes (`MONGOMS_DOWNLOAD_URL` override). (1) Clean: binary byte-identical to one extracted from the official zip, and its sidecar accepted by mongodb-memory-server with `MONGOMS_VALIDATE_BINARY_CHECKSUM=1`. (2) Flaky server (HTTP 503s, short bodies and connections dropped mid-body; 20 retries): byte-identical result. (3) One corrupted byte: CRC failure, exit code 1, nothing written. (4) Server down: gives up after 5 attempts, exit code 1, nothing written. A complete run over this machine's slow internet connection was not finished (an earlier, non-chunked version was stopped after 25 minutes).

Alternatively, run tests against Docker or any MongoDB:

```bash
npm run test:fetch-mongod                       # Windows: ~33 MB instead of ~925 MB
npm test
E2E_CHANNEL=chrome npm run test:e2e
# or, with an existing server (e.g. npm run db:up):
TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npm test
E2E_MONGODB_URI=mongodb://127.0.0.1:27017 E2E_CHANNEL=chrome npm run test:e2e
```

## Infrastructure paths: verified and unverified

| Path | Status |
| --- | --- |
| `docker compose config` | Verified: valid |
| `npm run db:up` (pulling `mongo:7`, starting the container, health check) and running the app against it | **Not verified.** The image download on this machine's connection was too slow, and it was deliberately not waited for. Do not assume it works until it has been run once. |
| Integration tests and E2E against a real MongoDB | Verified, against a real `mongod` 8.3.16 binary started by mongodb-memory-server (not Docker) |
| App or tests against an existing local MongoDB (`MONGODB_URI`, `TEST_MONGODB_URI`, `E2E_MONGODB_URI`) | Supported alternative to Docker; same code path as the in-memory server but not separately run in this pass |
| `scripts/fetch-mongod.js` over the real internet | Tested against a local fault-injecting range server serving the official bytes; a complete run against fastdl.mongodb.org on this connection was not finished |
| Production deployment over HTTPS behind a proxy | Not verified (production mode was run locally on `localhost`) |

## Files

Phase 1 files by area. Files marked † were added or changed in this final pass.

- **Frontend**: `src/app/` (`layout.jsx`, `page.jsx`, `login/page.jsx`, `register/page.jsx`, `w/[workspaceId]/page.jsx`, `globals.css`); `src/components/AuthForm.jsx` †, `WorkspaceList.jsx`; `src/components/ide/` `IdeApp.jsx` †, `TopBar.jsx` †, `FileExplorer.jsx`, `ExplorerDrawer.jsx` † (new), `EditorTabs.jsx` †, `MonacoHost.jsx`, `StatusBar.jsx` †, `StatusIndicator.jsx` †, `MembersDialog.jsx`; `src/components/ui/primitives.jsx` †, `icons.jsx`; `src/lib/api.js`, `useSession.js`, `useMediaQuery.js` † (new); `src/lib/monaco/setup.js`, `anchorCursor.js`.
- **Backend**: `server.js`; `server/config.js` †, `create-server.js`, `db.js`, `http/app.js`, `services/auth.js`, `services/workspaces.js`, `lib/errors.js`, `lib/http-utils.js`, `lib/passwords.js`.
- **Collaboration**: `server/collab/server.js`, `room.js`, `persistence.js`, `awareness-sanitize.js`; `src/lib/collab/FileSession.js`, `hooks.js`, `status.js`, `caret.js`; `src/shared/protocol.js`, `snapshot.js`, `colors.js`, `names.js`, `languages.js`.
- **Tests**: `tests/unit/` (`yjs-collab`, `caret-anchoring`, `awareness`, `snapshot`, `status-and-validation`, `config` † new); `tests/frontend/` (`components`, `ide-shell`, `auth-form` † new); `tests/integration/api.test.js` †, `collab.test.js`; `tests/helpers/harness.js`; `tests/e2e/collab.spec.js`, `responsive.spec.js` † (new), `global-setup.js`, `start-server.js` †.
- **Configuration**: `package.json`, `package-lock.json`, `next.config.mjs`, `eslint.config.js`, `postcss.config.mjs`, `vitest.config.js`, `playwright.config.js`, `docker-compose.yml`, `.env.example` †, `.gitignore`; `scripts/add-member.js`, `scripts/fetch-mongod.js`.
- **Documentation**: `README.md` †, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, `docs/PHASE_1_REPORT.md` †.

## Known limitations

- **No admin account management.** With registration disabled (the production default), there is no UI or script to create user accounts; an operator enables `ALLOW_REGISTRATION=true` temporarily. Phase 1 has no admin role.
- **Responsive support was checked at four widths in desktop Chrome** with emulated viewports, not on real phones or tablets, with touch, or with screen readers.
- **Docker startup is unverified** (see "Infrastructure paths").
- **Single server instance.** Rooms, rate limits and revocation hooks live in one Node process. Running several instances would require sticky routing by file id or a pub/sub layer such as Redis (see DECISIONS D10).
- **Two people typing at exactly the same position.** All replicas converge, and each person's text stays contiguous. If both only type (nobody moves their caret), every timing and tie-break order in the unit-test sweep gives each person's text on its own line. If one person moves their caret onto a line the other is still creating (as the E2E's click + Ctrl+End can do mid-typing), both runs start at the same position and Yjs orders them by client id, e.g. `\n\n// bob// alice`. This is how sequence CRDTs resolve same-position inserts; changing it would need custom conflict resolution, which was deliberately not added.
- **Low free disk space breaks the integration tests' in-memory MongoDB** (it needs 500 MB free in the temp directory per instance); the tests are then reported as skipped. Free space or point `TEMP`/`TMP` at another drive.
- **The binary lives in `node_modules/.cache`**, so a clean reinstall removes it; run `npm run test:fetch-mongod` again (Windows) or let mongodb-memory-server download it.
- **Undo/redo** is Monaco's own per-editor history. It isn't Yjs-aware (no `Y.UndoManager`), so undo can in rare cases revert text that a collaborator changed after you. Deferred.
- **No content security policy.** Monaco needs inline styles and workers, and a strict CSP needs tuning. Other security headers are set.
- **Deleting is permanent.** There is no trash or version history.
- **Members are added by email of an existing account.** There are no invitation emails or links, which fits a local-only Phase 1.
- **Remote cursor labels** sit above the line. When the remote cursor is on line 1, the label uses the editor's top padding.
- **TypeScript/JavaScript semantic diagnostics** are off because there is no project-wide module resolution yet; syntax errors are still shown.

## Deferred (out of Phase 1 scope)

Terminal, code execution, debugger, Git, extensions, AI features, billing, voice/video, SSO, comments and review, version history UI, moving files by drag and drop, multi-instance scaling.
