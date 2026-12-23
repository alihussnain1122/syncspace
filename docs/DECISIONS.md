# Technical decisions (Phase 1)

## D1. One Node process: Next.js + Express API + WebSocket on one port
**Chosen:** a custom `server.js` that hosts the Next.js handler, an Express app under `/api`, and a `ws` server under `/collab`.
**Alternatives:** (a) Next.js route handlers for the API plus a separate WebSocket service; (b) separate Express service with Next rewrites.
**Why:** same origin for HTTP and WebSocket means the httpOnly session cookie authenticates both with no CORS, token handoff or second port. The backend is plain Node ESM that tests can start without Next. Trade-off: a custom server opts out of some Next.js platform optimisations (irrelevant for a self-hosted IDE).

## D2. y-websocket client + small custom server (one transport)
**Chosen:** the stock `y-websocket` `WebsocketProvider` in the browser and a ~300-line server implementing the same protocol with `y-protocols`.
**Alternatives:** `@y/websocket-server` utils, Hocuspocus, Liveblocks/hosted services (paid).
**Why:** we need authorization during the HTTP upgrade, persistence ordering we control (restore before accept, ack after durable write), awareness identity enforcement, and revocation hooks. Writing the server keeps all of that explicit and testable. There is exactly one realtime transport; workspace presence and tree notifications reuse it as a second room type.

## D3. Persist an append-only Yjs update log, with compaction
**Chosen:** `doc_updates` rows of merged Yjs updates per file, batched every 250 ms; compaction into a single update after 100 writes.
**Alternatives:** store the plain text (would require last-write-wins); store only snapshots on room close (loses data on crash); one row per keystroke (write amplification).
**Why:** Yjs updates are idempotent and order-independent, so the log is safe to replay and duplicates are harmless. Batching bounds write volume; compaction bounds load time. Insert-then-delete compaction is crash-safe.

## D4. Honest "Saved" via persisted snapshots
**Chosen:** after each successful MongoDB write the server sends the snapshot (state vector + delete set) captured when the batch was taken; the client shows Saved only if its own snapshot is contained in it.
**Alternatives:** "connected = saved" (dishonest); per-message acks (y-websocket has none; offline edits are sent as a sync step 2 diff, not individual messages); state-vector-only comparison (misses pure deletions).
**Why:** it is exact, cheap, and needs no client bookkeeping. Tests cover deletion-only edits and crash-after-Saved.

## D5. Sessions: opaque random token, hashed at rest, httpOnly cookie
**Chosen:** 32-byte random token in an httpOnly SameSite=Lax cookie (`__Host-` + Secure in production); MongoDB stores SHA-256(token) with a TTL index.
**Alternatives:** JWT (cannot be revoked instantly; we need immediate logout/revocation of live sockets); express-session/connect-mongo (extra dependencies for the same result).
**Why:** instant revocation, zero extra dependencies, database leak does not yield usable sessions.

## D6. Password hashing with Node's built-in scrypt
**Chosen:** `crypto.scrypt` (N=16384, r=8, p=1, 16-byte salt, 64-byte key), constant-time comparison, dummy verification for unknown emails to reduce timing-based user enumeration.
**Alternatives:** bcrypt/argon2 (native addons or extra deps).
**Why:** memory-hard, standard, no native build step on Windows/macOS/Linux.

## D7. CSRF and origin protection without tokens
**Chosen:** SameSite=Lax cookies + JSON-only bodies for writes + `Origin` must equal `APP_ORIGIN` when present (API and WebSocket).
**Why:** blocks cross-site form posts and cross-site WebSocket hijacking for a same-origin app without a CSRF token flow.

## D8. Authorization returns 404 for both "missing" and "forbidden" over REST
**Why:** prevents probing for workspace/file ids. WebSocket upgrades return 401 (no session) / 403 (no access) because the HTTP status is not visible to browser code anyway; the client diagnoses via REST.

## D9. MongoDB driver directly, no ODM
**Why:** six small collections with simple shapes; validation lives in shared validators. Mongoose would add weight without benefit here.

## D10. No Redis in Phase 1
**Why:** rooms live in one process. Horizontal scaling would require either sticky routing by file id or a pub/sub fan-out (e.g. Redis) for Yjs updates and awareness — deferred until there is a multi-instance requirement. In-memory rate limiting has the same single-instance limitation.

## D11. Workspace presence channel
**Chosen:** a second room type, `workspace/<id>`, carrying only Awareness (who is online, which file they have open) and a "tree changed" notification. Its Y.Doc is read-only and never persisted.
**Alternatives:** polling the file list (rejected: avoid polling), per-file rooms only (no workspace-wide presence).

## D12. Monaco bundled locally
**Chosen:** `monaco-editor` from npm, workers via `new URL(..., import.meta.url)`, loaded only on the client with `next/dynamic({ ssr: false })`.
**Alternatives:** `@monaco-editor/react` default CDN loader.
**Why:** no third-party CDN at runtime, and `y-monaco` must share the same Monaco instance. TypeScript/JavaScript *semantic* diagnostics are disabled because files are edited without project-wide module resolution in Phase 1 (syntax errors are still shown).

## D13. One Monaco model per open tab; binding only for the active tab
**Why:** switching tabs keeps each file's Y.Doc connected (so background tabs keep syncing and keep unsaved offline edits), restores cursor/scroll view state, and limits decoration work to the visible editor. When a tab becomes inactive its cursor is removed from awareness.

## D14. Tests use `mongodb-memory-server`
**Why:** `npm test` runs real MongoDB queries (indexes, TTL, unique constraints) without Docker, and each suite gets an isolated database. Docker Compose remains the documented way to run MongoDB for development.

## D15. JavaScript only, `.jsx` for React components
**Why:** project rule (no TypeScript). Files containing JSX use the `.jsx` extension so Next, Vitest and ESLint all parse them without custom loader configuration.
