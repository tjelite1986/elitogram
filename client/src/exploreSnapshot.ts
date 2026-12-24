/**
 * Snapshot of the Explore grid (loaded tiles, paging state, scroll offset),
 * kept so that going Back from a post opened out of Explore lands on the
 * same items at the same scroll position instead of a fresh first page.
 *
 * The module is pure: storage is injected (the page passes sessionStorage),
 * which keeps the save/load/validate logic testable outside the browser.
 * A single slot is kept — the snapshot belongs to one search text (`q`);
 * loading with a different `q` is a miss, and the page clears the slot when
 * the search changes.
 */

export interface SnapshotStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ExploreSnapshot<T> {
  items: T[];
  next: string | number | null;
  done: boolean;
  scrollY: number;
}

const KEY = 'eg-explore-snapshot';

export function saveExploreSnapshot<T>(storage: SnapshotStorage, q: string, snap: ExploreSnapshot<T>): void {
  try {
    storage.setItem(KEY, JSON.stringify({ q, ...snap }));
  } catch {
    // Quota or a blocked store: restoring is best-effort, never an error.
  }
}

export function loadExploreSnapshot<T>(storage: SnapshotStorage, q: string): ExploreSnapshot<T> | null {
  try {
    const raw = storage.getItem(KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as { q?: unknown; items?: unknown; next?: unknown; done?: unknown; scrollY?: unknown } | null;
    if (!s || typeof s !== 'object') return null;
    if (s.q !== q || !Array.isArray(s.items)) return null;
    if (typeof s.done !== 'boolean' || typeof s.scrollY !== 'number' || !Number.isFinite(s.scrollY)) return null;
    if (!(s.next === null || typeof s.next === 'string' || typeof s.next === 'number')) return null;
    return { items: s.items as T[], next: s.next as string | number | null, done: s.done, scrollY: s.scrollY };
  } catch {
    return null;
  }
}

export function clearExploreSnapshot(storage: SnapshotStorage): void {
  try {
    storage.removeItem(KEY);
  } catch {
    // Best-effort, like save.
  }
}
