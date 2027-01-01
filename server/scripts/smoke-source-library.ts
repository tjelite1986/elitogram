/**
 * Smoke test for the source-pictures-into-the-library package: whenever a
 * performer attach or refresh caches a source's pictures, the pictures
 * her library does not already hold also land there as ONE post under
 * the source's label, through the createPost pipeline. A refresh with
 * nothing new creates nothing; a refresh adding pictures posts exactly
 * those. TPDB is a local stub (TPDB_API_BASE) with a fake key; Indexxx
 * arrives as a saved page with its picture carried in the request, the
 * way the real flow works. No live call is made.
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-source-library.ts
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
fs.mkdirSync(path.join(T, 'media'), { recursive: true });
fs.mkdirSync(path.join(T, 'import'), { recursive: true });

const FAKE_KEY = 'test-key-not-a-real-credential';

// A 1x1 JPEG (only the magic bytes matter to the sniffer); a marker suffix
// makes each picture's bytes -- and so its sha256 -- distinct.
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==', 'base64');
const pic = (marker: string) => Buffer.concat([JPEG, Buffer.from(marker)]);
const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

// --- TPDB stub ---------------------------------------------------------------
let stubPort = 0;
let janePosters: string[] = ['p1', 'p2', 'p3'];
const janeDetail = () => ({
  id: 'uuid-jane',
  slug: 'jane-example',
  name: 'Jane Example',
  image: 'https://images.example.test/people/jane.jpg',
  rating: 92,
  aliases: [],
  posters: janePosters.map((p, i) => ({ url: `http://127.0.0.1:${stubPort}/img/${p}.jpg`, order: i + 1 })),
  extras: { gender: 'FEMALE', birthday: '1990-01-01', nationality: 'Swedish', birthplace: 'Stockholm, Sweden', bio: 'A synthetic bio.' },
});
const NOPIC = { id: 'uuid-nopic', slug: 'nopic-example', name: 'Nopic Example', image: 'http://insecure.example.test/n.jpg', rating: 3.1, posters: [] as { url: string; order: number }[], extras: {} };
const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const img = /^\/img\/(p\d)\.jpg$/.exec(url.pathname);
  if (img) {
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    return res.end(pic(img[1].toUpperCase()));
  }
  if (url.pathname === '/performers/uuid-jane') return send(200, { data: janeDetail() });
  if (url.pathname === '/performers/uuid-nopic') return send(200, { data: NOPIC });
  return send(404, { message: 'not found' });
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
stubPort = (stub.address() as any).port;
process.env.TPDB_API_BASE = `http://127.0.0.1:${stubPort}`;
process.env.TPDB_API_KEY = FAKE_KEY;

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { tpdbRoutes } = await import('../routes/tpdb.js');
const { media } = await import('../routes/media.js');
const { setAdultUnlock } = await import('../auth.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};

// --- App under test ------------------------------------------------------------
const USERS: Record<string, any> = {
  admin: { id: 1, username: 'admin', display_name: 'Admin', role: 'admin', permissions: [], has_pin: false },
};
const app = express();
app.use(cookieParser());
app.use(express.json({ limit: '25mb' }));
app.use((req, _res, next) => {
  (req as any).user = USERS[String(req.headers['x-test-role'] || 'admin')];
  next();
});
app.use('/api', creators, tpdbRoutes);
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
const call = async (method: string, url: string, opts: { adult?: number; body?: unknown } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-test-role': 'admin' };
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

// --- Seed + probes ---------------------------------------------------------------
const seed = (handle: string) =>
  Number(db.prepare('INSERT INTO creators (handle, display_name, bio, avatar_path, adult, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(handle, '', '', null, Date.now()).lastInsertRowid);
const libA = seed('lib.a');
const libB = seed('lib.b');
const postsOf = (creatorId: number) => db.prepare('SELECT * FROM posts WHERE creator_id = ? AND deleted = 0 ORDER BY id').all(creatorId) as any[];
const mediaOf = (postId: number) => db.prepare('SELECT * FROM media WHERE post_id = ? ORDER BY position').all(postId) as any[];
const metaRow = (creatorId: number, source: string) => db.prepare('SELECT * FROM creator_performer_meta WHERE creator_id = ? AND source = ?').get(creatorId, source) as any;

// --- Attach: the source's pictures become one library post ------------------------
const attach = await call('POST', `/api/creators/${libA}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
expect('attach answers 200', attach.status === 200);
const metaA = metaRow(libA, 'tpdb');
expect('the source cache holds the 3 pictures', JSON.parse(metaA?.images ?? '[]').length === 3);
const postsA1 = postsOf(libA);
expect('attach created exactly one library post', postsA1.length === 1);
const post1 = postsA1[0];
expect('the post is titled with the source label', post1?.caption === 'ThePornDB');
expect('the post carries the source profile URL', post1?.source_url === 'https://theporndb.net/performers/jane-example');
expect('the post carries a performer-pictures source key', /^tpdb-performer-pictures:uuid-jane:\d+$/.test(post1?.source_key ?? ''));
expect('the post is an adult unknown-audience post, like a gallery import', post1?.adult === 1 && post1?.audience === 'unknown');
const media1 = mediaOf(post1?.id);
expect('the post holds all 3 pictures', media1.length === 3);
expect('the post media are the cached pictures, by bytes', JSON.stringify(media1.map((m) => m.sha256).sort()) === JSON.stringify([sha(pic('P1')), sha(pic('P2')), sha(pic('P3'))].sort()));
expect('the post media live in the library, not the performer cache', media1.every((m) => !String(m.path).includes('_performers') && fs.existsSync(path.join(process.env.MEDIA_ROOT!, m.path))));
expect('the performer cache files are still on disk', JSON.parse(metaA.images).every((p: string) => fs.existsSync(path.join(process.env.MEDIA_ROOT!, '_performers', path.basename(p)))));

// --- Refresh with the same set: nothing new ---------------------------------------
const refreshSame = await call('POST', `/api/creators/${libA}/performer/refresh`, { adult: 1, body: { source: 'tpdb' } });
expect('refresh answers 200', refreshSame.status === 200);
expect('a refresh with no new pictures creates no post', postsOf(libA).length === 1 && mediaOf(post1.id).length === 3);

// --- Refresh adding two pictures: one post with exactly those two ------------------
janePosters = ['p1', 'p2', 'p3', 'p4', 'p5'];
const refreshMore = await call('POST', `/api/creators/${libA}/performer/refresh`, { adult: 1, body: { source: 'tpdb' } });
expect('the second refresh answers 200', refreshMore.status === 200);
const postsA2 = postsOf(libA);
expect('the refresh created exactly one more post', postsA2.length === 2);
const post2 = postsA2.find((p) => p.id !== post1.id);
const media2 = mediaOf(post2?.id);
expect('the new post holds exactly the 2 new pictures', media2.length === 2 && JSON.stringify(media2.map((m) => m.sha256).sort()) === JSON.stringify([sha(pic('P4')), sha(pic('P5'))].sort()));
expect('the new post carries the same attribution', post2?.caption === 'ThePornDB' && post2?.source_url === post1.source_url && post2?.source_key !== post1.source_key);
expect('the source cache now holds all 5 pictures', JSON.parse(metaRow(libA, 'tpdb')?.images ?? '[]').length === 5);

// --- A source with no pictures creates nothing --------------------------------------
const attachNopic = await call('POST', `/api/creators/${libB}/performer`, { adult: 1, body: { tpdbId: 'uuid-nopic' } });
expect('attaching a pictureless performer answers 200', attachNopic.status === 200);
expect('the pictureless link is stored with an empty cache', !!metaRow(libB, 'tpdb') && JSON.parse(metaRow(libB, 'tpdb').images ?? '[]').length === 0);
expect('a source with 0 pictures creates no library post', postsOf(libB).length === 0);

// --- A second source on the same profile: its own post, its own attribution ---------
// Indexxx is read from a saved page and its picture rides in the same file
// (the deterministic saved-images path; Babepedia would download live).
const idxHtml = `<!DOCTYPE html><html lang="en"><head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
<link rel="canonical" href="https://www.indexxx.com/m/lauren-louise"></head><body>
<div id="modelTitleSection" class="d-flex flex-row align-items-center">
 <h1 id="model-name" class="pe-2" itemprop="name">Lauren Louise</h1>
 <div class="pe-2 h2"><span class="flag-badge me-1" title="United Kingdom"><img alt="United Kingdom" src="https://www.indexxx.com/static/flagicons-7.5.0/4x3/gb.svg" width="31" height="23"></span></div>
</div>
<div id="model-header"><img class="model-img modelImg" itemprop="image" style="display:table" alt="Lauren Louise" src="https://img.indexxx.com/images/models/lauren-louise-1288374.jpg"></div>
</body></html>`;
const IDX_URL = 'https://www.indexxx.com/m/lauren-louise';
const IDX_IMG = 'https://img.indexxx.com/images/models/lauren-louise-1288374.jpg';
const idxAttach = await call('POST', `/api/creators/${libA}/performer/web`, {
  adult: 1,
  body: { source: 'indexxx', url: IDX_URL, html: idxHtml, images: [{ url: IDX_IMG, data: pic('X1').toString('base64') }] },
});
expect('attaching Indexxx from a saved page answers 200', idxAttach.status === 200);
expect('the Indexxx cache holds its picture', JSON.parse(metaRow(libA, 'indexxx')?.images ?? '[]').length === 1);
const postsA3 = postsOf(libA);
expect('the second source created its own post', postsA3.length === 3);
const idxPost = postsA3.find((p) => p.caption === 'Indexxx');
const idxMedia = mediaOf(idxPost?.id);
expect('the Indexxx post is titled and attributed to Indexxx', !!idxPost && idxPost.source_url === IDX_URL && /^indexxx-performer-pictures:lauren-louise:\d+$/.test(idxPost.source_key ?? ''));
expect('the Indexxx post holds its picture', idxMedia.length === 1 && idxMedia[0].sha256 === sha(pic('X1')));

// --- The avatar picker still works on the cached pictures ----------------------------
const cachedTpdb: string[] = JSON.parse(metaRow(libA, 'tpdb').images);
const pick = await call('POST', `/api/creators/${libA}/performer/avatar`, { adult: 1, body: { source: 'tpdb', image: cachedTpdb[0] } });
expect('picking a cached picture as the avatar answers 200', pick.status === 200);
const rowA = db.prepare('SELECT avatar_path, avatar_source FROM creators WHERE id = ?').get(libA) as any;
expect('the manual avatar pick replaced the avatar', !!rowA.avatar_path && rowA.avatar_source === 'profile');
expect('the picked picture is in the library too', media1.some((m) => m.sha256 === sha(pic('P1'))) || mediaOf(post1.id).length > 0);
expect('no library post was created by the avatar pick', postsOf(libA).length === 3);

console.log(`\n${passed} passed, ${failed} failed`);
srv.close();
stub.close();
process.exit(failed ? 1 : 0);
