# SyncSpace — Project Instructions

## Product
SyncSpace is a browser-based collaborative development workspace. Multiple authenticated users can open the same project and edit the same file concurrently. Each participant sees other users' named, colored cursors/selections and online presence. Concurrent edits must converge without silently overwriting another user's changes.

## Product principles
- Collaboration correctness before feature breadth.
- Familiar, restrained, professional IDE UX; do not imitate proprietary VS Code branding or claim to be VS Code.
- Clear identity: distinguish local cursor from remote cursors using names, colors, and presence indicators.
- Honest states: connecting, connected, reconnecting, offline, saved/syncing, and error.
- Accessible keyboard interactions and responsive layout.
- Privacy and workspace isolation by default.

## Phase 1 target
Deliver a local-first, working collaborative IDE foundation:
1. Next.js app using JavaScript.
2. Authentication foundation suitable for local development.
3. Workspace and project/file navigation.
4. Monaco editor with basic code editing and language syntax highlighting.
5. Yjs shared text document integrated with Monaco.
6. WebSocket synchronization between two or more browser sessions.
7. Yjs Awareness for remote user names, colors, cursor positions, and selections.
8. Persist and restore document state for a workspace/file.
9. Basic workspace membership and server-side access checks.
10. Useful loading, empty, connection, error, and reconnect UI states.

Phase 1 is not a complete VS Code replacement. Do not build terminal, debugger, extension marketplace, Git client, arbitrary code execution, AI coding assistant, billing, or video calls.

## Suggested technical baseline
Use this baseline unless repository inspection reveals a strong reason not to:
- Frontend: Next.js App Router + JavaScript.
- Styling: Tailwind CSS; use existing UI library if already configured.
- Editor: `@monaco-editor/react` / Monaco Editor.
- Collaboration: Yjs + `y-monaco` + `y-protocols/awareness`.
- Transport: `y-websocket` or a small compatible WebSocket server. Choose one approach; do not build two parallel transports.
- Backend: Node.js + Express where a separate API is needed.
- Database: MongoDB for users, workspaces, memberships, file metadata, and persisted Yjs updates/snapshots.
- Local infrastructure: Docker Compose for MongoDB and any required services. Keep setup lightweight.
- Tests: Vitest or the repository's existing test runner; Playwright for a minimal browser-level collaboration test if feasible.

Do not assume Redis is required in Phase 1. Add it only if the selected realtime architecture demonstrably needs it.

## Architecture constraints
- Keep editor UI, Yjs document state, transport, and persistence behind clear module boundaries.
- One logical shared Y.Doc per workspace file (or a clearly documented equivalent).
- Use stable document identifiers; never derive authorization from a client-provided room name alone.
- Authenticate WebSocket connections and authorize workspace/file membership before joining a room.
- Remote cursor presence is ephemeral; do not persist awareness state as document content.
- Persist Yjs updates or snapshots safely and restore them before accepting edits.
- Handle disconnect/reconnect and duplicate update delivery idempotently.
- Avoid last-write-wins replacement of the full document.
- Validate file names, paths, workspace membership, payload sizes, and message types on the server.
- Prevent path traversal; Phase 1 file storage should use database metadata or safe IDs, not arbitrary filesystem paths.
- Never expose secrets or privileged database credentials to the browser.

## UI/UX direction
- Build a clean IDE shell: top bar, workspace/file explorer, editor tabs, central editor, and collaboration presence.
- Use a dark neutral theme by default, with readable contrast and restrained accent colors.
- Remote cursors must have distinct colors and visible participant labels; local cursor must remain visually distinct.
- Show collaborator avatars/initials and connection state.
- Avoid clutter, decorative dashboards, fake metrics, and non-functional controls.
- Include empty, loading, error, no-permission, offline, reconnecting, and saved/syncing states.
- Keep the editor usable on laptop-sized screens; sidebar can collapse.

## Data and security
- Enforce workspace membership on every API and realtime join.
- Use secure password hashing if implementing password authentication; never store plaintext passwords.
- Use secure, httpOnly cookies for session credentials where practical.
- Apply input validation, rate limits on authentication and sensitive endpoints, and safe CORS configuration.
- Store only necessary profile data. Do not record keystrokes as surveillance telemetry.
- Add a short privacy note explaining that collaborators can see document edits and cursor/selection presence.

## Documentation
Maintain:
- `README.md`: prerequisites, setup, run, test, architecture summary.
- `.env.example`: variable names only; no real secrets.
- `docs/ARCHITECTURE.md`: components and data flow.
- `docs/DECISIONS.md`: important choices and rationale.
- Phase completion report with implemented features, checks, and limitations.

## Working style
Use concise planning and concise final reports to conserve tokens. Do not repeatedly restate this file. Ask a question only when a decision blocks safe progress; otherwise choose a sensible default, document it, and proceed.
