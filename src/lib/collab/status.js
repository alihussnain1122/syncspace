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
//   error         access lost / file deleted / save failing / service down /
//                 file too large (an edit was refused; never shown as saved) /
//                 frozen after a downgrade to viewer with unsaved edits (M4-T4)
//
// A file at 90% or more of a size limit, or already above one, adds `warning`
// ('near' | 'over') and a sentence to the detail; the kind is unchanged.

export const TOO_LARGE_MESSAGE = 'This file reached its size limit. Your latest edits were not saved.';
export const FROZEN_ROLE_LABEL = 'Not saved — you are now a viewer';
export const FROZEN_ROLE_MESSAGE = 'Some of your recent edits may not have been saved. Copy them before continuing.';
export const SIZE_WARNINGS = {
  near: 'This file is close to its size limit.',
  over: 'This file is over its size limit: you can delete text, but additions are refused.',
};

export function deriveStatus(s) {
  const status = baseStatus(s);
  const warning = !status.fatal && !s.tooLarge && !s.frozen && SIZE_WARNINGS[s.sizeStatus];
  return warning ? { ...status, warning: s.sizeStatus, detail: `${status.detail} ${warning}` } : status;
}

function baseStatus(s) {
  if (s.fatal) {
    return { kind: 'error', label: s.fatal.label || 'Error', detail: s.fatal.message, fatal: true };
  }
  if (s.tooLarge) return { kind: 'error', label: 'Too large — not saved', detail: TOO_LARGE_MESSAGE, tooLarge: true };
  if (s.frozen) return { kind: 'error', label: FROZEN_ROLE_LABEL, detail: FROZEN_ROLE_MESSAGE, frozen: true };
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
