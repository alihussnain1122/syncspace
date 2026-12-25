# SyncSpace architecture (Phase 1)

## Overview

```
 Browser (Next.js client)                          Node.js process (server.js, one port)
 ┌─────────────────────────────┐                 ┌───────────────────────────────────────────┐
 │ IDE shell (React)           │   HTTPS/JSON    │ Express API  /api/*                        │
 │  TopBar / Explorer / Tabs   │ ──────────────► │  auth · workspaces · members · files       │
 │ Monaco ◄─ y-monaco ─► Y.Text│                 │                                             │
 │ FileSession (per open tab)  │   WebSocket     │ Collab server /collab/*  (ws, noServer)     │
 │  Y.Doc + WebsocketProvider ─┼───────────────► │  upgrade auth → Room (Y.Doc + Awareness)    │
 │ WorkspaceSession (presence) │                 │  RoomPersistence → MongoDB                  │
 └─────────────────────────────┘                 │ Next.js request handler  (everything else)  │
                                                 └───────────────┬───────────────────────────┘
                                                                 │ mongodb driver
                                                        ┌────────▼────────┐
                                                        │ MongoDB         │
                                                        │ users sessions  │
                                                        │ workspaces      │
                                                        │ memberships     │
                                                        │ files           │
                                                        │ doc_updates     │
                                                        └─────────────────┘
```

A single Node process serves the Next.js frontend, the REST API and the one
WebSocket transport. Same origin means the httpOnly session cookie is sent on
both HTTP and WebSocket requests without CORS or token plumbing.

## Module boundaries

| Area | Location | Responsibility |
| --- | --- | --- |
| Entry | `server.js` | Load config, start Next, connect MongoDB, compose server, graceful shutdown (flushes rooms). |
| Composition | `server/create-server.js` | Wires services, API and collab server onto one `http.Server`. Used by tests without Next. |
| Config | `server/config.js` | Reads `.env`, validates, refuses unsafe production settings. |
| Database | `server/db.js` | Mongo client, collections, indexes (retried in background when DB is down). |
| REST API | `server/http/app.js` | Routing, CSRF/origin checks, rate limiting, error mapping (no stack traces). |
| Services | `server/services/*.js` | Business rules + **all authorization** (`requireMembership`, `requireNodeAccess`). |
| Realtime | `server/collab/server.js` | Upgrade authentication/authorization, room registry, heartbeats, revocation hooks. |
| Room | `server/collab/room.js` | One Y.Doc + Awareness per file; y-websocket protocol; presence ownership. |
| Persistence | `server/collab/persistence.js` | Append-only Yjs update log, batching, retry, compaction, durable-snapshot ack. |
| Shared | `src/shared/*.js` | Protocol constants, validation, language map, colors, snapshot coverage (used by both sides). |
| Client collab | `src/lib/collab/*.js` | `FileSession`/`WorkspaceSession` (doc + provider + status), React hooks. |
| Editor | `src/components/ide/MonacoHost.jsx` | One Monaco instance, model per tab, y-monaco binding for the active tab. |
| UI | `src/components/**` | IDE shell, explorer, tabs, dialogs, status indicators. |

## Data model (MongoDB)

| Collection | Shape | Indexes |
| --- | --- | --- |
| `users` | `{ email, name, passwordHash (scrypt), createdAt }` | `email` unique |
| `sessions` | `{ _id: sha256(token), userId, createdAt, expiresAt }` | TTL on `expiresAt`, `userId` |
| `workspaces` | `{ name, ownerId, createdAt }` | — |
| `memberships` | `{ workspaceId, userId, role: owner\|editor, createdAt }` | `(workspaceId,userId)` unique, `userId` |
| `files` | `{ workspaceId, parentId\|null, name, type: file\|folder, createdBy, createdAt, updatedAt }` | `(workspaceId,parentId,name)` unique |
| `doc_updates` | `{ fileId, update: Binary (Yjs update), size, compacted?, createdAt }` | `(fileId,_id)` |

Files are database records addressed by ObjectId; names are validated but never
used as filesystem paths, so path traversal has no target.

## Authorization flow

1. Login/registration sets `ss_session` (httpOnly, SameSite=Lax, Secure + `__Host-` prefix in production). The raw 256-bit token lives only in the cookie; MongoDB stores its SHA-256.
2. Every API route except health/auth resolves the session server-side (`requireAuth`), then the service calls `requireMembership(userId, workspaceIdFromUrl)` or `requireNodeAccess(userId, fileIdFromUrl)`, which load the workspace **from the database record of the file**, never from client input. Unknown and unauthorized ids both return 404.
3. State-changing requests must carry `Content-Type: application/json` and, if an `Origin` header is present, it must equal `APP_ORIGIN`.
4. WebSocket upgrades to `/collab/file/<fileId>` or `/collab/workspace/<workspaceId>` are authorized **before** the upgrade completes: origin check → session cookie → file lookup → membership lookup. Failures are rejected at the HTTP level (401/403/404/503); the socket never joins a room.
5. Live revocation: removing a member, deleting a file, or logging out closes affected sockets immediately (close codes 4403/4404/4401). Session expiry is enforced by the heartbeat.
6. Presence identity is server-enforced: the server rewrites the `user` field of every awareness update with the authenticated user and drops updates for awareness client ids owned by another connection.

## WebSocket lifecycle

```
client                                   server
  │ GET /collab/file/<id> (Upgrade, Cookie)│
  │──────────────────────────────────────►│ authorize (origin, session, membership)
  │                                       │ getRoom(): create once, load all doc_updates → Y.Doc
  │◄────────────── 101 Switching ─────────│ (load completes BEFORE the socket is accepted)
  │◄── sync step 1 (server state vector) ─│
  │◄── awareness states of others ────────│
  │◄── PERSISTED(snapshot) ───────────────│
  │── sync step 1 (client SV) ───────────►│
  │◄── sync step 2 (what client lacks) ───│
  │── sync step 2 (what server lacks) ───►│  ← offline edits arrive here on reconnect
  │── update / awareness … ──────────────►│ apply → broadcast to other conns → enqueue persist
  │◄── PERSISTED(snapshot) ───────────────│ after each successful MongoDB write
  │      … ping/pong every 30 s …         │
  │── close ─────────────────────────────►│ remove awareness states of this conn;
                                          │ last conn: 2 s grace → flush → destroy room
```

The client is `y-websocket`'s `WebsocketProvider` (exponential reconnect,
BroadcastChannel disabled so all sync goes through the authenticated server).
SyncSpace adds three server→client message types on the same socket: `100`
persisted snapshot, `101` persistence status, `102` file tree changed.

## Yjs synchronization

* One `Y.Doc` per file with a single `Y.Text` named `content`.
* Monaco ↔ Y.Text via `y-monaco` `MonacoBinding`. Edits become Yjs operations (insert/delete with unique ids), never full-document replacement, so concurrent edits merge deterministically.
* Updates are idempotent and commutative: duplicates and reordering are harmless (verified by tests).
* The browser keeps the Y.Doc for every open tab. While disconnected, edits continue locally; on reconnect the sync step 1/2 exchange uploads exactly what the server is missing.
* The editor is read-only until the first sync completes so nobody types into an empty placeholder before the stored content arrives.

## Persistence flow

```
update from client ─► Y.applyUpdate(roomDoc) ─► broadcast ─► pending[] (debounce 250 ms / 512 KB)
                                                                 │ flush (never concurrent)
                                       snapshot = Y.snapshot(roomDoc)  ◄── captured synchronously
                                       insertOne({ fileId, update: mergeUpdates(pending) })
                                         ├─ ok   → persistedSnapshot = snapshot → PERSISTED to all clients
                                         └─ fail → batch re-queued in front, status=error to clients,
                                                   retry with exponential backoff (max 10 s)
```

* Restore: on first join the room loads **all** stored updates with a single query (`find({ fileId })` sorted by `_id`; not a transaction) before accepting the connection. A room is created synchronously in the registry and its load promise is shared, so concurrent first joins cannot initialise twice.
* "Saved" semantics: the client compares its own `Y.snapshot` (state vector **and** delete set) with the last persisted snapshot. Only if everything it knows is contained in what MongoDB acknowledged does it show **Saved**. Deletions are covered too.
* Compaction: after 100 writes the room inserts one full-state update and then deletes older rows (`_id < new`). A crash between the two leaves duplicates, which Yjs ignores.
* Room close: the last connection leaving starts a 2 s grace period, then the room flushes. If MongoDB is down the room stays in memory and retries instead of dropping edits.
* Shutdown (SIGINT/SIGTERM): every room is flushed before exit.
* Awareness (cursors, selections, presence) is never written to MongoDB.

## Client status model

`src/lib/collab/status.js` derives one state per file from provider and persistence signals:
`connecting → syncing → saved ⇄ saving`, `reconnecting`, `offline`, and `error`
(no access, file deleted, signed out, database unavailable, save failing).
When a WebSocket closes without an explicit code (browsers hide HTTP status of
rejected upgrades), the client asks the REST API (`GET /api/files/:id`) to
distinguish expired sessions (401), lost access (404) and outages (503).
