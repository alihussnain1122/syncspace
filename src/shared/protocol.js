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

// WebSocket close codes used after a connection was accepted.
export const CLOSE_ACCESS_REVOKED = 4403;
export const CLOSE_FILE_DELETED = 4404;
export const CLOSE_SESSION_ENDED = 4401;
export const CLOSE_SERVER_ERROR = 4500;

export const COLLAB_PATH = '/collab';
