/**
 * Smoke test for the ThePornDB performer metadata package: server-side
 * performer search with a picker shape, attach to an 18+ creator (fills
 * only empty fields, never overwrites), duplicate and non-adult refusals,
 * unlink, and the not-configured answer. TPDB is a local stub server —
 * TPDB_API_BASE points at it and the only key is this test's fake one,
 * which must never appear in any response. No live TPDB call is made.
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-performers.ts
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
fs.mkdirSync(path.join(T, 'media'), { recursive: true });
fs.mkdirSync(path.join(T, 'import'), { recursive: true });

const FAKE_KEY = 'test-key-not-a-real-credential';

// --- TPDB stub ---------------------------------------------------------------
const JANE = {
  id: 'uuid-jane',
  slug: 'jane-example',
  name: 'Jane Example',
  image: 'https://images.example.test/people/jane.jpg',
  rating: 92,
  aliases: ['J. Example'],
  extras: { gender: 'FEMALE', birthday: '1990-01-01', nationality: 'Swedish', birthplace: 'Stockholm, Sweden', bio: '<p>A <b>synthetic</b> bio.</p>' },
};
const JANET = { id: 'uuid-janet', name: 'Janet Example', image: 'http://insecure.example.test/j.jpg', rating: 4.2 };
const seenAuth: (string | undefined)[] = [];
const stub = http.createServer((req, res) => {
  seenAuth.push(req.headers.authorization);
  const url = new URL(req.url || '/', 'http://stub');
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === '/performers' && url.searchParams.has('q')) return send(200, { data: [JANE, JANET, { name: 'No Id Row' }, null], meta: { total: 4 } });
  if (url.pathname === '/performers/uuid-jane') return send(200, { data: JANE });
  if (url.pathname === '/performers/uuid-janet') return send(200, { data: [JANET] });
  return send(404, { message: 'not found' });
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
const stubPort = (stub.address() as any).port;
process.env.TPDB_API_BASE = `http://127.0.0.1:${stubPort}`;
process.env.TPDB_API_KEY = FAKE_KEY;

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { tpdbRoutes } = await import('../routes/tpdb.js');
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
  member: { id: 2, username: 'member', display_name: 'Member', role: 'member', permissions: [], has_pin: false },
};
const app = express();
app.use(cookieParser());
app.use(express.json());
app.use((req, _res, next) => {
  (req as any).user = USERS[String(req.headers['x-test-role'] || 'admin')];
  next();
});
app.use('/api', creators, tpdbRoutes);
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
const call = async (method: string, url: string, opts: { role?: string; adult?: number; scope?: string; body?: unknown } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-test-role': opts.role || 'admin' };
  if (opts.adult) headers.cookie = adultCookie(opts.adult);
  if (opts.scope) headers['x-egram-audience'] = opts.scope;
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

// --- Seed creators ---------------------------------------------------------------
const seed = (handle: string, adult: number, display: string, bio: string, avatar: string | null) =>
  Number(
    db
      .prepare('INSERT INTO creators (handle, display_name, bio, avatar_path, adult, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(handle, display, bio, avatar, adult, Date.now()).lastInsertRowid,
  );
const janeA = seed('jane.a', 1, '', '', null);
const janeB = seed('jane.b', 1, 'Local Name', 'Local bio stays', 'local/avatar.webp');
const plainC = seed('plain.c', 0, 'Plain', '', null);
const creatorRow = (id: number) => db.prepare('SELECT * FROM creators WHERE id = ?').get(id) as any;
const metaRow = (id: number) => db.prepare('SELECT * FROM creator_performer_meta WHERE creator_id = ?').get(id) as any;

// --- Search gating -----------------------------------------------------------------
const locked = await call('GET', '/api/tpdb/performers/search?q=Jane+Example');
expect('search without the 18+ unlock is refused', locked.status === 403);
expect('a refused search leaks no candidates', !locked.text.includes('Jane Example'));
const scoped = await call('GET', '/api/tpdb/performers/search?q=Jane+Example', { adult: 1, scope: 'general' });
expect('search in an audience scope is refused', scoped.status === 403);
const member = await call('GET', '/api/tpdb/performers/search?q=Jane+Example', { role: 'member', adult: 2 });
expect('search without the profiles permission is refused', member.status === 403);

// --- Search normalisation ------------------------------------------------------------
const search = await call('GET', '/api/tpdb/performers/search?q=Jane+Example', { adult: 1 });
expect('search answers 200 for an unlocked editor', search.status === 200);
const cands = search.j?.candidates ?? [];
expect('rows without an id are dropped', cands.length === 2);
expect('the exact name ranks first', cands[0]?.name === 'Jane Example');
expect('a 0-100 score is normalised to 0-5', cands[0]?.rating === 4.6);
expect('bio markup is stripped', typeof cands[0]?.bio === 'string' && !cands[0].bio.includes('<'));
expect('an http (not https) image is dropped', cands[1]?.image_url === null);
expect('the API key is sent to the stub as a Bearer token', seenAuth.some((a) => a === `Bearer ${FAKE_KEY}`));
expect('the API key never appears in a response', !search.text.includes(FAKE_KEY));

// --- Attach refusals -------------------------------------------------------------------
const nonAdult = await call('POST', `/api/creators/${plainC}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
expect('attaching to a non-adult creator is refused 400', nonAdult.status === 400);
expect('a refused attach stores nothing', metaRow(plainC) === undefined);
const noPerm = await call('POST', `/api/creators/${janeA}/performer`, { role: 'member', adult: 2, body: { tpdbId: 'uuid-jane' } });
expect('attaching without the profiles permission is refused', noPerm.status === 403);
const missing = await call('POST', `/api/creators/${janeA}/performer`, { adult: 1, body: { tpdbId: 'uuid-missing' } });
expect('an unknown performer id is answered 502 (TPDB 404)', missing.status === 502);

// --- Attach: fills empties only ---------------------------------------------------------
const attachA = await call('POST', `/api/creators/${janeA}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
expect('attach to an adult creator answers 200', attachA.status === 200);
const metaA = metaRow(janeA);
expect('the metadata row is stored', !!metaA && metaA.tpdb_id === 'uuid-jane' && metaA.name === 'Jane Example');
expect('born/nationality/gender come from extras, enum prettified', metaA?.born === '1990-01-01' && metaA?.nationality === 'Swedish' && metaA?.gender === 'Female');
expect('aliases are stored', JSON.parse(metaA?.aliases ?? '[]').includes('J. Example'));
const rowA = creatorRow(janeA);
expect('an empty display_name is filled from TPDB', rowA.display_name === 'Jane Example');
expect('an empty bio is filled from TPDB', rowA.bio === 'A synthetic bio.');
expect('an unreachable performer picture leaves the avatar empty, attach still stands', rowA.avatar_path === null);

const dup = await call('POST', `/api/creators/${janeB}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
expect('linking the same performer to a second creator is refused 409', dup.status === 409);
expect('the 409 names the profile holding the link', String(dup.j?.error || '').includes('jane.a'));

const attachB = await call('POST', `/api/creators/${janeB}/performer`, { adult: 1, body: { tpdbId: 'uuid-janet' } });
expect('attaching a second performer to the other creator answers 200', attachB.status === 200);
const rowB = creatorRow(janeB);
expect('an existing display_name is NOT overwritten', rowB.display_name === 'Local Name');
expect('an existing bio is NOT overwritten', rowB.bio === 'Local bio stays');
expect('an existing avatar is NOT overwritten', rowB.avatar_path === 'local/avatar.webp');

// --- Profile JSON carries the block only for the unlocked -------------------------------
const profile = await call('GET', '/api/creators/jane.b', { adult: 1 });
expect('the profile JSON carries the performer block', profile.j?.performer?.name === 'Janet Example' && String(profile.j?.performer?.url || '').includes('theporndb.net/performers/'));
const hiddenProfile = await call('GET', '/api/creators/jane.b');
expect('the adult profile (and its performer block) stay hidden while locked', hiddenProfile.status === 404);

// --- Unlink --------------------------------------------------------------------------------
const unlink = await call('DELETE', `/api/creators/${janeB}/performer`, { adult: 1 });
expect('unlink answers 200', unlink.status === 200);
expect('unlink removes the metadata row', metaRow(janeB) === undefined);
expect('unlink keeps the local fields untouched', creatorRow(janeB).bio === 'Local bio stays' && creatorRow(janeB).avatar_path === 'local/avatar.webp');
const unlinkAgain = await call('DELETE', `/api/creators/${janeB}/performer`, { adult: 1 });
expect('unlink is idempotent', unlinkAgain.status === 200);

// --- Not configured ---------------------------------------------------------------------------
delete process.env.TPDB_API_KEY;
const unconfSearch = await call('GET', '/api/tpdb/performers/search?q=Jane+Example', { adult: 1 });
expect('search without a key answers 503', unconfSearch.status === 503);
expect('the 503 says plainly that TPDB is not configured', String(unconfSearch.j?.error || '').includes('not configured'));
const unconfAttach = await call('POST', `/api/creators/${janeA}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
expect('attach without a key answers 503', unconfAttach.status === 503);
process.env.TPDB_API_KEY = FAKE_KEY;

srv.close();
stub.close();
console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
