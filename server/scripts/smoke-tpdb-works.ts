/**
 * Smoke: ThePornDB performer filmography (scenes & movies with covers).
 * TPDB is a local stub API (TPDB_API_BASE + a fake key that must never
 * appear in a response). Covers: fetch refuses without a TPDB link,
 * stores the walked pages as local rows, listing pages them by date,
 * a re-fetch replaces rather than duplicates, a locked session cannot
 * see the profile at all, and unlinking ThePornDB drops the rows.
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR like the other
 * smokes.
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
fs.mkdirSync(path.join(T, 'media'), { recursive: true });
fs.mkdirSync(path.join(T, 'import'), { recursive: true });

const FAKE_KEY = 'test-key-not-a-real-credential';
process.env.TPDB_API_KEY = FAKE_KEY;

const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==', 'base64');

let stubPort = 0;
const scene = (id: string, title: string, date: string, type = 'scene') => ({
  id,
  type,
  title,
  date,
  url: 'https://studio.example.test/watch/' + id,
  image: `https://studio-cdn.example.test/${id}-wide.jpg`,
  background: { full: `https://cdn.theporndb.net/${id}-bg.jpg` },
  poster: `https://poster.example.test/${id}.jpg`,
  duration: 1534,
  rating: 4.5,
  site: { name: 'Studio Example' },
  performers: [{ name: 'Jane Example' }, { name: 'John Example' }],
  tags: [{ name: 'Anal' }, { name: 'Blowjob' }],
});
const PAGES: Record<number, any[]> = {
  1: [scene('w-1', 'First Scene', '2020-05-01', 'Scene'), scene('w-2', 'Second Scene', '2022-03-04', 'Scene')],
  2: [scene('w-3', 'Third Scene', '2021-06-07', 'Scene')],
};
// Rate limiting on the scenes list: pages from `fromPage` on answer 429
// for the next `times` requests. Retry-After: 0 keeps the waits short.
let limit: { fromPage: number; times: number } | null = null;
let sceneCalls: number[] = [];
const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  if (url.pathname.startsWith('/poster/')) {
    res.setHeader('content-type', 'image/jpeg');
    return res.end(JPEG);
  }
  if (req.headers.authorization !== `Bearer ${FAKE_KEY}`) {
    res.statusCode = 401;
    return res.end('{}');
  }
  res.setHeader('content-type', 'application/json');
  if (url.pathname === '/performers/uuid-jane') {
    return res.end(JSON.stringify({ data: { id: 'uuid-jane', _id: 42, slug: 'jane-example', name: 'Jane Example', image: `http://127.0.0.1:${stubPort}/poster/main.jpg`, extras: { gender: 'FEMALE' } } }));
  }
  if (url.pathname === '/movies') {
    if (url.searchParams.get('performer_id') !== '42') {
      return res.end(JSON.stringify({ data: [], meta: { total: 0, last_page: 1, current_page: 1, per_page: 25 } }));
    }
    // One row is typed Scene: the movies walk must drop it (the endpoint
    // is authoritative, a contradicting row is not a movie).
    return res.end(JSON.stringify({ data: [scene('m-1', 'First Movie', '2019-01-02', 'Movie'), scene('m-2', 'Second Movie', '2023-08-09', 'Movie'), scene('x-1', 'A Scene In The Movies Feed', '2024-01-01', 'Scene')], meta: { total: 3, last_page: 1, current_page: 1, per_page: 25 } }));
  }
  if (url.pathname === '/performers/uuid-jane/scenes') {
    const page = Number(url.searchParams.get('page') || '1');
    sceneCalls.push(page);
    if (limit && page >= limit.fromPage && limit.times > 0) {
      limit.times--;
      res.statusCode = 429;
      res.setHeader('retry-after', '0');
      return res.end('{}');
    }
    return res.end(JSON.stringify({ data: PAGES[page] ?? [], meta: { total: 3, last_page: 2, current_page: page, per_page: 25 } }));
  }
  res.statusCode = 404;
  res.end('{}');
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
stubPort = (stub.address() as any).port;
process.env.TPDB_API_BASE = `http://127.0.0.1:${stubPort}`;

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { media } = await import('../routes/media.js');
const { setAdultUnlock } = await import('../auth.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};

const USERS: Record<string, any> = {
  admin: { id: 1, username: 'admin', display_name: 'Admin', role: 'admin', permissions: [], has_pin: false },
  member: { id: 2, username: 'member', display_name: 'Member', role: 'member', permissions: [], has_pin: false },
};
const app = express();
app.use(cookieParser());
app.use(express.json());
app.use((req, _res, next) => {
  (req as any).user = USERS[String(req.headers['x-test-role'] || 'admin')];
  next();
});
app.use('/api', creators);
app.use('/m', media);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(err?.status || 500).json({ error: err?.message || 'error' });
});
const srv = app.listen(0);
const port = (srv.address() as any).port;
const adultCookie = (userId: number): string => {
  let captured = '';
  setAdultUnlock({ cookie: (name: string, value: string) => (captured = `${name}=${value}`) } as any, userId);
  return captured;
};
const call = async (method: string, url: string, opts: { role?: string; adult?: number; body?: unknown } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-test-role': opts.role || 'admin' };
  if (opts.adult) headers.cookie = adultCookie(opts.adult);
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {
    j = null;
  }
  return { status: res.status, j, text };
};
const seed = (handle: string, adult: number, display: string) =>
  Number(db.prepare('INSERT INTO creators (handle, display_name, bio, avatar_path, adult, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(handle, display, '', null, adult, Date.now()).lastInsertRowid);
const janeC = seed('jane.w', 1, '');
const otherC = seed('other.w', 1, 'Other');
const worksOf = (id: number) => db.prepare('SELECT * FROM creator_performer_works WHERE creator_id = ? ORDER BY date DESC').all(id) as any[];

const noLink = await call('POST', `/api/creators/${otherC}/performer/tpdb/works/fetch`, { adult: 1, body: {} });
expect('fetching works without a ThePornDB link is refused 404', noLink.status === 404);

const attach = await call('POST', `/api/creators/${janeC}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
expect('attaching the TPDB performer answers 200', attach.status === 200);

const emptyList = await call('GET', `/api/creators/${janeC}/performer/tpdb/works`, { adult: 1 });
expect('the works list starts empty', emptyList.status === 200 && emptyList.j?.total === 0 && emptyList.j?.scenes === 0 && emptyList.j?.movies === 0);

const locked = await call('POST', `/api/creators/${janeC}/performer/tpdb/works/fetch`, { body: {} });
expect('a locked session cannot fetch (the profile itself is hidden)', locked.status === 404);

const fetched = await call('POST', `/api/creators/${janeC}/performer/tpdb/works/fetch`, { adult: 1, body: {} });
expect('fetching works answers 200 with split counts', fetched.status === 200 && fetched.j?.fetched === 5 && fetched.j?.scenes === 3 && fetched.j?.movies === 2);
expect('the fake key never appears in a response', !fetched.text.includes(FAKE_KEY));
const rows = worksOf(janeC);
expect('scenes and movies are stored as separate kinds', rows.length === 5 && rows.filter((r) => r.type === 'scene').length === 3 && rows.filter((r) => r.type === 'movie').length === 2);
expect('the Scene-typed row in the movies feed was dropped', !rows.some((r) => r.work_id === 'x-1'));
expect('the stored backdrop is the TPDB-CDN background, not the studio CDN link', rows.find((r) => r.work_id === 'w-1')?.image_url === 'https://cdn.theporndb.net/w-1-bg.jpg');
const aScene = rows.find((r) => r.work_id === 'w-2');
expect('work fields are normalised', !!aScene && aScene.site_name === 'Studio Example' && aScene.poster_url?.includes('w-2.jpg') && JSON.parse(aScene.performers).includes('Jane Example') && JSON.parse(aScene.tags).includes('Anal'));

const page1 = await call('GET', `/api/creators/${janeC}/performer/tpdb/works?page=1&per_page=2`, { adult: 1 });
const page2 = await call('GET', `/api/creators/${janeC}/performer/tpdb/works?page=2&per_page=2`, { adult: 1 });
expect('the scene list pages through its own rows', page1.j?.works?.length === 2 && page2.j?.works?.length === 1 && page1.j?.total === 3 && page1.j?.scenes === 3 && page1.j?.movies === 2 && !!page1.j?.fetched_at);
const movieList = await call('GET', `/api/creators/${janeC}/performer/tpdb/works?type=movie`, { adult: 1 });
expect('the movie list holds only movies', movieList.j?.total === 2 && movieList.j?.works?.every((w: any) => w.type === 'movie'));
const search = await call('GET', `/api/creators/${janeC}/performer/tpdb/works?type=scene&q=third`, { adult: 1 });
expect('search filters by title within the kind', search.j?.total === 1 && search.j?.works?.[0]?.work_id === 'w-3');

const refetch = await call('POST', `/api/creators/${janeC}/performer/tpdb/works/fetch`, { adult: 1, body: {} });
expect('a re-fetch replaces instead of duplicating', refetch.status === 200 && worksOf(janeC).length === 5);

// --- Rate limit: wait, keep what was read, continue ----------------------------------
const fetchUrl = (id: number) => `/api/creators/${id}/performer/tpdb/works/fetch`;
db.prepare("UPDATE creator_performer_works SET poster_path = '/m/pf/kept-w1.jpg' WHERE creator_id = ? AND work_id = 'w-1'").run(janeC);
limit = { fromPage: 2, times: 1000 };
sceneCalls = [];
const cut = await call('POST', fetchUrl(janeC), { adult: 1, body: {} });
expect('a fetch that TPDB keeps refusing answers 200 as partial', cut.status === 200 && cut.j?.partial === true && cut.j?.fetched === 2);
expect('the refused page was asked again before giving up', sceneCalls.filter((p) => p === 2).length === 4);
expect('a partial refresh keeps the rows it did not reach', worksOf(janeC).length === 5 && cut.j?.scenes === 3 && cut.j?.movies === 2);
expect('a partial refresh keeps a cached picture whose source did not change', worksOf(janeC).find((r) => r.work_id === 'w-1')?.poster_path === '/m/pf/kept-w1.jpg');
expect('every row carries the stamp of the newest fetch', worksOf(janeC).every((r) => r.fetched_at === cut.j?.fetched_at));
limit = null;
sceneCalls = [];
const resumed = await call('POST', fetchUrl(janeC), { adult: 1, body: {} });
expect('the next fetch continues from the refused page', resumed.status === 200 && resumed.j?.partial === false && sceneCalls.join(',') === '2' && resumed.j?.fetched === 3 && worksOf(janeC).length === 5);
limit = { fromPage: 2, times: 1 };
sceneCalls = [];
const waited = await call('POST', fetchUrl(janeC), { adult: 1, body: {} });
expect('one 429 is waited out and the fetch completes from page 1', waited.status === 200 && waited.j?.partial === false && waited.j?.fetched === 5 && sceneCalls.join(',') === '1,2,2' && worksOf(janeC).length === 5);
limit = { fromPage: 1, times: 1000 };
const refused = await call('POST', fetchUrl(janeC), { adult: 1, body: {} });
expect('a fetch refused from the first page answers 429 and stores nothing new', refused.status === 429 && /rate limit/.test(refused.j?.error || '') && worksOf(janeC).length === 5);
limit = null;

const unlink = await call('DELETE', `/api/creators/${janeC}/performer?source=tpdb`, { adult: 1 });
expect('unlinking ThePornDB drops the works rows', unlink.status === 200 && worksOf(janeC).length === 0);
expect('the list starts empty again after unlink', (await call('GET', `/api/creators/${janeC}/performer/tpdb/works`, { adult: 1 })).j?.scenes === 0);

// --- Local picture caching ---------------------------------------------------------
const { cacheWorksImages } = await import('../media/workImages.js');
const stamp = 424242;
db.prepare(
  `INSERT INTO creator_performer_works (creator_id, source, work_id, type, title, date, site_name, url, poster_url, image_url, duration, rating, performers, tags, fetched_at)
   VALUES (?, 'tpdb', 'cache-1', 'scene', 'Cache Test Scene', '2024-05-05', 'Studio Example', NULL, ?, ?, NULL, NULL, '[]', '[]', ?)`,
).run(otherC, `http://127.0.0.1:${stubPort}/poster/cache-1.jpg`, `http://127.0.0.1:${stubPort}/poster/cache-1-wide.jpg`, stamp);
const cachedCount = await cacheWorksImages(otherC, stamp);
const cacheRow = db.prepare("SELECT poster_path, image_path FROM creator_performer_works WHERE creator_id = ? AND work_id = 'cache-1'").get(otherC) as any;
expect('the background caching run stores both pictures', cachedCount === 2 && !!cacheRow?.poster_path && !!cacheRow?.image_path && cacheRow.poster_path !== cacheRow.image_path);
expect('the cached files exist under the media root', !!cacheRow && !!cacheRow?.poster_path && fs.existsSync(path.join(T, 'media', '_performers', cacheRow.poster_path.split('/').pop())));
const served = await fetch(`http://127.0.0.1:${port}${cacheRow.poster_path}`, { headers: { cookie: adultCookie(1) } });
expect('a cached work picture is served while its row lists it', served.status === 200);
const listedWorks = await call('GET', `/api/creators/${otherC}/performer/tpdb/works?q=cache`, { adult: 1 });
expect('the list prefers the local path over the remote URL', listedWorks.j?.works?.[0]?.poster_url === cacheRow.poster_path);
db.prepare("DELETE FROM creator_performer_works WHERE creator_id = ? AND work_id = 'cache-1'").run(otherC);
const retired = await fetch(`http://127.0.0.1:${port}${cacheRow.poster_path}`, { headers: { cookie: adultCookie(1) } });
expect('the picture retires once no row lists it', retired.status === 404);

// --- Manual profile-picture pick ------------------------------------------------------
// A second TPDB-linked creator whose gallery cached from the stub.
const pickC = seed('pick.w', 1, '');
const pickAttach = await call('POST', `/api/creators/${pickC}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
expect('attaching for the pick tests answers 200', pickAttach.status === 200);
const pickRow = db.prepare("SELECT images, image_url FROM creator_performer_meta WHERE creator_id = ? AND source = 'tpdb'").get(pickC) as any;
const gallery: string[] = JSON.parse(pickRow?.images || '[]');
expect('the stub gallery cached at least the main picture', gallery.length >= 1);
const avatarBefore = (db.prepare('SELECT avatar_path FROM creators WHERE id = ?').get(pickC) as any)?.avatar_path as string | null;
const picked = await call('POST', `/api/creators/${pickC}/performer/avatar`, { adult: 1, body: { source: 'tpdb', image: gallery[0] } });
const avatarAfter = (db.prepare('SELECT avatar_path, avatar_source FROM creators WHERE id = ?').get(pickC) as any) as any;
expect('picking a cached gallery picture sets the avatar', picked.status === 200 && !!avatarAfter?.avatar_path && avatarAfter.avatar_path !== avatarBefore && avatarAfter.avatar_source === 'profile');
const avatarServed = await fetch(`http://127.0.0.1:${port}/m/ca/${pickC}`, { headers: { cookie: adultCookie(1) } });
expect('the picked avatar is served', avatarServed.status === 200 && (avatarServed.headers.get('content-type') || '').startsWith('image/'));
const foreign = await call('POST', `/api/creators/${pickC}/performer/avatar`, { adult: 1, body: { source: 'tpdb', image: '/m/pf/p999_1_0.jpg' } });
expect('a picture outside the linked gallery is refused 400', foreign.status === 400);
const arbitrary = await call('POST', `/api/creators/${pickC}/performer/avatar`, { adult: 1, body: { source: 'tpdb', image: 'https://evil.example.test/x.jpg' } });
expect('an arbitrary URL is refused 400', arbitrary.status === 400);
// The stub performer picture is loopback http, which the provider's
// https-only normaliser drops from image_url; store it directly to
// exercise the by-URL pick (in production the stored URL is https).
db.prepare('UPDATE creator_performer_meta SET image_url = ? WHERE creator_id = ? AND source = ?').run(`http://127.0.0.1:${stubPort}/poster/main.jpg`, pickC, 'tpdb');
const remotePick = await call('POST', `/api/creators/${pickC}/performer/avatar`, { adult: 1, body: { source: 'tpdb', image: `http://127.0.0.1:${stubPort}/poster/main.jpg` } });
expect('picking the source profile picture by its URL works', remotePick.status === 200);;
const noLinkPick = await call('POST', `/api/creators/${otherC}/performer/avatar`, { adult: 1, body: { source: 'tpdb', image: gallery[0] } });
expect('picking on a profile without that source is refused 404', noLinkPick.status === 404);
const avatarResp = await fetch(`http://127.0.0.1:${port}/m/ca/${pickC}`, { headers: { cookie: adultCookie(1) } });
expect('the avatar route demands revalidation (no-cache)', (avatarResp.headers.get('cache-control') || '').includes('no-cache'));
const etag1 = avatarResp.headers.get('etag');
const reval = await fetch(`http://127.0.0.1:${port}/m/ca/${pickC}`, { headers: { cookie: adultCookie(1), 'if-none-match': etag1 || '' } });
expect('an unchanged avatar revalidates to 304', reval.status === 304);
if (gallery.length > 1) {
  await call('POST', `/api/creators/${pickC}/performer/avatar`, { adult: 1, body: { source: 'tpdb', image: gallery[1] } });
  const avatarResp2 = await fetch(`http://127.0.0.1:${port}/m/ca/${pickC}`, { headers: { cookie: adultCookie(1), 'if-none-match': etag1 || '' } });
  expect('a changed avatar is served fresh, not a 304', avatarResp2.status === 200 && avatarResp2.headers.get('etag') !== etag1);
}
const member = await call('POST', `/api/creators/${pickC}/performer/avatar`, { adult: 2, role: 'member', body: { source: 'tpdb', image: gallery[0] } });
expect('a member without the profiles permission is refused', member.status === 403 || member.status === 404);

// --- Rate limit on a first fetch ------------------------------------------------------
limit = { fromPage: 2, times: 1000 };
const firstCut = await call('POST', fetchUrl(pickC), { adult: 1, body: {} });
expect('a first fetch cut short stores the pages it read', firstCut.status === 200 && firstCut.j?.partial === true && worksOf(pickC).length === 2);
// A stale place is not continued from: unlinking dropped the rows it belonged to.
await call('DELETE', `/api/creators/${pickC}/performer?source=tpdb`, { adult: 1 });
await call('POST', `/api/creators/${pickC}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
limit = null;
sceneCalls = [];
const afterRelink = await call('POST', fetchUrl(pickC), { adult: 1, body: {} });
expect('after an unlink and relink the fetch starts from page 1 again', afterRelink.status === 200 && afterRelink.j?.partial === false && sceneCalls.join(',') === '1,2' && worksOf(pickC).length === 5);

console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
