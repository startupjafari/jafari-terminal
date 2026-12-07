import { create } from 'zustand';

/** localStorage key: `1` when the sidebar is collapsed to its rail. */
export const SIDEBAR_COLLAPSED_KEY = 'jafari-terminal.sidebar.collapsed';

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

interface SidebarState {
  collapsed: boolean;
  toggle: () => void;
}

/**
 * The sidebar collapses to a narrow rail (ТЗ §3 «возможность полного
 * сворачивания»): more room for the terminal and the server tools. The rail
 * keeps the window's corner buttons and the way back. Remembered per window
 * profile, like the sidebar's width.
 */
export const useSidebar = create<SidebarState>((set, get) => ({
  collapsed: readCollapsed(),
  toggle: () => {
    const collapsed = !get().collapsed;
    set({ collapsed });
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
    } catch {
      // Not remembered; still applies now.
    }
  },
}));
