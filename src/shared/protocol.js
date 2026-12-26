// Wire protocol shared by the collaboration server and browser client.
// Types 0-3 are the standard y-websocket message types; 100+ are SyncSpace
// extensions carried over the same WebSocket (there is only one transport).

export const MESSAGE_SYNC = 0;
export const MESSAGE_AWARENESS = 1;
export const MESSAGE_AUTH = 2;
export const MESSAGE_QUERY_AWARENESS = 3;

// Server -> client: encoded Y.Snapshot of the state that MongoDB has
// confirmed as durably written. The client compares its own snapshot against
// it to decide whether its local edits are saved.
export const MESSAGE_PERSISTED = 100;

// Server -> client: persistence status change. Payload: varString status
// ("ok" | "error").
export const MESSAGE_PERSIST_STATUS = 101;

// Server -> client (workspace rooms only): the file tree changed; refetch it.
export const MESSAGE_TREE_CHANGED = 102;

// Server -> client (file rooms): size relative to the file limits (M2-T3).
// Payload: varString "ok" | "near" (90% or more of a limit) | "over" (already
// above a limit, e.g. a Phase 1 file: deletions are accepted, growth is not).
export const MESSAGE_SIZE_STATUS = 103;
export const SIZE_OK = 'ok';
export const SIZE_NEAR = 'near';
export const SIZE_OVER = 'over';

// WebSocket close codes used after a connection was accepted.
export const CLOSE_ACCESS_REVOKED = 4403;
// The user's role in the workspace changed (M4-T4): reconnect with the new role,
// or freeze the tab if it holds unsaved edits (architecture §3.2).
export const CLOSE_ROLE_CHANGED = 4405;
export const CLOSE_FILE_DELETED = 4404;
// The workspace was deleted by its owner (M4-T8); every room in it is closed.
export const CLOSE_WORKSPACE_DELETED = 4410;
// The update would have taken the file past its size limit; it was not applied.
export const CLOSE_FILE_TOO_LARGE = 4413;
export const CLOSE_SESSION_ENDED = 4401;
export const CLOSE_SERVER_ERROR = 4500;

export const COLLAB_PATH = '/collab';
