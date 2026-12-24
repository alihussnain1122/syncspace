# SyncSpace Phase 2 architecture (proposal)

Status: **revision 4 (final decisions Q8, Q9, Q11, Q12, Q13 included). Not implemented, except M1-T1 (CI, which has no architecture changes).** This document describes changes to the Phase 1 architecture ([ARCHITECTURE.md](ARCHITECTURE.md)), which stays the reference for everything not mentioned here. Finding ids (V1–V14), milestones and task ids (M2-T7 and so on) refer to [PHASE_2_ROADMAP.md](PHASE_2_ROADMAP.md). Decision ids (D2-n) and question ids (Q-n) refer to [PHASE_2_DECISIONS.md](PHASE_2_DECISIONS.md).

Guiding constraints:
- One Node process, one port, one WebSocket transport. Multi-instance is out of scope (D2-12).
- **Yjs is the only source of truth for file content.** The search index is derived, separate, and can be rebuilt (§4).
- Changes are additive. Phase 1 behavior only changes where the roadmap lists it in §6.

## 1. Overview

```
                    ┌──────────────────────────────── Node process ────────────────────────────────┐
 Browser            │ Express /api   permissions table (M4) · lifecycle service (M2) · invitations │
  IDE shell         │                search API (M5) · activity (M6) · JSON logs + req ids (M1)    │
   + palette/search │                                                                              │
  FileSession       │ Collab server  fence registry (M2) · role on conn (M4)                       │
   + UndoManager    │   Room ── write gate (fence, size limit, viewer allow-list)                 │
     (M3)           │     └─► RoomPersistence ─► doc_updates (format unchanged)                     │
                    │              └─ "persisted" event ─► Search indexer (M5) ─► search_index      │
                    │ Background jobs: lifecycle sweeper (trash purge, crash recovery), index verifier│
                    │ Migration runner (startup, before listen)                                    │
                    └──────────────────────────────────────────────────────────────────────────────┘
                                   MongoDB single-node replica set (D2-1)
```

## 2. Persistence and data safety (M2)

### 2.1 Document limits with BSON headroom (D2-5, fixes V1)

Limits (configurable, approved defaults):
- `MAX_FILE_TEXT_CHARS = 1_000_000` (Y.Text length in UTF-16 code units)
- `MAX_FILE_STATE_BYTES = 8 MiB`

**Checked before applying, because a CRDT update cannot be rolled back.** In `Room.handleMessage`, before the sync step 2 or update payload reaches `Y.applyUpdate`, the update is rejected if either of these holds:

1. `ytext.length + update.byteLength > MAX_FILE_TEXT_CHARS`. In the v1 update encoding, inserted strings are UTF-8 encoded, and one UTF-16 code unit always takes at least one byte, so the byte length is an upper bound on the characters inserted. Q5 is a property test that confirms this for every update shape the client can produce.
2. `room.stateBytesEstimate + update.byteLength > MAX_FILE_STATE_BYTES`, where `stateBytesEstimate` starts as the exact `encodeStateAsUpdate(doc).byteLength` when the room loads and then adds each applied update's size. Merging never grows the state, so the estimate is an upper bound. It is reset to the exact value after each compaction.

On rejection, the server closes that connection with **4413 (file too large)**. The client marks the session read-only: "This file reached its size limit. Your latest edits were not saved." The rejected edits stay only in that browser tab, and the status never says Saved. Other connections and the room are unaffected.

**BSON headroom (16 MiB per document):**

| Write | Largest possible size | Headroom |
| --- | --- | --- |
| Flush batch (merged pending updates) | Pending flushes at 512 KiB, plus at most one 4 MiB frame → about 4.5 MiB | about 3.5× |
| Compacted full state | ≤ 8 MiB (guaranteed by check 2) + metadata | about 2× |
| Hard guard before every insert | Refuse to write if the encoded size is above 15 MiB; log an error, raise a metric, never retry on every flush | — |

With these limits, the chunked-compaction fallback from revision 1 is not needed and has been removed. Existing Phase 1 files above the limits are flagged by migration M-005: they stay readable and editable for deletions, but refuse growth, and are **never truncated**.

### 2.2 Bounded compaction
- Compaction runs only when `writesSinceCompaction ≥ 100` **and** `now ≥ nextCompactionAt`.
- On failure: exponential back-off (1 min up to 1 h), one log line per window, and the `persist_compaction_total{result="error"}` metric. Flushes are unaffected.
- The insert-then-delete order is unchanged.

### 2.3 Explicit file deletion lifecycle (fixes V3, V7; refinement 3)

**Why transactions are not enough:**
- A MongoDB transaction makes the *database* writes of a deletion atomic. It does not stop a live, in-memory room from accepting WebSocket updates and inserting `doc_updates` rows outside the transaction.
- Snapshot isolation lets a concurrent WebSocket upgrade read the pre-deletion state and join afterwards.
- Room persistence writes are not part of any request's transaction.

Deletion therefore needs **an in-process fence and write stop**, plus **a durable state** in MongoDB that survives restarts. Transactions are used only as extra protection for related writes (§2.4).

#### States

```
                 delete (CAS)            rooms closed, edits flushed (CAS)
   active ───────────────────► deleting ─────────────────────────────────► trashed
     ▲                            │  crash: sweeper completes ─────────────────┤
     │   restore (CAS)            │                                             │
     └────────────────────────────┼─────────────────────────────────────────────┤
                                  │                    purge (CAS, manual or 30 days)
                                  │                                             ▼
                                  │                                          purging ──► record removed
                                  │                                  crash: sweeper completes
```

`files` fields: `state`, `deletionId`, `trashRootId`, `deletedBy`, `deletingAt`, `trashedAt`, `originalParentId`. Every transition is a **conditional update** that matches the expected `state` (and `deletionId`), so concurrent operations have exactly one winner. The loser gets 409 (`already_deleted`, `deletion_in_progress`).

#### Gates: where new connections and edits are refused

| Gate | Where | What it checks |
| --- | --- | --- |
| G1 durable state | `authorize()` (upgrade), `requireNodeAccess` (REST) | `state === 'active'`; otherwise 404 for REST and a refused upgrade |
| G2 fence registry | `collab.fence(fileIds, deletionId)`, an in-memory `Map<fileId, deletionId>` | Checked in `getRoom()` (no new rooms), after `authorize()`, after `await room.load()`, and **immediately before `wss.handleUpgrade`**, in the same synchronous step that adds the connection |
| G3 room write stop | `room.acceptingUpdates = false` | Sync step 2 and update messages are dropped (counted in the `updates_rejected_total{reason="deleting"}` metric) |
| G4 persistence | `RoomPersistence.disable()` after the final flush | No inserts after the room is destroyed |
| G5 mutation CAS | rename, move, create-child | Filters on `state: 'active'` (and the parent being active) |

#### Delete procedure (`lifecycle.deleteNode`)

1. Check authorization and `files.write` permission. Generate `deletionId`.
2. **Conditional update on the root node**, `active → deleting`. If nothing matched: 404 if the node is gone, otherwise 409.
3. **Mark the subtree:** repeatedly set `state: 'active'` children of the frontier to `deleting` with the same `deletionId` and `trashRootId`, until there are none left.
4. **Fence** every id (G2). From this point no connection can join, and no room can be created, in this process.
5. **Drain the rooms:**
   - set `acceptingUpdates = false` (G3);
   - `await persistence.flush()` — edits accepted before the write stop are kept and come back on restore;
   - close the connections with 4404;
   - `persistence.disable()` (G4);
   - destroy the room.
   
   If the flush fails because MongoDB is down, keep the room in memory (fenced and not accepting updates), respond **503**, and leave the node in `deleting`. The sweeper finishes it once MongoDB recovers, so no acknowledged edit is lost.
6. **Re-sweep:** any `active` node whose parent is `deleting` with this `deletionId` (a child created concurrently) is marked and fenced too, and step 5 runs for it.
7. **Conditional update** of all nodes with this `deletionId`, `deleting → trashed`, setting `trashedAt`.
8. Write the activity entry (M6), notify the tree, release the fence. From now on G1 rejects joins durably.

**Creating a child while its folder is being deleted:** `createNode` re-reads the parent after inserting. If the parent is no longer `active`, it removes the empty new node and returns 409. Together with step 6, this leaves no active orphans (race test M2-T9).

#### Restore
- Conditional update `trashed → active` for all nodes with the root's `deletionId`.
- If the root's original parent is no longer active, restore to the workspace root.
- If the root's name clashes with an active sibling, rename it to `name (restored)`, then `(restored 2)`, and so on.
- Children cannot clash, because nothing can be created inside a trashed folder.

#### Purge (manual "empty trash" by the owner, or after 30 days)
1. Conditional update `trashed → purging`.
2. Delete the `doc_updates` rows.
3. Delete the `search_index` entries.
4. Delete the file records.

Every step is idempotent. Purging is **not** a TTL index, because a TTL index would delete file records and leave their history orphaned.

#### Lifecycle sweeper (startup, then every 10 minutes)
- `deleting` older than 2 minutes with no fenced room in memory → finish steps 6–8. This covers a crash after step 2.
- `purging` → finish the purge.
- `trashed` with `trashedAt` more than 30 days ago → purge.
- Orphaned history (`doc_updates` whose `fileId` has no file record, left by Phase 1 V6/V7): **detect, mark and report only**, never delete (§9.6). Purge cannot create new orphans, because it deletes history before the file record.

#### Workspaces
The same lifecycle applies at workspace level (`workspaces.state`, M4-T8). `requireMembership` and `authorize()` require an active workspace. The fence covers every file room in the workspace and the workspace room. Purge cascades to its files.

### 2.4 Transactions as defense in depth (D2-1)
With the single-node replica set, `withTransaction` wraps related writes that have no in-memory side effects:
- workspace creation (workspace + membership + README record + seed update);
- invitation acceptance (consume token + insert membership);
- ownership transfer (two membership updates);
- email verification (setting `emailVerifiedAt` + the `audit_events` record, §5.5);
- each lifecycle transition **together with its activity entry**.

Correctness of deletion does **not** depend on transactions (§2.3).

### 2.5 Backup and restore
`mongodump --uri "$MONGODB_URI" --archive=syncspace-<date>.gz --gzip` and `mongorestore --drop --archive=… --gzip`. Exercised by M2-T14 (restore into a fresh database; every file's Y.Text matches). Taking a backup is the first step of every migration and rollback procedure (§9).

## 3. Collaboration

### 3.1 Undo that never reverses another user's changes (refinement 4)

**Mechanism:**
- `FileSession` creates `this.undoManager = new Y.UndoManager(this.ytext, { trackedOrigins: new Set(), captureTimeout: 500 })`.
- The tracked-origin set starts **empty**, so nothing is captured until a local editor binding exists. (UndoManager also tracks itself so that redo works.)
- In `MonacoHost`, each `MonacoBinding` is the transaction origin for local edits (`y-monaco.js:175-181`: `doc.transact(…, this)`). On bind: `undoManager.addTrackedOrigin(binding)`. On unbind: `removeTrackedOrigin(binding)`. The stack lives in the session, so history survives tab switches (M3-T6).

**Invariants, each with a test (M3-T2, M3-T3):**
1. Transactions from the provider (remote updates), from `'persistence'` and from any other origin are never captured.
2. Undo only removes items that the local binding inserted, and restores only items it deleted. Text another user inserted (including inside the local user's inserted range) survives. A property test covers 500 seeded random interleavings.
3. Redo re-applies only the local user's undone changes.
4. Replicas converge after any sequence of undos and redos.

**Entry points:** M3-T1 lists every path into Monaco's own undo. Known so far:
- keybindings (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y);
- `editor.trigger(…, 'undo' | 'redo')`, used by the F1 palette and actions;
- the browser's native `beforeinput` `historyUndo`/`historyRedo` events, which Monaco 0.58 has no handler for (`grep` finds none) and which can come from OS menus or touch gestures (Q3).

Each is routed to the UndoManager and covered by an E2E. Whether Monaco's own stack can be kept empty with public API is Q4. If not, its entries are made unreachable and its memory use is bounded.

**Selection restore:** on `stack-item-added` the session stores the selection as Yjs relative positions (the same approach as `src/lib/collab/caret.js`). On `stack-item-popped` it restores them. `anchorLocalCursor` stays as it is, because it only reacts to remote transactions.

### 3.2 Role-aware rooms (D2-4)

`authorize()` adds `role` to the connection object. `Room.handleMessage`:

| Message | owner / editor | viewer |
| --- | --- | --- |
| sync step 1 | answered | answered |
| sync step 2 / update | through the gates (fence, size limit) and applied | **dropped**, counted |
| awareness | sanitized, applied | sanitized, applied |
| query awareness | answered | answered |
| any other type | ignored | ignored |

The viewer path is an **allow-list**, so message types added later are read-only for viewers by default. Changing a role closes that user's sockets in the workspace with **4405**.

#### Downgrade with unsaved local edits (decision Q9)

On 4405 the client checks each open `FileSession`:

- **No unsaved changes** (its snapshot is covered by the last persisted snapshot): reconnect at once as a viewer. The editor becomes read-only.
- **Unsaved changes:** the session is **frozen**:
  1. `provider.disconnect()` without reconnecting, so no further remote updates merge into the preserved buffer and no local updates are sent.
  2. The Monaco model is set read-only and the local Y.Doc is kept unchanged (the buffer is preserved).
  3. The tab and status bar show **"Not saved — you are now a viewer"**. A warning panel explains: "Some of your recent edits may not have been saved. Copy them before continuing." The wording says "may", because edits sent just before the downgrade may still have been persisted, and the client can no longer confirm which.
  4. **Copy unsaved text** copies the whole local text of the file, labeled in the UI as *your local version, not saved*. It uses `navigator.clipboard.writeText`, falling back to a read-only text area with the text pre-selected when the Clipboard API is unavailable (for example, a non-secure origin) (Q15).
  5. **Discard and continue as viewer** destroys the frozen session and opens a fresh viewer session from the server's state. Closing the tab or reloading while frozen triggers the browser's leave-page warning.
- The frozen buffer is **never** shown as persisted. "Saved" can't appear for it, it is never sent to the server, and it is never written to `search_index` or `activity`.
- Server side, any reconnection is already a viewer connection, so its updates are dropped (allow-list). Freezing on the client prevents divergent text from building up; it is not the security control.

The same frozen-session component is reused for **4413 (file too large)**, which is also a case where local text could not be saved.

### 3.3 Protocol evolution
- Message types 100–149 are reserved for SyncSpace. 100–102 are unchanged. Additions are additive only. An unknown type is logged to the console and skipped by y-websocket (`y-websocket.js:118-122`).
- New close codes: **4405** role changed (reconnect as viewer, or freeze if there are unsaved edits, §3.2) and **4413** file too large (frozen, read-only). 4401, 4403 and 4404 are unchanged; 4404 is also used when a file is trashed.
- Every `/api` response carries `X-SyncSpace-Build`. When it differs from the client's build, the client shows a non-blocking "reload to update" banner. Server-side enforcement (limits, viewer read-only) also applies to Phase 1 tabs that are still open.

## 4. Search index, separate and rebuildable (refined D2-6)

**Separation:**
- Code lives in `server/search/` (`indexer.js`, `rebuild.js`, `query.js`). The only coupling point is a `persisted` event that `Room` emits. Persistence never awaits the indexer.
- Data lives in its own collection, `search_index`.
- Dropping the collection, or disabling the indexer (`SEARCH_INDEX=off`), affects nothing except search. The search API then reports `{ status: 'unavailable' }`.

**Entry:** `{ _id: fileId, workspaceId, text, chars, logCursor, indexedAt }`. `logCursor` is the `_id` of the newest `doc_updates` row the text reflects. ObjectIds generated by the single process increase over time, and compaction inserts a newer `_id` than everything it replaces.

**Live indexing:**
- On `persisted(fileId, insertedId)`, the indexer debounces for 2 s per file. When it runs, it only indexes if the room has **no unsaved changes** (the room's state vector equals the persisted snapshot's), so the index never contains unsaved content.
- The write is conditional: `updateOne({ _id, $or: [{ logCursor: { $lt: cursor } }, { logCursor: { $exists: false } }] }, …, { upsert: true })`. A duplicate-key error on upsert means a newer entry already won, and the write is skipped. As a result, an older rebuild can never overwrite newer live text.
- At room close, after the final flush, the indexer runs once more.

**Rebuild (`scripts/rebuild-search-index.js [--workspace <id>]`, also used as migration M-007):**
- For each active file: read `doc_updates` **read-only**, apply them to a temporary `Y.Doc`, and write the entry with the same conditional update.
- Resumable, in batches, and idempotent. A test asserts that the Yjs log is byte-for-byte unchanged afterwards.

**Verifier (background, every 30 minutes):** entries whose `logCursor` is older than the file's newest `doc_updates` `_id`, for files without a live room, are re-indexed. Missing entries are created.

**Query:**
- `search_index.find({ workspaceId, text: { $regex: escapeRegex(q), $options: 'i' } }).maxTimeMS(2000).limit(200)`. Line numbers and snippets are computed in Node, with a cap of 20 matches per file.
- Paths and the active state are resolved from `files` **at query time** (renames and moves never touch the index).
- Only `active` nodes are returned, and only in workspaces the user belongs to.

## 5. Security

### 5.1 Content security policy (refined D2-10)

**Phase A, report-only (M1-T6).** Strict on purpose, to reveal everything that would break:

```
Content-Security-Policy-Report-Only:
  default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src 'self' data:; font-src 'self' data:; worker-src 'self';
  connect-src 'self'; frame-ancestors 'none'; base-uri 'self';
  form-action 'self'; object-src 'none'; report-uri /api/csp-report
```

- API responses get `default-src 'none'; frame-ancestors 'none'` (report-only as well).
- `/api/csp-report` accepts same-origin reports only, is rate limited, caps the body at 8 KB, keeps the last 500 entries in memory or in a capped collection, and logs aggregated counts.

**Expected findings (to be confirmed in M1-T7):** the inline Next.js bootstrap scripts (`self.__next_f.push(...)`, observed in the prerendered `login.html`), plus possible Monaco needs for `blob:` workers or `data:` fonts (Q2). The dev server additionally needs `'unsafe-eval'` for hot reload. That relaxation is **development only**.

**Phase B, enforcement strategy (chosen after the spike; no rendering-mode changes):**

| Route type | Current rendering | Strategy |
| --- | --- | --- |
| `/`, `/login`, `/register`, `/_not-found` | Prerendered static (○ in build output) | **Build-time hashes.** A post-build step reads the prerendered HTML, computes `sha256` of every inline script, and writes `.next/csp-manifest.json`. The custom server adds `'sha256-…'` sources for that route. The pages stay static. |
| `/w/[workspaceId]` | Already rendered per request (ƒ) | **Nonce**, per request, passed to Next.js the way Next.js reads it (Q1: through the request's CSP header set by the custom server, or `proxy.js`). No change in rendering mode, because the route is already dynamic. |
| `/api/*` | JSON | `default-src 'none'; frame-ancestors 'none'` |

If Q1 shows that neither hashes nor nonces can be applied without changing rendering modes, the policy **stays report-only** and the gap is recorded. `'unsafe-inline'` for scripts will not be enforced, because it would make the policy ineffective, and pages will not be forced to render dynamically without a technical need.

`style-src 'unsafe-inline'` remains, because Monaco and the remote-cursor CSS inject `<style>` elements at runtime (D2-10). HSTS is production only (M7-T7).

### 5.2 Permission table (D2-4)

`server/services/permissions.js` exports `can(role, action)`. Services call `requirePermission(membership, action)` right after `requireMembership`/`requireNodeAccess`.

| Action | owner | editor | viewer |
| --- | --- | --- | --- |
| `files.read` (tree, open, search, activity, trash list) | ✓ | ✓ | ✓ |
| `files.write` (edit content, create, rename, move, trash, restore) | ✓ | ✓ | — |
| `trash.purge` | ✓ | — | — |
| `members.manage` (invite, revoke, change role, remove) | ✓ | — | — |
| leave workspace | — (transfer first) | ✓ | ✓ |
| transfer ownership, delete workspace | ✓ | — | — |

### 5.3 Email-bound invitations (D2-8 + decision Q8)

- **Bound to an email address.** Each invitation stores `email`, normalized with the same rule Phase 1 uses for accounts (`validateEmail`: trim and lowercase). There is at most one pending invitation per `(workspaceId, email)`; creating a new one revokes the previous one.
- **Token:** 32 random bytes in base64url, shown or sent once. Only `sha256(token)` is stored. Single use, revocable, expires 7 days after creation.
- **Record:** `{ workspaceId, email, tokenHash, role: editor|viewer, delivery: 'system'|'manual', createdBy, createdAt, sentAt, expiresAt, usedAt, usedBy, revokedAt }`.
- **Acceptance rule.** Only a signed-in account whose `email` equals the invitation's email **and** whose email is verified (`emailVerifiedAt` set) can accept. In one transaction:
  - a conditional `findOneAndUpdate({ tokenHash, email: user.email, usedAt: null, revokedAt: null, expiresAt: { $gt: now } })` consumes the token;
  - the membership is inserted.
  
  A concurrent double-accept gives exactly one membership.
- **Errors:**
  - Unknown, expired, used and revoked tokens share one uniform error: "This invitation is invalid or has expired."
  - **A different email is rejected** with "This invitation was sent to a different email address. Sign in with that address." Only a token holder can trigger this, so it reveals nothing they don't already have. The token is not consumed.
  - **An unverified email** gets "Verify your email address to accept this invitation" and a path to verify (§5.4). The token is not consumed.
- **Delivery modes:**
  - `manual`: the link is shown to the owner **once**, to share through any channel.
  - `system`: SyncSpace emails the link, and the token is **never shown to the owner or written to logs**.
  
  Sending a `manual` invitation by email (`…/send`) **rotates the token** (a new token, with the old hash revoked) and sets `delivery: 'system'`, because the old token was exposed outside the mailbox. Only `system`-delivered tokens count as proof of mailbox control (§5.4, method A).
- **Preview** (`GET /api/invitations/:token`) shows the workspace name, the role, and the invited address **masked** (`b•••@example.com`), so the user can pick the right account. Preview and accept are rate limited.
- **Registration while public registration is closed** (D2-8): `POST /api/auth/register` with `invitationToken` is allowed only if the token is valid **and** the registration email equals the invitation's email. A mismatch gets the same 403 `registration_disabled` as today, with no account created. The new account is unverified unless the invitation was delivered by the system, in which case opening the delivered link proves the mailbox (§5.4, method A).
- **Direct additions use the same rule (decision Q13):** an owner adding an existing account by email (`POST …/members`) succeeds only if that account's email is verified. See §5.5.

### 5.4 Email verification without a planned delivery provider (decision Q8)

**The requirement is not weakened.** An email counts as verified only when the user has proved control of the mailbox, or when an operator has attested it under an audited procedure. Holding a link the owner copied and sent through an unknown channel does **not** prove control of the invited address, so manually shared links never verify an email by themselves.

All Phase 1 accounts start **unverified** (`emailVerifiedAt` missing means unverified; no migration needed).

Verification methods:

| Method | When available | How it proves the email | Recorded as |
| --- | --- | --- | --- |
| **A. System-delivered link or code** | A mail transport is configured (`MAIL_TRANSPORT=smtp`, `SMTP_URL=…`). This works with any SMTP server the operator already has (an organization's mail server, a self-hosted relay); the project depends on no paid provider. | SyncSpace sends either a verification link (24 h, single use, hashed token in `email_verifications`) or, for invitations, the invitation link itself. Opening it while signed in to the matching account proves the mailbox received it. | `emailVerifiedAt`, `emailVerifiedMethod: 'mail'`; a durable `audit_events` record (§5.5) |
| **B. Operator attestation** | Any deployment, including ones without mail | An operator who has confirmed the person's identity and address out of band runs `node scripts/verify-email.js --email <address> --reason "<text>"` on the server. This requires shell access, so it is not reachable from the web. | `emailVerifiedMethod: 'operator'`, `emailVerifiedBy` (operator label), `reason`; a durable `audit_events` record and a structured log line (§5.5). It is not a workspace activity entry, because activity is limited to file and membership events. |
| **C. Development outbox** | `NODE_ENV=development` only, `MAIL_TRANSPORT=dev-outbox` | Messages are written to the server log and to `.dev-outbox/` (ignored by Git), so the method A flow can be tested locally | Same as A. **Startup refuses** `dev-outbox` in production. |

Without a mail transport (method A is unavailable), the UI tells the invitee: "This server can't send email. Ask the workspace owner or an administrator to verify your address." The owner's invitation dialog states that the invitee will need operator verification. Invitations cannot be accepted until the email is verified. This is the honest consequence of having no delivery provider, and it is **not** worked around.

**Mail transport module** (`server/mail/`): one interface `send({ to, subject, text })` with `smtp`, `dev-outbox` and `none` implementations, configured and validated at startup. SMTP credentials live only in server environment variables and are never sent to the browser or written to logs. The SMTP client library is D2-23.

**Email changes** are not in Phase 2. If they are added later, changing the address must clear `emailVerifiedAt`.

### 5.5 Verified identity for every new membership granted by someone else (decision Q13)

**One rule, enforced in one place.** `workspaces.grantMembership(...)` is the only code path that inserts a membership on someone else's behalf. It refuses accounts whose email is not verified, and it is used by:
- **direct additions** (`POST /api/workspaces/:id/members`, owner adds an existing account by email);
- **invitation acceptance** (§5.3);
- **ownership transfer** (§6). Making someone the owner gives them member management, so the recipient must be verified even though they are already a member. (This applies the Q13 rule to a role grant; it can be relaxed if you prefer.)
- the development helper `scripts/add-member.js`, which gains the same check. In development, accounts are verified through the dev outbox or `verify-email.js`.

**Out of scope of the rule:**
- Creating your **own** workspace: the creator's owner membership is not granted by another person and carries no identity-binding risk. Unverified accounts can still create workspaces, as in Phase 1.
- Role changes between `editor` and `viewer` for **existing** members (they keep the access they already had).

**Refusal** (`POST …/members` for an unverified account): `409 email_unverified` with "This account hasn't verified its email address yet. Ask them to verify it (or ask an administrator to verify it), then add them again." Only the owner can call this route, and Phase 1 already tells the owner whether an account exists, so this reveals only verification status to the owner. Invitation acceptance by an unverified account gets the §5.3 "Verify your email address" error.

**Visibility:** `GET …/members` returns `emailVerified` for each member. The members dialog shows an explicit **Unverified** badge, and the "Add" form explains the refusal inline. Members who can already see the member list (Phase 1: all members) see the badge; it contains no other account data.

**Auditability of verification (both methods):** setting `emailVerifiedAt` and inserting an `audit_events` record happen in one transaction:

```
audit_events: { _id, type: 'email_verified', userId, email (the verified address), method: 'mail' | 'operator',
                actor: 'self' | <operator label>, reason?: <operator text>, verificationId?: <email_verifications _id>,
                createdAt }
```

- No tokens, token hashes or IP addresses are recorded.
- `audit_events` is account-level (not workspace activity), is not exposed through the web API in Phase 2, and is kept for the lifetime of the account (no TTL).
- Operators read it with `scripts/audit.js --user <email>`.
- A structured log line duplicates each event for log-based monitoring.

**Transition policy for Phase 1 accounts:**
1. All Phase 1 accounts start **unverified** (no `emailVerifiedAt`).
2. **No existing membership is revoked or changed** by any migration or by the new rule. Unverified members keep their current access and role, can sign in, and can edit as before.
3. Unverified accounts are **clearly identified**: an Unverified badge in member management, a banner for the user ("Verify your email to be added to new workspaces"), and migration report M-008 listing how many unverified accounts hold memberships.
4. To receive **new** memberships granted by others (direct add, invitation, ownership transfer), an account must first verify (method A or B).
5. This policy is documented in the README and the Phase 2 report when M4 ships.

### 5.6 Other hardening (M7)
- **`TRUST_PROXY`** sets Express `trust proxy`. The rate limiter keys on `req.ip`. When it is unset, behavior is exactly Phase 1.
- **Per-account login throttle:** an increasing delay after repeated failures. In memory, like the Phase 1 limiter.
- **Sessions:** `lastSeenAt` (written at most every 10 minutes) and `browserLabel` (for example "Chrome on Windows", derived from the User-Agent at login). **No IP address is stored** (D2-13).
- **Password change** deletes the user's other sessions and closes their sockets (4401).

## 6. API changes

New routes follow the Phase 1 conventions: session from the cookie, checks in services, 404 for non-members, JSON-only writes, origin check.

| Method and path | Purpose | Permission | Task |
| --- | --- | --- | --- |
| `POST /api/csp-report` | CSP reports (rate limited, size capped) | public, same origin | M1-T6 |
| `GET /api/metrics` | Prometheus text format | `METRICS_TOKEN` | M1-T5 |
| `DELETE /api/files/:id` | **Changed:** moves to trash (`{ trashed: true, deletionId }`); 409 if a deletion is in progress; 503 if the drain is waiting for MongoDB | `files.write` | M2-T9 |
| `GET /api/workspaces/:id/trash` | List trashed roots | `files.read` | M2-T10 |
| `POST /api/files/:id/restore` | Restore a trashed subtree | `files.write` | M2-T10 |
| `DELETE /api/files/:id/purge` | Purge a trashed subtree | `trash.purge` | M2-T11 |
| `PATCH /api/files/:id` | Gains `parentId` (move): cycle check; target must be active | `files.write` | M5-T3 |
| `PATCH /api/workspaces/:id/members/:memberId` | Change role | `members.manage` | M4-T4 |
| `POST/GET /api/workspaces/:id/invitations`, `DELETE …/:invId` | Create (link returned once), list (no tokens), revoke | `members.manage` | M4-T5 |
| `GET /api/invitations/:token`, `POST …/accept` | Preview (masked email), accept (matching **verified** email only) | public / signed in | M4-T5 |
| `POST /api/workspaces/:id/invitations/:invId/send` | Send or re-send the invitation email (only when a mail transport is configured) | `members.manage` | M4-T11 |
| `POST /api/auth/verify-email/request` | Send a verification link to the signed-in user's address (mail transport required; rate limited) | signed in | M4-T10 |
| `POST /api/auth/verify-email/confirm` | Confirm a verification token for the signed-in user | signed in | M4-T10 |
| `POST /api/workspaces/:id/members` | **Changed (Q13):** refuses unverified accounts with `409 email_unverified` (§5.5) | `members.manage` | M4-T14 |
| `GET /api/workspaces/:id/members` | **Changed (Q13):** adds `emailVerified` per member | `files.read` | M4-T14 |
| `POST /api/auth/register` | Gains optional `invitationToken`; the email must equal the invitation's | public | M4-T6 |
| `POST /api/workspaces/:id/transfer` | Transfer ownership (recipient must be verified, §5.5) | owner | M4-T7 |
| `DELETE /api/workspaces/:id`, `POST …/restore` | Workspace lifecycle | owner | M4-T8 |
| `GET /api/workspaces/:id/search?q=` | Search the index | `files.read` | M5-T6 |
| `GET /api/workspaces/:id/activity?before=` | Activity page for **all members** (owner, editor, viewer); allow-listed metadata only (§7) | `files.read` | M6-T3 |
| `POST /api/auth/password` | Change password | signed in | M7-T4 |
| `GET /api/auth/sessions`, `DELETE …/:id` | List and revoke own sessions (opaque ids) | signed in | M7-T5 |

`GET /api/auth/me` adds `emailVerified: boolean`. `GET /api/health` adds aggregate `{ uptimeSeconds, rooms, connections, persistenceErrors }` with no identifiers.

## 7. Data model

| Collection | Change | Indexes |
| --- | --- | --- |
| `files` | + `state`, `deletionId`, `trashRootId`, `deletedBy`, `deletingAt`, `trashedAt`, `originalParentId`, `overLimit` | unique `(workspaceId,parentId,name)` **partial `{state:'active'}`**; + `(workspaceId,state,trashRootId)`; + `(state,trashedAt)` for the sweeper |
| `workspaces` | + `state`, `deletionId`, `deletingAt`, `trashedAt` | + `(state,trashedAt)` |
| `memberships` | `role` gains `viewer` | unchanged |
| `invitations` (new) | §5.3 (includes normalized `email`, `delivery`) | unique `tokenHash`; unique partial `(workspaceId,email)` on `{usedAt:null, revokedAt:null}`; `(workspaceId,createdAt)`; TTL on `expiresAt` + 30 days (used and expired records are kept briefly for activity context) |
| `search_index` (new) | §4 | `_id` = fileId; `(workspaceId)` |
| `activity` (new) | `{ workspaceId, actorId, type, target: { id, name, path }, meta, createdAt }`, with an allow-list of fields. **Never** content, keystrokes, cursors, tokens, token hashes, passwords or full email addresses (invitee addresses are stored masked in `meta`). Readable by all members through a serializer allow-list | `(workspaceId, createdAt:-1)`; TTL 90 days on `createdAt` |
| `sessions` | + `lastSeenAt`, `browserLabel` (no IP) | unchanged |
| `users` | + `emailVerifiedAt`, `emailVerifiedMethod` (`mail`/`operator`), `emailVerifiedBy?`, `emailVerifiedReason?` (missing = unverified) | unchanged |
| `audit_events` (new) | §5.5: account-level verification audit, no tokens or IPs, no TTL | `(userId, createdAt)`; `(type, createdAt)` |
| `email_verifications` (new) | `{ userId, email, tokenHash, createdAt, expiresAt (+24 h), usedAt }` | unique `tokenHash`; TTL on `expiresAt` |
| `doc_updates` (orphans only) | + `orphan: { detectedAt, runId }` on rows whose file record is missing (§9.6); nothing else changes and nothing is deleted | partial index on `orphan.runId` |
| `migration_reports` (new) | `{ _id: runId, migration, createdAt, summary, details }` | — |
| `csp_reports` (optional, capped) | `{ directive, blockedUri (origin only), count, lastSeen }` | capped collection, 1 MB |
| `schema_migrations` (new) | `{ _id: name, appliedAt, durationMs }` | — |

## 8. Observability (M1)
- **JSON logs:** `{ time, level, msg, reqId, userId?, route?, status?, durationMs?, room?, event? }`, through the existing injected `logger` interface. Values are redacted by key: cookies, tokens, passwords, `text`, awareness payloads.
- **Request id:** generated, or taken from `X-Request-Id` only when `TRUST_PROXY` is set. Echoed in the response.
- **Metrics:**
  - gauges: `rooms_open{kind}`, `ws_connections`;
  - counters: `ws_upgrades_total{result}`, `persist_flush_total{result}`, `persist_compaction_total{result}`, `updates_rejected_total{reason=too_large|viewer|deleting}`, `lifecycle_transitions_total{to}`, `search_index_writes_total{result}`, `csp_reports_total{directive}`, `invitations_total{result=accepted|mismatch|unverified|invalid}`;
  - gauge: `doc_updates_orphan_rows`;
  - histogram: `persist_flush_seconds`.
  
  No ids appear in labels.

## 9. Migration and rollback

### 9.1 Runner
- `scripts/migrate.js` runs automatically at startup **before** the server listens, and can also be run manually (`node scripts/migrate.js [--dry-run]`).
- Each migration is idempotent, recorded in `schema_migrations`, and has a verification query.
- If a migration fails, startup stops and the error is logged. Phase 2 code never runs against a partly migrated database.

### 9.2 Migrations

| Id | Forward | Verification | Rollback |
| --- | --- | --- | --- |
| M-001 | `files.updateMany({ state: { $exists: false } }, { $set: { state: 'active' } })` | Count of files without `state` = 0 | None needed (Phase 1 ignores the field); see §9.4 for trashed data |
| M-002 | Create the partial unique index `files_active_name` on `{state:'active'}`, **then** drop `workspaceId_1_parentId_1_name_1` | `listIndexes` shows the partial index and not the old one | Resolve clashes among non-active nodes (purge or rename), create the full unique index, drop the partial one |
| M-003 | `workspaces.updateMany({ state: { $exists: false } }, { $set: { state: 'active' } })` | Count without `state` = 0 | As M-001 |
| M-004 | Create indexes for `invitations`, `activity` (TTL), `search_index`, the sweeper indexes and `csp_reports` | `listIndexes` | Drop the collections and indexes |
| M-005 | Audit each file's state and text size; set `overLimit: true` above the limits | Report the count; no content changed | `$unset: { overLimit }` |
| M-006 | **Detect and mark** orphaned history (decision Q12): for `doc_updates` rows whose `fileId` has no file record, set `orphan: { detectedAt, runId }` and write a `migration_reports` entry (§9.6). **No row is deleted or modified apart from the marker.** | Every orphan row is marked with this `runId`; the report's counts equal the marked rows; total `doc_updates` count is unchanged | `$unset: { orphan }` for the `runId`; the report is kept |
| M-007 | Build `search_index` (resumable; same code as the rebuild script) | Every active file has an entry with the current `logCursor` | Drop `search_index` |
| M-008 | **Verification transition report (Q13):** count unverified accounts and those holding memberships, and write a `migration_reports` entry. **No membership, role or account is changed.** | The `memberships` count and contents (hash of `workspaceId, userId, role`) are identical before and after | Nothing to undo; the report is kept |

Session fields (`lastSeenAt`, `browserLabel`) are written lazily and need no migration.

### 9.3 Replica-set conversion (D2-1)

**Forward:**
1. Take a backup (§2.5). Stop the app.
2. Docker: add `command: ["--replSet", "rs0", "--bind_ip_all"]` (the port stays bound to `127.0.0.1` on the host) and an init step that runs `rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: '<host from Q6>' }] })` only if the replica set is not initiated yet. For a local `mongod`, set `replication.replSetName: rs0` in its config and initiate once.
3. Set `MONGODB_URI` with `?replicaSet=rs0`, or `directConnection=true` depending on the Q6 result.
4. Start the app. Startup checks `hello.setName` and refuses to start with instructions if it is missing.
5. Verify: `rs.status().ok === 1`, `/api/health` reports the database is up, a test transaction succeeds.

**Rollback:** stop the app, remove `--replSet` (or `replSetName`), restart `mongod`, and restore the previous URI. The data files remain compatible. The `local` database's oplog is left behind and is harmless. Phase 1 code runs on either topology.

### 9.4 Downgrading to Phase 1 code

Only supported after preparation, because Phase 1 code does not understand the new states and roles. `scripts/prepare-downgrade.js` (with `--dry-run`) does the following:

1. Requires a fresh backup.
2. Lists, then purges or restores (operator's choice), every file and workspace in `deleting`, `trashed` or `purging`. Phase 1 would show them as active.
3. Lists `viewer` memberships, then removes them, or promotes them only with an explicit `--promote-viewers`. Phase 1 would let viewers edit.
4. Runs the M-002 rollback (full unique index).
5. Leaves `search_index`, `activity`, `invitations`, `email_verifications`, `migration_reports`, `csp_reports` and `schema_migrations` in place (Phase 1 ignores them), or drops the **derived or expendable** ones (`search_index`, `csp_reports`) with `--drop-derived`. It never drops `migration_reports`, never removes orphan markers, and never deletes orphaned history. Phase 1 ignores the `orphan` field and never loads those rows, because their files do not exist.
6. Email verification fields on `users` and the `audit_events` collection stay (Phase 1 ignores them; audit records are never dropped). Pending invitations become unusable under Phase 1 (no route), and the summary lists them. **The summary warns that Phase 1 code does not enforce verified identity:** after a downgrade, owners could again add unverified accounts directly.
7. Prints a summary. The operator then deploys the Phase 1 commit.

Files flagged `overLimit` become editable without limits again under Phase 1. That is acceptable, because Phase 1 had no limits.

### 9.5 Test fixture
CI builds a database **with the Phase 1 code paths**: users, workspaces, nested folders, compacted and uncompacted logs, an orphaned `doc_updates` row, an over-limit document, and an unverified account that holds memberships in two workspaces. It then:
- runs every migration twice, asserting idempotency, that every file's Y.Text is unchanged, and that the `doc_updates` row count is unchanged (orphans are marked, never deleted);
- asserts that the unverified account keeps exactly the same memberships and roles after all migrations, and can still open and edit its files;
- runs `prepare-downgrade.js` on a Phase 2 database with trash, viewers and invitations, and asserts that Phase 1 invariants hold (no non-active nodes, no viewers, full unique index).

### 9.6 Orphaned history: quarantine by marking, no automatic deletion (decision Q12)

- **Detection** (migration M-006, and the lifecycle sweeper afterwards): an aggregation finds `doc_updates.fileId` values with no matching `files._id`.
- **Quarantine by marking in place:** each such row gets `orphan: { detectedAt, runId }`. Marking in place keeps the row's `_id`, `fileId`, bytes and `createdAt` unchanged. If the matching file record is ever restored from a backup, its history is intact and loads again (the loader ignores the `orphan` marker).
- **Report:** `migration_reports` stores `{ runId, migration: 'M-006', createdAt, summary: { orphanFileIds, rows, bytes }, details: [{ fileId, rowIds, rows, bytes, firstCreatedAt, lastCreatedAt }] }`. Very large reports go to a JSON file in the backup directory, and the report records its path. The startup log prints the summary, and `/api/metrics` exposes `doc_updates_orphan_rows`.
- **Backup first:** the migration refuses to run unless a backup marker (the path and time of a dump taken by the §2.5 procedure, passed as `--backup <path>` or recorded by `scripts/backup.js`) is newer than 24 hours.
- **No automatic deletion anywhere.** Neither migrations, nor the sweeper, nor `prepare-downgrade.js` delete orphaned history.
- **Permanent cleanup is separate and explicit:** `node scripts/purge-orphaned-history.js --run <runId> --confirm "<runId>"` deletes only rows marked with that `runId`, and only rows whose file is still missing (rechecked at deletion time). It writes its own report and is never run automatically. Running it requires a separate, explicit approval for that run (decision Q12), recorded in the Phase 2 report.

## 10. Reliability implications

| Change | Improves | New failure mode | Handling |
| --- | --- | --- | --- |
| Size limits | V1 unbounded growth | Edits past the limit are refused | Read-only notice, warning at 90%, never shown as Saved |
| Compaction back-off | Full re-encode on every flush | Log grows while compaction fails | Metric and log; bounded by the limits |
| Deletion lifecycle | V3, V7 | A node stuck in `deleting` (crash, or DB down while draining) | Sweeper completes it; joins are refused while it is in that state |
| Replica set | Atomic related writes | Replica set not initiated | Startup check with instructions |
| Search index | Search becomes possible | Index stale or missing | Search degrades on its own; verifier and rebuild |
| UndoManager | V2 | An undo entry point bypasses it | Inventory plus E2E per entry point |
| Viewer allow-list | Read-only becomes real | — | Dropped updates are counted, never applied |
| Frozen session (Q9) | Unsaved text is no longer silently lost on downgrade | The user ignores the warning | Leave-page warning; text is never sent or shown as saved |
| Verified identity for new memberships (Q13) | Nobody can be granted access through an unproven email | Unverified Phase 1 users can't be added to new workspaces until they verify | Badge, banner, inline refusal reason; existing access is preserved |
| Email-bound invitations (Q8) | Invitations can't be redeemed by the wrong account | Invitee can't verify without a mail transport | Operator verification (§5.4 method B); the UI explains it |
| CSP | Defense in depth against XSS | A blocked resource breaks a page | Report-only first; enforcement gate (M7-T1) |
