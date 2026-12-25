// Document size limits (Phase 2 D2-5, architecture §2.1). The server enforces
// them before applying an update; config can override the defaults.
export const DEFAULT_MAX_FILE_TEXT_CHARS = 1_000_000; // Y.Text length in UTF-16 code units
export const DEFAULT_MAX_FILE_STATE_BYTES = 8 * 1024 * 1024; // encoded Yjs state
export const SIZE_WARNING_RATIO = 0.9;
