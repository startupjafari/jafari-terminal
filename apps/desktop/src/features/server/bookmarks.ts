import { create } from 'zustand';

/**
 * Folder bookmarks of a server's files (ТЗ §5), per server profile, kept
 * between runs. Only paths are stored — nothing from the files themselves.
 */
const KEY = 'jafari-terminal.server.bookmarks';
/** Most bookmarks one server keeps. */
export const MAX_BOOKMARKS = 30;

type ByProfile = Record<string, string[]>;

/** Stored bookmarks, cleaned: absolute paths only, no duplicates, bounded. */
export function cleanBookmarks(raw: unknown): ByProfile {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: ByProfile = {};
  for (const [profile, paths] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(paths)) continue;
    const ok = [
      ...new Set(
        paths.filter(
          (p): p is string =>
            typeof p === 'string' && p.startsWith('/') && p.length <= 4096 && !/[\0\n\r]/.test(p),
        ),
      ),
    ].slice(0, MAX_BOOKMARKS);
    if (ok.length) out[profile] = ok;
  }
  return out;
}

function read(): ByProfile {
  try {
    return cleanBookmarks(JSON.parse(localStorage.getItem(KEY) ?? 'null'));
  } catch {
    return {};
  }
}

interface BookmarksState {
  byProfile: ByProfile;
  toggle: (profileId: string, path: string) => void;
}

export const useBookmarks = create<BookmarksState>((set, get) => ({
  byProfile: read(),
  toggle: (profileId, path) => {
    const list = get().byProfile[profileId] ?? [];
    const next = list.includes(path)
      ? list.filter((p) => p !== path)
      : [...list, path].slice(-MAX_BOOKMARKS);
    const byProfile = cleanBookmarks({ ...get().byProfile, [profileId]: next });
    set({ byProfile });
    try {
      localStorage.setItem(KEY, JSON.stringify(byProfile));
    } catch {
      // Storage unavailable: the bookmarks last for this run.
    }
  },
}));
