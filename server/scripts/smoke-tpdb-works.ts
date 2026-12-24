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
  poster: `https://poster.example.test/${id}.jpg`,
  duration: 1534,
  rating: 4.5,
  site: { name: 'Studio Example' },
  performers: [{ name: 'Jane Example' }, { name: 'John Example' }],
  tags: [{ name: 'Anal' }, { name: 'Blowjob' }],
});
const PAGES: Record<number, any[]> = {
  1: [scene('w-1', 'First Scene', '2020-05-01'), scene('w-2', 'Second Movie', '2022-03-04', 'movie')],
  2: [scene('w-3', 'Third Scene', '2021-06-07')],
};
const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  if (req.headers.authorization !== `Bearer ${FAKE_KEY}`) {
    res.statusCode = 401;
    return res.end('{}');
  }
  if (url.pathname.startsWith('/poster/')) {
    res.setHeader('content-type', 'image/jpeg');
    return res.end(JPEG);
  }
  res.setHeader('content-type', 'application/json');
  if (url.pathname === '/performers/uuid-jane') {
    return res.end(JSON.stringify({ data: { id: 'uuid-jane', slug: 'jane-example', name: 'Jane Example', image: `http://127.0.0.1:${stubPort}/poster/main.jpg`, extras: { gender: 'FEMALE' } } }));
  }
  if (url.pathname === '/performers/uuid-jane/scenes') {
    const page = Number(url.searchParams.get('page') || '1');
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
expect('the works list starts empty', emptyList.status === 200 && emptyList.j?.total === 0);

const locked = await call('POST', `/api/creators/${janeC}/performer/tpdb/works/fetch`, { body: {} });
expect('a locked session cannot fetch (the profile itself is hidden)', locked.status === 404);

const fetched = await call('POST', `/api/creators/${janeC}/performer/tpdb/works/fetch`, { adult: 1, body: {} });
expect('fetching works answers 200 with the walked total', fetched.status === 200 && fetched.j?.fetched === 3 && fetched.j?.total === 3);
expect('the fake key never appears in a response', !fetched.text.includes(FAKE_KEY));
const rows = worksOf(janeC);
expect('all three works are stored, newest first', rows.length === 3 && rows[0].work_id === 'w-2' && rows[2].work_id === 'w-1');
expect('work fields are normalised', rows[0].type === 'movie' && rows[0].site_name === 'Studio Example' && rows[0].poster_url?.includes('w-2.jpg') && JSON.parse(rows[0].performers).includes('Jane Example') && JSON.parse(rows[0].tags).includes('Anal'));

const page1 = await call('GET', `/api/creators/${janeC}/performer/tpdb/works?page=1&per_page=2`, { adult: 1 });
const page2 = await call('GET', `/api/creators/${janeC}/performer/tpdb/works?page=2&per_page=2`, { adult: 1 });
expect('the list pages through the stored rows', page1.j?.works?.length === 2 && page2.j?.works?.length === 1 && page1.j?.total === 3 && !!page1.j?.fetched_at);

const refetch = await call('POST', `/api/creators/${janeC}/performer/tpdb/works/fetch`, { adult: 1, body: {} });
expect('a re-fetch replaces instead of duplicating', refetch.status === 200 && worksOf(janeC).length === 3);

const unlink = await call('DELETE', `/api/creators/${janeC}/performer?source=tpdb`, { adult: 1 });
expect('unlinking ThePornDB drops the works rows', unlink.status === 200 && worksOf(janeC).length === 0);

console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
