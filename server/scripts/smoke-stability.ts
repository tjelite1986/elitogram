/**
 * Smoke test for the stability package (Post-Muse Stability & Quality Fix 1.0):
 *  (1) Stack never lets a post held for review out of the Review lane,
 *  (2) the import cleanup only removes leftovers the run accounted for,
 *  (3) the unstack sweep leaves albums made by hand alone,
 *  (4) changing the linked performer drops the old filmography,
 *  (5) picture caching: overlapping runs, superseded fetches, files nobody lists.
 * ThePornDB is a local stub. Runs on a throwaway DATA_DIR / MEDIA_ROOT /
 * IMPORT_DIR, never on a real library:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-stability.ts
 * Exits non-zero when a check fails.
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (path.resolve(process.env.IMPORT_DIR || '') !== path.join(path.resolve(T), 'import')) throw new Error('Set IMPORT_DIR=$T/import');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
process.env.IMPORT_MIN_AGE_SEC = '0';
const imp = path.join(T, 'import');
const pfDir = path.join(T, 'media', '_performers');
fs.mkdirSync(imp, { recursive: true });
fs.mkdirSync(path.join(T, 'media'), { recursive: true });

const FAKE_KEY = 'test-key-not-a-real-credential';
process.env.TPDB_API_KEY = FAKE_KEY;
const JPEG = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#a33' } }).jpeg().toBuffer();

// --- ThePornDB stub: two performers, and gates a test can close ----------------
let stubPort = 0;
type Gate = { wait: Promise<void>; open: () => void };
const gate = (): Gate => {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
};
let posterGate: Gate | null = null;
let scenesGate: Gate | null = null;
let performerGate: { id: string; gate: Gate } | null = null;
let posterHits = 0;
const work = (id: string, title: string) => ({
  id,
  type: 'Scene',
  title,
  date: '2022-01-01',
  url: 'https://studio.example.test/watch/' + id,
  image: `http://127.0.0.1:${stubPort}/poster/${id}-wide.jpg`,
  poster: `http://127.0.0.1:${stubPort}/poster/${id}.jpg`,
  site: { name: 'Studio Example' },
  performers: [],
  tags: [],
});
const PERFORMERS: Record<string, { num: number; name: string; scenes: string[] }> = {
  'uuid-jane': { num: 42, name: 'Jane Example', scenes: ['j-1', 'j-2'] },
  'uuid-mary': { num: 43, name: 'Mary Example', scenes: ['m-1'] },
};
const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  if (url.pathname.startsWith('/poster/')) {
    posterHits++;
    if (posterGate) await posterGate.wait;
    res.setHeader('content-type', 'image/jpeg');
    return res.end(JPEG);
  }
  res.setHeader('content-type', 'application/json');
  const m = /^\/performers\/([^/]+)(\/scenes)?$/.exec(url.pathname);
  const p = m ? PERFORMERS[m[1]] : undefined;
  if (m && p && !m[2]) {
    if (performerGate && performerGate.id === m[1]) await performerGate.gate.wait;
    return res.end(JSON.stringify({ data: { id: m[1], _id: p.num, slug: m[1], name: p.name, image: `http://127.0.0.1:${stubPort}/poster/${m[1]}-main.jpg`, extras: { gender: 'FEMALE' } } }));
  }
  if (m && p && m[2]) {
    if (scenesGate) await scenesGate.wait;
    return res.end(JSON.stringify({ data: p.scenes.map((id) => work(id, `Scene ${id}`)), meta: { total: p.scenes.length, last_page: 1, current_page: 1, per_page: 25 } }));
  }
  if (url.pathname === '/movies') return res.end(JSON.stringify({ data: [], meta: { total: 0, last_page: 1, current_page: 1, per_page: 25 } }));
  res.statusCode = 404;
  res.end('{}');
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
stubPort = (stub.address() as any).port;
process.env.TPDB_API_BASE = `http://127.0.0.1:${stubPort}`;

const { db } = await import('../db/index.js');
const { posts } = await import('../routes/posts.js');
const { creators } = await import('../routes/creators.js');
const { setAdultUnlock } = await import('../auth.js');
const { runImport, scanImportDir, removeVettedLeftover, fileIdentity, putBack } = await import('../jobs/importer.js');
const { runUnstackSweep } = await import('../jobs/maintenance.js');
const { cacheWorksImages, sweepOrphanImageFiles } = await import('../media/workImages.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};
const logs: string[] = [];
const ctx = { log: (m: string) => logs.push(m), stopped: () => false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await sleep(25);
  return ok();
};

db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, permissions, created_at) VALUES (1, 'admin', 'Admin', 'x', 'admin', '[]', ?)").run(Date.now());
const app = express();
app.use(cookieParser());
app.use(express.json());
app.use((req, _res, next) => {
  (req as any).user = { id: 1, username: 'admin', display_name: 'Admin', role: 'admin', permissions: [], has_pin: false };
  next();
});
app.use('/api', posts);
app.use('/api', creators);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(err?.status || 500).json({ error: err?.message || 'error' });
});
const srv = app.listen(0);
const port = (srv.address() as any).port;
let adult = '';
setAdultUnlock({ cookie: (name: string, value: string) => (adult = `${name}=${value}`) } as any, 1);
const call = async (method: string, url: string, body?: unknown) => {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'content-type': 'application/json', cookie: adult }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const j: any = await res.json().catch(() => null);
  return { status: res.status, j };
};

const NOW = 1_700_000_000_000;
const mkCreator = (handle: string, opts: { audience?: string; adult?: number } = {}) =>
  Number(db.prepare('INSERT INTO creators (handle, created_at, audience, adult) VALUES (?, ?, ?, ?)').run(handle, NOW, opts.audience ?? 'unknown', opts.adult ?? 0).lastInsertRowid);
let seq = 0;
const mkPost = (creatorId: number, n: number, opts: { audience?: string; sourceKey?: string | null; uploaderId?: number | null } = {}) => {
  const pid = Number(
    db
      .prepare('INSERT INTO posts (creator_id, uploader_id, caption, created_at, imported_at, source_key, adult, audience) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
      .run(creatorId, opts.uploaderId ?? null, '', NOW, NOW, opts.sourceKey ?? null, opts.audience ?? 'unknown').lastInsertRowid,
  );
  const ins = db.prepare("INSERT INTO media (post_id, position, kind, mime, path, size, sha256, created_at) VALUES (?, ?, 'image', 'image/png', ?, 1, ?, ?)");
  for (let i = 0; i < n; i++) {
    seq++;
    ins.run(pid, i, `x/f${seq}.png`, `sha-${seq}`, NOW);
  }
  return pid;
};
const post = (id: number) => db.prepare('SELECT * FROM posts WHERE id = ?').get(id) as any;
const mediaCount = (id: number) => db.prepare('SELECT COUNT(*) FROM media WHERE post_id = ?').pluck().get(id) as number;

// --- (1) Stack keeps the Review hold ----------------------------------------------
const gen = mkCreator('general.creator', { audience: 'general' });
{
  const into = mkPost(gen, 1, { audience: 'unknown' }); // shown as general through its creator
  const held = mkPost(gen, 1, { audience: 'review' });
  const r = await call('POST', '/api/posts-merge', { into, from: [held] });
  expect('stacking a held post into an unclassified post of a general creator answers 200', r.status === 200);
  expect('the stack is held for review, not shown through the creator', post(into).audience === 'review' && mediaCount(into) === 2);

  const into2 = mkPost(gen, 1, { audience: 'general' });
  const held2 = mkPost(gen, 1, { audience: 'review' });
  await call('POST', '/api/posts-merge', { into: into2, from: [held2] });
  expect('a general target that takes a held post is held for review', post(into2).audience === 'review');

  const into3 = mkPost(gen, 1, { audience: 'unknown' });
  const plain = mkPost(gen, 1, { audience: 'unknown' });
  await call('POST', '/api/posts-merge', { into: into3, from: [plain] });
  expect('two unclassified posts stack without being held', post(into3).audience === 'unknown');

  const into4 = mkPost(gen, 1, { audience: 'review' });
  const general = mkPost(gen, 1, { audience: 'general' });
  await call('POST', '/api/posts-merge', { into: into4, from: [general] });
  expect('a held target stays held when a general post is added', post(into4).audience === 'review');
}

// --- (3) The sweep leaves albums made by hand alone -------------------------------
{
  const c = mkCreator('album.maker');
  const album = mkPost(c, 6);
  const more = mkPost(c, 6);
  const r = await call('POST', '/api/posts-merge', { into: album, from: [more] });
  expect('a 12-item stack is built by hand', r.status === 200 && mediaCount(album) === 12 && post(album).manual_stack === 1);
  const uploaded = mkPost(c, 12, { uploaderId: 1 });
  const legacy = mkPost(c, 12);
  const keyed = mkPost(c, 12, { sourceKey: 'ig:abc' });
  const summary = await runUnstackSweep(ctx);
  console.log('sweep:', summary);
  expect('the sweep does not split the hand-built stack', mediaCount(album) === 12);
  expect('the sweep does not split an uploaded album', mediaCount(uploaded) === 12);
  expect('the sweep still splits an old folder-import stack', mediaCount(legacy) === 1);
  expect('the sweep still leaves keyed carousels alone', mediaCount(keyed) === 12);
  // A stack that is marked by hand after the sweep selected it, before its turn.
  const late = mkPost(c, 12);
  let marked = false;
  const racing = {
    log: ctx.log,
    stopped: () => {
      if (!marked) db.prepare('UPDATE posts SET manual_stack = 1 WHERE id = ?').run(late);
      marked = true;
      return false;
    },
  };
  await runUnstackSweep(racing);
  expect('a stack marked by hand after the selection is not split', marked && mediaCount(late) === 12);
  expect('and the skip is explained in the log', logs.some((l) => l.includes(`Post ${late} not unstacked`)));
  const byHand = await call('POST', `/api/posts/${album}/unstack`);
  expect('unstacking the album by hand still works', byHand.status === 200 && mediaCount(album) === 1);
}

// --- (2) Import cleanup --------------------------------------------------------------
{
  const png = (color: string) => sharp({ create: { width: 48, height: 48, channels: 3, background: color } }).png().toBuffer();
  const drop = (rel: string, data: Buffer | string, ageMs = 0) => {
    const abs = path.join(imp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
    if (ageMs) {
      const t = new Date(Date.now() - ageMs);
      fs.utimesSync(abs, t, t);
    }
  };
  const DAY = 86_400_000;
  drop('cleana/one.png', await png('#111'));
  drop('cleana/notes.xyz', 'stray');
  drop('cleana/old-orphan.json', '{"x":1}', 2 * DAY);
  drop('hidden/one.png', await png('#222'));
  drop('hidden/.incoming.png.Ab12Cd', 'a transfer in progress');
  drop('sidecarfirst/one.png', await png('#333'));
  drop('sidecarfirst/two.json', JSON.stringify({ post_key: 'test:later', media_index: 0 }));
  drop('deep/one.png', await png('#444'));
  drop('deep/a/b/c/unseen.dat', 'below the depth the scan walks');
  const summary = await runImport(ctx);
  console.log('import:', summary);
  const imported = (h: string) => (db.prepare('SELECT COUNT(*) FROM posts p JOIN creators c ON c.id = p.creator_id WHERE c.handle = ?').pluck().get(h) as number) === 1;
  expect('all four folders imported their media', ['cleana', 'hidden', 'sidecarfirst', 'deep'].every(imported));
  expect('a handled folder with stray and old leftovers is still removed', !fs.existsSync(path.join(imp, 'cleana')));
  expect('the removed leftovers are named in the log', logs.some((l) => l.includes('cleana') && l.includes('notes.xyz') && l.includes('old-orphan.json')));
  expect('a hidden in-progress file is not deleted', fs.existsSync(path.join(imp, 'hidden', '.incoming.png.Ab12Cd')));
  expect('a fresh sidecar waiting for its media is not deleted', fs.existsSync(path.join(imp, 'sidecarfirst', 'two.json')));
  expect('a file below the scan depth is not deleted', fs.existsSync(path.join(imp, 'deep', 'a', 'b', 'c', 'unseen.dat')));
  expect('a kept folder is explained in the log', logs.some((l) => l.startsWith('Kept import folder sidecarfirst')) && logs.some((l) => l.startsWith('Kept import folder deep')));
  // The media arrives: the waiting sidecar is used, and the folder goes.
  drop('sidecarfirst/two.png', await png('#555'));
  await runImport(ctx);
  expect('the late media is imported with its sidecar key', (db.prepare("SELECT COUNT(*) FROM posts WHERE source_key = 'grabbit:test:later'").pluck().get() as number) === 1);
  expect('the folder is removed once everything in it was handled', !fs.existsSync(path.join(imp, 'sidecarfirst')));

  // A producer swaps a leftover for a new file of the same size and time
  // after the scan, while the run is still going.
  drop('racea/one.png', await png('#666'));
  drop('racea/notes.xyz', 'stray', 2 * DAY);
  const noteAbs = path.join(imp, 'racea', 'notes.xyz');
  const noteStat = fs.statSync(noteAbs);
  let swapped = false;
  const swapping = {
    log: ctx.log,
    stopped: () => {
      if (!swapped && !fs.existsSync(path.join(imp, 'racea', 'one.png'))) {
        swapped = true;
        fs.renameSync(noteAbs, path.join(T, 'notes.old'));
        fs.writeFileSync(noteAbs, 'fresh');
        fs.utimesSync(noteAbs, noteStat.atime, noteStat.mtime);
      }
      return false;
    },
  };
  await runImport(swapping);
  expect('a leftover swapped after the scan (same size and time) is not deleted', swapped && fs.existsSync(noteAbs) && fs.readFileSync(noteAbs, 'utf8') === 'fresh');
  expect('and its folder is kept and explained', logs.some((l) => l.startsWith('Kept import folder racea')));

  // A leftover replaced while the scan waits for its change time to settle:
  // what the scan records is the replacement, and it carries no identity.
  drop('settle/late.xyz', 'old', 2 * DAY);
  const lateAbs = path.join(imp, 'settle', 'late.xyz');
  // The swap happens right after the scan's first look at the file.
  const realLstat = fs.promises.lstat;
  let looks = 0;
  (fs.promises as any).lstat = async (p: fs.PathLike, o?: any) => {
    // Touched just before the first look, so the scan finds a change time
    // of this very moment whatever it walked before.
    if (p === lateAbs && looks === 0) fs.utimesSync(lateAbs, new Date(Date.now() - 2 * DAY), new Date(Date.now() - 2 * DAY));
    const r = await (realLstat as any)(p, o);
    if (p === lateAbs && looks++ === 0) {
      fs.renameSync(lateAbs, path.join(T, 'late.old'));
      fs.writeFileSync(lateAbs, 'a newer and longer file');
    }
    return r;
  };
  let lateSeen: Awaited<ReturnType<typeof scanImportDir>>[number] | undefined;
  try {
    lateSeen = (await scanImportDir()).find((f) => f.abs === lateAbs);
  } finally {
    (fs.promises as any).lstat = realLstat;
  }
  expect('the scan looked twice at a file changed a moment ago', looks === 2);
  expect('a file replaced during the settle wait is recorded as the replacement', !!lateSeen && lateSeen.size === 'a newer and longer file'.length && Date.now() - lateSeen.mtime < 5000);
  expect('and gets no identity, so the cleanup cannot delete it', !!lateSeen && lateSeen.id === undefined && (await removeVettedLeftover(imp, lateAbs, lateSeen)).deleted === false && fs.existsSync(lateAbs));
  fs.rmSync(path.join(imp, 'settle'), { recursive: true });

  // The delete itself: only the scanned file goes, by a private name.
  const seenOf = (abs: string) => {
    const st = fs.statSync(abs);
    return { rel: path.relative(imp, abs), abs, size: st.size, mtime: st.mtimeMs, id: fileIdentity(fs.lstatSync(abs, { bigint: true })), young: false };
  };
  drop('raceb/keep.xyz', 'first', 2 * DAY);
  const keepAbs = path.join(imp, 'raceb', 'keep.xyz');
  const seenFirst = seenOf(keepAbs);
  const firstStat = fs.statSync(keepAbs);
  // Deleted and written again: same name, size and modification time, and
  // (where the filesystem reuses the number, as ext4 does) the same inode.
  await sleep(120); // past the change-time tick, as the scan's settle wait guarantees
  fs.unlinkSync(keepAbs);
  fs.writeFileSync(keepAbs, 'again');
  fs.utimesSync(keepAbs, firstStat.atime, firstStat.mtime);
  const again = fs.statSync(keepAbs);
  console.log('recreated file reuses the inode:', again.ino === firstStat.ino, '/ same size and mtime:', again.size === firstStat.size && again.mtimeMs === firstStat.mtimeMs);
  const refused = await removeVettedLeftover(imp, keepAbs, seenFirst);
  expect('the delete refuses a file deleted and written again under the scanned name', refused.deleted === false && fs.readFileSync(keepAbs, 'utf8') === 'again');
  // Renamed away and replaced: another inode under the scanned name.
  const seenAgain = seenOf(keepAbs);
  fs.renameSync(keepAbs, path.join(T, 'keep.old'));
  fs.writeFileSync(keepAbs, 'third');
  fs.utimesSync(keepAbs, firstStat.atime, firstStat.mtime);
  const refused2 = await removeVettedLeftover(imp, keepAbs, seenAgain);
  expect('the delete refuses a file that replaced the scanned one', refused2.deleted === false && fs.readFileSync(keepAbs, 'utf8') === 'third');
  const gone = await removeVettedLeftover(imp, keepAbs, seenOf(keepAbs));
  expect('the delete removes the scanned file', gone.deleted === true && !fs.existsSync(keepAbs));
  const missing = await removeVettedLeftover(imp, keepAbs, seenFirst);
  expect('the delete of a file that left reports nothing deleted', missing.deleted === false);
  fs.mkdirSync(keepAbs);
  const asDir = await removeVettedLeftover(imp, keepAbs, seenFirst);
  expect('a folder under the scanned name is left alone', asDir.deleted === false && fs.statSync(keepAbs).isDirectory());
  // Putting back something that was moved by mistake never overwrites.
  fs.rmdirSync(keepAbs);
  const held = path.join(T, 'held');
  fs.writeFileSync(held, 'moved');
  const back1 = await putBack(held, keepAbs, false, imp);
  expect('a moved file returns to its own free name', fs.readFileSync(keepAbs, 'utf8') === 'moved' && !fs.existsSync(held) && back1.includes('left in place'));
  fs.writeFileSync(held, 'moved again');
  const back2 = await putBack(held, keepAbs, false, imp);
  const recovered = path.join(imp, 'raceb', 'keep_recovered1.xyz');
  expect('with its name taken it returns beside it, overwriting nothing', fs.readFileSync(keepAbs, 'utf8') === 'moved' && fs.readFileSync(recovered, 'utf8') === 'moved again' && back2.includes('keep_recovered1.xyz'));
  fs.mkdirSync(held);
  fs.writeFileSync(path.join(held, 'inner.txt'), 'x');
  const back3 = await putBack(held, keepAbs, true, imp);
  expect('a moved folder returns beside the taken names with its content', fs.existsSync(path.join(imp, 'raceb', 'keep_recovered2.xyz', 'inner.txt')) && fs.readFileSync(keepAbs, 'utf8') === 'moved' && back3.includes('keep_recovered2.xyz'));
  expect('the private cleanup folder holds nothing afterwards', !fs.existsSync(path.join(imp, '.cleanup')));
}

// --- (4) Changing the linked performer drops the old filmography -----------------------
const pfFiles = (prefix: string) => (fs.existsSync(pfDir) ? fs.readdirSync(pfDir).filter((f) => f.startsWith(prefix)) : []);
const works = (c: number) => db.prepare('SELECT * FROM creator_performer_works WHERE creator_id = ? ORDER BY work_id').all(c) as any[];
const workPaths = (c: number) => works(c).flatMap((w) => [w.poster_path, w.image_path]).filter(Boolean) as string[];
const cached = (c: number) => works(c).length > 0 && works(c).every((w) => w.poster_path && w.image_path);
const star = mkCreator('star.one', { adult: 1 });
{
  const attach = await call('POST', `/api/creators/${star}/performer`, { tpdbId: 'uuid-jane' });
  expect('attaching the first performer answers 200', attach.status === 200);
  const fetched = await call('POST', `/api/creators/${star}/performer/tpdb/works/fetch`, {});
  expect('her filmography is fetched', fetched.status === 200 && works(star).length === 2);
  // The stub's work pictures are https URLs nothing answers, so the cached
  // state is planted: one file per picture, listed by its row.
  fs.mkdirSync(pfDir, { recursive: true });
  works(star).forEach((w, i) => {
    for (const [col, n] of [['poster_path', 0], ['image_path', 1]] as const) {
      const name = `w${star}_555_${i * 2 + n}.jpg`;
      fs.writeFileSync(path.join(pfDir, name), JPEG);
      db.prepare(`UPDATE creator_performer_works SET ${col} = ? WHERE creator_id = ? AND work_id = ?`).run(`/m/pf/${name}`, star, w.work_id);
    }
  });
  expect('its pictures are cached', cached(star) && pfFiles(`w${star}_`).length === 4);

  const refresh = await call('POST', `/api/creators/${star}/performer`, { tpdbId: 'uuid-jane' });
  expect('storing the same performer again keeps her filmography', refresh.status === 200 && works(star).length === 2 && pfFiles(`w${star}_`).length === 4);

  const change = await call('POST', `/api/creators/${star}/performer`, { tpdbId: 'uuid-mary' });
  expect('changing the match answers 200', change.status === 200 && change.j?.performer?.tpdb_id === 'uuid-mary');
  expect('the old filmography rows are gone', works(star).length === 0);
  expect('the old filmography pictures are gone', await until(() => pfFiles(`w${star}_`).length === 0));
  const list = await call('GET', `/api/creators/${star}/performer/tpdb/works`);
  expect('the list is empty until the new performer is fetched', list.status === 200 && list.j?.scenes === 0 && list.j?.total === 0);

  // A fetch that was still walking the old performer when the link changed.
  scenesGate = gate();
  const slow = call('POST', `/api/creators/${star}/performer/tpdb/works/fetch`, {}); // walks uuid-mary
  await sleep(150);
  const back = await call('POST', `/api/creators/${star}/performer`, { tpdbId: 'uuid-jane' });
  scenesGate.open();
  scenesGate = null;
  const late = await slow;
  expect('a fetch overtaken by a link change is refused 409', back.status === 200 && late.status === 409);
  expect('and stores none of the other performer\'s works', works(star).length === 0);

  // A refresh that read the old link, answered after a change-match and a fetch.
  await call('POST', `/api/creators/${star}/performer`, { tpdbId: 'uuid-mary' });
  performerGate = { id: 'uuid-mary', gate: gate() };
  const staleRefresh = call('POST', `/api/creators/${star}/performer/refresh`, { source: 'tpdb' }); // reads uuid-mary
  await sleep(150);
  const toJane = await call('POST', `/api/creators/${star}/performer`, { tpdbId: 'uuid-jane' });
  const janeWorks = await call('POST', `/api/creators/${star}/performer/tpdb/works/fetch`, {});
  performerGate.gate.open();
  performerGate = null;
  const staleAnswer = await staleRefresh;
  const linkNow = db.prepare("SELECT tpdb_id FROM creator_performer_meta WHERE creator_id = ? AND source = 'tpdb'").pluck().get(star);
  expect('a refresh overtaken by a change-match is refused 409', toJane.status === 200 && janeWorks.status === 200 && staleAnswer.status === 409);
  expect('the new link and its filmography survive the stale refresh', linkNow === 'uuid-jane' && works(star).length === 2);
  const okRefresh = await call('POST', `/api/creators/${star}/performer/refresh`, { source: 'tpdb' });
  expect('an ordinary refresh still answers 200 and keeps the filmography', okRefresh.status === 200 && works(star).length === 2);

  // Two replacements in the same millisecond are still two generations.
  const realNow = Date.now;
  const frozen = realNow();
  Date.now = () => frozen;
  let first: any, second: any;
  try {
    first = await call('POST', `/api/creators/${star}/performer/tpdb/works/fetch`, {});
    second = await call('POST', `/api/creators/${star}/performer/tpdb/works/fetch`, {});
  } finally {
    Date.now = realNow;
  }
  expect('two fetches in the same millisecond get different stamps', first.status === 200 && second.status === 200 && second.j.fetched_at > first.j.fetched_at);
  expect('and the stored rows carry the newer one', works(star).every((w) => w.fetched_at === second.j.fetched_at));
}

// --- (5) Picture caching ---------------------------------------------------------------------
{
  const c = mkCreator('cache.one', { adult: 1 });
  const ins = db.prepare(
    `INSERT INTO creator_performer_works (creator_id, source, work_id, type, title, date, site_name, url, poster_url, image_url, duration, rating, performers, tags, fetched_at)
     VALUES (?, 'tpdb', ?, 'scene', ?, '2024-05-05', 'Studio', NULL, ?, ?, NULL, NULL, '[]', '[]', ?)`,
  );
  const add = (id: string, stamp: number) => ins.run(c, id, id, `http://127.0.0.1:${stubPort}/poster/${id}.jpg`, `http://127.0.0.1:${stubPort}/poster/${id}-wide.jpg`, stamp);

  // A re-fetch replaces the rows while the first run is downloading.
  add('a-1', 1000);
  add('a-2', 1000);
  posterGate = gate();
  const before = posterHits;
  const run1 = cacheWorksImages(c, 1000);
  await until(() => posterHits > before);
  db.prepare('DELETE FROM creator_performer_works WHERE creator_id = ?').run(c);
  add('b-1', 2000);
  const second = await cacheWorksImages(c, 2000);
  expect('a call during a run returns at once', second === 0);
  posterGate.open();
  posterGate = null;
  const first = await run1;
  expect('the superseded run reports nothing cached', first === 0);
  expect('the newer fetch is cached once the old run ends', await until(() => cached(c)));
  await sleep(100);
  expect('the superseded run stopped after its first picture', posterHits - before <= 4);
  const onDisk = pfFiles(`w${c}_`).sort();
  expect('no file of the superseded run is left behind', onDisk.length === 2 && JSON.stringify(onDisk) === JSON.stringify(workPaths(c).map((p) => p.split('/').pop()).sort()));

  // A second run over the same fetch must not write over the first one's files.
  const sizeOf = (served: string) => fs.statSync(path.join(pfDir, served.split('/').pop()!)).size;
  const b1 = works(c)[0];
  fs.writeFileSync(path.join(pfDir, b1.poster_path.split('/').pop()), Buffer.concat([JPEG, Buffer.from('marker')]));
  add('b-2', 2000);
  const again = await cacheWorksImages(c, 2000);
  expect('a second run over the same fetch caches only what is missing', again === 2 && cached(c));
  expect('it does not overwrite a file the first run stored', sizeOf(b1.poster_path) === JPEG.length + 6 && new Set(workPaths(c)).size === 4);

  // Rows removed mid-run (unlink): the file written last is not left behind.
  db.prepare('DELETE FROM creator_performer_works WHERE creator_id = ?').run(c);
  for (const f of pfFiles(`w${c}_`)) fs.unlinkSync(path.join(pfDir, f));
  add('c-1', 3000);
  posterGate = gate();
  const run3 = cacheWorksImages(c, 3000);
  await sleep(150);
  db.prepare('DELETE FROM creator_performer_works WHERE creator_id = ?').run(c);
  posterGate.open();
  posterGate = null;
  await run3;
  expect('a run whose rows were removed leaves no file', pfFiles(`w${c}_`).length === 0);

  // Two stores of the same link at once.
  const twin = mkCreator('cache.twin', { adult: 1 });
  const [s1, s2] = await Promise.all([
    call('POST', `/api/creators/${twin}/performer`, { tpdbId: 'uuid-mary' }).catch(() => null),
    sleep(5).then(() => call('POST', `/api/creators/${twin}/performer`, { tpdbId: 'uuid-mary' })),
  ]);
  const listed: string[] = JSON.parse((db.prepare("SELECT images FROM creator_performer_meta WHERE creator_id = ? AND source = 'tpdb'").get(twin) as any)?.images || '[]');
  expect('two overlapping stores both answer 200', s1?.status === 200 && s2.status === 200);
  expect('and leave exactly the listed gallery files on disk', listed.length > 0 && JSON.stringify(pfFiles(`p${twin}_`).sort()) === JSON.stringify(listed.map((p) => p.split('/').pop()).sort()));

  // The orphan sweep.
  const old = new Date(Date.now() - 2 * 86_400_000);
  const plant = (name: string, aged: boolean) => {
    fs.writeFileSync(path.join(pfDir, name), JPEG);
    if (aged) fs.utimesSync(path.join(pfDir, name), old, old);
  };
  plant('w999_1_0.jpg', true);
  plant('p999_1_0.jpg', true);
  plant('w999_1_1.jpg.tmp', true);
  plant('w999_2_0.jpg', false);
  plant('unrelated.jpg', true);
  const listedFile = listed[0].split('/').pop()!;
  fs.utimesSync(path.join(pfDir, listedFile), old, old);
  const swept = await sweepOrphanImageFiles();
  expect('the sweep removes old unlisted cache files', swept === 3 && !fs.existsSync(path.join(pfDir, 'w999_1_0.jpg')) && !fs.existsSync(path.join(pfDir, 'p999_1_0.jpg')) && !fs.existsSync(path.join(pfDir, 'w999_1_1.jpg.tmp')));
  expect('the sweep keeps a fresh file, a listed file and a file that is not its own', fs.existsSync(path.join(pfDir, 'w999_2_0.jpg')) && fs.existsSync(path.join(pfDir, listedFile)) && fs.existsSync(path.join(pfDir, 'unrelated.jpg')));
  expect('no temporary file is left in the cache folder', fs.readdirSync(pfDir).every((f) => !f.endsWith('.tmp')));
}

srv.close();
stub.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
