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

/**
 * Restore planning: given the saved offset, where the page is now and how
 * far it can currently scroll, decide the next restore step. Pure, so the
 * page's re-assert loop is a thin shell over decisions that are testable
 * here. The document may still be growing towards the saved offset (late
 * layout), so reaching only the current maximum is not "settled" — the
 * caller keeps waiting until the attempts run out.
 */
export const RESTORE_MAX_ATTEMPTS = 20;

export type RestoreAction = 'scroll' | 'wait' | 'settled' | 'exhausted';

export interface RestorePlan {
  action: RestoreAction;
  /** The offset reachable right now: the target clamped to the current maximum. */
  y: number;
}

const RESTORE_TOLERANCE = 2;

export function restorePlan(targetY: number, currentY: number, maxY: number, attempt: number): RestorePlan {
  const target = Math.max(0, targetY);
  const max = Math.max(0, maxY);
  const y = Math.min(target, max);
  if (max >= target - RESTORE_TOLERANCE && Math.abs(currentY - target) <= RESTORE_TOLERANCE) return { action: 'settled', y };
  if (attempt >= RESTORE_MAX_ATTEMPTS) return { action: 'exhausted', y };
  if (max < target - RESTORE_TOLERANCE) {
    // The document is not yet tall enough to reach the target: scroll to
    // the bottom of what exists, or wait there for it to grow.
    return { action: currentY < y - RESTORE_TOLERANCE ? 'scroll' : 'wait', y };
  }
  return { action: 'scroll', y };
}
