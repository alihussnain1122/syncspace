# Phase 1 report: collaborative IDE foundation

## Implemented features

**Application and IDE shell**
- Next.js 16 App Router (JavaScript), Tailwind 4, dark charcoal theme with one restrained accent color, and visible keyboard focus.
- Top bar: SyncSpace logo, workspace name, connection and save status, avatars of online collaborators, Members dialog, and account menu (all workspaces, sign out).
- Explorer: folder tree with expand/collapse, collapse all, new file and new folder (at the root or inside the focused folder), inline rename (F2), and delete (Delete key) with a confirmation that shows how many items are inside. It supports full keyboard navigation (ARIA treeview), shows colored dots for collaborators who have a file open, refreshes live when anyone changes the tree, and has loading, error and empty states. The sidebar collapses with Ctrl/⌘+B.
- Editor: Monaco bundled locally (no CDN) with web workers, syntax highlighting for about 30 languages detected from the file extension, a custom dark theme, line numbers, multiple tabs (active tab underlined, unsaved/error dot, middle-click or Alt+W to close, Alt+1…9 to switch, arrow-key navigation), cursor and scroll position kept per tab, open tabs restored per workspace, and a keyboard shortcuts dialog.
- Status bar: detailed save status, who else is in the file, line/column/selection, language, encoding.
- Every visible control works. Ctrl/⌘+S doesn't fake a save; it shows the real save state and explains that saving is automatic.

**Authentication and workspaces**
- Register, log in, log out, and a profile endpoint (`/api/auth/me`). Passwords are hashed with scrypt. Session tokens are random, stored hashed, and sent in an httpOnly, SameSite=Lax cookie (Secure with the `__Host-` prefix in production). Sessions expire through a TTL index.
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

## Tests performed

See "Commands executed" for the exact results.

| Suite | File | Tests |
| --- | --- | --- |
| Yjs replicas (A–E, duplicates, ordering, compaction) | `tests/unit/yjs-collab.test.js` | 8 |
| Caret anchoring during simultaneous typing (timing sweep, tie-break orders, control) | `tests/unit/caret-anchoring.test.js` | 5 |
| Awareness (identity, cursor, departure, spoofing) | `tests/unit/awareness.test.js` | 7 |
| Save-status coverage (incl. deletions) | `tests/unit/snapshot.test.js` | 5 |
| Status mapping, validation, redirects, languages | `tests/unit/status-and-validation.test.js` | 10 |
| Explorer, tabs, status indicator | `tests/frontend/components.test.jsx` | 14 |
| IDE shell with mocked network/sessions | `tests/frontend/ide-shell.test.jsx` | 8 |
| REST API, authorization, CSRF, rate limit, DB outage | `tests/integration/api.test.js` | 17 |
| Realtime scenarios A–F, presence, revocation, persistence, restart, crash, reconnect | `tests/integration/collab.test.js` | 19 |
| Two-browser E2E | `tests/e2e/collab.spec.js` | 1 (multi-step) |

## Commands executed

All commands were run on Windows 11, Node 24.14.1 and npm 11.19.0.

| Command | Result |
| --- | --- |
| `npm install` | OK (the registry was very slow; installs needed `--fetch-timeout=900000`) |
| `npm run lint` (`eslint .`) | **Pass**: 0 errors, 0 warnings |
| `npx vitest run` (all 9 files) | **Pass**: 93 of 93 tests (57 unit/frontend + 36 integration against a real `mongod` 8.3.16 via mongodb-memory-server), run twice in a row on the final code |
| `npm run build` (`next build`, Turbopack) | **Pass**: routes `/`, `/login`, `/register`, `/w/[workspaceId]` |
| `docker compose config` | Valid |
| Manual check in Chrome (Playwright with `channel: chrome`): login page, and sign-in while MongoDB is down | Renders correctly and shows the safe message "The database is unavailable. Please try again shortly." with no stack trace |
| `E2E_PROD=1 E2E_CHANNEL=chrome npm run test:e2e` (production build, two browser contexts) | **Pass**: 5 of 5 consecutive runs on the final code |
| `E2E_CHANNEL=chrome npm run test:e2e` (dev server) | **Pass**: 5 of 5 consecutive runs on the final code |

History of the E2E results, for transparency. Before the E2E oracle fix described below, the test passed 7 of 7 against the production build and 5 of 6 against the dev server. The dev failure was reproduced (1 failure in 6 instrumented runs) and traced to the test's text oracle, not to the application. After the fix, 12 of 12 instrumented dev runs passed, and on every page the text the test read was identical to the Monaco model, including the 4 runs that produced the document shape that had failed before.

Vitest note: the two integration files each start an in-memory `mongod`, and mongod refuses to start with less than 500 MB free in its temp directory. With the C: drive almost full (~0.8 GB free), running both in parallel made one `beforeAll` fail, and Vitest reported the 36 integration tests as *skipped* (not failed). The runs above used `TEMP`/`TMP` on a drive with free space; the tests themselves were not changed.

Problems found and fixed during verification:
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

## Known limitations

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
