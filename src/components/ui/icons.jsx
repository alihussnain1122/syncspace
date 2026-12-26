// Minimal inline icon set (stroke icons, 16px grid).
const base = { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };

export const IconFilePlus = (p) => (
  <svg {...base} {...p}><path d="M9 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5L9 1.5Z" /><path d="M9 1.5v4h4M8 8v4M6 10h4" /></svg>
);
export const IconFolderPlus = (p) => (
  <svg {...base} {...p}><path d="M1.5 4a1 1 0 0 1 1-1h3.6l1.4 1.5h6a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4Z" /><path d="M8 7v4M6 9h4" /></svg>
);
export const IconCollapseAll = (p) => (
  <svg {...base} {...p}><path d="M4 6l4-3 4 3M4 13l4-3 4 3" /></svg>
);
export const IconSidebar = (p) => (
  <svg {...base} {...p}><rect x="1.5" y="2.5" width="13" height="11" rx="1.5" /><path d="M6 2.5v11" /></svg>
);
export const IconChevron = (p) => (
  <svg {...base} width={12} height={12} viewBox="0 0 12 12" {...p}><path d="M4.5 3l3 3-3 3" /></svg>
);
export const IconFolder = ({ open, ...p }) => (
  <svg {...base} {...p}>
    {open ? <path d="M1.5 4a1 1 0 0 1 1-1h3.6l1.4 1.5h5a1 1 0 0 1 1 1V6H4.2a1 1 0 0 0-.95.68L1.5 12V4ZM1.5 12l1.8-5.3A1 1 0 0 1 4.2 6h10.3l-1.9 6.3a1 1 0 0 1-.96.7H2.5" /> : <path d="M1.5 4a1 1 0 0 1 1-1h3.6l1.4 1.5h6a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4Z" />}
  </svg>
);
export const IconFile = (p) => (
  <svg {...base} {...p}><path d="M9 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5L9 1.5Z" /><path d="M9 1.5v4h4" /></svg>
);
export const IconPencil = (p) => (
  <svg {...base} {...p}><path d="M11 2.5l2.5 2.5L6 12.5l-3.2.7.7-3.2L11 2.5Z" /></svg>
);
export const IconMove = (p) => (
  <svg {...base} {...p}><path d="M1.5 4.5V12a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1H8L6.5 3.5h-4a1 1 0 0 0-1 1ZM6 9h5M9 7l2 2-2 2" /></svg>
);
export const IconTrash = (p) => (
  <svg {...base} {...p}><path d="M2.5 4h11M6.5 4V2.5h3V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v4.5M9.2 6.5v4.5" /></svg>
);
export const IconClose = (p) => (
  <svg {...base} width={14} height={14} viewBox="0 0 14 14" {...p}><path d="M3.5 3.5l7 7M10.5 3.5l-7 7" /></svg>
);
export const IconUsers = (p) => (
  <svg {...base} {...p}><circle cx="6" cy="5.5" r="2.5" /><path d="M1.5 13.5c.4-2.3 2.2-3.8 4.5-3.8s4.1 1.5 4.5 3.8M10.5 3.2a2.4 2.4 0 0 1 0 4.6M12 9.9c1.3.5 2.2 1.8 2.5 3.6" /></svg>
);
export const IconKeyboard = (p) => (
  <svg {...base} {...p}><rect x="1.5" y="4" width="13" height="8.5" rx="1.5" /><path d="M4 7h.01M6.5 7h.01M9 7h.01M11.5 7h.01M5 9.8h6" /></svg>
);
