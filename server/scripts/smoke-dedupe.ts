/**
 * Smoke test for Grabbit dedupe v1 (server/routes/dedupe.ts). Runs on a
 * throwaway DATA_DIR and MEDIA_ROOT, never on a real library:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-dedupe.ts
 * IMPORT_DIR is optional; without it the import-redelivery check is skipped.
 * The token file is the script's own: it makes a private temp folder, writes
 * a random token there (0600) and points GRABBIT_DEDUPE_TOKEN_FILE at it
 * before the app is loaded. An inherited GRABBIT_DEDUPE_TOKEN_FILE is ignored,
 * never written or removed, and checked to be untouched at the end.
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import express from 'express';
import sharp from 'sharp';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
// A fresh throwaway folder only: never a library that already has files.
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
if (fs.existsSync(path.join(T, 'media', '_thumbs'))) throw new Error('$T/media must be fresh');
const media = path.join(T, 'media');
// The test writes alice/ itself; one that is already there (or a symlink to
// a real library) is refused before anything is written.
try {
  fs.lstatSync(path.join(media, 'alice'));
  throw new Error('$T/media/alice must not exist before the test');
} catch (e) {
  if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
}
fs.mkdirSync(media, { recursive: true });
fs.mkdirSync(path.join(media, 'alice'));
// Own token file, set before the app is imported. The inherited path (maybe a
// real credential) is only looked at, to prove it was left alone.
const inheritedTokenFile = process.env.GRABBIT_DEDUPE_TOKEN_FILE || null;
const snapshot = (f: string | null) => {
  if (!f) return null;
  try {
    const st = fs.lstatSync(f);
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') : 'nofile'}`;
  } catch {
    return 'absent';
  }
};
const inheritedBefore = snapshot(inheritedTokenFile);
const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'egram-smoke-token-'));
const tokenFile = path.join(tokenDir, 'token');
fs.writeFileSync(tokenFile, crypto.randomBytes(36).toString('base64'), { mode: 0o600, flag: 'wx' });
process.env.GRABBIT_DEDUPE_TOKEN_FILE = tokenFile;
delete process.env.EGRAM_DEDUPE_REBUILD_BUDGET_MS;
delete process.env.EGRAM_DEDUPE_DISCOVERY_PAGE;
const { db } = await import('../db/index.js');
const { mediaIdentity } = await import('../media/files.js');
const { dedupe } = await import('../routes/dedupe.js');
const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#c33' } }).png().toBuffer();
fs.writeFileSync(path.join(media, 'alice/a.png'), png);
fs.writeFileSync(path.join(media, 'alice/b.png'), png);
const now = Date.now();
db.prepare("INSERT INTO creators (id, handle, display_name, created_at) VALUES (1,'alice','Alice',?)").run(now);
db.prepare("INSERT INTO posts (id, creator_id, caption, created_at, imported_at) VALUES (1,1,'first',?,?),(2,1,'second',?,?)").run(now, now, now - 1, now - 1);
const sha = crypto.createHash('sha256').update(png).digest('hex');
db.prepare("INSERT INTO media (id, post_id, kind, mime, path, size, sha256, created_at) VALUES (1,1,'image','image/png','alice/a.png',?,?,?),(2,2,'image','image/png','alice/b.png',?,?,?)").run(png.length, sha, now, png.length, sha + '', now);
const id1 = mediaIdentity({ id: 1, sha256: sha, path: 'alice/a.png', created_at: now });
const put = (rel: string, body = 'x') => { fs.mkdirSync(path.dirname(path.join(media, rel)), { recursive: true }); fs.writeFileSync(path.join(media, rel), body); };
put(`_thumbs/${id1.slice(-2)}/m${id1}_480.webp`, 'current');
put(`_thumbs/01/m1_480.webp`, 'legacy dup');
put(`_thumbs/09/m9_480.webp`, 'legacy no row');
put(`_thumbs/ab/m7-0123456789ab_480.webp`, 'stale');
put(`_thumbs/ab/m7-0123456789ab_480.webp.123.tmp`, 'fresh tmp');
put(`_thumbs/ab/old.webp.55.tmp`, 'old tmp');
fs.utimesSync(path.join(media, '_thumbs/ab/old.webp.55.tmp'), new Date(now - 7200e3), new Date(now - 7200e3));
put(`_thumbs/ab/README`, 'other');
const app = express();
app.use('/api/dedupe/v1', dedupe);
const srv = app.listen(0);
const port = (srv.address() as any).port;
const TOK = fs.readFileSync(tokenFile, 'utf8').trim();
const call = async (method: string, route: string, body?: unknown, tok: string | null = TOK) => {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (tok) h['x-grabbit-dedupe-token'] = tok;
  const res = await fetch(`http://127.0.0.1:${port}/api/dedupe/v1/${route}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const j: any = await res.json();
  console.log(method, route, res.status, JSON.stringify(j).slice(0, 400));
  return Object.assign(j, { status: res.status });
};
let failed = 0;
const expect = (name: string, ok: boolean) => { console.log(ok ? 'PASS' : 'FAIL', name); if (!ok) failed++; };
const exists = (rel: string) => fs.existsSync(path.join(media, rel));
const currentThumb = `_thumbs/${id1.slice(-2)}/m${id1}_480.webp`;
// Extra stale thumbnails, so one clean cannot take them all.
for (let i = 0; i < 120; i++) put(`_thumbs/cd/m${5000 + i}-0123456789ab_480.webp`, 'stale bulk');
expect('no token: 401', (await call('GET', 'cache', undefined, null)).status === 401);
expect('wrong token: 401', (await call('GET', 'cache', undefined, 'y'.repeat(40))).status === 401);
expect('unknown route: 404', (await call('GET', 'nope')).status === 404);
const bad = await fetch(`http://127.0.0.1:${port}/api/dedupe/v1/lookup`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-grabbit-dedupe-token': TOK }, body: '{not json' });
expect('bad JSON: 400', bad.status === 400);
const unauthBig = await fetch(`http://127.0.0.1:${port}/api/dedupe/v1/lookup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(2_000_000) });
expect('unauthenticated body is never parsed: 401, not 413', unauthBig.status === 401);
await call('GET', 'cache');
const lk = await call('POST', 'lookup', { paths: ['alice/a.png', currentThumb, '_thumbs/01/m1_480.webp', 'alice/none.png'] });
expect('lookup: post and current thumbnail found', lk.items?.[0]?.refs?.length === 1 && lk.items?.[1]?.role === 'thumbnail');
expect('lookup refuses ..', (await call('POST', 'lookup', { paths: ['../etc/passwd'] })).status === 400);
expect('a GRABBIT_DEDUPE_TOKEN env value is not a key', (await call('GET', 'cache', undefined, 'e'.repeat(40))).status === 401);
const dry = await call('POST', 'cache/clean', {});
expect('clean is a dry run by default', dry.dryRun === true && exists('_thumbs/01/m1_480.webp'));
expect('dry run names the 100-file batch', dry.nextBatch?.files === 100 && dry.files > 100);
await call('POST', 'cache/rebuild', {});
const c1 = await call('POST', 'cache/clean', { dryRun: false });
expect('one clean removes at most 100', c1.files === 100 && c1.remaining > 0);
expect('current thumbnail survives', exists(currentThumb));
let rounds = 0;
while (rounds++ < 5 && (await call('POST', 'cache/clean', { dryRun: false })).remaining > 0);
expect('repeated cleans finish', !exists('_thumbs/01/m1_480.webp') && !exists('_thumbs/ab/m7-0123456789ab_480.webp'));
expect('fresh tmp and foreign files stay', exists('_thumbs/ab/m7-0123456789ab_480.webp.123.tmp') && exists('_thumbs/ab/README'));
expect('current thumbnail still there', exists(currentThumb));
await call('POST', 'cache/rebuild', { dryRun: false });
await call('GET', 'cache');
console.log(execList());
// A _thumbs that is a symlink: the rebuild refuses and writes nothing there.
const elsewhere = path.join(T, 'elsewhere');
fs.mkdirSync(elsewhere);
fs.renameSync(path.join(media, '_thumbs'), path.join(media, '_thumbs.real'));
fs.symlinkSync(elsewhere, path.join(media, '_thumbs'));
const rb = await call('POST', 'cache/rebuild', { dryRun: false });
expect('rebuild refuses a symlinked _thumbs', rb.status === 409 && fs.readdirSync(elsewhere).length === 0);
const cl = await call('POST', 'cache/clean', { dryRun: false });
expect('clean finds nothing through a symlinked _thumbs', cl.files === 0 && fs.readdirSync(elsewhere).length === 0);
fs.unlinkSync(path.join(media, '_thumbs'));
fs.renameSync(path.join(media, '_thumbs.real'), path.join(media, '_thumbs'));
// Rebuild writes through a fresh, exclusively created temp file: a symlink
// planted at the old predictable temp name is not followed.
const victim = path.join(T, 'victim.txt');
fs.writeFileSync(victim, 'victim');
const extra = 60;
for (let i = 0; i < extra; i++) {
  const id = 10 + i;
  fs.writeFileSync(path.join(media, `alice/p${id}.png`), png);
  db.prepare("INSERT INTO posts (id, creator_id, caption, created_at, imported_at) VALUES (?,1,'extra',?,?)").run(id, now + 1000 + i, now);
  db.prepare("INSERT INTO media (id, post_id, kind, mime, path, size, sha256, created_at) VALUES (?,?,'image','image/png',?,?,?,?)").run(id, id, `alice/p${id}.png`, png.length, sha, now);
}
const id10 = mediaIdentity({ id: 10, sha256: sha, path: 'alice/p10.png', created_at: now });
const out10 = `_thumbs/${`m${id10}`.slice(-2).padStart(2, '0')}/m${id10}_480.webp`;
fs.mkdirSync(path.dirname(path.join(media, out10)), { recursive: true });
fs.symlinkSync(victim, path.join(media, `${out10}.${process.pid}.tmp`));
// The budget counts from the request's arrival and covers discovery: with
// none left, the call reads one page, makes nothing and hands out a cursor.
process.env.EGRAM_DEDUPE_REBUILD_BUDGET_MS = '0';
const none = await call('POST', 'cache/rebuild', { dryRun: false });
expect('zero budget: makes nothing, answers a cursor', none.status === 200 && none.stoppedEarly === true && none.stopReason === 'time' && none.made === 0 && none.remaining > 0 && typeof none.cursor === 'string');
// Round 6: discovery checks the deadline inside a page too. With no time left
// it looks at one batch of 16 names (of a 500-row page) and hands back the
// cursor of the first row it did not look at.
expect('zero budget: stops inside the page after one batch', none.discoveryIncomplete === true && none.missing > 0 && none.missing <= 16);
// A small time budget: the call answers with part of the work and says how
// much is left. The walk's own time varies, so grow the budget until a call
// gets past discovery.
let part: any = null;
for (const ms of [20, 40, 80, 160, 320]) {
  process.env.EGRAM_DEDUPE_REBUILD_BUDGET_MS = String(ms);
  part = await call('POST', 'cache/rebuild', { dryRun: false });
  if (!part.discoveryIncomplete) break;
}
expect('small budget: partial rebuild with remaining', part.status === 200 && part.discoveryIncomplete === false && part.stoppedEarly === true && part.stopReason === 'time' && part.remaining > 0 && part.made < extra && part.remaining === part.missing - part.inProgress && part.skipped === 0 && typeof part.cursor === 'string');
delete process.env.EGRAM_DEDUPE_REBUILD_BUDGET_MS;
// Rebuild until the cursor runs out, sending it back verbatim.
const rebuildAll = async () => {
  let x: any = { cursor: null };
  let rounds = 0;
  do x = await call('POST', 'cache/rebuild', { dryRun: false, cursor: x.cursor });
  while (x.cursor !== null && x.status === 200 && rounds++ < 20);
  return x;
};
const all = await rebuildAll();
expect('repeated rebuilds finish', all.cursor === null && all.remaining === 0 && all.discoveryIncomplete === false);
const out10St = fs.lstatSync(path.join(media, out10));
expect('symlink at the old temp name not followed', fs.readFileSync(victim, 'utf8') === 'victim' && out10St.isFile() && !out10St.isSymbolicLink());
expect('no temp files left by rebuild', !execList().split('\n').some((f) => /\.webp\.\d+-[0-9a-f]{16}\.tmp$/.test(f)));
// A broken file at the head of the list fails once, is then skipped for 30
// minutes, and does not hold back the healthy media behind it.
const addMedia = (id: number, rel: string, body: Buffer | string, createdAt: number) => {
  fs.writeFileSync(path.join(media, rel), body);
  db.prepare("INSERT INTO posts (id, creator_id, caption, created_at, imported_at) VALUES (?,1,'extra',?,?)").run(id, createdAt, now);
  db.prepare("INSERT INTO media (id, post_id, kind, mime, path, size, sha256, created_at) VALUES (?,?,'image','image/png',?,?,?,?)").run(id, id, rel, Buffer.byteLength(body), crypto.createHash('sha256').update(body).digest('hex'), now);
};
addMedia(200, 'alice/bad.png', 'not an image', now + 100_000);
const f1 = await call('POST', 'cache/rebuild', { dryRun: false });
expect('broken file fails and is listed', f1.failed === 1 && f1.made === 0 && f1.failures?.some((f: any) => f.id === 200 && typeof f.error === 'string') && f1.missing === 1 && f1.remaining === 0 && f1.stoppedEarly === false);
addMedia(201, 'alice/p201.png', png, now + 50_000);
const f2 = await call('POST', 'cache/rebuild', { dryRun: false });
expect('failed file skipped on the next call, healthy one behind it made', f2.skipped === 1 && f2.failed === 0 && f2.made === 1 && f2.missing === 1 && f2.remaining === 0);
const fd = await call('POST', 'cache/rebuild', {});
expect('dry run counts the skipped file', fd.dryRun === true && fd.missing === 1 && fd.skipped === 1 && fd.limit === 0);
const f3 = await call('POST', 'cache/rebuild', { dryRun: false, retryFailed: true });
expect('retryFailed tries it again', f3.skipped === 0 && f3.failed === 1 && f3.made === 0 && f3.remaining === 0);
fs.writeFileSync(path.join(media, 'alice/bad.png'), png);
const f4 = await call('POST', 'cache/rebuild', { dryRun: false });
expect('fixed file stays skipped without retryFailed', f4.skipped === 1 && f4.made === 0 && f4.remaining === 0);
const f5 = await call('POST', 'cache/rebuild', { dryRun: false, retryFailed: true });
expect('retryFailed makes it once fixed', f5.made === 1 && f5.skipped === 0 && f5.missing === 0 && f5.remaining === 0 && !f5.failures?.some((f: any) => f.id === 200) && f5.cursor === null);
// A cursor is only one this app handed out.
for (const c of ['x', 'v1.0', 'v1.01', 'v2.5', 5, 'v1.99999999999999999', { below: 5 }]) {
  expect(`bad cursor ${JSON.stringify(c)}: 400`, (await call('POST', 'cache/rebuild', { dryRun: false, cursor: c })).status === 400);
}
// Discovery runs out of time part way: the newest page has every thumbnail,
// the missing ones are further down. The cursor carries the next call there.
for (let id = 300; id < 305; id++) addMedia(id, `alice/p${id}.png`, png, now + 200_000 + id);
expect('newest page made first', (await rebuildAll()).cursor === null);
for (let id = 250; id < 253; id++) addMedia(id, `alice/p${id}.png`, png, now + 150_000 + id);
process.env.EGRAM_DEDUPE_DISCOVERY_PAGE = '5';
process.env.EGRAM_DEDUPE_REBUILD_BUDGET_MS = '0';
const d1 = await call('POST', 'cache/rebuild', { dryRun: false });
expect('time out mid-discovery: nothing found yet, cursor handed out', d1.status === 200 && d1.made === 0 && d1.missing === 0 && d1.discoveryIncomplete === true && d1.stopReason === 'time' && typeof d1.cursor === 'string');
const dd = await call('POST', 'cache/rebuild', { cursor: d1.cursor });
expect('dry run takes the cursor too', dd.status === 200 && dd.dryRun === true && typeof dd.missing === 'number');
delete process.env.EGRAM_DEDUPE_REBUILD_BUDGET_MS;
const d2 = await call('POST', 'cache/rebuild', { dryRun: false, cursor: d1.cursor });
expect('the cursor continues discovery and makes the rest', d2.status === 200 && d2.made === 3 && d2.cursor === null && d2.discoveryIncomplete === false);
delete process.env.EGRAM_DEDUPE_DISCOVERY_PAGE;
const d3 = await call('POST', 'cache/rebuild', { dryRun: false });
expect('a fresh pass finds nothing left', d3.made === 0 && d3.missing === 0 && d3.cursor === null);
// A shard that is a symlink is refused at publish time, even when the
// caller did not check it (a view request), and nothing lands behind it.
const { thumbnail } = await import('../media/probe.js');
fs.symlinkSync(elsewhere, path.join(media, '_thumbs/zz'));
let refused = false;
try {
  await thumbnail('alice/a.png', 'image', 'mtestzz');
} catch {
  refused = true;
}
expect('thumbnail refuses a symlinked shard', refused && fs.readdirSync(elsewhere).length === 0);
fs.unlinkSync(path.join(media, '_thumbs/zz'));
// Round 7: a database error after some files were removed answers 200 with
// the exact counts and the error, never a plain refusal.
for (let i = 0; i < 3; i++) put(`_thumbs/ef/m${7000 + i}-0123456789ab_480.webp`, 'stale r7');
const stmtProto = Object.getPrototypeOf(db.prepare('SELECT 1'));
const realGet = stmtProto.get;
let staleSeen = 0;
stmtProto.get = function (this: any, ...args: unknown[]) {
  if (/FROM media WHERE id = \?/.test(this.source) && /^SELECT id, sha256, path, created_at/.test(this.source) && ++staleSeen === 2) {
    throw Object.assign(new Error('SQLITE_IOERR: disk I/O error'), { code: 'SQLITE_IOERR' });
  }
  return realGet.apply(this, args);
};
const partial = await call('POST', 'cache/clean', { dryRun: false });
stmtProto.get = realGet;
expect('clean that fails after an unlink answers 200 with counts and the error', partial.status === 200 && partial.files === 1 && partial.stopReason === 'error' && partial.stoppedEarly === true && partial.errors.some((x: string) => /SQLITE_IOERR/.test(x)));
staleSeen = 0;
stmtProto.get = function (this: any, ...args: unknown[]) {
  if (/^SELECT id, sha256, path, created_at FROM media WHERE id = \?/.test(this.source)) throw Object.assign(new Error('SQLITE_IOERR: disk I/O error'), { code: 'SQLITE_IOERR' });
  return realGet.apply(this, args);
};
const none2 = await call('POST', 'cache/clean', { dryRun: false });
stmtProto.get = realGet;
expect('clean that fails before any unlink is a plain 422', none2.status === 422 && !('mayHaveChanged' in none2) && none2.files === undefined);
const fin = await call('POST', 'cache/clean', { dryRun: false });
expect('clean reports stoppedEarly false when it ran to the end', fin.stoppedEarly === false && fin.stopReason === null);
// Round 8: the final check and the unlink run in the same turn. A media row
// that makes a stale name current again while an unlink is queued must not
// lose its thumbnail: at the moment each file is actually removed, no row
// may claim it.
{
  const fsp = (await import('node:fs/promises')).default;
  const nowTs = Date.now();
  const row = { id: 8800, path: 'alice/r8.png', sha256: crypto.createHash('sha256').update('r8 media').digest('hex'), created_at: nowTs };
  const ident = mediaIdentity(row);
  const rel = `_thumbs/gh/m${ident}_480.webp`;
  put(rel, 'became current');
  const abs = path.join(media, rel);
  let reinserted = false;
  const claimed = () => {
    const r = db.prepare('SELECT id, sha256, path, created_at FROM media WHERE id = ?').get(row.id) as any;
    return Boolean(r && mediaIdentity(r) === ident);
  };
  const violations: string[] = [];
  const realGet2 = stmtProto.get;
  stmtProto.get = function (this: any, ...args: unknown[]) {
    const out = realGet2.apply(this, args);
    if (!reinserted && /^SELECT id, sha256, path, created_at FROM media WHERE id = \?/.test(this.source) && args[0] === row.id) {
      reinserted = true;
      // Another request inserts the row as soon as the event loop is free.
      setImmediate(() => db.prepare("INSERT INTO media (id, post_id, kind, mime, path, size, sha256, created_at) VALUES (?,?,'image','image/png',?,1,?,?)").run(row.id, 1, row.path, row.sha256, row.created_at));
    }
    return out;
  };
  const realU = fs.unlinkSync, realPU = fsp.unlink;
  (fs as any).unlinkSync = (p: fs.PathLike) => { if (path.resolve(String(p)) === abs && claimed()) violations.push('sync'); return realU(p); };
  // A busy worker pool: a queued unlink runs a turn later.
  (fsp as any).unlink = async (p: fs.PathLike) => { await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); if (path.resolve(String(p)) === abs && claimed()) violations.push('async'); return realPU(p); };
  const r8 = await call('POST', 'cache/clean', { dryRun: false });
  stmtProto.get = realGet2;
  (fs as any).unlinkSync = realU;
  (fsp as any).unlink = realPU;
  expect('r8 clean ran over the stale name', r8.status === 200 && reinserted);
  expect('r8 no thumbnail is removed while a row claims it', violations.length === 0 && (fs.existsSync(abs) ? claimed() : true));
  db.prepare('DELETE FROM media WHERE id = ?').run(row.id);
  if (fs.existsSync(abs)) fs.unlinkSync(abs);
}
// --- delete-post / restore / purge -------------------------------------------
// Fresh posts (900+) so the cache checks above cannot interfere. The png
// bytes are reused; every file gets its own path, as in the real library.
const addPost = (id: number, rel: string, opts: { deleted?: boolean; sourceKey?: string; mediaId?: number } = {}) => {
  fs.writeFileSync(path.join(media, rel), png);
  db.prepare('INSERT INTO posts (id, creator_id, caption, created_at, imported_at, source_key, deleted, deleted_at) VALUES (?,1,?,?,?,?,?,?)').run(
    id,
    `del${id}`,
    now + id,
    now,
    opts.sourceKey ?? null,
    opts.deleted ? 1 : 0,
    opts.deleted ? now : null,
  );
  db.prepare("INSERT INTO media (id, post_id, kind, mime, path, size, sha256, created_at) VALUES (?,?,'image','image/png',?,?,?,?)").run(
    opts.mediaId ?? id,
    id,
    rel,
    png.length,
    sha,
    now,
  );
};
const postDeleted = (id: number) => (db.prepare('SELECT deleted FROM posts WHERE id = ?').pluck().get(id) as number | undefined) ?? null;
expect('delete-post without token: 401', (await call('POST', 'delete-post', { path: 'alice/a.png', sha256: sha }, null)).status === 401);
expect('restore without token: 401', (await call('POST', 'restore', { id: 1 }, null)).status === 401);
expect('purge without token: 401', (await call('POST', 'purge', { id: 1 }, null)).status === 401);
// Post 900 gets its own bytes, so the tombstone checks below cannot pass
// merely because another post holds the same png.
const png900 = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#33c' } }).png().toBuffer();
const sha900 = crypto.createHash('sha256').update(png900).digest('hex');
fs.writeFileSync(path.join(media, 'alice/del900.png'), png900);
db.prepare("INSERT INTO posts (id, creator_id, caption, created_at, imported_at, source_key) VALUES (900,1,'del900',?,?, 'ig:del900')").run(now + 900, now);
db.prepare("INSERT INTO media (id, post_id, kind, mime, path, size, sha256, created_at) VALUES (900,900,'image','image/png','alice/del900.png',?,?,?)").run(png900.length, sha900, now);
const del900 = await call('POST', 'delete-post', { path: 'alice/del900.png', sha256: sha900, op: 'op-900' });
expect(
  'delete-post holds the post',
  del900.status === 200 && del900.postId === 900 && del900.bytes === png900.length && typeof del900.uid === 'string' && del900.state === 'held' && postDeleted(900) === 1 && exists('alice/del900.png'),
);
const replay900 = await call('POST', 'delete-post', { path: 'alice/del900.png', sha256: sha900, op: 'op-900' });
expect('same op answers the same entry', replay900.status === 200 && replay900.id === del900.id && replay900.uid === del900.uid);
expect('same op for another file: 409', (await call('POST', 'delete-post', { path: 'alice/a.png', sha256: sha, op: 'op-900' })).status === 409);
const adopt900 = await call('POST', 'delete-post', { path: 'alice/del900.png', sha256: sha900 });
expect('delete-post again adopts the held entry', adopt900.status === 200 && adopt900.id === del900.id && adopt900.alreadyDeleted === false);
const res900 = await call('POST', 'restore', { id: del900.id, uid: del900.uid });
expect('restore un-deletes the post', res900.status === 200 && res900.state === 'restored' && postDeleted(900) === 0 && exists('alice/del900.png'));
expect('purge of a restored (live) post: 409', (await call('POST', 'purge', { id: del900.id, uid: del900.uid })).status === 409);
const re900 = await call('POST', 'delete-post', { path: 'alice/del900.png', sha256: sha900, op: 'op-900' });
expect('delete-post after restore re-holds under the same id', re900.status === 200 && re900.id === del900.id && postDeleted(900) === 1);
const purge900 = await call('POST', 'purge', { id: del900.id, uid: del900.uid });
expect(
  'purge removes post, media row and file',
  purge900.status === 200 &&
    purge900.state === 'purged' &&
    purge900.files === 1 &&
    !exists('alice/del900.png') &&
    postDeleted(900) === null &&
    !db.prepare('SELECT 1 FROM media WHERE id = 900').get(),
);
expect('purge twice answers the purged entry', (await call('POST', 'purge', { id: del900.id })).alreadyPurged === true);
expect('restore after purge: 409', (await call('POST', 'restore', { id: del900.id })).status === 409);
expect('delete-post replay after purge answers the same entry', (await call('POST', 'delete-post', { path: 'alice/del900.png', sha256: sha900, op: 'op-900' })).id === del900.id);
// The purged row is a tombstone: automatic paths must not recreate the post,
// by source key or by bytes, but a manual upload of the same bytes may.
const { createPost } = await import('../library.js');
const redeliver = path.join(T, 'redeliver.png');
fs.writeFileSync(redeliver, png900);
const byKey = await createPost({ author: { creatorId: 1 }, sourceKey: 'ig:del900', files: [{ abs: redeliver, name: 'redeliver.png' }], skipKnown: true });
expect('redelivery of a purged source key creates nothing', byKey.postId === null && fs.existsSync(redeliver));
const bySha = await createPost({ author: { creatorId: 1 }, sourceKey: 'ig:other', files: [{ abs: redeliver, name: 'redeliver.png' }], skipKnown: true });
expect('redelivery of purged bytes creates nothing', bySha.postId === null && fs.existsSync(redeliver));
const manual = await createPost({ author: { creatorId: 1 }, files: [{ abs: redeliver, name: 'redeliver.png' }] });
expect('manual upload of the same bytes still works', manual.postId !== null);
addPost(901, 'alice/del901.png');
const mismatch = await call('POST', 'delete-post', { path: 'alice/del901.png', sha256: '0'.repeat(64) });
expect('sha mismatch: 409 with fix, post untouched', mismatch.status === 409 && typeof mismatch.fix === 'string' && postDeleted(901) === 0);
expect('bad sha256: 400', (await call('POST', 'delete-post', { path: 'alice/del901.png', sha256: 'xyz' })).status === 400);
expect('missing file: 409', (await call('POST', 'delete-post', { path: 'alice/nope.png', sha256: sha })).status === 409);
addPost(902, 'alice/del902a.png');
fs.writeFileSync(path.join(media, 'alice/del902b.png'), png);
db.prepare("INSERT INTO media (id, post_id, kind, mime, path, size, sha256, created_at) VALUES (903,902,'image','image/png','alice/del902b.png',?,?,?)").run(png.length, sha, now);
const multi = await call('POST', 'delete-post', { path: 'alice/del902a.png', sha256: sha });
expect('multi-media post: 409 with fix, post untouched', multi.status === 409 && typeof multi.fix === 'string' && postDeleted(902) === 0);
addPost(904, 'alice/del904.png', { deleted: true });
const del904 = await call('POST', 'delete-post', { path: 'alice/del904.png', sha256: sha });
expect('already soft-deleted post is adopted', del904.status === 200 && del904.alreadyDeleted === true && postDeleted(904) === 1);
expect('restore of the adopted post', (await call('POST', 'restore', { uid: del904.uid })).status === 200 && postDeleted(904) === 0);
expect('purge with a wrong uid: 404', (await call('POST', 'purge', { id: del904.id, uid: 'nope' })).status === 404);
expect('purge of an unknown id: 404', (await call('POST', 'purge', { id: 999999 })).status === 404);
// A post restored in the UI while held must not be purged.
addPost(905, 'alice/del905.png');
const del905 = await call('POST', 'delete-post', { path: 'alice/del905.png', sha256: sha });
db.prepare('UPDATE posts SET deleted = 0, deleted_at = NULL WHERE id = 905').run();
expect('purge after a UI restore: 409, file stays', (await call('POST', 'purge', { id: del905.id })).status === 409 && exists('alice/del905.png'));
expect('restore adopts the UI restore', (await call('POST', 'restore', { id: del905.id })).state === 'restored');
// Orphan files: held, restored and purged the same way, with postId null.
fs.writeFileSync(path.join(media, 'alice/orphan.png'), png);
const orphan = await call('POST', 'delete-post', { path: 'alice/orphan.png', sha256: sha });
expect('orphan file is held', orphan.status === 200 && orphan.postId === null && orphan.orphan === true && exists('alice/orphan.png'));
const orphanPurge = await call('POST', 'purge', { id: orphan.id, uid: orphan.uid });
expect('orphan purge removes the file', orphanPurge.status === 200 && orphanPurge.files === 1 && !exists('alice/orphan.png'));
fs.writeFileSync(path.join(media, 'alice/orphan2.png'), png);
const orphan2 = await call('POST', 'delete-post', { path: 'alice/orphan2.png', sha256: sha });
expect('orphan restore keeps the file', (await call('POST', 'restore', { id: orphan2.id })).status === 200 && exists('alice/orphan2.png'));
expect('orphan purge after restore: 409', (await call('POST', 'purge', { id: orphan2.id })).status === 409 && exists('alice/orphan2.png'));
// Creator pictures, stories and thumbnails are not posts.
fs.mkdirSync(path.join(media, '_avatars'), { recursive: true });
fs.writeFileSync(path.join(media, '_avatars/c1.webp'), png);
db.prepare("UPDATE creators SET avatar_path = '_avatars/c1.webp' WHERE id = 1").run();
const avatarSha = crypto.createHash('sha256').update(png).digest('hex');
expect('creator picture: 409', (await call('POST', 'delete-post', { path: '_avatars/c1.webp', sha256: avatarSha })).status === 409 && exists('_avatars/c1.webp'));
db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (1,'smoke','x',?)").run(now);
fs.mkdirSync(path.join(media, '_stories'), { recursive: true });
fs.writeFileSync(path.join(media, '_stories/s1.png'), png);
db.prepare("INSERT INTO stories (id, user_id, kind, mime, path, created_at, expires_at) VALUES (1,1,'image','image/png','_stories/s1.png',?,?)").run(now, now + 86400000);
expect('story: 409', (await call('POST', 'delete-post', { path: '_stories/s1.png', sha256: avatarSha })).status === 409 && exists('_stories/s1.png'));
expect('thumbnail: 409', (await call('POST', 'delete-post', { path: currentThumb, sha256: avatarSha })).status === 409);
// Import redelivery of a held/purged post: only when the caller gave the
// smoke test a throwaway IMPORT_DIR (see the header), never a real one.
if (process.env.IMPORT_DIR && path.resolve(process.env.IMPORT_DIR).startsWith(path.resolve(T) + path.sep)) {
  const importDir = path.resolve(process.env.IMPORT_DIR);
  fs.mkdirSync(path.join(importDir, 'alice'), { recursive: true });
  // Sidecar naming a purged source key (ig:del900): done, not recreated.
  fs.writeFileSync(path.join(importDir, 'alice/again.png'), png900);
  fs.writeFileSync(path.join(importDir, 'alice/again.json'), JSON.stringify({ source: 'instagram', shortcode: 'del900' }));
  const old = new Date(now - 3600e3);
  fs.utimesSync(path.join(importDir, 'alice/again.png'), old, old);
  fs.utimesSync(path.join(importDir, 'alice/again.json'), old, old);
  const { runImport } = await import('../jobs/importer.js');
  const summary = await runImport({ log: (m: string) => console.log('[import]', m), stopped: () => false });
  console.log('[import]', summary);
  expect(
    'import does not recreate a purged post',
    !db.prepare("SELECT 1 FROM posts WHERE source_key = 'ig:del900'").get() && fs.existsSync(path.join(importDir, '.processed/alice/again.png')),
  );
} else {
  console.log('SKIP import redelivery check (set IMPORT_DIR=$T/import to run it)');
}

// --- survivor (near/exact) delete-post ---------------------------------------
// Fresh posts (910+) with their own bytes: a near duplicate's sha differs
// from the survivor's, an exact one's matches.
const mkPng = (background: string) => sharp({ create: { width: 64, height: 64, channels: 3, background } }).png().toBuffer();
const addPostBytes = (id: number, rel: string, body: Buffer) => {
  const bodySha = crypto.createHash('sha256').update(body).digest('hex');
  fs.writeFileSync(path.join(media, rel), body);
  db.prepare('INSERT INTO posts (id, creator_id, caption, created_at, imported_at) VALUES (?,1,?,?,?)').run(id, `del${id}`, now + id, now);
  db.prepare("INSERT INTO media (id, post_id, kind, mime, path, size, sha256, created_at) VALUES (?,?,'image','image/png',?,?,?,?)").run(id, id, rel, body.length, bodySha, now);
  return bodySha;
};
const png910 = await mkPng('#191');
const sha910 = addPostBytes(910, 'alice/survivor910.png', png910);
const survivor910 = { path: 'alice/survivor910.png', sha256: sha910 };
const png911 = await mkPng('#192');
const sha911 = addPostBytes(911, 'alice/near911.png', png911);
expect('near bytes really differ from the survivor', sha911 !== sha910);
const del911 = await call('POST', 'delete-post', { path: 'alice/near911.png', sha256: sha911, op: 'op-911', survivor: survivor910 });
expect(
  'near delete-post with a survivor holds the victim and names the survivor',
  del911.status === 200 && del911.state === 'held' && del911.survivor?.path === survivor910.path && del911.survivor?.sha256 === sha910 && postDeleted(911) === 1 && postDeleted(910) === 0,
);
expect(
  'op replay with another survivor: 409',
  (await call('POST', 'delete-post', { path: 'alice/near911.png', sha256: sha911, op: 'op-911', survivor: { path: 'alice/a.png', sha256: sha } })).status === 409,
);
expect('op replay with the same survivor answers the same entry', (await call('POST', 'delete-post', { path: 'alice/near911.png', sha256: sha911, op: 'op-911', survivor: survivor910 })).id === del911.id);
const purge911 = await call('POST', 'purge', { id: del911.id, uid: del911.uid });
expect(
  'near purge removes the victim, the survivor stays live',
  purge911.status === 200 && purge911.state === 'purged' && !exists('alice/near911.png') && exists('alice/survivor910.png') && postDeleted(910) === 0,
);
// A survivor that is not a live post, or does not hash as named, refuses
// the delete before anything is held.
const sha912 = addPostBytes(912, 'alice/near912.png', await mkPng('#193'));
const sha913 = addPostBytes(913, 'alice/dead913.png', await mkPng('#194'));
db.prepare('UPDATE posts SET deleted = 1, deleted_at = ? WHERE id = 913').run(now);
const deadSurvivor = await call('POST', 'delete-post', { path: 'alice/near912.png', sha256: sha912, survivor: { path: 'alice/dead913.png', sha256: sha913 } });
expect('delete-post with a deleted survivor post: 409, victim untouched', deadSurvivor.status === 409 && typeof deadSurvivor.fix === 'string' && postDeleted(912) === 0);
expect(
  'delete-post with a survivor sha mismatch: 409, victim untouched',
  (await call('POST', 'delete-post', { path: 'alice/near912.png', sha256: sha912, survivor: { path: survivor910.path, sha256: '0'.repeat(64) } })).status === 409 && postDeleted(912) === 0,
);
expect(
  'delete-post naming itself as survivor: 409',
  (await call('POST', 'delete-post', { path: 'alice/near912.png', sha256: sha912, survivor: { path: 'alice/near912.png', sha256: sha912 } })).status === 409 && postDeleted(912) === 0,
);
// Purge re-verifies the survivor: dead or gone means 409 and still held.
const sha915 = addPostBytes(915, 'alice/survivor915.png', await mkPng('#195'));
const sha914 = addPostBytes(914, 'alice/near914.png', await mkPng('#196'));
const del914 = await call('POST', 'delete-post', { path: 'alice/near914.png', sha256: sha914, survivor: { path: 'alice/survivor915.png', sha256: sha915 } });
expect('delete-post for the purge-refusal checks holds', del914.status === 200 && postDeleted(914) === 1);
db.prepare('UPDATE posts SET deleted = 1, deleted_at = ? WHERE id = 915').run(now);
expect(
  'purge with a deleted survivor post: 409, entry stays held',
  (await call('POST', 'purge', { id: del914.id })).status === 409 && exists('alice/near914.png') && db.prepare('SELECT state FROM dedupe_deletes WHERE id = ?').pluck().get(del914.id) === 'held',
);
db.prepare('UPDATE posts SET deleted = 0, deleted_at = NULL WHERE id = 915').run();
const survivor915Bytes = fs.readFileSync(path.join(media, 'alice/survivor915.png'));
fs.unlinkSync(path.join(media, 'alice/survivor915.png'));
expect('purge with the survivor file gone: 409, entry stays held', (await call('POST', 'purge', { id: del914.id })).status === 409 && exists('alice/near914.png'));
fs.writeFileSync(path.join(media, 'alice/survivor915.png'), survivor915Bytes);
expect('purge once the survivor is back', (await call('POST', 'purge', { id: del914.id })).status === 200 && !exists('alice/near914.png') && postDeleted(915) === 0);
// Adopting a held entry may add a verified survivor it did not have.
const sha916 = addPostBytes(916, 'alice/near916.png', await mkPng('#197'));
const del916 = await call('POST', 'delete-post', { path: 'alice/near916.png', sha256: sha916 });
const adopt916 = await call('POST', 'delete-post', { path: 'alice/near916.png', sha256: sha916, survivor: survivor910 });
expect(
  'adopting a held entry stores the survivor',
  del916.status === 200 && !del916.survivor && adopt916.status === 200 && adopt916.id === del916.id && adopt916.survivor?.path === survivor910.path,
);
expect('purge of the adopted entry', (await call('POST', 'purge', { id: del916.id })).status === 200 && !exists('alice/near916.png'));
// Exact duplicate: same bytes as the survivor, different file and post.
const sha917 = addPostBytes(917, 'alice/exact917.png', png910);
const del917 = await call('POST', 'delete-post', { path: 'alice/exact917.png', sha256: sha917, survivor: survivor910 });
expect('exact delete-post with a survivor holds', del917.status === 200 && sha917 === sha910 && postDeleted(917) === 1);
expect('exact purge keeps the survivor', (await call('POST', 'purge', { id: del917.id })).status === 200 && exists('alice/survivor910.png') && postDeleted(910) === 0);

// --- hold-import --------------------------------------------------------------
// Only with a throwaway IMPORT_DIR under $T, like the redelivery check above.
if (process.env.IMPORT_DIR && path.resolve(process.env.IMPORT_DIR).startsWith(path.resolve(T) + path.sep)) {
  const importDir = path.resolve(process.env.IMPORT_DIR);
  const processed = path.join(importDir, '.processed/alice');
  fs.mkdirSync(processed, { recursive: true });
  const heldAbsOf = (id: number) => path.join(importDir, db.prepare('SELECT held_path FROM dedupe_deletes WHERE id = ?').pluck().get(id) as string);
  expect('hold-import without token: 401', (await call('POST', 'hold-import', { path: '.processed/alice/x.png', sha256: sha910, survivor: survivor910 }, null)).status === 401);
  // Exact: the processed file holds the survivor's very bytes.
  fs.writeFileSync(path.join(processed, 'exact.png'), png910);
  expect('hold-import without a survivor: 409, file stays', (await call('POST', 'hold-import', { path: '.processed/alice/exact.png', sha256: sha910 })).status === 409 && fs.existsSync(path.join(processed, 'exact.png')));
  expect(
    'hold-import with a dead survivor: 409, file stays',
    (await call('POST', 'hold-import', { path: '.processed/alice/exact.png', sha256: sha910, survivor: { path: 'alice/dead913.png', sha256: sha913 } })).status === 409 && fs.existsSync(path.join(processed, 'exact.png')),
  );
  expect(
    'hold-import sha mismatch: 409, file stays',
    (await call('POST', 'hold-import', { path: '.processed/alice/exact.png', sha256: '0'.repeat(64), survivor: survivor910 })).status === 409 && fs.existsSync(path.join(processed, 'exact.png')),
  );
  const holdExact = await call('POST', 'hold-import', { path: '.processed/alice/exact.png', sha256: sha910, survivor: survivor910, op: 'imp-exact' });
  expect(
    'hold-import exact holds the file out of .processed',
    holdExact.status === 200 && holdExact.kind === 'import' && holdExact.postId === null && holdExact.state === 'held' && holdExact.alreadyGone === false &&
      holdExact.bytes === png910.length && holdExact.survivor?.path === survivor910.path &&
      !fs.existsSync(path.join(processed, 'exact.png')) && fs.existsSync(heldAbsOf(holdExact.id)),
  );
  expect(
    'hold-import replay with the same op answers the same entry',
    (await call('POST', 'hold-import', { path: '.processed/alice/exact.png', sha256: sha910, survivor: survivor910, op: 'imp-exact' })).id === holdExact.id,
  );
  expect(
    'hold-import op replay with another survivor: 409',
    (await call('POST', 'hold-import', { path: '.processed/alice/exact.png', sha256: sha910, survivor: { path: 'alice/a.png', sha256: sha }, op: 'imp-exact' })).status === 409,
  );
  const restoreExact = await call('POST', 'restore', { id: holdExact.id, uid: holdExact.uid });
  expect(
    'restore moves the import file back to .processed',
    restoreExact.status === 200 && restoreExact.state === 'restored' && fs.readFileSync(path.join(processed, 'exact.png')).equals(png910),
  );
  const reholdExact = await call('POST', 'hold-import', { path: '.processed/alice/exact.png', sha256: sha910, survivor: survivor910, op: 'imp-exact' });
  expect('hold-import after restore re-holds under the same id', reholdExact.status === 200 && reholdExact.id === holdExact.id && !fs.existsSync(path.join(processed, 'exact.png')));
  expect(
    'purge of an import hold removes the held file, survivor stays',
    (await call('POST', 'purge', { id: holdExact.id })).status === 200 && !fs.existsSync(heldAbsOf(holdExact.id)) && postDeleted(910) === 0,
  );
  // Outside .processed is never taken, wherever it sits in the import folder.
  fs.mkdirSync(path.join(importDir, 'alice'), { recursive: true });
  fs.writeFileSync(path.join(importDir, 'alice/outside.png'), png910);
  expect(
    'hold-import outside .processed: 409, file stays',
    (await call('POST', 'hold-import', { path: 'alice/outside.png', sha256: sha910, survivor: survivor910 })).status === 409 && fs.existsSync(path.join(importDir, 'alice/outside.png')),
  );
  fs.unlinkSync(path.join(importDir, 'alice/outside.png'));
  // Near: bytes no post holds, survivor is a different (near) copy.
  const pngNear = await mkPng('#198');
  const shaNear = crypto.createHash('sha256').update(pngNear).digest('hex');
  fs.writeFileSync(path.join(processed, 'near.png'), pngNear);
  const holdNear = await call('POST', 'hold-import', { path: '.processed/alice/near.png', sha256: shaNear, survivor: survivor910, op: 'imp-near' });
  expect('hold-import near holds', holdNear.status === 200 && holdNear.kind === 'import' && !fs.existsSync(path.join(processed, 'near.png')) && fs.existsSync(heldAbsOf(holdNear.id)));
  db.prepare('UPDATE posts SET deleted = 1, deleted_at = ? WHERE id = 910').run(now);
  expect(
    'purge of an import hold with a dead survivor: 409, held file stays',
    (await call('POST', 'purge', { id: holdNear.id })).status === 409 && fs.existsSync(heldAbsOf(holdNear.id)),
  );
  db.prepare('UPDATE posts SET deleted = 0, deleted_at = NULL WHERE id = 910').run();
  expect('purge of the near import hold', (await call('POST', 'purge', { id: holdNear.id })).status === 200 && !fs.existsSync(heldAbsOf(holdNear.id)));
  // The purged import hold is no tombstone: the same bytes import again.
  const reimport = path.join(importDir, 'alice/reimport-near.png');
  fs.writeFileSync(reimport, pngNear);
  const old = new Date(now - 3600e3);
  fs.utimesSync(reimport, old, old);
  const { runImport } = await import('../jobs/importer.js');
  const summary = await runImport({ log: (m: string) => console.log('[import]', m), stopped: () => false });
  console.log('[import]', summary);
  expect(
    're-import of purged import bytes is not blocked by a tombstone',
    !!db.prepare('SELECT 1 FROM media WHERE sha256 = ?').get(shaNear) && !fs.existsSync(reimport),
  );
  // Already gone: only a verified live survivor may say so.
  const ghostSha = crypto.createHash('sha256').update('ghost').digest('hex');
  const ghost = await call('POST', 'hold-import', { path: '.processed/alice/ghost.png', sha256: ghostSha, survivor: survivor910 });
  expect(
    'hold-import of a gone file with a live survivor: alreadyGone, no entry',
    ghost.status === 200 && ghost.ok === true && ghost.alreadyGone === true && ghost.id === null &&
      !db.prepare("SELECT 1 FROM dedupe_deletes WHERE path = '.processed/alice/ghost.png'").get(),
  );
  expect('hold-import of a gone file without a survivor: 409', (await call('POST', 'hold-import', { path: '.processed/alice/ghost.png', sha256: ghostSha })).status === 409);
  expect(
    'hold-import of a gone file with a dead survivor: 409',
    (await call('POST', 'hold-import', { path: '.processed/alice/ghost.png', sha256: ghostSha, survivor: { path: 'alice/dead913.png', sha256: sha913 } })).status === 409,
  );
  // Restore refuses when something is back at the original path.
  const pngBack = await mkPng('#199');
  const shaBack = crypto.createHash('sha256').update(pngBack).digest('hex');
  fs.writeFileSync(path.join(processed, 'back.png'), pngBack);
  const holdBack = await call('POST', 'hold-import', { path: '.processed/alice/back.png', sha256: shaBack, survivor: survivor910 });
  expect('hold-import for the restore-refusal check holds', holdBack.status === 200 && !fs.existsSync(path.join(processed, 'back.png')));
  fs.writeFileSync(path.join(processed, 'back.png'), png910);
  expect(
    'restore with the original path occupied: 409, held file stays',
    (await call('POST', 'restore', { id: holdBack.id })).status === 409 && fs.existsSync(heldAbsOf(holdBack.id)),
  );
  fs.unlinkSync(path.join(processed, 'back.png'));
  expect(
    'restore once the original path is free',
    (await call('POST', 'restore', { id: holdBack.id })).status === 200 && fs.readFileSync(path.join(processed, 'back.png')).equals(pngBack),
  );
  // A crash between recording a hold and moving the file: the held file is
  // missing, the original is still in .processed. Purge must not claim the
  // bytes are gone; restore adopts the original as restored.
  const holdCrash = await call('POST', 'hold-import', { path: '.processed/alice/back.png', sha256: shaBack, survivor: survivor910 });
  fs.renameSync(heldAbsOf(holdCrash.id), path.join(processed, 'back.png'));
  expect('purge with the held file missing but the original present: 409', (await call('POST', 'purge', { id: holdCrash.id })).status === 409 && fs.existsSync(path.join(processed, 'back.png')));
  expect(
    'restore adopts the original left by an interrupted hold',
    (await call('POST', 'restore', { id: holdCrash.id })).state === 'restored' && fs.readFileSync(path.join(processed, 'back.png')).equals(pngBack),
  );
} else {
  console.log('SKIP hold-import checks (set IMPORT_DIR=$T/import to run them)');
}

// The token file is read on every request: a rotated token works at once,
// the old one stops, and a removed file closes the routes.
const NEW = 'n'.repeat(40);
fs.writeFileSync(tokenFile, NEW);
expect('rotated token works at once', (await call('GET', 'cache', undefined, NEW)).status !== 401);
expect('old token refused at once', (await call('GET', 'cache', undefined, TOK)).status === 401);
fs.unlinkSync(tokenFile);
expect('missing token file fails closed', (await call('GET', 'cache', undefined, NEW)).status === 401);
fs.rmdirSync(tokenDir);
expect('inherited GRABBIT_DEDUPE_TOKEN_FILE untouched', inheritedTokenFile === null || snapshot(inheritedTokenFile) === inheritedBefore);
if (inheritedTokenFile) console.log(`inherited token file ${inheritedTokenFile}: ${inheritedBefore}`);
function execList() { const out: string[] = []; const walk = (d: string) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { if (f.isDirectory()) walk(path.join(d, f.name)); else out.push(path.relative(media, path.join(d, f.name))); } }; walk(path.join(media, '_thumbs')); return out.sort().join('\n'); }
srv.close();
if (failed) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log('all checks passed');
