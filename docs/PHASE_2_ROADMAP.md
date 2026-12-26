# SyncSpace Phase 2 roadmap

Status: **revision 4. All decisions final (including Q8, Q9, Q11, Q12, Q13). Implementation: M1-T1 done and verified on GitHub; M1-T2 done and verified locally; all other tasks not started (see "Implementation status" below).** Companion documents: [PHASE_2_ARCHITECTURE.md](PHASE_2_ARCHITECTURE.md) (design, migration and rollback) and [PHASE_2_DECISIONS.md](PHASE_2_DECISIONS.md) (decision record and open questions).

Baseline: Phase 1 at commit `e0a9f23`. It passes 104 Vitest tests and 2 Playwright specs (production and dev). See [PHASE_1_REPORT.md](PHASE_1_REPORT.md).

### Changes in revision 4
- **Q13:** every new membership granted by someone else (direct add, invitation acceptance, ownership transfer) requires a verified email, through one `grantMembership` check. Existing Phase 1 memberships are preserved; no revocation. Unverified accounts are clearly marked. Both verification methods write durable audit records (M4-T14 to M4-T16; M4-T10 and M4-T12 updated).
- Existing Phase 1 tests that add Bob as a member gain a **setup** step that verifies Bob first; no assertion changes (M4-T16).
- Total estimate: about 12.5–15.5 weeks (M4 about 4 weeks).

### Changes in revision 3
- **Q8:** invitations are bound to a normalized email. Only a matching **verified** account can accept. Email verification works by system-sent mail (any SMTP server) or by audited operator attestation, and is never weakened when no mail transport exists (M4-T10 to M4-T13).
- **Q9:** a downgraded editor with unsaved edits gets a frozen, read-only buffer, an explicit warning, and "Copy unsaved text" before anything is discarded (M4-T4).
- **Q11:** all members (owner, editor, viewer) can read activity, through a metadata-only serializer allow-list (M6-T3).
- **Q12:** orphaned history is detected, marked and reported, and never deleted automatically. Permanent cleanup is a separate, explicitly approved operation (M2-T15, M2-T16).
- Total estimate: about 12–15 weeks (M4 grows by about 1 week for email verification).

### Changes in revision 2
- Approved decisions are recorded: D2-1, D2-2, D2-4, D2-5, D2-7, D2-8, D2-9, D2-11 (deferred), D2-12 (deferred) and D2-13.
- **D2-6** search is now a separate, rebuildable index. Yjs stays the only source of truth.
- **D2-10** CSP starts report-only, has a validation gate before enforcement, and never forces dynamic rendering.
- **M2** has an explicit file deletion lifecycle (a fence plus state machine) that does not depend on transactions.
- **M3** specifies tracked local origins and a property-based "never undo another user" test.
- New: unresolved questions (§4), the migration and rollback summary (§5), and every milestone broken into independently testable tasks (§3).

## 1. Objective

Turn the Phase 1 foundation into a collaborative environment that a small team can trust with real work. In priority order:

1. **Data safety.** Bounded documents, recoverable deletion, and no edits accepted while a file is being deleted.
2. **Collaboration correctness.** Undo and redo only affect your own edits.
3. **Controlled access.** Owner, editor and viewer roles enforced on REST and WebSocket, and invitation links.
4. **Daily productivity.** Quick open, a command palette, content search, and moving files.
5. **Operability.** CI, structured logs, metrics, a validated CSP, and account management.

Phase 1 behavior is only changed where a milestone requires it. The full list is in §6.

## 2. Review findings (unchanged from revision 1)

### 2.1 Strengths to keep
- Authorization is centralized and server-side (`requireMembership`, `requireNodeAccess`, upgrade-time checks). Client-supplied ids are lookup keys only.
- The persistence design is sound: an append-only idempotent log, restore before accept, insert-then-delete compaction, and a "Saved" indicator that only reports what MongoDB has confirmed. Restart, crash and reconnect have integration tests.
- One process, one transport, one origin, with immediate revocation of live sockets, and server-enforced presence identity.
- A real test harness: a real `mongod`, isolated browser contexts and stable E2E text checks. The code is small (about 6.9k lines including tests).

### 2.2 Verified weaknesses
"Verified" means confirmed by reading the code or the route list. Only V3, V4 and V8 are also reproduced by tests or tool output.

| # | Finding | Evidence |
| --- | --- | --- |
| V1 | No document size limit. Compaction writes the full state as one BSON document (16 MB cap). The failure is swallowed, and because `writesSinceCompaction` stays ≥ 100, every later flush re-encodes the full state and fails again. | `server/collab/persistence.js:135`, `:19` |
| V2 | Monaco's undo stack is not collaboration-aware. y-monaco applies remote changes with `applyEdits`, which bypasses that stack, and Monaco does not handle the browser's native `historyUndo`/`historyRedo` input events. | `y-monaco.js:145-151` |
| V3 | Only owner and editor roles exist. Any editor can permanently hard-delete a whole folder tree, with no trash. | `workspaces.js:229-240` |
| V4 | No routes to delete a workspace, transfer ownership, change a password, manage sessions, or create a user while registration is closed. | `server/http/app.js:74-148` |
| V5 | With `trust proxy` false, rate limiting keys on the socket address, so behind a proxy all users share one bucket. | `app.js:14`, `:63` |
| V6 | Multi-step writes are not atomic: workspace creation is 4 inserts; delete is close rooms → delete files → delete updates. | `workspaces.js` |
| V7 | Deletion race: between `filesDeleted()` (line 236) and `files.deleteMany` (line 237), a new join passes authorization and can persist updates after the history is deleted. | `workspaces.js:236-238` |
| V8 | No CI. An intermittent Vitest startup failure ("no tests") is unexplained. | — |
| V9 | No structured logs, request ids or metrics. | `server/*` |
| V10 | No CSP. The static pages contain inline Next.js bootstrap scripts (`self.__next_f.push`). | `.next/server/app/login.html` |
| V11 | Content only exists as Yjs binary, so no server-side text is available. | `doc_updates` |
| V12 | `IdeApp.jsx` has 593 lines and 46 hook calls. | — |
| V13 | Docker startup and HTTPS deployment are unverified, and there is no app Dockerfile. | Phase 1 report |
| V14 | `ARCHITECTURE.md:118` says restore loads updates "in one transaction"; it is a single query. | — |

### 2.3 Potential risks (not verified)
- **P1** Memory and capacity are unknown (no load test).
- **P2** Stale browser tabs after a deploy.
- **P3** Multi-instance limits (deferred, D2-12).
- **P4** The awareness `fileId` in workspace rooms is not validated (display-only).

## 3. Milestones and tasks

Sizes are for one developer: S = under 1 week, M = 1–2 weeks, L = 2–3 weeks. Total: about 12.5–15.5 weeks (revision 1: 10–13; plus the deletion lifecycle, CSP validation gate and spikes in revision 2; plus email verification in revision 3; plus verified identity for direct additions in revision 4).

Rules for every task:
- It can be merged and tested on its own.
- It lists its acceptance test.
- All 104 existing Vitest tests and both E2E specs keep passing unchanged.
- "Spike" tasks produce a written result in `docs/PHASE_2_DECISIONS.md` (questions §Q) and no production code.

```
M1 Baseline ─► M2 Data safety ─► M4 Roles & invitations ─► M6 Activity
     │              │                   │
     │              └────────► M5 Search & navigation (needs M2 lifecycle; M4 permissions)
     └─► M3 Collaborative undo (independent after M1)
M7 Security & accounts (needs M1 CSP report data, M4 permissions)
```

### Implementation status

| Task | Status | Notes |
| --- | --- | --- |
| M1-T1 | **Done — verified on GitHub** (commit `7f0bd3e`) | See "M1-T1 implementation notes" below; limitations listed there |
| M1-T2 | **Done — verified locally** (GitHub CI runs on the commit that adds this line) | See "M1-T2 implementation notes" below |
| M1-T3 | **Done — verified locally** | Request id (`X-Request-Id`, proxy id only with `TRUST_PROXY=true`), one `http.request` / `ws.upgrade` line per request with route pattern, status and duration; raw paths and query strings are never logged. `tests/integration/observability.test.js` |
| M1-T4 | **Done — verified locally** | `server/migrations/runner.js` (+ empty `server/migrations/index.js`), CLI `scripts/migrate.js [--dry-run]` / `npm run db:migrate`, `schema_migrations` collection. Runs in `server.js` before listening. Re-running is a no-op; a failure (or failed verification) logs `migration.failed` and stops startup with exit code 1, also confirmed against the real `server.js` with a temporary failing migration. With no migrations it does not wait for MongoDB (Phase 1 startup behaviour preserved). `tests/integration/migrations.test.js` |
| M1-T5 | **Done — verified locally** | `GET /api/metrics` with `Authorization: Bearer $METRICS_TOKEN` (404 otherwise): `rooms_open{kind}`, `ws_connections`, `ws_upgrades_total{result}`, `persist_flush_total{result}`, `persist_flush_seconds`, `persist_compaction_total{result}`. Label values are declared allow-lists (anything else becomes `other`). The remaining §8 instruments are added by the tasks that introduce their features |
| M1-T6 | **Done — verified locally** | `Content-Security-Policy-Report-Only` with the §5.1 page policy on every non-API response (`'unsafe-eval'` added only outside production) and `default-src 'none'; frame-ancestors 'none'` on every API response. `POST /api/csp-report` (legacy and Reporting API formats) is mounted before the JSON-only CSRF check, accepts same-origin documents only, caps bodies at 8 KB (413), is rate limited, keeps the last 500 sanitized entries in memory (no script samples, query strings or full URLs), logs aggregated counts every minute and feeds `csp_reports_total{directive}`. `tests/integration/csp.test.js` |
| M1-T7 | **Done** | Full E2E (production and dev) with the report-only policy: the only violations are Next.js inline scripts on full page loads (`script-src-elem`, 6 per static page, 3 on `/w/:id`); none from Monaco workers, fonts or styles. Q1: static inline scripts are stable and hashable; Next 16 applies a request-header nonce on `/w/:id`. Decision: hashes for static routes, nonce for `/w/[id]` (D2-10 confirmed). Results: [PHASE_2_REPORT.md](PHASE_2_REPORT.md#m1-t7-csp-compatibility-spike-q1-q2). Collector reusable for M7-T1: `E2E_CSP_REPORT=<file>` |
| M1-T8 | **Done — verified locally** | `IdeApp.jsx` 593 → 321 lines. Logic moved verbatim into `src/lib/ide/` (`useWorkspaceData`, `useTabs`, `useFileSessions`, `useWorkspaceChannel` + `useWorkspacePresence`, `useIdeShortcuts`); `EditorOverlay`/`RemoteCursorStyles` into `components/ide/EditorOverlay.jsx`. No test file changed; frontend tests 25/25 (full regression at milestone end). Three pre-existing patterns that the React Compiler lint rules had skipped inside the large component now carry commented, line-scoped suppressions (`set-state-in-effect` ×2, `refs` ×1); rewriting them is a behaviour change left for a later task |
| M1-T10 | **Done — verified locally** | `X-SyncSpace-Build` on every API response (route table enumerated in the test, plus 404 and CSP endpoint). Production value = `.next/BUILD_ID`, generated once per `next build` by `next.config.mjs` and inlined into the client (`NEXT_PUBLIC_SYNCSPACE_BUILD`); dev = `development` on both sides. `api()` compares it and `UpdateBanner` (root layout) offers "Reload" only when they differ. Build output still lists `/`, `/login`, `/register`, `/_not-found` as static. Tests: `tests/frontend/update-banner.test.jsx`, `tests/integration/observability.test.js` |
| M1-T9 | **Done — Docker start verified 2026-12-26 (see M2-T1)** | `ARCHITECTURE.md` restore wording fixed (single query, not a transaction). `npm run db:up` result recorded in [PHASE_2_REPORT.md](PHASE_2_REPORT.md#m1-t9-architecture-wording-and-docker-startup): **exact failure** both times: first the Docker daemon was not running; on the re-run with Docker running, the `mongo:7` layer download stalled at 0 bytes. The acceptance criterion (pass or exact failure) is met, but the container start is still unverified |
| M2-T1 | **Done — verified in Docker (MongoDB 7.0.50, 2026-12-26)** | Q6/Q7 answered in [PHASE_2_REPORT.md](PHASE_2_REPORT.md#m2-t1-replica-set-spike-q6-q7): `mongodb://127.0.0.1:27017/syncspace?replicaSet=rs0`, member host `127.0.0.1:27017`. Compose (`mongo:7` → 7.0.50, unchanged config): container healthy in 15 s, healthcheck init ran (first check exit 1, then 0), two further init runs and a direct `rs.initiate` are no-ops (config version and term unchanged, `AlreadyInitialized`), member PRIMARY; through the published port SyncSpace's `connectDatabase` (replica set required) connects, a multi-collection transaction commits and an aborted one leaves nothing; `server.js` (production build) applies all migrations and answers `/api/health` 200; the full Vitest suite (247) passes twice against it and the backup suite (12) once. Also verified earlier on a real `mongod --replSet rs0` (7.0.41 and 8.3.16) |
| M2-T2 | **Done — verified locally** | Compose `--replSet rs0` + idempotent init healthcheck; tests and E2E on `MongoMemoryReplSet`; startup refuses a standalone server (`db.replica_set_required`, exit 1). Vitest 189/189 on MongoDB 8.3.16 (twice) and on 7.0.41, production E2E 2/2. Tests: `tests/integration/replica-set.test.js` |
| M2-T3 | **Done — verified locally** | Pre-apply check in `Room` (text: length + update bytes; state: estimate + update bytes, refreshed to the exact size before refusing); refused → close 4413, `updates_rejected_total{reason="too_large"}`; deletion-only updates always accepted. Size status message (`near` at 90%, `over`) with non-blocking banners; refused tab becomes read-only, "Too large — not saved", no reconnect. Limits configurable (`MAX_FILE_TEXT_CHARS`, `MAX_FILE_STATE_BYTES` ≤ 12 MiB). Q5 answered by a property test. Tests: `tests/integration/size-limits.test.js`, `tests/unit/update-size-bound.test.js`, `tests/frontend/size-limits.test.jsx` |
| M2-T4 | **Done — verified locally** | Compaction only when `writesSinceCompaction ≥ 100` and the back-off window has passed; failures back off 1 min doubling to 1 h with one log line per window and the error metric; flushes unaffected. BSON guard 15 MiB: oversized compaction refused (`persist_oversize_total{op="compaction"}`) and backed off; an oversized merged batch is written as its individual updates; a single oversized update is kept in memory, reported once, never retried. Tests: `tests/unit/persistence.test.js` |
| M2-T5 | **Done — verified locally** | Migration `M-005-file-size-audit` (first shipped migration): flags files above the limits with `overLimit: true`, clears the flag when back within; `doc_updates` never touched. Over-limit files load, stay readable, accept deletions, refuse growth. Tests: `tests/integration/size-limits.test.js` (fixture, byte-for-byte history check, re-run no-op) |
| M2-T6 | **Done — verified locally** | `state: 'active'` on every new node; migrations `M-001-file-state` and `M-002-active-name-index` (partial unique index `files_active_name` built before Phase 1's full index is dropped; `ensureIndexes` now creates only the partial one plus the lifecycle indexes). Tree and REST reads show active nodes only (G1). Tests: Phase 1 fixture in `tests/integration/lifecycle.test.js` (two runs + `up` re-run, nothing else changed, uniqueness among active, trashed/active share a name) |
| M2-T7 | **Done — verified locally** | Fence registry `Map<fileId, deletionId>` in the collab server: checked in `getRoom`, after `authorize()`, after `room.load()`, immediately before `wss.handleUpgrade` and inside its callback; `unfence` releases only the same deletion's fence. `authorize()` also refuses non-active files (G1). Tests pause an upgrade at both await points, fence, release → 404 |
| M2-T8 | **Done — verified locally** | `room.acceptingUpdates` (G3): sync step 2/update dropped and counted as `updates_rejected_total{reason="deleting"}`; `stopWritesAndFlush()` keeps edits accepted before the stop; drain closes with 4404, disables persistence (G4), destroys the room. "Survive restore from trash" is completed with M2-T10 |
| M2-T9 | **Done — verified locally** | `server/services/lifecycle.js`: root CAS `active → deleting` with `deletionId`, subtree marking, fence + drain, re-sweep for late children, CAS `deleting → trashed`, unfence. Flush failure → 503, node stays `deleting`, room kept fenced; `resumeDeletion` finishes it (sweeper in M2-T12). `createNode` re-reads the parent after insert and removes the node if the parent is no longer active. Mutations on non-active nodes → 409 `deletion_in_progress` / `already_deleted`. `DELETE /api/files/:id` returns `{ trashed, deletionId, deleted }`; delete dialog now says "moves to the trash" |
| M2-T10 | **Done — verified locally** | `GET /api/workspaces/:id/trash` (roots, item count, deleted by, purge date) and `POST /api/files/:id/restore`: one transaction moves every node of the deletion `trashed → active`; back to the original parent if active, otherwise the root; clashes become `name (restored)`, `(restored 2)`, … (retried on a concurrent duplicate). Restored content equals the pre-delete Y.Text, including edits accepted just before the delete (completes M2-T8). Trash dialog in the top bar. Tests: `tests/integration/trash.test.js`, `tests/frontend/trash-dialog.test.jsx` |
| M2-T11 | **Done — verified locally** | `DELETE /api/files/:id/purge` (owner, `trash.purge` in the new `permissions.js`): `trashed → purging` in one transaction, then history, `search_index` entries, records. Sweeper (startup, then every 10 min, no TTL index) purges trash older than 30 days and finishes interrupted purges. Tests: only the purged files' `doc_updates` rows disappear (others byte-identical); crashes after step 1 and after step 2 are completed by the next sweep; restore racing purge ends fully restored or fully purged |
| M2-T12 | **Done — verified locally** | Startup sweep resumes every `deleting` deletion (fence, drain, re-sweep, `trashed`) and completes `purging`; a normal sweep only resumes `deleting` older than 2 minutes and never one running in this process. Test seeds both stuck states, restarts, and checks the end state and that `doc_updates` dropped only for the purged file |
| M2-T13 | **Done — verified locally** | `server/lib/transactions.js` (`withTransaction`). Workspace creation (workspace + owner membership + README + seed update) is one transaction; restore, purge step 1 and `deleting → trashed` run in transactions so M6 can add the activity entry inside them. Fault injection: a failure before the seed update leaves no record behind. Tests: `tests/integration/transactions.test.js` |
| M2-T14 | **Done — verified locally (MongoDB 8.3.16, 7.0.41), in Docker (7.0.50) and in CI (run 51826350207)** | `scripts/backup.js` (`npm run db:backup`): reachability check (5 s), then `mongodump --archive --gzip` with the URI in a 0600 temp config file, then a marker in `backups`; a failed dump leaves no partial archive. Migrations flagged `requiresBackup` refuse without a marker newer than 24 h (fresh databases exempt; `migrate.js --backup <path>`). `restoreDump` refuses to restore a database onto itself. Acceptance suite `tests/backup/backup-restore.test.js` (`npm run test:backup`, 12 tests): backup of an app-seeded, migrated database → restore into a fresh database → every collection (documents and indexes) and every file's Y.Text identical, the app signs in and serves every file from the restore, the source unchanged except the one marker; truncated, corrupt and missing archives, a missing mongodump and an unreachable server all fail cleanly without printing the URI. MongoDB Database Tools 100.13.0, SHA-256 checked against MongoDB's `full.json` (the `.sig` signing key is not published, so the signature could not be checked) |
| M2-T15 | **Done — verified locally** | Migration `M-006-orphan-history` (`requiresBackup`) and the sweeper mark orphaned rows with `orphan: { detectedAt, runId }`, write `migration_reports` (large reports to a file), and set the `doc_updates_orphan_rows` gauge; nothing deleted. Fixture test: all orphan rows marked, report counts equal marked rows, row count and bytes unchanged, re-run no-op; loader ignores the marker |
| M2-T16 | **Done — verified locally** | `scripts/purge-orphaned-history.js --run <id> --confirm <id> [--dry-run]` → `server/services/orphan-purge.js`: refuses without matching confirm, report or recent backup (exit 2); deletes only that run's rows whose file is still missing (rechecked); writes its own report. A code-search test proves no other module, script or npm script references it |
| M3-T1 | **Done — spike (Q3, Q4 answered)** | Entry-point inventory, interception design (global `undo`/`redo` command override acting only with editor text focus and not while read-only, plus a `beforeinput` listener), Q4 fallback (unreachable, released on tab close), event ordering, IME and multi-cursor findings: [PHASE_2_REPORT.md](PHASE_2_REPORT.md#m3-t1-undo-entry-points-spike-q3-q4). No production code |
| M3-T2 | **Done — verified locally** | `SessionUndo` (`src/lib/collab/undo.js`): one `Y.UndoManager` per `FileSession`, empty tracked-origin set, `captureTimeout: 500`, `gc: true`; `MonacoHost` attaches the binding while shown and detaches it when hidden; no undo/redo while read-only; an IME composition is one step (public composition events). Needs the Yjs patch below. Not yet routed from Ctrl+Z or other entry points (T4). `tests/unit/undo-session.test.js` |
| M3-T3 | **Done — verified locally** | `tests/unit/undo-property.test.js`: 500 seeds, two users, random delivery order; strict checks including "none of A's characters remain" and reload consistency. Found a Yjs 13.6.33 `UndoManager` bug (yjs#806), fixed by `patches/yjs+13.6.33.patch` (commit F of yjs#810) with `tests/unit/yjs-undo-patch.test.js`: [PHASE_2_REPORT.md](PHASE_2_REPORT.md#m3-yjs-undomanager-patch-yjs806-yjs810) |
| M3-T4 | **Done — verified locally and in CI (run 51856500892, production E2E)** | `src/lib/monaco/undoRouting.js`: global `undo`/`redo` command override (never disposed) plus a `beforeinput` listener, routed to the session only with editor text focus and never while read-only; Monaco's history is never used. Tests: `tests/unit/undo-routing.test.js`, `tests/e2e/undo.spec.js` (every entry point, find box, palette, read-only). Real Safari/Firefox and touch: manual check still open |
| M3-T5 | **Done — verified locally** | Every selection saved as Yjs relative positions per step (`before`/`after`) and restored on `stack-item-popped`, after y-monaco's own restore; correct after remote inserts; multi-cursor and reversed selections tested |
| M3-T6 | **Done — verified locally and in CI (run 51856500892, production E2E)** | History kept across tab switches; closing a tab destroys the session and clears its history; reopening starts empty. `tests/integration/undo-lifecycle.test.js`, `tests/e2e/undo.spec.js` |
| M4-T1 | **Done — verified locally and in CI (run 51861761851, commit `db04073`)** | `server/services/permissions.js`: action table (`files.read`, `files.write`, `trash.purge`, `members.manage`, `workspace.leave`) and `requirePermission`; every workspace and file route checks through it. `tests/integration/permissions.test.js`: route × role matrix (owner, editor, viewer, outsider), plus a test that every `/api/workspaces` and `/api/files` route in `app.js` is in the matrix |
| M4-T2 | **Done — verified locally and in CI (run 51861761851, commit `db04073`)** | Viewers read (workspace, members, tree, nodes); writes get 403 "You have view-only access…"; non-members still get 404. Members can be added as `editor` (default) or `viewer` |
| M4-T3 | **Done — verified locally and in CI (run 51861761851, commit `db04073`)** | `Room` allow-list for viewers: sync step 1 answered, awareness and query-awareness relayed; step 2 and updates dropped and counted (`updates_rejected_total{reason="viewer"}`); other types ignored. `tests/integration/viewer-room.test.js`: raw WebSocket with hand-encoded messages, editor negative control |
| M4-T4 | **Done — verified locally and in CI (run 51861761851, commit `db04073`)** | `PATCH /api/workspaces/:id/members/:memberId` (owner only, conditional update) closes the member's workspace and file sockets with 4405; the client reloads the role and reconnects. Unconfirmed edits freeze (also when downgraded while offline); 4413 uses the same frozen panel. `tests/integration/role-change.test.js`, `tests/e2e/roles.spec.js`. Firefox/Safari/touch clipboard: manual check still open |
| M4-T5 | **Done — verified locally and in CI (run 51932825063, commits `a00987a` + `27b4d92`)** | `server/services/invitations.js`: create (normalized address, one pending per workspace and address, revoking the previous one in a transaction; 409 `already_member` for members), list (computed `expired`), revoke, send (always a new token and 7-day period; database changed only after the mail server accepted), `POST /api/invitations/preview` (masked address) and `POST /api/invitations/accept` (token in the body; verified matching account; consume + `grantMembership` in one transaction). Uniform 400 `invalid_invitation`; mismatch, unverified and already-member attempts never use the invitation; 12 concurrent accepts → one membership; rate limits; `invitations_total{result}`. **Deviations:** POST preview/accept instead of `GET /api/invitations/:token`; an invitation never verifies an address (D2-8 "As implemented"). `tests/integration/invitations.test.js` (31, also on MongoDB 7.0.41), `tests/unit/invitations.test.js` |
| M4-T6 | **Done — verified locally and in CI (run 51932825063, commits `a00987a` + `27b4d92`)** | With `ALLOW_REGISTRATION=false`, `POST /api/auth/register` accepts an `invitationToken` for a usable invitation to exactly that address; mismatched, invalid, malformed, expired, revoked and used tokens get the same 403 `registration_disabled` and create no account; the invitation is not used and the account starts unverified (stricter than "verified and joined for a `system` invitation", see D2-8). Open registration unchanged. The register form appears with an invitation note when the tab holds an invitation. Production E2E `tests/e2e/invitations.spec.js` on a second, registration-closed instance |
| M4-T7 | **Done — verified locally and in CI (run 51937764818, commit `d5f0fd8`)** | `POST /api/workspaces/:id/transfer { memberId }`, permission `workspace.transfer` (owner only). One transaction: lock the recipient's user record, re-check verification (409 `email_unverified`) and the ownership limit (409 `ownership_limit`, the existing 100 owned workspaces), then conditional updates of `workspaces.ownerId` (active, owner is the caller), the caller's membership (owner → editor) and the recipient's (editor/viewer → owner), plus an `ownership_transferred` audit record; any mismatch aborts the whole transaction (409). Both users' sockets get 4405 and reload their roles. "Make owner" in the members dialog. `tests/integration/ownership-transfer.test.js` (11: concurrent transfers, limit race, races with remove / role change / delete, role manipulation), production E2E `tests/e2e/workspace-lifecycle.spec.js`. **Review fix:** owner-only member and invitation changes re-check ownership at commit time (`requireStillOwner`, a conditional write on the workspace record inside their transaction), so a request authorized before a transfer cannot commit after it; `tests/integration/ownership-race.test.js` (14, both orders, deterministic pause points). Verified locally and in CI (run 51940877266, commit `0bfc8e9`). **Review fix 2:** the owner's purge of a trashed item (`DELETE /api/files/:id/purge`, the only owner-only destructive trash operation; there is no empty-trash operation) runs the same check inside its `trashed → purging` transaction; 5 more tests in the same file. Verified locally and in CI (run 51943264341, commit `ec62adf`) |
| M4-T8 | **Done — verified locally and in CI (run 51937764818, commit `d5f0fd8`)** | `server/services/workspace-lifecycle.js`: workspace `state` `active → deleting → trashed → purging` with conditional updates. Delete (owner, `workspace.delete`): mark `deleting`, fence the workspace (no new joins), stop writes, flush and close every workspace and file socket with 4410, then `trashed` + audit in one transaction; a failed drain leaves it `deleting` (503) and the sweeper finishes it. Every route, the collab upgrade, invitations and `grantMembership` treat a non-active workspace as missing. Restore (owner) within 30 days restores members, roles, files, trash, history and invitations unchanged. The existing sweeper purges workspaces trashed over 30 days (files, their history, search entries, invitations, memberships, then the workspace; orphaned history untouched) and resumes interrupted deletes and purges. Owner-only **Deleted workspaces** list with **Restore**; open tabs show "Workspace deleted". `tests/integration/workspace-lifecycle.test.js` (14), production E2E `tests/e2e/workspace-lifecycle.spec.js` |
| M4 M-003 | **Done — verified locally and in CI (run 51937764818, commit `d5f0fd8`)** | `server/migrations/m003-workspace-state.js`: sets `state: 'active'` on workspaces without a state; idempotent, changes nothing else, keeps existing states; verification: no workspace without a state || M4-T9 | **Done — role parts in Batch 1 (CI run 51861761851); invitation parts verified locally and in CI (run 51932825063, commits `a00987a` + `27b4d92`)** | Batch 1: role badges, role picker, add-member role, view-only editor. Batch 3: **Invitations** panel in the members dialog (email, role, delivery choice; link shown once for manual delivery; no-mail notice), list with Pending / Expired / Accepted / Revoked, **Revoke**, **Email it** / **Resend**, **Invite again** for expired ones, "Invite … by email instead" when an added address has no account; `/invite` page (preview, sign in / register, verify, accept, error states). E2E (production, SMTP sink): owner invites, invitee registers while registration is closed, verifies by mail, accepts and joins as a viewer; the link then fails. `tests/frontend/invitations.test.jsx` (16) |
| M4 M-004 | **Done — verified locally and in CI (run 51928932620, commit `3635b30`)** | Indexes for `email_verifications`, `audit_events`, `invitations` and the workspace sweeper only. **Deviation (approved):** the `activity`, `search_index` and `csp_reports` indexes move to M5/M6/M7's own migrations. Pending invitations are marked `status: 'pending'` (partial unique index on that) instead of `{ usedAt: null, revokedAt: null }`, which not every supported MongoDB version accepts in a partial filter |
| M4-T10 | **Done — verified locally and in CI (run 51928932620, commit `3635b30`)** | `POST /api/auth/verify-email/request` and `/confirm` (signed in; per-address limits plus 5 emails an hour per account); link `/verify-email#token=…` (token in the fragment, stored only as SHA-256, 24 h, single use, newest link only); one transaction sets `emailVerifiedAt`/`emailVerifiedMethod` and inserts the `audit_events` record; `emailVerified` in `/api/auth/me` (plus `mail.available`). `tests/integration/verification.test.js` |
| M4-T11 | **Done — Batch 2 verified in CI (run 51928932620, commit `3635b30`); invitation mail verified locally and in CI in Batch 3 (run 51932825063, commits `a00987a` + `27b4d92`)** | `server/mail/` (`none` default, `smtp` via nodemailer, `dev-outbox`); config validation, production refuses `dev-outbox`; no address, subject, body, link or SMTP URL in logs (the dev outbox logs the file name only, not the message as the architecture first said). Batch 3: invitation mail, send / re-send with token rotation (M4-T5). `tests/unit/mail.test.js`, `tests/integration/invitations.test.js` |
| M4-T12 | **Done — verified locally and in CI (run 51928932620, commit `3635b30`)** | `scripts/verify-email.js` and `scripts/audit.js` (`npm run admin:verify-email`, `admin:audit`); shell only, a route-table test shows no HTTP route reaches them. `tests/integration/identity.test.js` |
| M4-T13 | **Done — verified locally and in CI (run 51932825063, commits `a00987a` + `27b4d92`)** | `MAIL_TRANSPORT=none`: invitations default to a manual link; `delivery: 'system'` and **Email it** get 503 `mail_unavailable`; the owner's form says an administrator must verify the invitee; `/invite` tells the invitee to ask the owner or an administrator, shows no Accept button while unverified, and the server refuses acceptance (403 `email_unverified`, `mailAvailable: false`) until `verify-email.js`. README "Invitations" documents the operator-assisted steps. Tested in `invitations.test.js` (no-mail server) and `tests/frontend/invitations.test.jsx`; the production E2E servers use the SMTP sink, so there is no separate no-mail E2E |
| M4-T14 | **Done — verified locally and in CI (run 51928932620, commit `3635b30`); transfer part verified locally and in CI in Batch 4 (run 51937764818, commit `d5f0fd8`)** | `grantMembership` (the only membership insert besides workspace creation, enforced by a code-search test) used by direct add and `scripts/add-member.js`; `409 email_unverified`; `emailVerified` in the member list; Unverified badge and inline reason in the members dialog (E2E `tests/e2e/identity.spec.js`). Batch 3: invitation acceptance calls it inside its transaction (a wrapped-module test counts one call per acceptance, none for refused attempts). Batch 4: ownership transfer creates no membership (the recipient is already a member), so it does not call `grantMembership`; it applies the same check (`requireVerifiedRecipient`) inside its transaction, enforced by a source test |
| M4-T15 | **Done — verified locally and in CI (run 51928932620, commit `3635b30`)** | M-008 writes counts and a memberships fingerprint to `migration_reports` and verifies that no membership changed; "Verify your email to be added to new workspaces" banner; README "Verified identity and email". `tests/integration/verification-transition.test.js` (Phase 1-style fixture) |
| M4-T16 | **Done — verified locally and in CI (run 51928932620, commit `3635b30`)** | Integration tests verify invitees through the same service as `verify-email.js`; the E2E specs verify Bob through the real mailed link (SMTP sink). Diff review: setup lines only, no assertion changed. Negative tests in `identity.test.js` |
| M5-T1 | **Done — verified locally and in CI (run 51947074259, commit `3ca198d`)** | Quick open (Ctrl/⌘+P, also bound inside Monaco): `src/lib/ide/fuzzy.js` (ordered-subsequence match; name, run and word-start bonuses) over the client's own tree, open tabs first, 50 results; shared keyboard `Picker` (combobox + listbox in a native dialog). Benchmark (`tests/unit/fuzzy.test.js`): paths + filter for 2,000 nodes, median of 15 runs under 50 ms (about 2.4 ms locally). Keyboard-only production E2E `tests/e2e/navigation.spec.js` |
| M5-T2 | **Done — verified locally and in CI (run 51947074259, commit `3ca198d`)** | Command palette (Ctrl/⌘+Shift+P) over `src/lib/ide/commands.js` (13 real commands, edit commands hidden from viewers). `tests/frontend/ide-shell.test.jsx` enumerates every registered command, runs it through the palette and checks its effect; the list of checks must equal the registry |
| M5-T3 | **Done — verified locally and in CI (run 51947074259, commit `3ca198d`)** | `PATCH /api/files/:id { parentId }` (`files.write`; rename and move are separate requests). One transaction: workspace record write (moves in a workspace run one at a time; ordered against workspace deletion), node active (409), target folder in the same workspace and active (409 `already_deleted` / `deletion_in_progress`), cycle check over the stored tree (400), target folder write (ordered against its deletion), conditional move; name clash 409; tree change broadcast. Move dialog (Explorer row **Move…**, palette). `tests/integration/move.test.js` (14, deterministic pause points; 4 race tests fail with the serializing writes removed), matrix row, frontend and E2E |
| M5-T4 | **Done — verified locally and in CI (run 51957164094, commits `666ddf5` + `782416b`)** | `server/search/indexer.js`. Room calls `indexer.persisted(room)` after each flush (persistence never awaits it); persistence now records `lastCursor`, the `_id` of the newest history row. 1.5 s delay per room, then the room text is written **only when nothing is unsaved**, conditional on the cursor (`$lt`, upsert, duplicate key = skip), so an entry never moves backwards. Final index at room close and in deletion drains (awaited before the file can be trashed); room destroy cancels the timer and waits for an in-flight write (deletion drains rely on it). Entries kept for active, deleting and trashed files (restore needs no re-index); purges delete them; the seeded README entry is written in the workspace-creation transaction. Failures: logged with ids and error codes only, retried with back-off. `SEARCH_INDEX=off`. `tests/integration/search.test.js` |
| M5-T5 | **Done — verified locally and in CI (run 51957164094, commits `666ddf5` + `782416b`)** | `server/search/rebuild.js`, `scripts/rebuild-search-index.js [--workspace <id>] [--force]` and migration **M-007** (creates `search_index_workspace`, then the same rebuild). Reads history from one snapshot (no partial log during a compaction), writes only `search_index`, conditional writes (never replaces a newer live entry), skips current entries (rerun = resume), removes orphans conditionally. Tests: drop + rebuild gives identical entries and results with history byte-identical; crash after 2 of 6 files, rerun completes with no duplicates; rebuild racing a live edit is skipped |
| M5-T6 | **Done — verified locally and in CI (run 51957164094, commits `666ddf5` + `782416b`)** | `GET /api/workspaces/:id/search?q=` (`files.read`): rate limit per account (60/min, 429 + Retry-After), membership (404), query 1–200 characters after trimming, one string, no control characters (400); `SEARCH_INDEX=off` → `{ status: 'unavailable' }`. Literal, case-insensitive `$regex` on the workspace's entries, `maxTimeMS` 2 s (503), 100 files, 20 matches per file, `truncated`. Every hit joined to the workspace's **active** files at query time; paths from `files`. Response: `fileId`, `path`, line/column/length and a 160-character line preview only. Matrix row; isolation test with a forged entry; text found within 2 s of "Saved" (asserted) |
| M5-T7 | **Done — verified locally and in CI (run 51957164094, commits `666ddf5` + `782416b`)** | `src/components/ide/SearchPanel.jsx`: sidebar **Explorer / Search** switch (both stay mounted), Ctrl/⌘+Shift+F (also in Monaco), palette command *Search in files*. Debounced (250 ms) requests, stale ones aborted; idle, loading, empty, unavailable, error (Retry), too-long states; results by file with match highlight; paths from the live tree (deleted files drop out). Keyboard: ↓ into results, ↑/↓/Home/End, Enter opens, Esc back/clear, Enter in the box searches again. Opening uses the normal tab flow; MonacoHost selects the match after the content's Yjs transaction (the caret anchor would otherwise undo it). Frontend tests (5 + palette) and `tests/e2e/search.spec.js` (3) |
| M5-T8 | **Done — verified locally and in CI (run 51957164094, commits `666ddf5` + `782416b`)** | `checkSearchIndex` (`server/search/rebuild.js`) and `scripts/check-search-index.js [--workspace] [--deep] [--repair] [--out]`: missing, stale, ahead, corrupt (`textHash`/length), workspace mismatch, content mismatch (`--deep`), orphan. Read-only unless `--repair`; JSON report with ids and counts only; exit 0/2/1. Background verifier every 30 min repairs the derived index (permitted by §4) and skips files with a live room. **Deviation:** entries store the newest history row id (`logCursor`, §4) rather than the roadmap's "state vector" |
| All other tasks | Not started | — |

### M1. Engineering baseline (S, about 1 week)

Why: V8, V9, V13, V14. Every later milestone depends on automated, observable runs.

| Task | Description | Acceptance test |
| --- | --- | --- |
| M1-T1 | GitHub Actions workflow: lint, Vitest, build, production E2E on `ubuntu-latest`; cache npm, Chromium and `mongod` | A pull request with a deliberately failing test fails CI; the workflow fails if Vitest reports 0 executed tests |
| M1-T2 | Structured JSON logger behind the existing `logger` interface, with key-based redaction | Unit test: a cookie, token, `password`, document text or awareness payload passed in log fields never appears in the output |
| M1-T3 | Request id for HTTP and WebSocket upgrades; one access-log line each | Integration test: a request produces exactly one line with id, route, status and duration, and the id is echoed in `X-Request-Id` |
| M1-T4 | Migration runner `scripts/migrate.js` and the `schema_migrations` collection, run at startup before listening; no migrations yet | Integration test: running it twice is a no-op; a failing migration stops startup with a logged error |
| M1-T5 | Opt-in `/api/metrics` (Prometheus text format, requires `METRICS_TOKEN`) with room, connection and persistence counters | Integration test: 404 without the token; counters change after a join and a flush; no ids in labels |
| M1-T6 | **CSP report-only** header on every response (policy in architecture §5.1) plus a same-origin report endpoint with rate limiting and size caps | Integration test: header present on pages and API; the report endpoint stores bounded entries and rejects oversized bodies |
| M1-T7 | **Spike: Q1/Q2, CSP compatibility.** Collect reports from the full E2E (login, IDE, Monaco workers, dialogs) in dev and production builds | A written list of every violation with its source; a decision on the nonce/hash strategy (D2-10) |
| M1-T8 | Extract tree, tab and session hooks from `IdeApp.jsx` into `src/lib/ide/` (no behavior change) | `IdeApp.jsx` under 350 lines; all existing tests unchanged |
| M1-T9 | Fix the `ARCHITECTURE.md` "one transaction" wording; verify `npm run db:up` and record the result | Doc diff; Docker result (pass or exact failure) in the Phase 2 report |
| M1-T10 | `X-SyncSpace-Build` header on every `/api` response and a client "reload to update" banner when it differs (D2-19) | Unit test: the banner appears only when the build id differs; integration test: header present on every route |

#### M1-T1 implementation notes

**Files:**
- `.github/workflows/ci.yml`: the workflow.
- `scripts/ci/check-vitest-report.js`: the Vitest report guard.
- `tests/unit/ci-vitest-report.test.js`: 11 tests.
- `README.md`: CI section and test count.
- `.gitignore`: `vitest-report.json`.

No application code or existing test changed.

**Workflow:**
- **`verify` job** (push to `main`, pull requests, manual):
  1. `npm ci`
  2. lint
  3. Vitest with a JSON report
  4. the guard (runs even if Vitest failed)
  5. `npm run build`
  6. Playwright E2E with `E2E_PROD=1` on bundled Chromium
  
  Diagnostics (`test-results/` and the Vitest report) are uploaded on failure.
- **`e2e-dev` job** (nightly at 03:17 UTC, and manual): the same E2E against the dev server (D2-2).
- **Security and reproducibility:** `permissions: contents: read`, `persist-credentials: false`, no secrets, no `pull_request_target`, Node 24, `NEXT_TELEMETRY_DISABLED=1`. Every action is pinned to a full commit SHA, with the tag in a comment: checkout v7.0.1, setup-node v7.2.0, cache v6.1.0, upload-artifact v7.0.2. Their input names were checked against each pinned commit's `action.yml`.
- **Caches:**
  - npm (setup-node);
  - `mongod`, through `MONGOMS_DOWNLOAD_DIR` outside `node_modules`, because `npm ci` deletes `node_modules`. The cache is restored before `npm ci` because mongodb-memory-server's postinstall downloads the binary;
  - Playwright browsers, keyed on `package-lock.json`.

**Guard:** fails when the report is missing or malformed, when 0 tests were executed, when any test or test file failed (including failures in hooks such as `beforeAll`), or when any test was skipped or marked todo (the Phase 1 "integration tests reported as skipped" case). `--allow-skipped` exists for deliberate exceptions.

**Verified locally** (Windows 11, Node 24.14.1):
- lint passes;
- the full Vitest suite run with the CI command: 115/115 passed, guard exit 0;
- a deliberately failing temporary test: Vitest exit 1, guard exit 1, file removed afterwards;
- a run that executes zero tests (`--passWithNoTests`): **Vitest exit 0**, guard exit 1;
- production build passes;
- production E2E: 2/2 passed (locally with installed Chrome; CI uses bundled Chromium);
- workflow YAML parsed; structure and SHA pinning checked by script.

**Verified on GitHub** (commit `7f0bd3e`, `ubuntu-latest`):
- Push-triggered run, success: https://github.com/alihussnain1122/syncspace/actions/runs/51671390507. `verify` passed: lint, Vitest 115/115 across 12 files, guard passed, build, production E2E 2/2. `e2e-dev` was skipped, as designed for a push.
- Manual run (`gh workflow run ci.yml --ref main`), success: https://github.com/alihussnain1122/syncspace/actions/runs/51770992159. `verify` had the same results as the push run, and `e2e-dev` passed: dev-server E2E 2/2.
- Deliberate failing-test check, failure as expected: https://github.com/alihussnain1122/syncspace/actions/runs/51771386502. Temporary draft PR #1 added a single test asserting `1 + 1` is 3. `verify` failed at the Vitest step (`AssertionError: expected 2 to be 3`) and at the guard step ("13 file(s), 116 test(s): 115 passed, 1 failed"); build and E2E were skipped. PR #1 was closed **without merging**, and the temporary branch `ci-check/deliberate-failure` was deleted on GitHub and locally. `main` was unchanged at `7f0bd3e`.
- Both M1-T1 acceptance criteria are met. A pull request with a failing test fails CI. A run executing 0 tests fails the guard: verified locally, where Vitest itself exits 0 with `--passWithNoTests`. That case was not reproduced on GitHub.
- Caches work. The first run saved the npm, `mongod` and Playwright caches, and the manual run restored all three from the primary key.
- Linux Chromium system dependencies and the Linux `mongod` download (MongoDB 8.3.16) work on `ubuntu-latest`.

**Remaining limitations:**
- **Branch protection is not enabled on `main`**, so a failing `verify` is reported but cannot block a merge. Making `verify` a required check is a repository setting, outside this task.
- **Q10 has only limited Linux evidence.** 3 CI runs (2 passing suites and 1 deliberate failure) showed no sign of the Vitest startup failure. That is too small a sample to close Q10, so it stays open.
- **The intermittent `ide-shell` test is still unresolved** (see below). It did not fail in CI.

**Flakiness observed locally during M1-T1 (recorded, not fixed; outside M1-T1's scope):**
- The Vitest startup failure ("Cannot read properties of undefined (reading 'config')", reported as "no tests") appeared in 3 consecutive single-file runs right after editing `scripts/ci/check-vitest-report.js`, then cleared without any change. Controlled runs with `fsModuleCache` on and off, after edits to the test file and to the module it imports, all passed. That hypothesis is unconfirmed. The guard turns this failure into a red CI run instead of a false pass. **Root cause found during M1-T2** (see the M1-T2 notes): the lower-case drive letter in the working directory.
- `tests/frontend/ide-shell.test.jsx` › "reflects honest connection states and unlocks editing after sync" failed once in a full-suite run (`expected 'connecting' to be 'syncing'`, line 125). It passed in 8 of 8 isolated runs and in 2 of 2 later full-suite runs. The test asserts synchronously right after `act()`, and under load the indicator can still show the earlier state. The likely cause is test timing (unconfirmed). If it recurs in CI, fix it in a separate task. Do not weaken the assertion or add a retry.

`actionlint` was not run (not installed; downloading it was out of scope).

#### M1-T2 implementation notes

**Files:**
- New `server/lib/logger.js`: an in-house logger with no dependency (D2-3).
- All server log call sites converted: `server.js`, `server/db.js`, `server/collab/server.js`, `server/collab/room.js`, `server/collab/persistence.js`, `server/http/app.js`.
- `server/create-server.js` now defaults to the structured logger.
- `LOG_LEVEL` added in `server/config.js`, `.env.example` and the README variable table.
- Tests: new `tests/unit/logger.test.js` (19 tests); 3 `LOG_LEVEL` tests in `tests/unit/config.test.js`.

**Design:**
- **Records:** one JSON object per line on stdout: `{ time, level, msg, event?, ...context, ...fields }`.
- **Call forms:** `logger.warn('db.unreachable', 'MongoDB unreachable', fields)` (event, message, fields), and the console-style `logger.error(msg, err)` is still accepted. The optional `logger.x?.()` interface is unchanged, so the test harness's `quietLogger` works without edits. `child(bindings)` adds context such as `reqId` or `room`; generating `reqId` is M1-T3.
- **Controlled fields:** `time`, `level`, `msg` and `event` are set only by the logger. Colliding keys from fields or context are renamed (`_time`, `_level`, `_msg`, `_event`). `event` must match `^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$`; otherwise it is written as `log.invalid_event_name`, so line breaks or other injected text can't appear in it.
- **Redaction** runs on the final assembled record (context merged with call fields). It matches key names case- and separator-insensitively:
  - names containing password, passwd, secret, token, cookie, authorization, credential, apikey, privatekey, session, awareness or email;
  - names exactly equal to auth, text, content, contents, body, update, updates, doc, document, state or states.
- **Value masking** in every string, including `msg`, error messages and stacks: `scheme://user:pass@` becomes `scheme://[REDACTED]@`, and email addresses become `[EMAIL]` (for example in MongoDB duplicate-key messages). Long strings are cut to 2,000 characters before masking, and the token crossing the cut is dropped, so half a credential cannot remain.
- **Errors keep only** `name`, `message`, `code` and `stack` (architecture §5). `cause` is never serialized, because it can hold arbitrary data or a nested error with sensitive text. Driver extras such as `errInfo` or `command`, which can contain document data, are dropped. This replaces the Phase 1 API error handler's logging of the whole error object; that handler now logs only the method and the route *pattern* (never the raw path or query string).
- **Robustness:** handles circular references, throwing getters, hostile proxies, depth (6), arrays (20 items), keys (50), BigInt, Map/Set, binary data (logged only as a byte count) and ObjectIds (logged as hex). If a record still cannot be serialized, the fallback line is built only from literals, so it is valid JSON. A failing output stream is ignored. The logger never throws.
- **Messages are constants.** No call site interpolates values into `msg`; ids, attempts and errors go in fields.

**Verified locally** (Windows 11, Node 24.14.1, run from `D:\syncspace`):
- targeted logger and config tests: 26/26;
- **mutation check:** with key redaction disabled, the 3 redaction tests fail; with the file restored byte for byte, they pass;
- lint passes;
- full Vitest with the CI command: 136/136 across 13 files, guard passed;
- production build passes;
- production E2E: 2/2;
- **smoke test of `server.js`:**
  - an invalid `LOG_LEVEL` produces one `server.config_invalid` JSON line;
  - an unreachable MongoDB URI with a fake password produces `db.unreachable` and `server.ready` JSON lines, and the password appears nowhere in the output.

**Finding: root cause of the Vitest startup failure (Q10):**
- "Cannot read properties of undefined (reading 'config')" / "no tests" occurs **deterministically when the working directory's drive letter is lower case** (`d:\syncspace`, which Git Bash produces with `cd /d/...`). It passes with `D:\syncspace`: 4 of 4 runs each way, on unchanged files.
- This explains the earlier "intermittent" failures and why it has never appeared on Linux CI, where paths have no drive letter.
- Not fixed in M1-T2. Local workaround: run tests from a shell whose working directory uses an upper-case drive letter. Q10 can be closed as "not a Linux CI issue" once you accept this finding.

**Limitations:**
- Next.js's own startup output is still plain text.
- The CLI scripts in `scripts/` and browser `console` output are unchanged; they are out of scope.
- Redaction is key-based plus URI and email masking. A secret placed in a non-sensitive key or in free text (other than a URI or email) would not be masked, so call sites must pass only ids and errors, as they do now.
- Development logs are JSON too (no pretty printer, per D2-3).
- Not yet run on GitHub CI.

### M2. Data safety and deletion lifecycle (L, about 2.5–3 weeks)

Why: V1, V3, V6, V7. Approved: D2-1 (replica set), D2-5 (limits), D2-7 (30-day trash). The deletion lifecycle is designed **independently of transactions** (architecture §2.3).

| Task | Description | Acceptance test |
| --- | --- | --- |
| M2-T1 | **Spike: Q6/Q7, replica set on Docker Desktop and Windows**, member host naming, and `MongoMemoryReplSet` disk use | A documented working setup or the exact blocker; a decision on the connection string |
| M2-T2 | Single-node replica set in Docker Compose (`--replSet rs0` with idempotent init) and tests moved to `MongoMemoryReplSet`; startup detects a missing replica set and explains the fix | All existing tests pass on the replica set; startup against a standalone server prints the remediation message |
| M2-T3 | Pre-apply size limits (1,000,000 characters, 8 MB state), close code 4413, read-only client state, warning at 90% | Integration test: growing past the limit is refused, the server keeps the last valid state, the room still persists, other clients are unaffected, and the client shows "too large / not saved" |
| M2-T4 | Compaction with back-off and a BSON guard (refuse to write above 15 MB and alert, never retry on every flush) | Unit test with injected failure: logged once per window, flushes succeed, no full re-encode per flush |
| M2-T5 | Migration: audit existing documents against the limits; over-limit files are flagged, never truncated | Fixture test: an oversized Phase 1 file loads, stays readable, and refuses growth |
| M2-T6 | `files.state` field and migration (`active` for every existing node); partial unique index on `{state:'active'}` built before the old index is dropped | Migration test on a Phase 1 fixture: idempotent; uniqueness still enforced among active nodes; trashed and active nodes can share a name |
| M2-T7 | **Deletion fence** in the collab server: an in-memory per-file fence checked by `getRoom`, re-checked after `authorize()`, after `room.load()` and immediately before `wss.handleUpgrade` | Unit and integration tests: an upgrade that started before the fence and completes after it is rejected; a fenced room creates no new rooms |
| M2-T8 | **Write stop** in `Room`: once fenced, sync step 2 and update messages are dropped; pending persistence is flushed (edits accepted before the fence are kept); persistence is then disabled | Integration test: edits sent after the fence never reach MongoDB; edits acknowledged before it survive restore from trash |
| M2-T9 | **Deletion state machine** `active → deleting → trashed` using conditional updates and a `deletionId`; includes a sweep for children created concurrently under a folder being deleted | Race tests: concurrent create-in-folder during a folder delete leaves no active orphan; concurrent rename or delete of the same node → exactly one winner, the other gets 409 |
| M2-T10 | Restore `trashed → active` (conditional update), resolving name clashes with ` (restored)` suffixes | Restored content equals the pre-delete Y.Text; clash naming tested |
| M2-T11 | Purge `trashed → purging → removed`: history, search index entries and file record, in that order; a 30-day sweeper job (not a TTL index, because a TTL index would leave orphaned history) | Test: purge removes every `doc_updates` row **of the purged files only** (this is the approved trash purge, not orphan cleanup); a crash simulated between steps is completed on the next sweep |
| M2-T12 | Startup recovery: nodes stuck in `deleting` complete to `trashed`; `purging` completes (history is deleted before the record, so purge creates no orphans) | Integration test seeds each stuck state and restarts; the end state is consistent; the `doc_updates` count only drops for purged files |
| M2-T13 | Use transactions for workspace creation and for state change + activity entry (activity entries arrive in M6), as defense in depth | Fault-injection test: workspace creation leaves no partial records |
| M2-T14 | Backup and restore procedure (`mongodump`/`mongorestore`) plus `scripts/backup.js`, which records a backup marker that migrations require | A test restores a dump into a fresh database and all Y.Texts match; migrations refuse to run without a marker newer than 24 h |
| M2-T15 | **Orphan detection (M-006, Q12):** mark orphaned `doc_updates` with `orphan: { detectedAt, runId }`, write a `migration_reports` entry, expose a metric; the sweeper keeps detecting and marking; **nothing is deleted** | Fixture with orphans: every orphan row marked, report counts equal marked rows, the total `doc_updates` count and all row bytes are unchanged; running it again is a no-op |
| M2-T16 | `scripts/purge-orphaned-history.js --run <id> --confirm <id>`: a separate operation, never called by migrations, the sweeper or the downgrade script; deletes only rows marked by that run whose file is still missing | Tests: refuses without a matching `--confirm`; skips rows whose file reappeared; a code-search test asserts no automatic caller exists |

### M3. Collaboration-aware undo and redo (M, about 1.5 weeks)

Why: V2. The design guarantees that undo only reverts transactions whose origin is the local user's own editor binding (architecture §3.1).

| Task | Description | Acceptance test |
| --- | --- | --- |
| M3-T1 | **Spike: Q3/Q4, undo entry points.** Inventory every path into Monaco's undo: keybindings, `editor.trigger`, the F1 palette, the context menu, native `beforeinput historyUndo`, touch and the macOS menu | A written inventory, each with an interception method and a test approach |
| M3-T2 | `Y.UndoManager` in `FileSession` with an **empty default tracked-origin set**; `MonacoHost` adds and removes its binding as a tracked origin on bind and unbind | Unit test: transactions with the provider, persistence or any other origin are never captured |
| M3-T3 | Property test (seeded random interleavings of A and B inserts and deletes; A undoes everything) | For 500 seeds: every character B inserted that B did not delete is still present; replicas converge; A's redo restores A's state |
| M3-T4 | Route every entry point from T1 to the UndoManager; Monaco's own stack is never used | E2E for each entry point: Alice undoes, and Bob's text remains in both editors |
| M3-T5 | Restore selection with relative positions on stack-item pop | Unit test: after remote inserts before the caret, undo puts the caret at the right logical place |
| M3-T6 | Undo history is kept across tab switches and cleared when the tab closes | E2E: switch away and back, then undo still works; closing and reopening starts with an empty stack |

### M4. Roles, permissions, email-bound invitations and verified identity (L, about 4 weeks)

Approved: D2-4 (owner, editor, viewer) and D2-8 (invitations).

| Task | Description | Acceptance test |
| --- | --- | --- |
| M4-T1 | `server/services/permissions.js` table and `requirePermission`; the existing routes are mapped with no behavior change for owner and editor | Table-driven test: route × role → status; Phase 1 owner and editor behavior unchanged |
| M4-T2 | `viewer` role in REST (read-only routes only) | Matrix test includes viewer: writes get 403, non-members still get 404 |
| M4-T3 | Viewer allow-list in `Room` (sync step 1, awareness, query-awareness) | Raw-WebSocket test: a viewer's update is ignored, MongoDB is unchanged, the viewer stays connected and its cursor is broadcast |
| M4-T4 | Role changes on live sockets (close code 4405). With no unsaved edits, the client reconnects as a viewer. **With unsaved edits (Q9), the session is frozen:** provider disconnected (no further collaboration updates), model read-only, local buffer preserved, "Not saved — you are now a viewer" warning, **Copy unsaved text** (with a fallback for when the Clipboard API is unavailable), and an explicit **Discard and continue as viewer**; leave-page warning while frozen. The same component handles 4413. | Integration test: an editor downgraded while typing has later edits refused by the server within 2 s. E2E: the frozen buffer keeps the local text while another user edits (no remote merge); Copy puts the exact local text on the clipboard; the status never shows Saved for it; after Discard the editor shows the server text; nothing from the frozen buffer reaches MongoDB, `search_index` or `activity` |
| M4-T5 | **Email-bound invitations (Q8):** create with a normalized email (Phase 1 `validateEmail` rule), at most one pending per workspace and email, list, revoke, preview (masked email), accept (hashed single-use token, 7-day expiry, matching **verified** email, atomic accept); `manual` and `system` delivery modes | Tests: invalid, expired, used and revoked tokens get one uniform error; **a mismatched email is rejected and the token is not consumed**; **an unverified matching account is rejected and the token is not consumed**; a case or whitespace variant of the address matches; concurrent double-accept gives one membership; only hashes are stored; preview never shows the full address |
| M4-T6 | Registration with a valid invitation while public registration is closed; the registration email must equal the invitation email | Tests: no, invalid or **mismatched-email** token → 403 and no account created; a matching token creates the account; it stays unverified (not a member yet) for a `manual` invitation, and is verified and joined for a `system` invitation |
| M4-T7 | Ownership transfer (owner → existing member) | Test: exactly one owner afterwards; the previous owner becomes editor |
| M4-T8 | Workspace deletion through the same fence + state lifecycle (workspace state `deleting → trashed`, 30-day purge) | Test: all workspace sockets close; no joins during deletion; restore within 30 days works |
| M4-T9 | UI: role badges, members dialog role picker, invitation dialog (email, role, delivery mode, notice when operator verification will be needed), view-only editor state | E2E (dev outbox): owner invites an email address, the invitee registers with that address and opens the delivered link, joins with the expected role; a viewer cannot type |
| M4-T10 | **Email verification (Q8, method A):** `users.emailVerifiedAt` and `emailVerifiedMethod`; `email_verifications` (hashed token, 24 h, single use); request and confirm routes (rate limited); `emailVerified` in `/api/auth/me`; Phase 1 accounts start unverified; confirmation sets `emailVerifiedAt` and inserts an `audit_events` record (`method: 'mail'`, `actor: 'self'`, `verificationId`) in one transaction | Tests: confirmation only works for the signed-in account the token was issued to; expired or used tokens fail; exactly one audit record per verification, with no token or hash in it; an unverified account can still sign in and use existing memberships (Phase 1 behavior unchanged) |
| M4-T11 | **Mail transport** `server/mail/` (`smtp`, `dev-outbox`, `none`); config validation (**production refuses `dev-outbox`**); invitation send and re-send, **rotating the token when a `manual` invitation is emailed**; system-delivered tokens are never shown or logged | Tests: startup fails for `dev-outbox` in production; the token never appears in API responses or logs for `system` delivery; re-sending a manual invitation revokes the old token |
| M4-T12 | **Operator attestation (Q8, method B):** `scripts/verify-email.js --email --reason --operator <label>`, which sets the verification fields and inserts an `audit_events` record (`method: 'operator'`, actor = operator label, reason) in one transaction, plus a structured log line; `scripts/audit.js --user <email>` reads the records | Tests: marks only an existing account; refuses without `--reason` or `--operator`; writes exactly one audit record; not reachable over HTTP (route matrix test) |
| M4-T14 | **Verified identity for new memberships (Q13):** one `grantMembership` check used by direct add, invitation acceptance, ownership transfer and `scripts/add-member.js`; `409 email_unverified` with an explanation; `emailVerified` in the member list; **Unverified** badge and inline refusal reason in the members dialog. The creator's own new workspace is out of scope | Tests: owner adds an unverified account → 409 and no membership; after verification by mail **or** operator, the same add succeeds; invitation acceptance and ownership transfer to an unverified account are refused; `add-member.js` refuses unverified accounts; a code-search test asserts that `memberships.insertOne` appears only in `grantMembership` and workspace creation; E2E: the badge and the refusal text are shown |
| M4-T15 | **Transition policy (Q13):** migration M-008 reports unverified accounts holding memberships, **without changing any membership**; a "Verify your email to be added to new workspaces" banner for unverified users; README and Phase 2 report sections describing the policy | Fixture test: membership count, contents and roles are identical before and after all migrations; an unverified Phase 1 member can still open and edit their files; the report counts match the fixture |
| M4-T16 | **Phase 1 test setup update:** `tests/e2e/collab.spec.js` and the integration tests that add members first verify the invited account (through the dev outbox or the harness calling the same service as `verify-email.js`) | All existing assertions unchanged (diff review); the suites pass; a new negative test shows that adding without verification fails |
| M4-T13 | No-mail UX: when `MAIL_TRANSPORT=none`, verification and invitation screens explain that an administrator must verify the address; acceptance stays blocked until verified | E2E with `none`: the invitee sees the explanation and cannot accept; after `verify-email.js` they can accept |

### M5. Search and navigation (M, about 2 weeks)

Refined D2-6: Yjs stays the source of truth; the search index is separate, derived, and can be rebuilt at any time.

| Task | Description | Acceptance test |
| --- | --- | --- |
| M5-T1 | Quick open (Ctrl+P), fuzzy search over the client's tree | Unit benchmark: under 50 ms for 2,000 nodes; keyboard-only E2E |
| M5-T2 | Command palette (Ctrl+Shift+P) over real commands only | Test enumerates every command and asserts its handler runs |
| M5-T3 | Move dialog and `PATCH parentId` with a cycle check, 409 on collision, and a refusal to move into a node that is not active | Tests: moving into a descendant is rejected; moving into a folder being deleted is rejected; the tree updates live |
| M5-T4 | `search_index` collection and an **indexer module** that subscribes to the room's "persisted" event; failures never affect saving | Test: an injected indexer failure leaves "Saved" and persistence unaffected; the index catches up after recovery |
| M5-T5 | `scripts/rebuild-search-index.js` (whole database or one workspace), reading `doc_updates` read-only; the same code runs as a migration | Test: drop the collection, rebuild, and the results match the live documents; the Yjs log is untouched (byte comparison) |
| M5-T6 | Search API: literal, case-insensitive, result cap, `maxTimeMS`; paths resolved at query time; only active nodes; member-scoped | Tests: never returns another workspace's or trashed results; text typed by another user is found within 2 s of "Saved" |
| M5-T7 | Search panel UI (Ctrl+Shift+F) with results that open the file at the line | E2E: search, click a result, the editor shows that line |
| M5-T8 | Index staleness check: entries store the persisted state vector; a background verifier re-indexes mismatches | Test: a corrupted index entry is detected and repaired |

### M6. Workspace activity history (S, about 1 week)

Approved: D2-9. Structural file and membership events, 90-day retention, never content or keystrokes.

| Task | Description | Acceptance test |
| --- | --- | --- |
| M6-T1 | `activity` collection, TTL index (90 days), writer helper with a schema allow-list of fields | Schema test: unknown fields are rejected; no content or awareness fields can be written |
| M6-T2 | Emit from every mutating service (file create, rename, move, trash, restore, purge; member, role, invitation and ownership events; workspace deletion) | Table test: each mutation writes exactly one entry, with a name and path snapshot |
| M6-T3 | Activity API with cursor pagination, readable by **all members** (Q11), through a serializer allow-list (actor id and display name, type, target id, name and path, time, masked invitee address) | Tests: owner, editor and viewer each get 200 and a non-member gets 404; a response-schema test fails if any field outside the allow-list appears (no content, keystrokes, cursors, tokens, token hashes, full emails, session or verification data); pagination is stable while new entries are written |
| M6-T4 | Activity panel UI | E2E: a rename appears in the other user's panel |

### M7. Security hardening and accounts (M, about 1.5–2 weeks)

| Task | Description | Acceptance test |
| --- | --- | --- |
| M7-T1 | **Gate:** enforce the CSP only after M1-T7 shows zero unresolved violations across the full E2E in production and dev builds | Documented report: violations = 0, or each one resolved with its reason |
| M7-T2 | Enforce CSP using the strategy chosen in M1-T7: nonce on routes that already render per request, build-time hashes on static routes (D2-10); no route changes rendering mode | Test: the build output still lists `/`, `/login`, `/register` as static; an injected inline script is blocked; zero violations in the E2E |
| M7-T3 | `TRUST_PROXY` setting and rate limiting keyed on `req.ip`; per-account login throttle | Tests: with it unset, `X-Forwarded-For` is ignored; with it set, separate buckets per client |
| M7-T4 | Change password, which revokes the user's other sessions (and their live sockets) | Test: other sessions get 401 and their sockets close with 4401; the current session continues |
| M7-T5 | Session list and revoke, with `lastSeenAt` and a browser label and no IP addresses (D2-13) | Schema test: no IP field is stored; revoking closes that session's sockets |
| M7-T6 | `scripts/create-user.js` for operators | Test: creates a user while registration is closed; refuses duplicate emails |
| M7-T7 | HSTS in production and `npm audit --audit-level=high` in CI | Header test; CI step fails on a seeded vulnerable fixture (dry run) |

## 4. Unresolved technical questions

Tracked in [PHASE_2_DECISIONS.md, "Open questions"](PHASE_2_DECISIONS.md#open-questions). Each one has a resolving task:

| Id | Question | Resolved by |
| --- | --- | --- |
| Q1 | Can Next 16 apply a per-request nonce through the custom server without changing rendering modes, and are the static pages' inline scripts the same on every load within a build, so they can be hashed? | M1-T7 |
| Q2 | Which CSP directives do Monaco 0.58 workers, fonts and styles actually need (`blob:`? `data:`? any `eval`)? | M1-T7 |
| Q3 | Which entry points reach Monaco's undo, including native `historyUndo` input events, which Monaco does not handle? | M3-T1 |
| Q4 | Can Monaco's own undo stack be kept empty or bounded with public API, so it doesn't grow in memory? | M3-T1 |
| Q5 | Is `update.byteLength ≥` the number of UTF-16 code units inserted, for every update the client can send (v1 encoding, merged updates)? | M2-T3 (property test) |
| Q6 | Does the single-node replica set work on Docker Desktop for Windows with the existing port binding, and what host name should the member use? | M2-T1 |
| Q7 | Does `MongoMemoryReplSet` fit the CI runner and local disk limits (500 MB free per instance)? | M2-T1 |
| Q14 | Which SMTP client to use: `nodemailer` (MIT) or a minimal in-house client? (D2-23) | **Answered (M4 Batch 2): `nodemailer` 10.6.11**, see `PHASE_2_DECISIONS.md` |
| Q15 | Clipboard copy on non-secure origins (plain HTTP on a LAN), where `navigator.clipboard` is unavailable: is the selected text area fallback enough on all supported browsers? | **Answered for Chromium (M4 Batch 1)**; Firefox, Safari and touch still need a manual check. See `PHASE_2_DECISIONS.md` |
| Q16 | Should email normalization go beyond Phase 1's trim and lowercase (Unicode NFC, IDN domains)? Changing it would affect existing accounts | **Answered (M4 Batch 2): no, the Phase 1 rule is kept exactly** (pinned by tests), see `PHASE_2_DECISIONS.md` |

Resolved: Q8 (email-bound), Q9 (offer copy), Q11 (all members), Q12 (no automatic deletion) in revision 3; Q13 (verified email required for direct additions) in revision 4; see [PHASE_2_DECISIONS.md](PHASE_2_DECISIONS.md).

## 5. Migration and rollback summary

The full procedures are in [architecture §9](PHASE_2_ARCHITECTURE.md#9-migration-and-rollback). In short:

- **Always take a backup first** (M2-T14 procedure; migrations refuse to run without a recent backup marker). Migrations run in a fixed order, are idempotent, and are recorded in `schema_migrations`. Each has a documented verification query and a rollback step.
- **Rolling back to Phase 1 code is supported only after a defined preparation:**
  - Purge or restore trashed nodes (Phase 1 code ignores `state` and would show trashed files as active).
  - Convert or remove `viewer` memberships (Phase 1 code would let viewers edit).
  - Restore the full unique index.
  - Restore or purge deleted workspaces (Phase 1 code ignores the workspace `state` and would show them as active).
  
  Other new collections are ignored by Phase 1 code. Only derived ones (`search_index`, `csp_reports`) may be dropped. `migration_reports` and orphan markers are always kept.
- **No membership is revoked or changed by any migration** (Q13). M-008 only reports unverified accounts with memberships.
- **Orphaned history is never deleted** by any migration, rollback or downgrade step (Q12). Rolling back M-006 only removes the markers.
- **Replica set:** reversible by restarting `mongod` without `--replSet` and removing `replicaSet=rs0` from the URI. The data files are compatible.

## 6. Phase 1 behavior that intentionally changes

| Behavior | Phase 1 | Phase 2 | Milestone |
| --- | --- | --- | --- |
| Deleting a file or folder | Permanent | Moves to trash (30 days), restorable | M2 |
| Very large edits | Accepted without limit | Refused above 1,000,000 characters or 8 MB, with a read-only notice | M2 |
| Undo/redo | Monaco's local stack | Own edits only (Yjs) | M3 |
| Membership | owner/editor | + viewer (read-only); owner-only member management unchanged | M4 |
| Registration when closed | Always refused | Allowed with a valid invitation **for the same email** | M4 |
| Invitations | None (add an existing account by email) | Email-bound links; accepting requires a verified matching email | M4 |
| Owner adds an existing account directly | Any account | **Only verified accounts** (`409 email_unverified` otherwise); same for ownership transfer (Q13) | M4 |
| Email verification | Not tracked | Tracked and audited; Phase 1 accounts start unverified, shown as **Unverified**; signing in and **existing memberships are preserved** (never revoked) | M4 |
| Editor downgraded with unsaved edits | n/a | Frozen buffer with a warning and Copy (Q9) | M4 |
| MongoDB | Standalone | Single-node replica set | M2 |
| Response headers | No CSP | CSP report-only (M1), then enforced after validation (M7) | M1/M7 |

Everything else (API shapes, room URLs, close codes 4401/4403/4404, the save indicator, the layout) stays the same. New protocol elements are additive.

## 7. Risks and mitigation

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| An undo entry point bypasses the UndoManager | Medium | High | M3-T1 inventory plus an E2E per entry point; property test M3-T3 |
| A join sneaks in during deletion | Low | High | Fence re-checked at 3 points (M2-T7), state check in authorization, write stop in the room (M2-T8), recovery sweep (M2-T12) |
| Replica set friction on Windows | Medium | Medium | M2-T1 spike before any code depends on it |
| CSP breaks Monaco or Next.js | Medium | Medium | Report-only first, enforcement gate M7-T1, no change in rendering mode |
| Search index diverges from Yjs | Low | Low | The index is derived only; verifier (M5-T8) and rebuild script (M5-T5) |
| Viewer enforcement misses a path | Low | High | Allow-list (fails safe), raw-frame tests |
| Migration damages data | Low | High | Backup first, fixture tests, idempotent steps, verification queries |
| No mail transport, so invitees can't verify | Medium | Medium | Audited operator verification (M4-T12), a clear no-mail UX (M4-T13); never weaken the binding |
| A system-delivered token leaks through the owner UI or logs | Low | High | Never returned or logged; token rotation on re-send; tests in M4-T11 |
| Scope creep | High | Medium | Deferred list is closed for Phase 2 |
| Vitest startup failure hides failures in CI | Low | High | CI treats 0 executed tests as failure |

## 8. Test strategy

- **Unit:** permission table, size checks (including the Q5 property test), fuzzy match, logger redaction, the UndoManager property test, state transitions.
- **Integration (real `mongod`, replica set from M2):** route × role matrix, raw-WebSocket viewer and oversize tests, deletion races with deterministic hooks (the test harness can pause between lifecycle steps), migrations on a Phase 1 fixture run twice, recovery after simulated crashes, rebuilding the search index from scratch.
- **E2E (Playwright):** each user-visible flow, each undo entry point, CSP violation capture on every spec (report-only from M1, must be zero before M7).
- **CI gates:** lint, Vitest with a non-zero executed count, build, production E2E, and `npm audit` (M7). The dev-mode E2E runs nightly or on demand.
- **Manual (documented):** real mobile devices, a screen-reader pass, the Docker Desktop replica set on Windows, and a capacity check with `scripts/load-smoke.js`.
- **Rule:** no existing assertion is weakened, and no timeout is raised to hide a failure.

## 9. Deferred (closed for Phase 2)

| Item | Reason |
| --- | --- |
| Terminal, code execution, debugger, Git, extensions, AI, billing, voice/video | Outside the product principles and `AGENT.md` |
| Multi-instance scaling | D2-12 (approved deferral) |
| ZIP export | D2-11 (approved deferral) |
| Document version history | Needs checkpoints and a restore that does not replace the document; Phase 3 candidate |
| Email invitations, SSO | No free, self-contained option needed now |
| Drag-and-drop moves, uploads | The "Move to…" dialog covers moving |
| Cross-file TypeScript diagnostics, cursor polish beyond fixes | No verified defect or collaboration need |
