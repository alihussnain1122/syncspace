'use client';

import { useSyncExternalStore } from 'react';
import { isUpdateAvailable, subscribeUpdate } from '../lib/build';
import { Button } from './ui/primitives';

// Shown once the server reports a different build than the one this page was
// loaded with (M1-T10). Reloading is the user's choice: edits are synced
// continuously, and the editor's status shows whether anything is unsaved.
export default function UpdateBanner() {
  const show = useSyncExternalStore(subscribeUpdate, isUpdateAvailable, () => false);
  if (!show) return null;
  return (
    <div role="status" data-testid="update-banner" className="fixed bottom-4 left-1/2 z-50 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-lg border border-border bg-elevated px-4 py-2.5 text-sm shadow-xl">
      <span>SyncSpace has been updated. Reload to get the latest version.</span>
      <Button variant="primary" onClick={() => window.location.reload()}>
        Reload
      </Button>
    </div>
  );
}
