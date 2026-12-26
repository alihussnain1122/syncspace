// The invitation token from an /invite link (architecture §5.3, M4-T5/T6).
//
// The link carries it in the URL fragment, which browsers never send to a
// server. The /invite page moves it into this tab's sessionStorage and removes
// it from the address bar, so it survives signing in, registering and
// verifying in the same tab. It is only ever sent in POST bodies.
export const INVITE_TOKEN_KEY = 'ss_invite_token';
export const INVITE_PATH = '/invite';

function storage() {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** Reads the token from the fragment (storing it) or from this tab's storage. */
export function takeInviteToken() {
  const s = storage();
  if (typeof window === 'undefined') return null;
  const fromHash = new URLSearchParams(window.location.hash.slice(1)).get('token');
  if (fromHash) {
    s?.setItem(INVITE_TOKEN_KEY, fromHash);
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    return fromHash;
  }
  return s?.getItem(INVITE_TOKEN_KEY) ?? null;
}

export function storedInviteToken() {
  return storage()?.getItem(INVITE_TOKEN_KEY) ?? null;
}

export function forgetInviteToken() {
  storage()?.removeItem(INVITE_TOKEN_KEY);
}
