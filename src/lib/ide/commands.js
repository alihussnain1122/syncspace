// The IDE's commands (M5-T2). The command palette lists exactly these, and
// IdeApp must give each one a handler (a test enumerates the list and runs every
// command through the palette). Nothing here is a placeholder: a command that
// cannot run in the current state is hidden, not shown disabled.
//
// needs: 'edit'  — owners and editors only (viewers never see it);
//        'file'  — a file is open in the editor.

export const IDE_COMMANDS = [
  { id: 'quickOpen', title: 'Go to file…', keys: 'Ctrl/⌘ + P' },
  { id: 'searchFiles', title: 'Search in files', keys: 'Ctrl/⌘ + Shift + F' },
  { id: 'newFile', title: 'New file', needs: ['edit'] },
  { id: 'newFolder', title: 'New folder', needs: ['edit'] },
  { id: 'renameFile', title: 'Rename the open file', needs: ['edit', 'file'] },
  { id: 'moveFile', title: 'Move the open file…', needs: ['edit', 'file'] },
  { id: 'deleteFile', title: 'Delete the open file…', needs: ['edit', 'file'] },
  { id: 'closeTab', title: 'Close the open file', keys: 'Alt + W', needs: ['file'] },
  { id: 'toggleSidebar', title: 'Show or hide the sidebar', keys: 'Ctrl/⌘ + B' },
  { id: 'saveStatus', title: 'Show save status', keys: 'Ctrl/⌘ + S' },
  { id: 'members', title: 'Workspace members' },
  { id: 'trash', title: 'Open the trash' },
  { id: 'shortcuts', title: 'Keyboard shortcuts' },
  { id: 'allWorkspaces', title: 'Go to all workspaces' },
];

/** The commands that can run now. */
export function availableCommands({ canEdit, hasFile }) {
  return IDE_COMMANDS.filter((c) => (c.needs || []).every((need) => (need === 'edit' ? canEdit : need === 'file' ? hasFile : false)));
}
