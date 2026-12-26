# SyncSpace Phase 2 technical decisions

Status: **revision 4. All product decisions final (Q8, Q9, Q11, Q12, Q13 decided). Implementation: only M1-T1 (CI), see the roadmap's "Implementation status".** Phase 1 decisions D1–D15 ([DECISIONS.md](DECISIONS.md)) still apply. Finding ids (V1–V14) and task ids (Mx-Ty) refer to [PHASE_2_ROADMAP.md](PHASE_2_ROADMAP.md). Design details are in [PHASE_2_ARCHITECTURE.md](PHASE_2_ARCHITECTURE.md).

## Summary

| Id | Decision | Status |
| --- | --- | --- |
| D2-1 | Single-node MongoDB replica set; transactions are extra protection only; deletion safety is designed separately | **Approved** (with refinement) |
| D2-2 | GitHub Actions CI (public repository) | **Approved** |
| D2-3 | Small in-house JSON logger | Engineering default |
| D2-4 | Owner / editor / viewer roles | **Approved** |
| D2-5 | 1,000,000-character and 8 MiB limits, enforced server-side before applying, with BSON headroom | **Approved** |
| D2-6 | Search index separate from Yjs and rebuildable; Yjs stays the source of truth | **Approved as refined** |
| D2-7 | 30-day trash with restore, through an explicit deletion lifecycle | **Approved** (lifecycle refined) |
| D2-8 | Hashed, single-use, revocable invitations with 7-day expiry, **bound to a normalized email; only a matching verified account can accept**; may permit registration (same email) while it is closed | **Approved** (Q8: email-bound) |
| D2-9 | File and membership activity events, 90-day retention, **readable by all members**, metadata only | **Approved** (Q11: all members) |
| D2-10 | CSP report-only first; validate before enforcing; no forced dynamic rendering | **Approved as refined** |
| D2-11 | ZIP export | **Deferred** |
| D2-12 | Multi-instance support | **Deferred** (out of Phase 2) |
| D2-13 | Store last-seen time and a browser label; never IP addresses | **Approved** |
| D2-14 | `Y.UndoManager` with tracked local origins only | **Approved as refined** |
| D2-15 | Keep the update-log format and `gc: true`; defer version history | Engineering default |
| D2-16 | Viewer enforcement as a message allow-list | Engineering default |
| D2-17 | In-house migration runner, with documented rollback per migration | Engineering default |
| D2-18 | Extract IDE hooks; no state library | Engineering default |
| D2-19 | Additive protocol changes plus a "reload to update" banner | Engineering default |
| D2-20 | Deletion fence and state machine, independent of transactions | **New, follows refinement 3** |
| D2-21 | Trash purge by a sweeper job, not a TTL index | New, engineering default |
| D2-22 | Orphaned history is detected, marked and reported; **no automatic permanent deletion**; cleanup is a separate approved operation | **Decided** (Q12) |
| D2-23 | SMTP client library for the optional mail transport | Engineering default (`nodemailer`), see Q14 |
| D2-24 | Email verification without a planned delivery provider: system mail (any SMTP) or audited operator attestation; never weakened | **Decided** (follows Q8) |
| D2-25 | Frozen session for unsaved edits after a downgrade (or 4413): preserve, warn, copy, explicit discard | **Decided** (Q9) |
| D2-26 | Verified email required for every new membership granted by someone else (direct add, invitation, ownership transfer); existing memberships preserved; auditable verification | **Decided** (Q13) |

See [Open questions](#open-questions) for points that still need input or a spike.

---

## D2-1. Single-node replica set — approved (refined)

**Decision:** MongoDB runs as a one-member replica set (`rs0`) in Docker Compose and in local installations. Tests use `MongoMemoryReplSet`. Transactions wrap related writes that have no in-memory side effects: workspace creation, invitation acceptance, ownership transfer, and each lifecycle transition together with its activity entry (architecture §2.4).

**Refinement:** deletion correctness does **not** rely on transactions (see D2-20). A transaction cannot stop live WebSocket rooms from accepting edits or inserting history outside it.

**Alternatives considered:** a standalone server with repair-on-read (every multi-step feature needs its own repair logic); embedding documents (a schema upheaval).

**Trade-offs:** a one-time conversion step (architecture §9.3, reversible) and more setup on Windows. Q6 and Q7 resolve the host naming and disk-use details before any code depends on it (M2-T1).

## D2-2. GitHub Actions CI — approved

**Decision:** a workflow runs on push and pull request: lint, Vitest, build, and the production Playwright run on `ubuntu-latest`, with cached npm, Chromium and `mongod`. The dev-mode E2E runs nightly or on demand. Free for public repositories. No secrets are needed, because tests use in-memory databases.

**Rule:** CI fails when Vitest reports zero executed tests, which guards against the Phase 1 startup failure (Q10).

## D2-3. In-house JSON logger — engineering default
About 80 lines behind the existing injected `logger` interface, with levels, child context (`reqId`, `room`) and key-based redaction. `pino` is the fallback if needs grow; the interface stays the same.

## D2-4. Owner / editor / viewer roles — approved

**Decision:** one permission table (architecture §5.2) used by every service and the collab server.
- **Owner:** everything, including members, invitations, emptying the trash, ownership transfer and deleting the workspace.
- **Editor:** content and file operations, including trash and restore.
- **Viewer:** read, search, activity and presence. Read-only is enforced by the server.

**Alternatives:** an `admin` role (easy to add later through the table), editors managing members (weaker), per-file permissions (too complex).

## D2-5. File limits — approved

**Decision:** `MAX_FILE_TEXT_CHARS = 1,000,000` and `MAX_FILE_STATE_BYTES = 8 MiB`, configurable.
- Checked **before** an update is applied, because CRDT updates cannot be rolled back.
- A refused update closes that connection with 4413, and the client becomes read-only with an honest "not saved" message.
- The UI warns at 90%.

**BSON headroom:** the largest flush batch is about 4.5 MiB and the largest compacted state is ≤ 8 MiB. A hard guard refuses any insert above 15 MiB (architecture §2.1). Chunked compaction is therefore not needed and was dropped from revision 1.

**Existing over-limit files** (if any) are flagged, stay readable, refuse growth, and are never truncated (M-005).

**Trade-off:** the text check uses an update's byte length as its worst-case character count, so edits within a few kilobytes of the limit can be refused early. Q5 checks that the bound is always safe.

**Alternatives rejected:** applying and then rolling back (impossible); truncating (overwrites people's text, which is forbidden).

## D2-6. Search index separate from Yjs and rebuildable — approved as refined

**Decision:**
- **Yjs (`doc_updates`) stays the only source of truth.** Search uses a separate `search_index` collection maintained by a separate module (`server/search/`).
- The module is coupled to persistence only through a `persisted` event; persistence never waits for the indexer.
- **Only saved content is indexed:** the indexer writes only when the room has no unsaved changes.
- **Ordering is safe:** each entry records `logCursor` (the newest history row it reflects), and writes are conditional, so stale rebuilds cannot overwrite newer text.
- **Rebuildable at any time:** `scripts/rebuild-search-index.js` reads the history read-only. The same code is migration M-007. A verifier re-indexes stale entries.
- **Degrades on its own:** with the index dropped or disabled, only search is affected, and it reports itself as unavailable.

**Alternatives:** decoding every log on each search (cost grows with total history); a MongoDB `$text` index (word-based, poor for code); an external search engine (an extra service).

**Trade-off:** a second copy of content, with the same access control, purged together with the file. Search can lag a continuous typing session until the user pauses; it is never ahead of what is saved.

## D2-7. 30-day trash with restore — approved
Implemented through the lifecycle in D2-20. Owners can empty the trash at any time. Editors can trash and restore. Restoring resolves name clashes with ` (restored)` suffixes. Workspaces use the same lifecycle.

## D2-8. Email-bound invitations — approved (Q8 decided: yes)

**Decision:**
- Each invitation is bound to an email address normalized with the Phase 1 account rule (trim and lowercase; Q16 asks whether to go further). There is at most one pending invitation per workspace and email.
- Tokens are 32 random bytes, stored only as `sha256`, single use, revocable, and expire after 7 days.
- **Only a signed-in account whose email equals the invitation's and is verified can accept.** Acceptance (conditional consume + membership insert) is one transaction.
- **A mismatched email is rejected**, and so is an unverified matching account. In both cases the token is not consumed.
- Unknown, expired, used and revoked tokens share one uniform error.
- The preview shows the invited address masked.
- A valid invitation allows registration while public registration is closed, **only with the invited email**.

**Delivery modes:**
- `manual`: the owner sees the link once.
- `system`: SyncSpace emails it, and the token is never shown to the owner or logged.

Emailing a manual invitation rotates the token. Only system-delivered tokens prove mailbox control (D2-24).

**Acceptance criteria:** M4-T5, M4-T6, M4-T11 (roadmap).

**Not weakened:** when no mail transport exists, invitations still require a verified email. D2-24 defines how that is achieved.

**As implemented (M4 Batch 3; each point can be changed on request):**
1. **An invitation never verifies an address, whatever its delivery mode.** Accepting always needs an account already verified by the mailed verification link or by an operator (D2-24). This is stricter than the sentence above ("only system-delivered tokens prove mailbox control") and than M4-T6's "verified and joined for a `system` invitation": it follows the Batch 3 instruction that invitation tokens must not bypass email verification. Cost: an emailed invitee also clicks one verification link.
2. **Preview and accept are `POST /api/invitations/preview` and `POST /api/invitations/accept` with the token in the body**, instead of `GET /api/invitations/:token`, so the token never appears in a URL path, access log or browser history. Links are `/invite#token=…` (fragment, never sent to the server); the page keeps the token in the tab's `sessionStorage` across sign-in, registration and verification.
3. **Emailing always rotates the token** (also a re-send of a `system` invitation) and starts a new 7-day period: only hashes are stored, so there is no old token to send. The database changes only after the mail server accepted the message, so a failed send leaves the invitation and its link as they were.
4. **Order of checks on accept:** usable invitation (else the uniform 400 `invalid_invitation`), then address match (403 `invitation_email_mismatch`), then verification (403 `email_unverified`), then membership (409 `already_member`, approved default 5). None of these uses the invitation. The consume (`findOneAndUpdate` on `status: 'pending'`, token hash, address and expiry) and `grantMembership` then run in one transaction; if the grant is refused (for example a membership created in between), the consume rolls back.
5. **Status:** `pending`, `accepted` or `revoked` are stored; "expired" is computed (a pending invitation past `expiresAt`). M-004's TTL index removes invitation records 30 days after they expire. Creating an invitation revokes any earlier pending one for the address, expired or not.
6. **Limits (engineering defaults):** at most 100 unexpired pending invitations per workspace; per client address, 60 creates and sends, 60 previews and 30 accepts per 10 minutes. Only owners can list, create, revoke or send (`members.manage`).

## D2-9. Activity history — approved (Q11 decided: all members)

**Decision:** an `activity` collection with file events (create, rename, move, trash, restore, purge) and membership events (add, remove, role change, invitation create, revoke and accept, ownership transfer, workspace deletion), kept for 90 days (TTL).

**Visibility:** owners, editors and viewers can all read it. Non-members get 404.

**Exposure rule:** only file and membership metadata. The writer has an allow-list of fields, and so does the response serializer:
- **allowed:** actor id and display name, event type, target id, name and path snapshot, time, masked invitee address;
- **never:** document contents, keystrokes, cursor or awareness data, tokens or token hashes, passwords, full email addresses, session or verification data.

**Acceptance criteria:** M6-T1 (write-side schema), M6-T2 (one entry per mutation), M6-T3 (all three roles get 200, non-member 404, response-schema test rejects any extra field).

## D2-10. Content security policy — approved as refined

**Decision:**
1. **Report-only first** (M1-T6), with a deliberately strict policy (`script-src 'self'`) to surface every incompatibility.
2. **Validation gate:** the full E2E runs in production and dev builds, Monaco workers, fonts and styles are inspected, and every violation is resolved or explained before enforcing (M1-T7, M7-T1).
3. **No forced dynamic rendering:**
   - prerendered static routes (`/`, `/login`, `/register`, `/_not-found`) get **build-time hashes** of their inline Next.js scripts, served by the custom server from a generated manifest;
   - `/w/[workspaceId]`, which already renders per request, gets a **per-request nonce**.
   
   The build output must still list the static routes as static (test in M7-T2).
4. If the spike shows enforcement would require changing rendering modes, the policy **stays report-only** and the reason is documented. `'unsafe-inline'` for scripts will not be enforced, because it would make the policy pointless.
5. `style-src 'unsafe-inline'` is accepted (Monaco and cursor styles are injected at runtime). `'unsafe-eval'` is allowed only for the dev server's hot reload.

## D2-11. ZIP export — deferred
Not in Phase 2. If it is revisited, a store-only zip writer avoids new dependencies.

## D2-12. Multi-instance — deferred
Single instance for Phase 2. The seams stay in place (the `realtime` hooks interface, the injected rate limiter, id-only room keys). `scripts/load-smoke.js` measures capacity, so a future decision is based on data.

## D2-13. Session metadata — approved
`lastSeenAt` (written at most every 10 minutes) and `browserLabel` (derived at login, for example "Firefox on Linux"). **IP addresses are never stored.** A schema test checks this (M7-T5).

## D2-14. Undo with tracked local origins — approved as refined

**Decision:** one `Y.UndoManager` per `FileSession`.
- Its tracked-origin set **starts empty**. Only the active `MonacoBinding` (y-monaco's origin for local edits) is added on bind and removed on unbind. UndoManager also tracks itself so redo works.
- Remote (provider), persistence and all other origins are never captured, so **undo can only reverse the local user's own changes**.
- Every Monaco undo entry point is routed to it, including native `historyUndo` input events, which Monaco does not handle (Q3).
- Selection is restored with relative positions.

**Verification:**
- Invariant tests (architecture §3.1).
- A 500-seed property test: everything B inserted and did not delete survives all of A's undos, and the replicas converge.
- An E2E for each entry point.

**Alternatives rejected:** Monaco's undo (V2); custom operational undo; one manager per binding (history lost on every tab switch).

## D2-15. Storage format and version history — engineering default
The `doc_updates` format is unchanged, and server documents keep `gc: true`. Version history (a Phase 3 candidate) would use stored checkpoints and restore by applying a difference as normal Yjs operations, so it does not need `gc: false`.

## D2-16. Viewer allow-list — engineering default
For viewers, rooms process only sync step 1, awareness and query-awareness. Everything else is dropped and counted. This fails safe for message types added later.

## D2-17. Migration runner with rollback per migration — engineering default
An in-house runner (`scripts/migrate.js`, `schema_migrations`) runs before the server listens. Every migration has a forward step, a verification query and a rollback step (architecture §9.2). Downgrading to Phase 1 code is supported through `scripts/prepare-downgrade.js` (architecture §9.4).

## D2-18. Frontend structure — engineering default
Move tree, tab and session logic out of `IdeApp.jsx` into `src/lib/ide/` hooks. New panels get their own components and data hooks. No state library and no rewrite.

## D2-19. Protocol evolution — engineering default
- Message types 100–149 are reserved; additions are additive.
- New close codes 4405 (role changed: reconnect as a viewer, or freeze the session if it has unsaved edits, D2-25) and 4413 (too large: frozen, read-only).
- `X-SyncSpace-Build` drives a "reload to update" banner.

## D2-20. Deletion fence and state machine — new (refinement 3)

**Problem:** V7, plus the fact that transactions cannot coordinate live in-memory rooms.

**Decision (architecture §2.3):**
- A durable state machine `active → deleting → trashed → purging → removed`. Every transition is a conditional update keyed by the expected state and a `deletionId`.
- Gates at five points:
  - G1: durable state checked in authorization;
  - G2: in-memory fence checked in `getRoom`, after authorization, after load, and immediately before the WebSocket upgrade;
  - G3: room write stop;
  - G4: persistence disabled after the final flush;
  - G5: conditional updates for rename, move and create.
- Edits acknowledged before the write stop are flushed and kept, so they are restored with the file.
- If MongoDB is unavailable while draining, the node stays in `deleting` (no joins), the request returns 503, and the sweeper finishes it later.
- Children created concurrently are caught by a post-insert parent check and a re-sweep.
- A crash at any step is completed by the sweeper on startup.

**Alternatives:**
- Transactions only (insufficient, see D2-1).
- A per-workspace mutex for all writes: serializes everything, still needs the in-memory gate for sockets, and would not survive restarts.
- Hard delete with a short delay: does not prevent joins during the delay.

**Trade-offs:**
- More states to test, covered by dedicated race and recovery tests (M2-T7 to M2-T12).
- The fence is per process, which is enough because of D2-12. A multi-instance future would need a shared fence; the durable `deleting` state already gives cross-process protection at authorization time.

**As implemented for workspaces (M4-T8, Batch 4):**
- The workspace record carries its own `state` (M-003 sets `active` on existing records). Files keep their own states; deleting a workspace does not touch them, so a restore gives back exactly the files, trash and history it had.
- Delete: `active → deleting` (conditional on the caller still being the owner), a workspace-wide fence in the collab server, write stop and flush for every workspace and file room, close code **4410** (no reconnect), then `deleting → trashed` with an audit record in one transaction.
- Restore is allowed only from `trashed` and only within 30 days of deletion. Restore and purge both start with a conditional update from `trashed`, so exactly one wins.
- The existing sweeper purges trashed workspaces after 30 days: `trashed → purging` with an audit record, then history of the workspace's files, search entries, files, invitations, memberships, and last the workspace record. Orphaned history (D2-22) is never touched. It also resumes `deleting` workspaces (at startup, or older than 2 minutes) and unfinished purges.
- Every access path treats a non-active workspace as missing (404): REST routes, the collab upgrade, invitation preview/accept/management and `grantMembership`. The owner's own list (`GET /api/workspaces/deleted`) and restore are the only exceptions.
- Deleted workspaces still count toward the owner's 100-workspace limit until they are purged.
- Owner-only member and invitation changes, and the owner's purge of a trashed item (review fix 2, inside its `trashed → purging` transaction; the sweeper is not affected), re-check ownership when they commit (M4 review fix): their transaction starts with a conditional write on the workspace record (owner and `active`), which ownership transfer and deletion also write. MongoDB therefore orders each change against a transfer or deletion, without a lock beyond that one record.

## D2-21. Trash purge by sweeper, not a TTL index — engineering default
A TTL index on `files.trashedAt` would delete file records and leave their `doc_updates` (and search entries) orphaned, because TTL cannot cascade. A sweeper (at startup, then every 10 minutes) purges history, then index entries, then records, idempotently and in order. TTL indexes remain fine for `activity` and expired `invitations`, which have no dependent data.

## D2-22. Orphaned history: report and quarantine, no automatic deletion — decided (Q12)

**Problem:** Phase 1's non-atomic delete (V6/V7) can leave `doc_updates` rows whose file record no longer exists.

**Decision (architecture §9.6):**
- **Detect and report:** migration M-006 and the lifecycle sweeper find orphaned rows and write a `migration_reports` entry with file ids, row ids, counts, bytes and time ranges. The startup log and a metric show the totals.
- **Quarantine by marking:** each row gets `orphan: { detectedAt, runId }` and is otherwise unchanged (same `_id`, `fileId`, bytes). If the file record is ever restored from a backup, its history loads again.
- **Backup first:** migrations refuse to run without a backup marker newer than 24 hours.
- **No automatic permanent deletion:** no migration, sweeper, rollback or downgrade step deletes orphaned history.
- **Separate, explicitly approved cleanup:** `scripts/purge-orphaned-history.js --run <runId> --confirm <runId>` deletes only rows marked by that run whose file is still missing. It is never invoked automatically, and each run needs its own explicit approval.

**Rollback:** remove the markers for a `runId`. Reports are kept.

**Acceptance criteria:** M2-T15 (all orphans marked, row count and bytes unchanged, idempotent), M2-T16 (confirmation required, files that reappeared are skipped, no automatic caller), and the §9.5 fixture (the `doc_updates` count is unchanged across all migrations).

## D2-23. SMTP client for the optional mail transport — engineering default
**Default:** `nodemailer` (MIT, widely used, handles TLS and auth correctly). It is used only when `MAIL_TRANSPORT=smtp`. SMTP credentials live in server environment variables only and are never logged or sent to the browser. **Alternative:** a minimal in-house SMTP client (fewer dependencies, but TLS and authentication edge cases are easy to get wrong). Final choice in M4-T11 (Q14).

## D2-24. Email verification without a planned delivery provider — decided (follows Q8)

**Requirement:** an email counts as verified only after a proof of mailbox control, or an audited operator attestation. Possessing a link that was shared through an unknown channel is **not** proof.

**Methods (architecture §5.4):**
- **A. System mail:** when an operator configures any SMTP server (no paid provider is required by the project), SyncSpace sends a 24-hour single-use verification link, or the invitation itself. Opening it while signed in to the matching account verifies the address.
- **B. Operator attestation:** `scripts/verify-email.js --email --reason --operator` (shell access only). It records the method, the operator and the reason.

**Both methods are auditable:** each successful verification writes a durable `audit_events` record (method, actor, reason or verification id, verified address, time; never tokens or IP addresses) in the same transaction that sets `emailVerifiedAt`, plus a structured log line. Records are kept for the account's lifetime and read with `scripts/audit.js` (architecture §5.5).
- **C. Development outbox:** development only. Startup refuses it in production.

**Without a mail transport,** invitees are told an administrator must verify their address. Acceptance stays blocked until then. The binding is **not** relaxed.

**Phase 1 accounts** start unverified. Signing in and existing memberships are unaffected. Verification is required before they receive new memberships (D2-26).

**Alternatives rejected:**
- Treating manual invitation links as verification (does not prove mailbox control).
- Letting the workspace owner attest (owners are not trusted to vouch for other people's addresses server-wide).
- A paid email API (against project rules).

**Acceptance criteria:** M4-T10 (mail method plus audit record), M4-T11, M4-T12 (operator method plus audit record), M4-T13.

## D2-25. Frozen session after a downgrade with unsaved edits — decided (Q9)

**Decision (architecture §3.2):**
- On close code 4405, a file session that has unsaved edits is **frozen**: its provider is disconnected (no further collaboration updates are sent or merged), the editor is read-only, and the local buffer is preserved.
- An explicit warning says the recent edits **may not have been saved**.
- **Copy unsaved text** copies the whole local text, with a fallback for when the Clipboard API is unavailable.
- **Discard and continue as viewer** is a separate, explicit action. The browser warns before the page is left while a session is frozen.
- Frozen text is never shown as saved, never sent to the server, and never written to the search index or activity.
- Sessions without unsaved edits reconnect as viewers immediately.
- The same component handles 4413 (file too large).

**Acceptance criteria:** M4-T4.

---

## D2-26. Verified email for every new membership granted by someone else — decided (Q13)

**Decision (architecture §5.5):**
- **Scope:** a single `grantMembership` check refuses accounts without a verified email. It covers **direct additions** by the owner, **invitation acceptance**, **ownership transfer**, and the `add-member.js` development helper.
- **Refusal:** a direct add of an unverified account gets `409 email_unverified` with an explanation ("ask them, or an administrator, to verify it, then add them again"). The members dialog shows an explicit **Unverified** badge and the reason inline.
- **Valid verification:** SMTP mail (method A) or audited operator attestation (method B), both recorded in `audit_events` (D2-24).
- **Transition policy:**
  - Phase 1 accounts start unverified and **remain usable**.
  - **No existing membership is revoked or changed**, by migration or otherwise.
  - Unverified accounts are identified by the badge, a user banner, and migration report M-008.
  - They must verify before receiving new memberships.
  - The policy is documented in the README and the Phase 2 report when M4 ships.

**Interpretations recorded (change on request):**
1. **Creating your own workspace is out of scope.** The creator's owner membership is not granted by someone else and carries no identity-binding risk. Applying the rule would block every unverified user, including all users on a server without mail until an operator acts.
2. **Ownership transfer counts as a grant.** The recipient must be verified, because ownership brings member management. *As implemented (Batch 4):* the recipient is already a member, so no membership is inserted and `grantMembership` is not called; the transfer applies the same check (`requireVerifiedRecipient`, shared with `grantMembership`) to a fresh read inside its transaction, which a source test enforces.
3. **Editor ↔ viewer role changes for existing members are allowed** regardless of verification. They don't widen access beyond what the member already had as an editor.

**Effect on existing tests:** Phase 1 tests that add Bob as a member gain a verification setup step. No assertion changes (M4-T16).

**Downgrade note:** Phase 1 code does not enforce this rule. The downgrade script warns about it (architecture §9.4).

**Alternatives rejected:**
- Keeping the Phase 1 direct add unchanged (it leaves the identity gap that email-bound invitations close).
- Revoking unverified members at migration (breaks existing access, which the decision rules out).

**Acceptance criteria:** M4-T14 (the rule on all paths, badge, refusal text, single insertion point), M4-T15 (transition: memberships unchanged, report, banner), M4-T16 (test setup only), M4-T10 and M4-T12 (audit records), and the §9.5 fixture.

## D2-27. Search implementation details — engineering defaults (M5 Batch 2)

Within D2-6 and architecture §4; no new architecture.

- **Cursor, not state vector.** Entries record `logCursor`, the `_id` of the newest `doc_updates` row the text reflects (architecture §4). The roadmap's M5-T8 wording says "persisted state vector"; the cursor gives the same staleness test (compare with the newest row) and allows conditional, never-backwards writes. A `textHash` (SHA-256) detects corrupted entries; `--deep` compares the text with one rebuilt from history.
- **Delay 1.5 s** instead of "2 s debounce", so text is searchable within 2 s of "Saved" (the T6 acceptance). It is a per-room delay, not a reset-on-every-flush debounce, so steady typing cannot postpone indexing.
- **Entries kept while trashed.** Deleting and trashed files keep their entries (they are never returned: queries join on active files), so a restore needs no re-index. Purges, per file and per workspace, delete them. Folders have no entries: paths come from `files` at query time, so renames and moves need no index change.
- **Seeded README** is indexed in the workspace-creation transaction, so a new workspace never has a missing entry.
- **Results are a snapshot.** The panel never polls; Enter in the search box runs the search again.
- **Purge race.** A rebuild or verifier write that passes its "not purging" check just before a purge can leave an orphan entry. Queries never return it (active-file join) and the verifier removes it. The live path cannot: deletion drains wait for an in-flight write.

## Decision → acceptance criteria

Every decision is traceable to at least one testable task in [PHASE_2_ROADMAP.md](PHASE_2_ROADMAP.md):

| Decision | Acceptance criteria (tasks) |
| --- | --- |
| D2-1 replica set | M2-T1, M2-T2, M2-T13; architecture §9.3 verification steps |
| D2-2 CI | M1-T1 |
| D2-3 logger | M1-T2, M1-T3 |
| D2-4 roles | M4-T1, M4-T2, M4-T3, M4-T9 |
| D2-5 limits | M2-T3, M2-T4, M2-T5 |
| D2-6 search index | M5-T4, M5-T5, M5-T6, M5-T8 |
| D2-7 trash | M2-T9, M2-T10, M2-T11, M4-T8 |
| D2-8 email-bound invitations | M4-T5, M4-T6, M4-T11 |
| D2-9 activity | M6-T1, M6-T2, M6-T3, M6-T4 |
| D2-10 CSP | M1-T6, M1-T7, M7-T1, M7-T2 |
| D2-11 ZIP export (deferred) | Roadmap §9 lists it as deferred; no task |
| D2-12 multi-instance (deferred) | Roadmap §9; `load-smoke.js` measurement (manual) |
| D2-13 session metadata | M7-T5 |
| D2-14 undo | M3-T1 to M3-T6 |
| D2-15 storage format | §9.5 fixture (Y.Text unchanged across migrations) |
| D2-16 viewer allow-list | M4-T3 |
| D2-17 migrations and rollback | M1-T4, §9.5 fixture (twice-run and downgrade checks) |
| D2-18 frontend structure | M1-T8 |
| D2-19 protocol evolution | M1-T10 (build-id banner), M4-T4 (4405), M2-T3 (4413) |
| D2-20 deletion lifecycle | M2-T7 to M2-T12 |
| D2-21 sweeper, not TTL | M2-T11, M2-T12 |
| D2-22 orphan quarantine | M2-T15, M2-T16, §9.5 fixture |
| D2-23 SMTP client | M4-T11 |
| D2-24 email verification | M4-T10 to M4-T13 |
| D2-25 frozen session | M4-T4 |
| D2-26 verified identity for new memberships | M4-T14, M4-T15, M4-T16, M4-T10, M4-T12, §9.5 fixture |

## Open questions

**Resolved:** Q8 (email-bound, D2-8/D2-24), Q9 (offer copy, D2-25), Q11 (all members, D2-9), Q12 (no automatic deletion, D2-22) in revision 3; **Q13 (verified email required for direct additions, D2-26)** in revision 4.

Remaining questions are all **spikes**, answered by investigation before the dependent code is written. No product questions remain open.

| Id | Question | Type | Default or approach | Resolved by |
| --- | --- | --- | --- | --- |
| Q1 | Can a per-request nonce be passed to Next 16 from the custom server for the already-dynamic `/w/[id]`, and are the static pages' inline scripts the same on every load within a build (hashable)? | **answered (M1-T7)** | Yes to both: static routes' inline scripts are identical on every load and to the prerendered HTML (hashable); Next 16 applies a nonce from the request CSP header set by the custom server to every script on `/w/[id]`. Hashes for static routes, nonce for `/w/[id]` ([PHASE_2_REPORT.md](PHASE_2_REPORT.md#m1-t7-csp-compatibility-spike-q1-q2)) | M1-T7 |
| Q2 | Which CSP sources do Monaco 0.58 workers, fonts and styles need (`blob:`, `data:`, any `eval`)? | **answered (M1-T7)** | None beyond the phase A policy: no `blob:`, extra `data:` or `eval` in production; the only violations are Next.js inline scripts ([PHASE_2_REPORT.md](PHASE_2_REPORT.md#m1-t7-csp-compatibility-spike-q1-q2)) | M1-T7 |
| Q3 | Every path into Monaco's undo, including native `historyUndo`/`historyRedo` input events (no Monaco handler exists) and touch or OS menus | **Answered (M3-T1).** Keyboard (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y on Windows/Linux) and `editor.trigger(…, 'undo' \| 'redo')` reach Monaco's history; the F1 palette and context menu have no text undo; native `historyUndo`/`historyRedo` reach nothing (Monaco has no handler; Chromium's native history for its textarea is always empty). Interception with public API: global `monaco.editor.addCommand({ id: 'undo' \| 'redo' })` acting only when `editor.hasTextFocus()` (else native undo, so the find box and palette keep theirs) and not while read-only, plus a capture-phase `beforeinput` listener. Inventory and test approach: [PHASE_2_REPORT.md](PHASE_2_REPORT.md#m3-t1-undo-entry-points-spike-q3-q4) | Intercept keybindings, `editor.trigger` and `beforeinput` | M3-T1 |
| Q4 | Can Monaco's own undo stack be kept empty or bounded with public API? | **Answered (M3-T1): no.** No option disables recording; `setValue` clears it but would replace the whole Y.Text while bound. The decided fallback applies: unreachable (Q3 interception), released when the tab closes (model disposed). About 3.6 MiB heap per 3,000 local edits, upper bound | If not, make it unreachable and bound its memory | M3-T1 |
| Q5 | Is `update.byteLength ≥` the number of UTF-16 code units inserted, for every client update shape? | **Answered (M2-T3): yes.** Property test `tests/unit/update-size-bound.test.js`: over 4,000 generated updates (single, bursts, merged, sync step 2; ASCII, multi-byte, astral, emoji, lone surrogates), growth never exceeded the byte length | Expected yes; if not, use a stricter bound | M2-T3 |
| Q6 | Replica set on Docker Desktop for Windows: member host name and `directConnection` | **Answered (M2-T1):** member host `127.0.0.1:27017`, `?replicaSet=rs0`, no `directConnection`. **Verified in Docker on 2026-12-26** (`mongo:7` = 7.0.50): healthy, idempotent init, PRIMARY, SyncSpace connects through the published port, transactions commit and roll back; see `PHASE_2_REPORT.md`, "M2-T1 Docker verification" | `host: 'localhost:27017'` with the existing port binding | M2-T1 |
| Q7 | Does `MongoMemoryReplSet` fit the CI runner and local disk limits? | **Answered (M2-T1):** yes, 201 MB disk / 174 MB RAM / 1.6 s per instance; files still run in parallel | Run integration files serially if needed | M2-T1 |
| Q10 | Does the intermittent Vitest startup failure appear on Linux CI? | spike | CI fails on zero executed tests; collect logs | M1-T1 |
| Q14 | `nodemailer` or a minimal in-house SMTP client (D2-23)? | **Answered (M4 Batch 2): `nodemailer`**, pinned to 10.6.11 (MIT-0, no dependencies, registry signatures verified, no `npm audit` advisories). 11.x was published days earlier with several releases in four days, so the settled 10.x line was chosen. Used only for `MAIL_TRANSPORT=smtp`; production requires STARTTLS for plain `smtp://` to a non-loopback host. Tested end to end against a hand-written SMTP sink in the test harness (no `smtp-server` dependency) ([PHASE_2_REPORT.md](PHASE_2_REPORT.md#m4-batch-2-verified-identity-q14-q16-m-004-t10t12-t14t16)) | `nodemailer` | M4-T11 |
| Q15 | Clipboard copy on non-secure origins (plain HTTP on a LAN): is the selected text area fallback enough in every supported browser? | **Answered (M4 Batch 1 spike) for Chromium browsers.** Chrome 159 and Edge 159 on Windows, page on a non-secure LAN-style origin: `isSecureContext` is false and `navigator.clipboard` is undefined; a pre-selected read-only text area plus `document.execCommand('copy')` copies the exact text (1,000,100 characters tested), with or without a user gesture, and Ctrl+C on the selection also works. Windows stores LF as CRLF on the clipboard, for the Clipboard API too (platform convention). Firefox, Safari and touch devices could not be verified here: manual check still open. Decision: Clipboard API when available; otherwise the selected text area, an `execCommand('copy')` attempt, and visible Ctrl/⌘+C instructions ([PHASE_2_REPORT.md](PHASE_2_REPORT.md#m4-batch-1-roles-q15-m4-t1-to-t4-role-parts-of-t9)) | Selected read-only text area plus instructions | M4-T4 |
| Q16 | Should email normalization go beyond Phase 1's trim and lowercase (Unicode NFC, IDN)? Changing it would affect matching for existing accounts. | **Answered (M4 Batch 2): keep the Phase 1 rule exactly** — trim, then JavaScript `toLowerCase()`; no NFC/NFKC, no IDN conversion, no provider rules. Changing it would change which existing account an address matches. Pinned by `tests/unit/email-normalization.test.js`; every address comparison (register, login, add member, verification, scripts) goes through `validateEmail` | Keep the Phase 1 rule exactly | Before M4-T5 |
