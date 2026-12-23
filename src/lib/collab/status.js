// Pure status derivation for a collaborative file. Kept separate from the
// provider wiring so it can be unit-tested exhaustively.
//
// Semantics:
//   connecting    first connection attempt in progress
//   syncing       socket open, initial Yjs sync not finished
//   saving        local document contains changes MongoDB has not confirmed
//   saved         every change this replica knows about is durably stored
//   reconnecting  connection lost after having been connected
//   offline       browser reports no network
//   error         access lost / file deleted / save failing / service down

export function deriveStatus(s) {
  if (s.fatal) {
    return { kind: 'error', label: s.fatal.label || 'Error', detail: s.fatal.message, fatal: true };
  }
  const unsavedNote = s.unsaved ? ' Your unsaved changes are kept in this tab and will sync when the connection returns.' : '';
  if (!s.online) {
    return { kind: 'offline', label: 'Offline', detail: `You are offline.${unsavedNote}` };
  }
  if (!s.connected) {
    if (s.serviceIssue) {
      return { kind: 'error', label: 'Server unavailable', detail: `${s.serviceIssue} Retrying automatically.${unsavedNote}` };
    }
    if (s.everConnected) {
      return { kind: 'reconnecting', label: 'Reconnecting…', detail: `Connection lost. Reconnecting.${unsavedNote}` };
    }
    return { kind: 'connecting', label: 'Connecting…', detail: 'Connecting to the collaboration server.' };
  }
  if (!s.synced) return { kind: 'syncing', label: 'Syncing…', detail: 'Synchronizing the latest document state.' };
  if (s.persistError) {
    return {
      kind: 'error',
      label: 'Not saved',
      detail: 'The server could not save recent changes. It keeps them in memory and is retrying.',
    };
  }
  if (s.unsaved) return { kind: 'saving', label: 'Saving…', detail: 'Changes are being written to the database.' };
  return { kind: 'saved', label: 'Saved', detail: 'All changes are stored on the server.' };
}
