// "Reload to update" detection (Phase 2 M1-T10, D2-19). Every API response
// carries X-SyncSpace-Build; when it differs from the build this page was
// loaded with, the UpdateBanner asks the user to reload.

export const CLIENT_BUILD = process.env.NEXT_PUBLIC_SYNCSPACE_BUILD || '';

let updateAvailable = false;
const listeners = new Set();

/** Records the server's build id; marks an update when it differs from this page's build. */
export function noteServerBuild(serverBuild, clientBuild = CLIENT_BUILD) {
  if (updateAvailable || !serverBuild || !clientBuild || serverBuild === clientBuild) return;
  updateAvailable = true;
  for (const l of listeners) l();
}

export function isUpdateAvailable() {
  return updateAvailable;
}

export function subscribeUpdate(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Test helper. */
export function resetUpdateState() {
  updateAvailable = false;
}
