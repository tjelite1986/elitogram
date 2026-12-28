/**
 * Smoke test for Unified Identity (HUB_IDENTITY): local profiles whose keys
 * the hub resolves to one identity are shown as one combined profile at read
 * time. Checks the grouping, an ambiguous creator, hub failures (404,
 * timeout, bad shape), the 18+ lock and the scope on linked profiles,
 * combined paging, the read token and the request size limits. The hub is a
 * local stub server; all data is synthetic.
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-identity.ts
 * The flags are read once per process, so the script runs itself again as a
 * child for the two "off" phases (HUB_IDENTITY off, and HUB_READS off), each
 * on its own directory under $T.
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
fs.mkdirSync(path.join(T, 'media'), { recursive: true });
fs.mkdirSync(path.join(T, 'import'), { recursive: true });

type Phase = 'on' | 'flag-off' | 'reads-off';
const PHASE: Phase = process.env.SMOKE_IDENTITY_PHASE === 'flag-off' || process.env.SMOKE_IDENTITY_PHASE === 'reads-off' ? process.env.SMOKE_IDENTITY_PHASE : 'on';

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', PHASE === 'on' ? name : `[${PHASE}] ${name}`);
  if (ok) passed++;
  else failed++;
};

// --- Off phases run first, as children -----------------------------------------
const baselineFile = (phase: Phase) => path.join(path.resolve(T), `baseline-${phase}.json`);
if (PHASE === 'on') {
  for (const phase of ['flag-off', 'reads-off'] as const) {
    const dir = path.join(path.resolve(T), phase);
    for (const d of ['data', 'media', 'import']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    const r = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], {
      stdio: 'inherit',
      env: {
        ...process.env,
        T: dir,
        DATA_DIR: path.join(dir, 'data'),
        MEDIA_ROOT: path.join(dir, 'media'),
        IMPORT_DIR: path.join(dir, 'import'),
        SMOKE_IDENTITY_PHASE: phase,
        SMOKE_IDENTITY_BASELINE: baselineFile(phase),
      },
    });
    expect(`the ${phase} phase passed`, r.status === 0);
  }
}

// --- Hub stub ------------------------------------------------------------------
const HUB_TOKEN = 'mh1.c_smoke.NotARealToken';
const HUB_TOKEN_GENERAL = 'mh1.c_smokegen.NotARealToken';
const TOKENS = [`Bearer ${HUB_TOKEN}`, `Bearer ${HUB_TOKEN_GENERAL}`];
const UUID_X = '11111111-2222-4333-8444-555555555555';
type Mode = 'ok' | '404' | 'hang' | 'bad' | 'bad-entry';
let mode: Mode = 'ok';
// key -> identity id; filled after seeding, changed by the "undone" check.
const hubLinks = new Map<string, string>();
const seen: { url: string; auth: string | undefined; keys: string[] }[] = [];
const hanging: http.ServerResponse[] = [];
const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const keys = url.searchParams.getAll('key');
  seen.push({ url: req.url || '', auth: req.headers.authorization, keys });
  if (!TOKENS.includes(req.headers.authorization || '')) return send(401, { error: 'authentication required' });
  if (url.pathname !== '/api/v1/identities/resolve' || mode === '404') return send(404, { error: 'not found' });
  if (mode === 'hang') return void hanging.push(res);
  if (mode === 'bad') return send(200, { identities: [] });
  if (keys.length < 1 || keys.length > 300) return send(400, { error: 'between 1 and 300 keys' });
  const identities: Record<string, unknown> = {};
  for (const k of keys) {
    const id = hubLinks.get(k);
    identities[k] = id ? (mode === 'bad-entry' ? { person_id: 'p' } : { identity_id: id, person_id: `person-of-${k}`, member_count: 2 }) : null;
  }
  return send(200, { identities });
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
const stubBase = `http://127.0.0.1:${(stub.address() as any).port}`;
const resolveCalls = () => seen.filter((s) => s.url.startsWith('/api/v1/identities/'));

// Hub settings must be in the environment before the server modules (and
// their config) are imported.
process.env.HUB_READS = PHASE === 'reads-off' ? 'off' : 'on';
process.env.HUB_IDENTITY = PHASE === 'flag-off' ? 'off' : 'on';
process.env.HUB_API_BASE = stubBase;
process.env.HUB_API_TOKEN = HUB_TOKEN;
process.env.HUB_API_TOKEN_GENERAL = HUB_TOKEN_GENERAL;
process.env.HUB_TIMEOUT_MS = '300';

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { setAdultUnlock } = await import('../auth.js');
const { hubIdentitySiblings, resetHubIdentityCache } = await import('../hub.js');

// --- App under test ------------------------------------------------------------
const app = express();
app.use(cookieParser());
app.use(express.json());
app.use((req, _res, next) => {
  (req as any).user = { id: 1, username: 'admin', display_name: 'Admin', role: 'admin', permissions: [], has_pin: false };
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
const call = async (url: string, opts: { adult?: boolean; scope?: string } = {}) => {
  const headers: Record<string, string> = {};
  if (opts.adult) headers.cookie = adultCookie(1);
  if (opts.scope) headers['x-egram-audience'] = opts.scope;
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { headers });
  const text = await res.text();
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {
    j = null;
  }
  return { status: res.status, j, text };
};
/** Every page of a posts listing, in order. */
const allPosts = async (url: string, opts: { adult?: boolean; scope?: string } = {}) => {
  const ids: number[] = [];
  let pages = 0;
  let cursor: string | null = null;
  do {
    const r: { status: number; j: any } = await call(`${url}${url.includes('?') ? '&' : '?'}${cursor ? `cursor=${cursor}` : ''}`, opts);
    if (r.status !== 200) return { ids, pages: -1 };
    ids.push(...r.j.items.map((t: any) => t.id));
    cursor = r.j.next;
    pages++;
  } while (cursor && pages < 20);
  return { ids, pages };
};
const handlesOf = (j: any): string => JSON.stringify((j?.linked ?? []).map((l: any) => l.handle));
const sameSet = (a: number[], b: number[]) => a.length === b.length && new Set(a).size === a.length && [...a].sort((x, y) => x - y).join() === [...b].sort((x, y) => x - y).join();

// --- Seed (fixed timestamps: both phases build the same rows) -------------------
const NOW = 1_800_000_000_000;
const seedCreator = (handle: string, opts: { adult?: number; ig?: string; tiktok?: string; name?: string; audience?: string } = {}) =>
  Number(
    db
      .prepare('INSERT INTO creators (handle, display_name, adult, ig_handle, tiktok_handle, created_at, audience) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(handle, opts.name ?? '', opts.adult ?? 0, opts.ig ?? null, opts.tiktok ?? null, NOW, opts.audience ?? (opts.adult ? 'unknown' : 'general')).lastInsertRowid,
  );
let seq = 0;
const seedPosts = (creatorId: number, count: number, adult: number): number[] => {
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    seq++;
    // Timestamps collide across profiles on purpose: paging must stay exact on ties.
    const createdAt = NOW - Math.floor(seq / 3) * 1000;
    const pid = Number(
      db
        .prepare('INSERT INTO posts (creator_id, caption, created_at, imported_at, source_url, source_key, adult, audience) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)')
        .run(creatorId, '', createdAt, NOW, adult, 'unknown').lastInsertRowid,
    );
    db.prepare("INSERT INTO media (post_id, position, kind, mime, path, size, sha256, created_at) VALUES (?, 0, 'image', 'image/png', ?, 1, ?, ?)").run(pid, `c${creatorId}/m${seq}.png`, `sha-${seq}`, NOW);
    ids.push(pid);
  }
  return ids;
};

const alice = seedCreator('alice', { name: 'Alice', ig: 'Alice.IG' });
const alice2 = seedCreator('alice2', { name: 'Alice Two' });
const alicex = seedCreator('alicex', { name: 'Alice X', adult: 1 });
db.prepare("INSERT INTO creator_performer_meta (creator_id, source, tpdb_id, name, updated_at) VALUES (?, 'tpdb', ?, 'Alice X', ?)").run(alicex, UUID_X, NOW);
const amb = seedCreator('amb', { ig: 'amb.ig' });
const solo = seedCreator('solo');
const gone = seedCreator('gone');
db.prepare('UPDATE creators SET deleted = 1 WHERE id = ?').run(gone);
// Enough creators with long handles to need more than one resolve request.
for (let i = 0; i < 320; i++) seedCreator(`filler${i}`, { ig: `filler.account.with.a.long.handle.${i}`, tiktok: `filler_tiktok_handle_number_${i}` });
const bob = seedCreator('bob', { tiktok: '@Bob.TT' });
const bob2 = seedCreator('bob2');

// Interleaved, so a combined page mixes the profiles.
const posts: Record<string, number[]> = { alice: [], alice2: [], alicex: [] };
for (let round = 0; round < 10; round++) {
  posts.alice.push(...seedPosts(alice, 4, 0));
  posts.alice2.push(...seedPosts(alice2, 4, 0));
  posts.alicex.push(...seedPosts(alicex, 3, 1));
}

const linkAll = () => {
  hubLinks.clear();
  hubLinks.set('instagram:alice.ig', 'identity-alice');
  hubLinks.set(`elitogram:creator:${alice2}`, 'identity-alice');
  hubLinks.set(`tpdb:${UUID_X}`, 'identity-alice');
  hubLinks.set(`elitogram:creator:${gone}`, 'identity-alice');
  // Two different identities for one creator: ambiguous.
  hubLinks.set(`elitogram:creator:${amb}`, 'identity-alice');
  hubLinks.set('instagram:amb.ig', 'identity-other');
  hubLinks.set('tiktok:bob.tt', 'identity-bob');
  hubLinks.set(`elitogram:creator:${bob2}`, 'identity-bob');
};
linkAll();

// --- Off phases: no identity call, today's responses -----------------------------
if (PHASE !== 'on') {
  const prof = await call('/api/creators/alice', { adult: true });
  const plain = await call('/api/creators/alice/posts', { adult: true });
  const combined = await call('/api/creators/alice/posts?combined=1', { adult: true });
  expect('the profile answers 200 without a linked field', prof.status === 200 && !('linked' in prof.j));
  expect('combined=1 changes nothing', plain.status === 200 && combined.text === plain.text);
  expect('the listing holds this profile only', plain.j.items.every((t: any) => posts.alice.includes(t.id)));
  expect('hubIdentitySiblings answers null', (await hubIdentitySiblings(alice)) === null);
  expect('no identity request reached the hub', resolveCalls().length === 0);
  if (PHASE === 'reads-off') expect('no request at all reached the hub', seen.length === 0);
  fs.writeFileSync(process.env.SMOKE_IDENTITY_BASELINE!, JSON.stringify({ profile: prof.text, posts: plain.text }));
  console.log(`\n[${PHASE}] ${passed} passed, ${failed} failed`);
  srv.close();
  stub.close();
  process.exit(failed ? 1 : 0);
}
const baseline = JSON.parse(fs.readFileSync(baselineFile('flag-off'), 'utf8')) as { profile: string; posts: string };
const withoutLinked = (j: any): string => {
  const rest = { ...(j ?? {}) };
  delete rest.linked;
  return JSON.stringify(rest);
};

// --- Grouping ------------------------------------------------------------------
const sorted = (v: number[] | null) => (v ? [...v].sort((x, y) => x - y).join() : 'null');
expect('creators of one identity are grouped (account, local id and tpdb keys)', sorted(await hubIdentitySiblings(alice)) === [alice2, alicex].join());
expect('the grouping is symmetric', sorted(await hubIdentitySiblings(alicex)) === [alice, alice2].join());
expect('a second identity is its own group, across request batches', sorted(await hubIdentitySiblings(bob)) === String(bob2) && sorted(await hubIdentitySiblings(bob2)) === String(bob));
expect('a creator whose keys name two identities is left alone', sorted(await hubIdentitySiblings(amb)) === '');
expect('an unlinked creator has no siblings', sorted(await hubIdentitySiblings(solo)) === '');
const firstLoad = resolveCalls();
expect('the keys needed more than one request', firstLoad.length > 1);
expect('no request carried more than 300 keys', firstLoad.every((s) => s.keys.length >= 1 && s.keys.length <= 300));
expect('every request URL stayed under 6000 characters', firstLoad.every((s) => stubBase.length + s.url.length < 6000));
const sentKeys = firstLoad.flatMap((s) => s.keys);
expect('every key was sent exactly once', new Set(sentKeys).size === sentKeys.length && sentKeys.length === 327 + 2 + 1 + 640 + 1);
expect('handles are sent lower-case without @', sentKeys.includes('instagram:alice.ig') && sentKeys.includes('tiktok:bob.tt'));
expect('a deleted creator sends no key', !sentKeys.includes(`elitogram:creator:${gone}`));
expect('the grouping is cached: no further hub request', resolveCalls().length === firstLoad.length);

// --- Profile: linked -------------------------------------------------------------
const unlocked = await call('/api/creators/alice', { adult: true });
expect('unlocked: linked lists both siblings', unlocked.status === 200 && handlesOf(unlocked.j) === '["alice2","alicex"]');
expect('linked carries handle, display_name and adult only', JSON.stringify(unlocked.j.linked[1]) === '{"handle":"alicex","display_name":"Alice X","adult":true}');
const locked = await call('/api/creators/alice');
expect('locked: the adult sibling is not listed', locked.status === 200 && handlesOf(locked.j) === '["alice2"]' && !locked.text.includes('alicex'));
expect('locked: the adult profile itself stays 404', (await call('/api/creators/alicex')).status === 404);
expect('unlocked: the adult profile lists its general siblings', handlesOf((await call('/api/creators/alicex', { adult: true })).j) === '["alice","alice2"]');
expect('the ambiguous creator has no linked profiles', handlesOf((await call('/api/creators/amb')).j) === '[]');
expect('an unlinked creator has an empty linked list', JSON.stringify((await call('/api/creators/solo')).j?.linked) === '[]');

// --- Posts: combined -------------------------------------------------------------
const own = await allPosts('/api/creators/alice/posts', { adult: true });
expect('without combined=1 the listing is this profile only', sameSet(own.ids, posts.alice));
expect('without combined=1 the response is the flag-off one', (await call('/api/creators/alice/posts', { adult: true })).text === baseline.posts);
const all = await allPosts('/api/creators/alice/posts?combined=1', { adult: true });
expect('unlocked combined: every post of the three profiles exactly once, over 4 pages', all.pages === 4 && sameSet(all.ids, [...posts.alice, ...posts.alice2, ...posts.alicex]));
const order = db.prepare(`SELECT id FROM posts WHERE creator_id IN (?, ?, ?) ORDER BY created_at DESC, id DESC`).pluck().all(alice, alice2, alicex) as number[];
expect('combined keeps the newest-first order across pages', all.ids.join() === order.join());
const lockedAll = await allPosts('/api/creators/alice/posts?combined=1');
expect('locked combined: no post of the adult sibling, the rest exactly once, over 3 pages', lockedAll.pages === 3 && sameSet(lockedAll.ids, [...posts.alice, ...posts.alice2]));
const fromSibling = await allPosts('/api/creators/alice2/posts?combined=1');
expect('combined is the same set from the sibling profile', sameSet(fromSibling.ids, lockedAll.ids));
const imgs = await allPosts('/api/creators/alice/posts?combined=1&kind=image');
expect('combined works with the kind filter', sameSet(imgs.ids, lockedAll.ids));

expect('every hub request carried a read token', seen.length > 0 && seen.every((s) => TOKENS.includes(s.auth || '')));
{
  const withToken = (t: string) => seen.filter((s) => s.auth === `Bearer ${t}`).flatMap((s) => s.keys);
  const adultKeys = withToken(HUB_TOKEN);
  const generalKeys = withToken(HUB_TOKEN_GENERAL);
  expect('the 18+ client asks for 18+ creators only', adultKeys.includes(`elitogram:creator:${alicex}`) && !adultKeys.includes(`elitogram:creator:${alice}`) && !adultKeys.includes('instagram:alice.ig'));
  expect('the general client asks for general creators only', generalKeys.includes(`elitogram:creator:${alice}`) && !generalKeys.includes(`elitogram:creator:${alicex}`) && !generalKeys.some((k) => k.startsWith('tpdb:')));
  const unclassified = Number(db.prepare("INSERT INTO creators (handle, display_name, adult, created_at, audience) VALUES ('nobody-yet', '', 0, ?, 'unknown')").run(NOW).lastInsertRowid);
  resetHubIdentityCache();
  seen.length = 0;
  await hubIdentitySiblings(alice);
  expect('an unclassified creator is asked for under neither audience', seen.length > 0 && !seen.some((s) => s.keys.includes(`elitogram:creator:${unclassified}`)));
  db.prepare('DELETE FROM creators WHERE id = ?').run(unclassified);
}

// --- Hub failures: null, and the responses of today --------------------------------
for (const failure of ['404', 'hang', 'bad', 'bad-entry'] as const) {
  mode = failure;
  resetHubIdentityCache();
  const before = resolveCalls().length;
  const started = Date.now();
  const prof = await call('/api/creators/alice', { adult: true });
  const took = Date.now() - started;
  expect(`hub ${failure}: the hub was asked`, resolveCalls().length > before);
  expect(`hub ${failure}: the profile is the flag-off one plus an empty linked list`, prof.status === 200 && JSON.stringify(prof.j.linked) === '[]' && withoutLinked(prof.j) === baseline.profile);
  expect(`hub ${failure}: combined=1 is the flag-off listing`, (await call('/api/creators/alice/posts?combined=1', { adult: true })).text === baseline.posts);
  expect(`hub ${failure}: hubIdentitySiblings answers null`, (await hubIdentitySiblings(alice)) === null);
  if (failure === 'hang') expect('hub hang: the profile answered once the timeout passed', took >= 250 && took < 3000);
  const asked = resolveCalls().length;
  await call('/api/creators/alice2');
  expect(`hub ${failure}: the failure is remembered, the next view does not ask again`, resolveCalls().length === asked);
}
for (const res of hanging) res.destroy();
mode = 'ok';
resetHubIdentityCache();

// --- Scope: a scoped-out sibling stays hidden -------------------------------------
db.prepare("UPDATE creators SET audience = 'general' WHERE id = ?").run(alice);
db.prepare("UPDATE creators SET audience = 'unknown' WHERE id = ?").run(alice2);
resetHubIdentityCache();
const scoped = await call('/api/creators/alice', { scope: 'general' });
expect('general scope: the profile opens', scoped.status === 200);
expect('general scope: the unclassified sibling is not listed', handlesOf(scoped.j) === '[]' && !scoped.text.includes('alice2'));
const scopedAll = await allPosts('/api/creators/alice/posts?combined=1', { scope: 'general' });
expect('general scope: combined holds this profile only', sameSet(scopedAll.ids, posts.alice));
db.prepare("UPDATE creators SET audience = 'general' WHERE id = ?").run(alice2);
resetHubIdentityCache();
expect('general scope: a sibling of the scope is listed', handlesOf((await call('/api/creators/alice', { scope: 'general' })).j) === '["alice2"]');
db.prepare("UPDATE creators SET audience = 'unknown' WHERE id IN (?, ?)").run(alice, alice2);

// --- Reversible: a link undone on the hub separates the profiles again -----------
expect('the hub is back: linked again', handlesOf((await call('/api/creators/alice')).j) === '["alice2"]');
hubLinks.delete(`elitogram:creator:${alice2}`);
resetHubIdentityCache();
expect('link undone: alice2 is no longer listed', handlesOf((await call('/api/creators/alice')).j) === '[]');
expect('link undone: alice2 stands alone', handlesOf((await call('/api/creators/alice2')).j) === '[]');
const undone = await allPosts('/api/creators/alice/posts?combined=1');
expect('link undone: combined holds this profile only', sameSet(undone.ids, posts.alice));
expect('no local row moved: every post kept its creator', (db.prepare('SELECT COUNT(*) FROM posts WHERE creator_id = ?').pluck().get(alice2) as number) === posts.alice2.length && (db.prepare('SELECT COUNT(*) FROM creators WHERE deleted = 0').pluck().get() as number) === 327);

console.log(`\n${passed} passed, ${failed} failed`);
srv.close();
stub.close();
process.exit(failed ? 1 : 0);
