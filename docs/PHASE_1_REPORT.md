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
| `npx vitest run tests/unit tests/frontend` | **Pass**: 6 files, 52 of 52 tests |
| `npm run build` (`next build`, Turbopack) | **Pass**: routes `/`, `/login`, `/register`, `/w/[workspaceId]` |
| `docker compose config` | Valid |
| Manual check in Chrome (Playwright with `channel: chrome`): login page, and sign-in while MongoDB is down | Renders correctly and shows the safe message "The database is unavailable. Please try again shortly." with no stack trace |
| `npx vitest run tests/integration` (36 tests: 17 API + 19 realtime) | **Not yet run.** Blocked on a MongoDB binary: the ~925 MB `mongodb-memory-server` download and the `mongo:7` image pull (~250 MB) both ran at 55–80 KB/s on this network |
| `npm run test:e2e` (two browser contexts) | **Not yet run.** Same blocker |

Problems found and fixed during verification:
- `y-monaco` imports `monaco-editor/esm/vs/editor/editor.api.js`, which monaco-editor 0.58 no longer exposes. Fixed with a resolve alias in `next.config.mjs`. Monaco 0.58 also moved the TypeScript defaults to `monaco.typescript`; the worker paths now match the new exports map.
- The MongoDB driver never recovers after an initial connection failure (`MongoTopologyClosedError`). `server/db.js` now uses proxied collection handles and a health monitor that replaces the client.
- "New file" with no row selected created the file inside the first folder. It now creates it at the root.
- The status no longer reports "error" when the server is merely unreachable; it shows "Reconnecting…". A stale "Not saved" flag is cleared when the connection comes back.

To run the remaining suites once MongoDB is available:

```bash
npm run db:up                                   # or let mongodb-memory-server download its binary
TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npm test
E2E_MONGODB_URI=mongodb://127.0.0.1:27017 E2E_CHANNEL=chrome npm run test:e2e
```

## Known limitations

- **Single server instance.** Rooms, rate limits and revocation hooks live in one Node process. Running several instances would require sticky routing by file id or a pub/sub layer such as Redis (see DECISIONS D10).
- **Integration and E2E suites not yet executed** on this machine because no MongoDB binary could be downloaded in time (see above). The code paths are covered by tests that are written and ready.
- **First test run downloads MongoDB** (about 925 MB on Windows) into `node_modules/.cache/mongodb-memory-server`.
- **Undo/redo** is Monaco's own per-editor history. It isn't Yjs-aware (no `Y.UndoManager`), so undo can in rare cases revert text that a collaborator changed after you. Deferred.
- **No content security policy.** Monaco needs inline styles and workers, and a strict CSP needs tuning. Other security headers are set.
- **Deleting is permanent.** There is no trash or version history.
- **Members are added by email of an existing account.** There are no invitation emails or links, which fits a local-only Phase 1.
- **Remote cursor labels** sit above the line. When the remote cursor is on line 1, the label uses the editor's top padding.
- **TypeScript/JavaScript semantic diagnostics** are off because there is no project-wide module resolution yet; syntax errors are still shown.

## Deferred (out of Phase 1 scope)

Terminal, code execution, debugger, Git, extensions, AI features, billing, voice/video, SSO, comments and review, version history UI, moving files by drag and drop, multi-instance scaling.
