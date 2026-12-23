# Phase 1 — Collaborative IDE Foundation

## Goal
Build the first end-to-end SyncSpace slice: two users in separate browser sessions can open the same authorized workspace file, edit concurrently, see each other's named/color-coded cursor and selection, and converge on the same document content after synchronization and reconnect.

## Before coding
1. Read `AGENT.md` and `INSTRUCTIONS.md`.
2. Inspect the repository, package manager, scripts, and existing implementation.
3. Report a short audit: current state, proposed architecture, dependencies to add, and implementation checklist.
4. Preserve existing working code. Do not replace the project scaffold without justification.
5. If this repository is empty, initialize the smallest suitable Next.js App Router JavaScript application.

## Scope and deliverables

### A. App foundation
- Next.js App Router, JavaScript.
- Professional, responsive IDE shell.
- Dark theme, accessible controls, keyboard-friendly navigation.
- Top bar with SyncSpace identity, workspace name, connection status, and collaborator presence.
- File explorer, editor tabs, central Monaco editor.
- Functional empty/loading/error/offline/reconnecting states.
- No fake or inert controls.

### B. Identity and workspace access
- Implement a minimal local-development authentication flow.
- Create workspace and invite/add a second development user using a documented local method.
- Model users, workspaces, memberships, and files.
- Enforce membership on API requests and realtime room joins.
- Never trust userId, workspaceId, or roomId from the client without server-side verification.
- Use secure password hashing if password authentication is implemented.
- Document any development-only shortcuts and ensure they cannot silently become production defaults.

### C. Collaborative editor
- Integrate Monaco Editor.
- Use one Y.Doc/shared text type per workspace file.
- Bind Monaco to Yjs using `y-monaco`.
- Synchronize document updates through one selected WebSocket transport.
- Implement Yjs Awareness for collaborator name, stable color, cursor, and text selection.
- Display remote cursor labels and selections clearly.
- Keep local cursor visually distinct.
- Show collaborator presence and connection status.
- Support simultaneous edits at the same and different positions without full-document last-write-wins replacement.
- Handle user join, leave, disconnect, reconnect, and duplicate updates.

### D. Persistence
- Persist Yjs document updates or snapshots in MongoDB.
- Restore document state before users edit.
- Ensure updates are applied idempotently.
- Keep ephemeral awareness/presence out of durable document storage.
- Do not persist every cursor movement as document history.
- Add a basic save/sync indicator with honest semantics.

### E. Testing
Add automated tests for:
- Two independent Yjs replicas receiving updates and converging.
- Concurrent inserts at the same location converging.
- Remote awareness identity/cursor data being broadcast.
- Unauthorized user denied workspace/file access.
- Reconnect and state restoration.
- Persistence round-trip.
- Basic UI rendering and error/connection states.

If full browser E2E collaboration is feasible, add a Playwright test with two browser contexts. If not, document the limitation and provide a repeatable manual two-browser test.

## Acceptance criteria
Phase 1 is complete only when all are true:
1. App runs locally using documented commands.
2. User can create/open a workspace and a file.
3. Two separate browser sessions can join the same file.
4. Each sees the other participant's identity and distinct cursor/selection.
5. Both can type simultaneously, including near the same position.
6. Both sessions converge to identical document content.
7. Refresh/reconnect restores the persisted document.
8. A user outside the workspace cannot read or join its file/room.
9. Connection and failure states are visible and understandable.
10. Lint, tests, and production build pass, or exact blockers are documented.

## Explicitly out of scope
- Full VS Code fork or extension marketplace.
- Integrated terminal, shell access, debugger, Git client.
- Running arbitrary user code.
- AI coding assistant or AI features.
- Voice/video calls.
- Billing, subscriptions, enterprise SSO.
- Advanced comments, review workflows, and full document version UI.
- Production multi-region scaling.

## Implementation approach
Build in vertical slices:
1. Repository audit and architecture decision.
2. App shell and local identity.
3. Workspace/file model and authorization.
4. Monaco single-user editor.
5. Yjs + WebSocket two-user synchronization.
6. Awareness cursors and presence.
7. Persistence and reconnect.
8. Tests, security review, docs, production build.

After each slice: run focused tests, inspect the diff, fix regressions, and report only material progress. Avoid generating long plans after the initial audit.

## Required final report
At completion, provide:
- Features implemented.
- Architecture and key decisions.
- Exact setup/run/test/build commands and results.
- How to test with two browser sessions.
- Security and persistence behavior.
- Known limitations and deferred work.
- Files changed.
