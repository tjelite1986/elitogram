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
const KARL = { id: 'uuid-karl', name: 'Karl Example', image: 'https://images.example.test/karl.jpg', posters: [{ url: 'https://images.example.test/karl-1.jpg', order: 1 }], rating: 3.5 };
// A 1x1 JPEG (only the magic bytes matter to the sniffer); the second copy
// carries a marker so the poster order can be told apart after caching.
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==', 'base64');
const JPEG2 = Buffer.concat([JPEG, Buffer.from('SECOND')]);
let stubPort = 0;
let janeRating = 92;
// Jane's detail row: the full Adflix-shaped payload -- rich extras, an
// external-links map (one https, one http, one null), studio credits, and a
// poster list served by this stub (one "image" is really HTML).
const janeDetail = () => ({
  ...JANE,
  rating: janeRating,
  posters: [
    { url: `http://127.0.0.1:${stubPort}/img/good.jpg`, order: 2 },
    { url: `http://127.0.0.1:${stubPort}/img/not-image.jpg`, order: 3 },
    { url: `http://127.0.0.1:${stubPort}/img/good2.jpg`, order: 1 },
  ],
  extras: {
    ...JANE.extras,
    astrology: 'Leo',
    ethnicity: 'CAUCASIAN',
    cupsize: '32',
    hair_colour: 'Brunette',
    eye_colour: 'Green',
    height: '160cm',
    weight: '51kg',
    measurements: '32-24-35',
    tattoos: 'None',
    piercings: 'None',
    fake_boobs: true,
    same_sex_only: false,
    links: { IAFD: 'https://www.iafd.com/person.rme/id=jane', Insecure: 'http://insecure.example.test/x', Empty: null },
  },
  site_performers: [{ site: { name: 'Example Studio' } }, { site: { name: 'Example Studio' } }, { site: { name: 'Other Studio' } }],
});
const seenAuth: (string | undefined)[] = [];
let offHostHits = 0;
const stub = http.createServer((req, res) => {
  seenAuth.push(req.headers.authorization);
  const url = new URL(req.url || '/', 'http://stub');
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === '/img/good.jpg' || url.pathname === '/img/good2.jpg') {
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    return res.end(url.pathname.endsWith('good2.jpg') ? JPEG2 : JPEG);
  }
  // Redirecting pictures: one stays on this host, one leaves it for the
  // same server under another host name, one never stops redirecting.
  if (url.pathname === '/img/redir-same.jpg') {
    res.writeHead(302, { location: '/img/good.jpg' });
    return res.end();
  }
  if (url.pathname === '/img/redir-off.jpg') {
    res.writeHead(302, { location: `http://localhost:${stubPort}/img/off-host-target.jpg` });
    return res.end();
  }
  if (url.pathname === '/img/off-host-target.jpg') {
    offHostHits++;
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    return res.end(JPEG);
  }
  if (url.pathname === '/img/redir-loop.jpg') {
    res.writeHead(302, { location: '/img/redir-loop.jpg' });
    return res.end();
  }
  if (url.pathname === '/img/not-image.jpg') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<html>not an image</html>');
  }
  if (url.pathname === '/performers' && url.searchParams.has('q')) return send(200, { data: [JANE, JANET, { name: 'No Id Row' }, null], meta: { total: 4 } });
  if (url.pathname === '/performers/uuid-jane') return send(200, { data: janeDetail() });
  if (url.pathname === '/performers/uuid-janet') return send(200, { data: [JANET] });
  if (url.pathname === '/performers/uuid-karl') return send(200, { data: KARL });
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

// --- Rich detail: extras, sites, studios, counts ---------------------------------------------
const richProfile = await call('GET', '/api/creators/jane.a', { adult: 1 });
const rp = richProfile.j?.performer;
expect('the profile JSON carries the detail extras', rp?.extras?.astrology === 'Leo' && rp?.extras?.hair === 'Brunette' && rp?.extras?.cupsize === '32');
expect('a reported false reads "No", a true "Yes"', rp?.extras?.fake_boobs === 'Yes' && rp?.extras?.same_sex_only === 'No');
expect('external sites keep only the https link', Array.isArray(rp?.sites) && rp.sites.length === 1 && rp.sites[0].name === 'IAFD' && rp.sites[0].url.startsWith('https://'));
expect('studios are the deduped site names', JSON.stringify(rp?.studios) === JSON.stringify(['Example Studio', 'Other Studio']));
expect('counts the payload does not carry stay null', rp?.counts?.scenes === null && rp?.counts?.movies === null);
expect('fetched_at is stamped at attach', typeof rp?.fetched_at === 'number' && rp.fetched_at > 0);

// --- Local image caching -------------------------------------------------------------------------
expect('the gallery holds the two downloadable posters as local paths', Array.isArray(rp?.images) && rp.images.length === 2 && rp.images.every((p: string) => /^\/m\/pf\/p\d+_\d+_\d+\.jpg$/.test(p)));
expect('no remote URL is what the profile returns for display', !JSON.stringify(rp?.images ?? []).includes('example.test') && !JSON.stringify(rp?.images ?? []).includes('theporndb'));
const imgRes = await fetch(`http://127.0.0.1:${port}${rp.images[0]}`, { headers: { cookie: adultCookie(1) } });
expect('a cached picture serves 200 image/jpeg for an unlocked session', imgRes.status === 200 && (imgRes.headers.get('content-type') || '').includes('image/jpeg'));
expect('the poster order survives caching (order 1 first)', (await imgRes.text()).includes('SECOND'));
const imgLocked = await fetch(`http://127.0.0.1:${port}${rp.images[0]}`);
expect('a cached picture stays hidden while 18+ is locked', imgLocked.status === 404);

// --- CSP is untouched ------------------------------------------------------------------------------
const indexSrc = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
expect("the CSP still allows only 'self' images, no TPDB exception", indexSrc.includes("img-src 'self' data: blob:") && !/Content-Security-Policy[\s\S]{0,400}theporndb/.test(indexSrc));

// --- Change-match on the same creator ---------------------------------------------------------------
const karl = await call('POST', `/api/creators/${janeA}/performer`, { adult: 1, body: { tpdbId: 'uuid-karl' } });
expect('attaching another performer to the SAME creator replaces the link', karl.status === 200 && metaRow(janeA)?.tpdb_id === 'uuid-karl');
expect('a performer whose pictures all fail to download still attaches, with an empty gallery', JSON.parse(metaRow(janeA)?.images ?? '[]').length === 0);
const karlDup = await call('POST', `/api/creators/${janeB}/performer`, { adult: 1, body: { tpdbId: 'uuid-karl' } });
expect("another creator's performer is still refused 409 after a change-match", karlDup.status === 409);
const backToJane = await call('POST', `/api/creators/${janeA}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
expect('changing the match back answers 200', backToJane.status === 200 && metaRow(janeA)?.tpdb_id === 'uuid-jane');

// --- Refresh -------------------------------------------------------------------------------------------
const noLink = await call('POST', `/api/creators/${janeB}/performer/refresh`, { adult: 1 });
expect('refresh without a link answers 404', noLink.status === 404);
const fetchedBefore = metaRow(janeA)?.fetched_at as number;
janeRating = 85;
await new Promise((r) => setTimeout(r, 5));
const refreshed = await call('POST', `/api/creators/${janeA}/performer/refresh`, { adult: 1 });
expect('refresh answers 200', refreshed.status === 200);
expect('refresh stores the new rating', metaRow(janeA)?.rating === 4.3);
expect('refresh moves fetched_at forward', (metaRow(janeA)?.fetched_at as number) > fetchedBefore);
expect('refresh never overwrites local fields', creatorRow(janeA).display_name === 'Jane Example' && creatorRow(janeA).bio === 'A synthetic bio.');
expect('refresh re-caches the gallery locally', JSON.parse(metaRow(janeA)?.images ?? '[]').length === 2);

// --- Not configured ---------------------------------------------------------------------------
delete process.env.TPDB_API_KEY;
const unconfSearch = await call('GET', '/api/tpdb/performers/search?q=Jane+Example', { adult: 1 });
expect('search without a key answers 503', unconfSearch.status === 503);
expect('the 503 says plainly that TPDB is not configured', String(unconfSearch.j?.error || '').includes('not configured'));
const unconfAttach = await call('POST', `/api/creators/${janeA}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
expect('attach without a key answers 503', unconfAttach.status === 503);
process.env.TPDB_API_KEY = FAKE_KEY;

// --- Picture downloads re-check every redirect hop --------------------------------
{
  const { cachePerformerImages } = await import('../media/performerImages.js');
  const base = `http://127.0.0.1:${stubPort}/img`;
  const same = await cachePerformerImages(9001, [`${base}/redir-same.jpg`], 1);
  expect('a picture that redirects on its own host is cached', same.length === 1);
  const off = await cachePerformerImages(9001, [`${base}/redir-off.jpg`], 2);
  expect('a picture that redirects off its host is not cached', off.length === 0);
  expect('the off-host redirect target is never requested', offHostHits === 0);
  const loop = await cachePerformerImages(9001, [`${base}/redir-loop.jpg`], 3);
  expect('a picture that keeps redirecting is given up on', loop.length === 0);

  // https hops, through an injected fetch: the start host and the performer
  // sources' image hosts are followed, anything else is refused unfetched.
  const asked: string[] = [];
  const routes: Record<string, string | null> = {
    'https://pics.example.test/to-evil.jpg': 'https://evil.example.net/x.jpg',
    'https://pics.example.test/to-local.jpg': `http://127.0.0.1:${stubPort}/img/good.jpg`,
    'https://pics.example.test/to-source.jpg': 'https://cdn.theporndb.net/x.jpg',
    'https://pics.example.test/to-self.jpg': 'https://pics.example.test/final.jpg',
    'https://pics.example.test/to-lookalike.jpg': 'https://eviltheporndb.net/x.jpg',
    'https://pics.example.test/to-port.jpg': 'https://pics.example.test:8443/final.jpg',
    'https://cdn.theporndb.net/x.jpg': null,
    'https://pics.example.test/final.jpg': null,
  };
  const fake = (async (input: any, init?: any) => {
    const u = String(input);
    asked.push(u);
    if (init?.redirect !== 'manual') throw new Error('redirects must be handled by hand');
    if (!(u in routes)) throw new Error(`unexpected fetch ${u}`);
    const loc = routes[u];
    return loc ? new Response(null, { status: 302, headers: { location: loc } }) : new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }) as typeof fetch;
  const got = await cachePerformerImages(
    9001,
    ['to-evil', 'to-local', 'to-source', 'to-self', 'to-lookalike', 'to-port'].map((n) => `https://pics.example.test/${n}.jpg`),
    4,
    fake,
  );
  expect('https redirects to the start host or a source image host are cached', got.length === 2);
  expect(
    'https redirects to a foreign host, a lookalike host, another port or plain http are never requested',
    !asked.some((u) => !u.startsWith('https://pics.example.test/') && u !== 'https://cdn.theporndb.net/x.jpg'),
  );
  expect('both allowed redirect targets were requested', asked.includes('https://cdn.theporndb.net/x.jpg') && asked.includes('https://pics.example.test/final.jpg'));
}

srv.close();
stub.close();
console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
