/**
 * Smoke test for the Explore feed package: GET /api/explore-feed serves the
 * Explore grid's posts as full posts (forward pages, pages above a cursor,
 * and a window around an anchor post) with exactly the grid's order and
 * visibility, and the pure Explore grid snapshot module round-trips through injected storage and plans scroll restoration. Runs on a throwaway DATA_DIR and MEDIA_ROOT, never on a
 * real library:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media npx tsx server/scripts/smoke-explore-feed.ts
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
fs.mkdirSync(path.join(T, 'media'), { recursive: true });

const { db } = await import('../db/index.js');
const { posts } = await import('../routes/posts.js');
const { indexPost } = await import('../library.js');
const { setAdultUnlock } = await import('../auth.js');
// The snapshot module lives in client/src, outside the server program's
// rootDir, so a typed import cannot name it from here; it is loaded by a
// computed specifier (tsx resolves it at runtime) and described structurally.
// The module itself is typechecked under the client program.
interface SnapshotStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
interface ExploreSnapshot<T> {
  items: T[];
  next: string | number | null;
  done: boolean;
  scrollY: number;
}
type RestoreAction = 'scroll' | 'wait' | 'settled' | 'exhausted';
interface SnapshotModule {
  saveExploreSnapshot: <T>(storage: SnapshotStorage, q: string, snap: ExploreSnapshot<T>) => void;
  loadExploreSnapshot: <T>(storage: SnapshotStorage, q: string) => ExploreSnapshot<T> | null;
  clearExploreSnapshot: (storage: SnapshotStorage) => void;
  restorePlan: (targetY: number, currentY: number, maxY: number, attempt: number) => { action: RestoreAction; y: number };
  RESTORE_MAX_ATTEMPTS: number;
}
const snapshotSpec = '../../client/src/exploreSnapshot' + '.js';
const { saveExploreSnapshot, loadExploreSnapshot, clearExploreSnapshot, restorePlan, RESTORE_MAX_ATTEMPTS } = (await import(snapshotSpec)) as SnapshotModule;

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const NOW = 1_700_000_000_000;
let seq = 0;
const mkPost = (creatorId: number, createdAt: number, opts: { caption?: string; adult?: number } = {}) => {
  const r = db
    .prepare('INSERT INTO posts (creator_id, caption, created_at, imported_at, source_url, source_key, adult, audience) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)')
    .run(creatorId, opts.caption ?? '', createdAt, NOW, opts.adult ?? 0, 'unknown');
  const pid = Number(r.lastInsertRowid);
  seq++;
  db.prepare("INSERT INTO media (post_id, position, kind, mime, path, size, sha256, created_at) VALUES (?, 0, 'image', 'image/png', ?, 1, ?, ?)").run(pid, `c${creatorId}/m${seq}.png`, `sha-${seq}`, NOW);
  return pid;
};
const dana = Number(db.prepare('INSERT INTO creators (handle, created_at) VALUES (?, ?)').run('dana', NOW).lastInsertRowid);
const xena = Number(db.prepare('INSERT INTO creators (handle, created_at, adult) VALUES (?, ?, 1)').run('xena', NOW).lastInsertRowid);

const danaIds: number[] = [];
for (let i = 0; i < 30; i++) danaIds.push(mkPost(dana, NOW - (i + 1) * 10_000, { caption: i === 7 ? 'purple zebra stripes' : `post ${i}` }));
const zebraId = danaIds[7];
indexPost(zebraId);
const xenaPost = mkPost(xena, NOW, { caption: 'adult post', adult: 1 });
const adminOrder = [xenaPost, ...danaIds];
const plainOrder = [...danaIds];

// --- Users + app ---------------------------------------------------------------
db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, permissions, created_at) VALUES (1, 'admin', 'Admin', 'x', 'admin', '[]', ?), (2, 'plain', 'Plain', 'x', 'member', '[]', ?)").run(NOW, NOW);
const app = express();
app.use(express.json());
app.use(cookieParser());
app.use((req, _res, next) => {
  const plain = req.header('x-test-user') === 'plain';
  (req as any).user = plain
    ? { id: 2, username: 'plain', display_name: 'Plain', role: 'member', permissions: [], has_pin: false }
    : { id: 1, username: 'admin', display_name: 'Admin', role: 'admin', permissions: [], has_pin: false };
  next();
});
app.get('/__unlock', (_req, res) => {
  setAdultUnlock(res, 1);
  res.json({ ok: true });
});
app.use('/api', posts);
const srv = app.listen(0);
const port = (srv.address() as any).port;
const unlockRes = await fetch(`http://127.0.0.1:${port}/__unlock`);
const adultCookie = (unlockRes.headers.get('set-cookie') ?? '').split(';')[0];
expect('adult unlock cookie minted for the admin user', adultCookie.startsWith('eg_adult='));

const call = async (p: string, who: 'admin' | 'plain' = 'admin') => {
  const headers: Record<string, string> = {};
  if (who === 'plain') headers['x-test-user'] = 'plain';
  else headers.cookie = adultCookie;
  const res = await fetch(`http://127.0.0.1:${port}${p}`, { headers });
  const j: any = await res.json().catch(() => ({}));
  return Object.assign(j, { status: res.status });
};
const ids = (j: any) => (j.items as any[]).map((p) => p.id);

// --- (1) Forward paging matches the grid ---------------------------------------
const grid = await call('/api/explore');
expect('grid order is the expected 31 posts', eq(ids(grid), adminOrder) && grid.next === null);
const f1 = await call('/api/explore-feed');
expect('feed page 1 is the first 12 grid posts, prev null', eq(ids(f1), adminOrder.slice(0, 12)) && f1.prev === null && typeof f1.next === 'string');
const f2 = await call(`/api/explore-feed?cursor=${encodeURIComponent(f1.next)}`);
const f3 = await call(`/api/explore-feed?cursor=${encodeURIComponent(f2.next)}`);
expect('feed pages 2+3 continue the grid order without overlap', eq(ids(f2), adminOrder.slice(12, 24)) && eq(ids(f3), adminOrder.slice(24)) && f3.next === null);
expect('feed items are full posts (author + media hydrated)', f1.items[0].author?.handle === 'xena' && Array.isArray(f1.items[0].media) && f1.items[0].media.length === 1);

// --- (2) Anchor windows ----------------------------------------------------------
const a10 = await call(`/api/explore-feed?anchor=${adminOrder[10]}`);
expect('anchor window is the 24 posts centred on the anchor', eq(ids(a10), adminOrder.slice(4, 28)) && a10.items[6].id === adminOrder[10] && a10.prev !== null && a10.next !== null);
const above = await call(`/api/explore-feed?before=${encodeURIComponent(a10.prev)}`);
expect('before the window returns the 4 newer posts and prev null', eq(ids(above), adminOrder.slice(0, 4)) && above.prev === null);
const a19 = await call(`/api/explore-feed?anchor=${adminOrder[19]}`);
const aboveFull = await call(`/api/explore-feed?before=${encodeURIComponent(a19.prev)}`);
expect('a full before page returns 12 posts and a further prev cursor', eq(ids(aboveFull), adminOrder.slice(1, 13)) && aboveFull.prev !== null);
const a0 = await call(`/api/explore-feed?anchor=${adminOrder[0]}`);
expect('anchor on the newest post has prev null and 17 posts after it', a0.prev === null && eq(ids(a0), adminOrder.slice(0, 18)));
const aLast = await call(`/api/explore-feed?anchor=${adminOrder[30]}`);
expect('anchor on the oldest post has next null', aLast.next === null && ids(aLast).includes(adminOrder[30]));
expect('unknown anchor is a 404', (await call('/api/explore-feed?anchor=999999')).status === 404);
expect('a malformed before cursor is a 400', (await call('/api/explore-feed?before=xyz')).status === 400);

// --- (3) The 18+ gate matches the grid for a locked session -----------------------
const gridPlain = await call('/api/explore', 'plain');
const f1Plain = await call('/api/explore-feed', 'plain');
expect('locked grid and feed agree: the adult post is absent from both', eq(ids(gridPlain), plainOrder) && eq(ids(f1Plain), plainOrder.slice(0, 12)));
expect('the adult post cannot be anchored by a locked session', (await call(`/api/explore-feed?anchor=${xenaPost}`, 'plain')).status === 404);
const aPlain = await call(`/api/explore-feed?anchor=${danaIds[0]}`, 'plain');
expect('a locked anchor window never contains the adult post', !ids(aPlain).includes(xenaPost));

// --- (4) Search (q) mode ------------------------------------------------------------
const gridQ = await call('/api/explore?q=zebra');
const feedQ = await call('/api/explore-feed?q=zebra');
const anchorQ = await call(`/api/explore-feed?q=zebra&anchor=${zebraId}`);
expect('q mode: grid, feed and anchor window all return only the matching post', eq(ids(gridQ), [zebraId]) && eq(ids(feedQ), [zebraId]) && eq(ids(anchorQ), [zebraId]) && anchorQ.next === null && anchorQ.prev === null);
expect('a post outside the search cannot be anchored under q', (await call(`/api/explore-feed?q=zebra&anchor=${danaIds[0]}`)).status === 404);

// --- (5) Explore grid snapshot module -------------------------------------------------
const mem = new Map<string, string>();
const storage: SnapshotStorage = {
  getItem: (k) => mem.get(k) ?? null,
  setItem: (k, v) => void mem.set(k, v),
  removeItem: (k) => void mem.delete(k),
};
const snap = { items: [{ id: 1 }, { id: 2 }], next: '123_4', done: false, scrollY: 4321 };
saveExploreSnapshot(storage, '', snap);
expect('snapshot round-trips items, next, done and scrollY', eq(loadExploreSnapshot(storage, ''), snap));
expect('snapshot for another search text is a miss', loadExploreSnapshot(storage, 'zebra') === null);
saveExploreSnapshot(storage, 'zebra', { items: [{ id: 9 }], next: null, done: true, scrollY: 0 });
expect('saving a new search replaces the slot', eq(loadExploreSnapshot(storage, 'zebra')?.items, [{ id: 9 }]) && loadExploreSnapshot(storage, '') === null);
mem.set('eg-explore-snapshot', 'not json');
expect('corrupt snapshot JSON loads as null', loadExploreSnapshot(storage, '') === null);
saveExploreSnapshot(storage, '', { items: 'nope' as any, next: null, done: false, scrollY: 1 });
expect('a snapshot with non-array items loads as null', loadExploreSnapshot(storage, '') === null);
saveExploreSnapshot(storage, '', { items: [], next: { bad: 1 } as any, done: false, scrollY: 1 });
expect('a snapshot with an invalid cursor loads as null', loadExploreSnapshot(storage, '') === null);
saveExploreSnapshot(storage, '', snap);
clearExploreSnapshot(storage);
expect('a cleared snapshot loads as null', loadExploreSnapshot(storage, '') === null);
const throwing: SnapshotStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
  removeItem: () => {
    throw new Error('blocked');
  },
};
let threw = false;
try {
  saveExploreSnapshot(throwing, '', snap);
  clearExploreSnapshot(throwing);
} catch {
  threw = true;
}
expect('a blocked store never throws out of save/clear, and loads as null', !threw && loadExploreSnapshot(throwing, '') === null);
// The page keys the snapshot by the decoded search text on both sides of
// the feed navigation, so a text with characters that need URL-encoding
// still matches itself — and only itself.
saveExploreSnapshot(storage, 'a b&c', { items: [{ id: 7 }], next: null, done: false, scrollY: 12 });
expect('snapshot key is the decoded search text, identically on save and load', loadExploreSnapshot(storage, 'a b&c')?.scrollY === 12 && loadExploreSnapshot(storage, 'a%20b%26c') === null);

// --- (6) Scroll-restore planning -------------------------------------------------------
// Regression coverage for the Back-lands-on-top bug: the grid used to
// re-save its snapshot from an unmount cleanup, reading window.scrollY
// after the grid DOM had been replaced by the (short) incoming page, so
// the stored offset was the browser's clamped near-top value. The page now
// persists the live-tracked offset continuously and never at unmount; on
// return it re-asserts the offset under restorePlan's direction.
expect('restore: already at the target settles at once', restorePlan(2000, 2000, 5000, 0).action === 'settled');
expect('restore: at the top of a tall enough page scrolls to the target', eq(restorePlan(2000, 0, 5000, 0), { action: 'scroll', y: 2000 }));
expect('restore: a short document scrolls only to its current maximum', eq(restorePlan(2000, 300, 900, 0), { action: 'scroll', y: 900 }));
expect('restore: parked at the maximum of a still-short document waits for growth', restorePlan(2000, 900, 900, 1).action === 'wait');
expect('restore: a document that grows to reach the target scrolls again', eq(restorePlan(2000, 900, 2100, 2), { action: 'scroll', y: 2000 }));
expect('restore: reaching the target after growth settles', restorePlan(2000, 2000, 2100, 3).action === 'settled');
expect('restore: attempts run out instead of looping forever', restorePlan(2000, 900, 900, RESTORE_MAX_ATTEMPTS).action === 'exhausted');
expect('restore: a zero or negative target is already settled at the top', restorePlan(0, 0, 0, 0).action === 'settled' && restorePlan(-50, 0, 100, 0).action === 'settled');
expect('restore: within tolerance of the target counts as settled', restorePlan(2000, 1999, 5000, 0).action === 'settled');

console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
