/**
 * Smoke test for the Metadata Hub reader package: with HUB_READS on, a
 * linked creator's profile performer block is assembled from the hub API
 * (facts overlay the local meta rows field by field), the filmography is
 * served from hub credits when the hub person carries any, and every
 * failure mode (no credits, no link, hub down) falls back to exactly the
 * local behaviour. The hub is a local stub server — HUB_API_BASE points
 * at it; no live hub call is made.
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-hub.ts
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

// --- Hub stub ------------------------------------------------------------------
const FETCHED = '2026-12-26T10:00:00.000Z';
const fact = (field: string, value: unknown) => ({ field, value, source_ref: null, fetched_at: FETCHED });
const JANE_PERSON = {
  person: { id: 'hub-person-jane', display_name: 'Hub Jane' },
  external_ids: [
    { source: 'tpdb', id_type: 'uuid', external_id: 'uuid-hub-jane', external_url: null },
    { source: 'tpdb', id_type: 'slug', external_id: 'hub-jane', external_url: null },
    { source: 'iafd', id_type: 'local', external_id: 'iafd-jane-1', external_url: 'https://www.iafd.com/person.rme/id=iafd-jane-1' },
  ],
  facts: {
    tpdb: [
      fact('name', 'Hub Jane'),
      fact('birthday', '1991-02-03'),
      fact('bio', 'Hub bio wins.'),
      fact('rating', 4.9),
      fact('height', '171cm'),
      fact('aliases', ['Hub Alias']),
    ],
    iafd: [fact('name', 'Hub Jane IA'), fact('birthday', '1991-02-03')],
  },
  credits: [],
  assets: [],
};
const FILM_PERSON = {
  person: { id: 'hub-person-film', display_name: 'Hub Film' },
  external_ids: [{ source: 'tpdb', id_type: 'uuid', external_id: 'uuid-hub-film', external_url: null }],
  facts: { tpdb: [fact('name', 'Hub Film')] },
  credits: [
    { work_id: 'hub-work-1', role: 'performer', ord: 0, title: 'Hub Scene', kind: 'scene', date: '2020-05-06T00:00:00.000Z', duration_s: 600, studio: 'Hub Studio' },
    { work_id: 'hub-work-2', role: 'performer', ord: 0, title: 'Hub Movie', kind: 'movie', date: '2021-01-02T00:00:00.000Z', duration_s: 5400, studio: 'Hub Studio' },
  ],
  assets: [],
};
const WORK_1 = {
  work: { id: 'hub-work-1' },
  external_ids: [{ source: 'tpdb', id_type: 'uuid', external_id: 'tpdb-work-1', external_url: null }],
  cast: [{ display_name: 'Hub Film' }, { display_name: 'Co Star' }],
  tags: [{ label: 'Hubtag' }],
  assets: [],
};
// The stub answers like a hub with required read tokens: no token, no data.
const HUB_TOKEN = 'mh1.c_smoke.NotARealToken';
const stubAuth: (string | undefined)[] = [];
const stub = http.createServer((req, res) => {
  const url = req.url || '';
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  stubAuth.push(req.headers.authorization);
  if (req.headers.authorization !== `Bearer ${HUB_TOKEN}`) return send(401, { error: 'authentication required' });
  if (url === '/api/persons/by-external/tpdb/uuid-hub-jane') return send(200, JANE_PERSON);
  if (url === '/api/persons/by-external/tpdb/uuid-hub-film') return send(200, FILM_PERSON);
  if (url === '/api/works/hub-work-1') return send(200, WORK_1);
  return send(404, { error: 'not found' });
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
const stubPort = (stub.address() as any).port;

// Hub settings must be in the environment before the server modules (and
// their config) are imported.
process.env.HUB_READS = 'on';
process.env.HUB_API_BASE = `http://127.0.0.1:${stubPort}`;
process.env.HUB_API_TOKEN = ` ${HUB_TOKEN}\n`;

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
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
app.use(express.json());
app.use((req, _res, next) => {
  (req as any).user = USERS[String(req.headers['x-test-role'] || 'admin')];
  next();
});
app.use('/api', creators);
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
const call = async (method: string, url: string, opts: { adult?: number } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-test-role': 'admin' };
  if (opts.adult) headers.cookie = adultCookie(opts.adult);
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers });
  const text = await res.text();
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {
    j = null;
  }
  return { status: res.status, j, text };
};

// --- Seed ----------------------------------------------------------------------
const seedCreator = (handle: string) =>
  Number(db.prepare('INSERT INTO creators (handle, display_name, bio, avatar_path, adult, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(handle, '', '', null, Date.now()).lastInsertRowid);
const seedMeta = (creatorId: number, row: Record<string, unknown>) =>
  db
    .prepare(
      `INSERT INTO creator_performer_meta (creator_id, source, tpdb_id, slug, name, image_url, bio, rating, born, nationality, gender, birthplace, aliases, extras, images, fetched_at, updated_at, source_id, source_url)
       VALUES (@creator_id, @source, @tpdb_id, @slug, @name, @image_url, @bio, @rating, @born, @nationality, @gender, @birthplace, @aliases, @extras, @images, @fetched_at, @updated_at, @source_id, @source_url)`,
    )
    .run({
      slug: null,
      image_url: null,
      bio: null,
      rating: null,
      born: null,
      nationality: null,
      gender: null,
      birthplace: null,
      aliases: '[]',
      extras: '{}',
      images: '[]',
      fetched_at: 1000,
      updated_at: 1000,
      source_id: null,
      source_url: null,
      ...row,
      creator_id: creatorId,
    });

const jane = seedCreator('hubjane');
seedMeta(jane, {
  source: 'tpdb',
  tpdb_id: 'uuid-hub-jane',
  slug: 'local-jane',
  name: 'Local Jane',
  bio: 'Local bio.',
  rating: 1.5,
  born: '1990-01-01',
  aliases: '["Local Alias"]',
  extras: '{"height":"170cm","weight":"50kg"}',
  images: '["/m/pf/local-jane.jpg"]',
});
seedMeta(jane, { source: 'thenude', tpdb_id: 'thenude:4242', source_id: '4242', name: 'Local Jane TN', extras: '{"covers":"12"}' });
db.prepare(
  `INSERT INTO creator_performer_works (creator_id, source, work_id, type, title, date, site_name, url, poster_url, image_url, duration, rating, performers, tags, fetched_at, poster_path, image_path)
   VALUES (?, 'tpdb', 'local-work-1', 'scene', 'Local Scene', '2019-01-01', 'Local Site', NULL, 'https://example.test/p.jpg', NULL, 300, NULL, '["Local Jane"]', '["Localtag"]', 2000, NULL, NULL)`,
).run(jane);

const film = seedCreator('hubfilm');
seedMeta(film, { source: 'tpdb', tpdb_id: 'uuid-hub-film', name: 'Local Film' });

const down = seedCreator('hubdown');
seedMeta(down, { source: 'tpdb', tpdb_id: 'uuid-hub-down', name: 'Local Down' });

seedCreator('nolink');

// --- Profile: hub facts overlay the local rows ---------------------------------
const prof = await call('GET', '/api/creators/hubjane', { adult: 1 });
expect('profile answers 200', prof.status === 200);
const perfs = prof.j?.performers ?? [];
expect('performer sources are tpdb, iafd, thenude in profile order', JSON.stringify(perfs.map((p: any) => p.source)) === '["tpdb","iafd","thenude"]');
const tp = perfs[0] ?? {};
expect('hub name wins over the local row', tp.name === 'Hub Jane');
expect('hub birthday becomes born', tp.born === '1991-02-03');
expect('hub bio wins', tp.bio === 'Hub bio wins.');
expect('hub rating wins', tp.rating === 4.9);
expect('hub aliases win', JSON.stringify(tp.aliases) === '["Hub Alias"]');
expect('hub slug wins', tp.slug === 'hub-jane');
expect('hub extras overlay wins per field (height)', tp.extras?.height === '171cm');
expect('local-only extras field survives (weight)', tp.extras?.weight === '50kg');
expect('tpdb extras mirror the birthday, as local TPDB rows do', tp.extras?.birthday === '1991-02-03');
expect('gallery stays the local cached paths', JSON.stringify(tp.images) === '["/m/pf/local-jane.jpg"]');
expect('fetched_at comes from the hub facts', tp.fetched_at === Date.parse(FETCHED));
const ia = perfs[1] ?? {};
expect('a hub-only source appears with its hub values', ia.name === 'Hub Jane IA' && ia.born === '1991-02-03');
expect('hub external IDs give source_id, source_url and the prefixed tpdb_id', ia.source_id === 'iafd-jane-1' && ia.source_url === 'https://www.iafd.com/person.rme/id=iafd-jane-1' && ia.tpdb_id === 'iafd:iafd-jane-1');
const tn = perfs[2] ?? {};
expect('a source the hub does not carry stays fully local', tn.name === 'Local Jane TN' && tn.extras?.covers === '12');
expect('performer is the first performer block', prof.j?.performer?.name === 'Hub Jane');

// --- Filmography: no hub credits -> local rows ---------------------------------
const jw = await call('GET', `/api/creators/${jane}/performer/tpdb/works?type=scene`, { adult: 1 });
expect('works answer 200', jw.status === 200);
expect('a person without hub credits serves the local filmography', jw.j?.total === 1 && jw.j?.works?.[0]?.work_id === 'local-work-1' && jw.j?.works?.[0]?.title === 'Local Scene');
const jcat = await call('GET', `/api/creators/${jane}/performer/tpdb/works?overview=1`, { adult: 1 });
expect('the overview catalog stays local too', jcat.j?.catalog?.[0]?.title === 'Local Scene' && jcat.j?.catalog?.[0]?.cover === 'https://example.test/p.jpg');

// --- Filmography: hub credits -> hub rows ---------------------------------------
const fw = await call('GET', `/api/creators/${film}/performer/tpdb/works?type=scene`, { adult: 1 });
expect('hub works answer 200', fw.status === 200);
expect('hub credits serve the scene list', fw.j?.total === 1 && fw.j?.scenes === 1 && fw.j?.movies === 1);
const hw = fw.j?.works?.[0] ?? {};
expect('the work carries the TPDB work UUID from its hub detail', hw.work_id === 'tpdb-work-1');
expect('credit fields map onto the work shape', hw.title === 'Hub Scene' && hw.date === '2020-05-06' && hw.site_name === 'Hub Studio' && hw.duration === 600);
expect('cast and tags come from the hub work detail', JSON.stringify(hw.performers) === '["Hub Film","Co Star"]' && JSON.stringify(hw.tags) === '["Hubtag"]');
const fm = await call('GET', `/api/creators/${film}/performer/tpdb/works?type=movie`, { adult: 1 });
expect('a work whose detail is missing still maps from its credit summary', fm.j?.total === 1 && fm.j?.works?.[0]?.title === 'Hub Movie' && fm.j?.works?.[0]?.work_id === 'hub-work-2');
const fcat = await call('GET', `/api/creators/${film}/performer/tpdb/works?overview=1`, { adult: 1 });
expect('the overview catalog serves hub works newest first', fcat.j?.catalog?.length === 2 && fcat.j?.catalog?.[0]?.title === 'Hub Movie' && fcat.j?.catalog?.[1]?.title === 'Hub Scene');

// --- No link: pure local path ----------------------------------------------------
const nl = await call('GET', '/api/creators/nolink', { adult: 1 });
expect('an unlinked creator renders normally', nl.status === 200 && nl.j?.performer === null && Array.isArray(nl.j?.performers) && nl.j.performers.length === 0);

expect('every hub request carried the read token', stubAuth.length > 0 && stubAuth.every((a) => a === `Bearer ${HUB_TOKEN}`));
// --- Hub down: local fallback ------------------------------------------------------
await new Promise<void>((resolve) => stub.close(() => resolve()));
const dp = await call('GET', '/api/creators/hubdown', { adult: 1 });
expect('with the hub down the profile answers 200', dp.status === 200);
expect('with the hub down the performer block is the local row', dp.j?.performer?.name === 'Local Down');

console.log(`\n${passed} passed, ${failed} failed`);
srv.close();
process.exit(failed ? 1 : 0);
