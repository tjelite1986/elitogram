/**
 * Smoke test for creator pictures taken from a creator's own posts:
 * avatarFromPosts (newest image that is not 18+, otherwise a video frame,
 * never replacing a picture), the same fill at the end of createPost, and the
 * avatar backfill job filling every creator in one run. Needs ffmpeg. Runs on
 * a throwaway DATA_DIR and MEDIA_ROOT, never on a real library:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media npx tsx server/scripts/smoke-avatars.ts
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
const MEDIA = path.join(path.resolve(T), 'media');
fs.mkdirSync(MEDIA, { recursive: true });

const { db } = await import('../db/index.js');
const { config } = await import('../config.js');
const { avatarFromPosts } = await import('../media/avatars.js');
const { runAvatarBackfill } = await import('../jobs/maintenance.js');
const { createPost } = await import('../library.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};
const logs: string[] = [];
const ctx = { log: (m: string) => logs.push(m), stopped: () => false };

const NOW = 1_700_000_000_000;
let seq = 0;
const mkCreator = (handle: string, extra: { origin?: string; adult?: number } = {}) =>
  Number(db.prepare('INSERT INTO creators (handle, created_at, origin, adult) VALUES (?, ?, ?, ?)').run(handle, NOW, extra.origin ?? null, extra.adult ?? 0).lastInsertRowid);
const writeImage = async (rel: string, color: string) => {
  fs.mkdirSync(path.dirname(path.join(MEDIA, rel)), { recursive: true });
  await sharp({ create: { width: 64, height: 96, channels: 3, background: color } }).png().toFile(path.join(MEDIA, rel));
};
const mkPost = (creatorId: number, rel: string, kind: 'image' | 'video', opts: { adult?: number; deleted?: number; createdAt?: number; missing?: number; audience?: string } = {}) => {
  seq++;
  const pid = Number(
    db
      .prepare("INSERT INTO posts (creator_id, caption, created_at, imported_at, adult, audience, deleted) VALUES (?, '', ?, ?, ?, ?, ?)")
      .run(creatorId, opts.createdAt ?? NOW + seq, NOW, opts.adult ?? 0, opts.audience ?? 'unknown', opts.deleted ?? 0).lastInsertRowid,
  );
  db.prepare('INSERT INTO media (post_id, position, kind, mime, path, size, sha256, missing, created_at) VALUES (?, 0, ?, ?, ?, 1, ?, ?, ?)').run(
    pid, kind, kind === 'image' ? 'image/png' : 'video/mp4', rel, `sha-${seq}`, opts.missing ?? 0, NOW,
  );
  return pid;
};
const creator = (id: number) => db.prepare('SELECT avatar_path, avatar_source FROM creators WHERE id = ?').get(id) as { avatar_path: string | null; avatar_source: string | null };
/** The dominant colour of a stored avatar, as "r,g,b" rounded to the nearest 64. */
const colourOf = async (rel: string) => {
  const { data } = await sharp(path.join(MEDIA, rel)).resize(1, 1).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return [...data].map((v) => Math.round(v / 64)).join(',');
};
const RED = '4,0,0';
const BLUE = '0,0,4';

// --- Newest image that is not 18+ --------------------------------------------
const a = mkCreator('alice');
await writeImage('alice/old.png', '#0000ff');
await writeImage('alice/new.png', '#ff0000');
await writeImage('alice/adult.png', '#00ff00');
await writeImage('alice/deleted.png', '#00ff00');
mkPost(a, 'alice/old.png', 'image', { createdAt: NOW + 1000 });
const newest = mkPost(a, 'alice/new.png', 'image', { createdAt: NOW + 2000 });
mkPost(a, 'alice/adult.png', 'image', { createdAt: NOW + 3000, adult: 1 });
mkPost(a, 'alice/deleted.png', 'image', { createdAt: NOW + 4000, deleted: 1 });
expect('a creator with images gets a picture', (await avatarFromPosts(a)) === true);
const ar = creator(a);
expect('the picture is a file under _avatars', !!ar.avatar_path && ar.avatar_path.startsWith('_avatars/') && fs.existsSync(path.join(MEDIA, ar.avatar_path)));
const newestMedia = db.prepare('SELECT id FROM media WHERE post_id = ?').pluck().get(newest) as number;
expect('its source names the newest post that is neither 18+ nor deleted', new RegExp(`^post:${newestMedia}-[0-9a-f]{12}$`).test(ar.avatar_source ?? ''));
expect('the picture shows that post', (await colourOf(ar.avatar_path!)) === RED);
const meta = await sharp(path.join(MEDIA, ar.avatar_path!)).metadata();
expect('the picture is a 320 px square', meta.width === 320 && meta.height === 320);

// --- A crop of a post marked 18+ afterwards is locked with it -----------------
const express = (await import('express')).default;
const { media: mediaRoutes } = await import('../routes/media.js');
const app = express();
app.use((await import('cookie-parser')).default());
app.use((req, _res, next) => {
  (req as any).user = { id: 1, role: 'admin', permissions: [] };
  next();
});
app.use('/m', mediaRoutes);
const server = app.listen(0);
const port = (server.address() as any).port;
const pictureType = async (id: number) => (await fetch(`http://127.0.0.1:${port}/m/ca/${id}`)).headers.get('content-type') ?? '';
expect('the picture is served as a picture', (await pictureType(a)).startsWith('image/webp'));
db.prepare('UPDATE posts SET adult = 1 WHERE id = ?').run(newest);
expect('once its post is 18+, a locked viewer gets the placeholder', (await pictureType(a)).startsWith('image/svg'));
db.prepare('UPDATE posts SET adult = 0 WHERE id = ?').run(newest);
expect('and the picture again when the post is not', (await pictureType(a)).startsWith('image/webp'));
// The post moved to an 18+ profile: the crop is locked although the post is no longer this creator's.
const owner = mkCreator('owner18', { adult: 1 });
db.prepare('UPDATE posts SET creator_id = ? WHERE id = ?').run(owner, newest);
expect('a crop of a post that moved to an 18+ profile is locked', (await pictureType(a)).startsWith('image/svg'));
db.prepare('UPDATE posts SET creator_id = ? WHERE id = ?').run(a, newest);
const realSource = creator(a).avatar_source!;
db.prepare("UPDATE creators SET avatar_source = 'post:999999-000000000000' WHERE id = ?").run(a);
expect('a crop whose post no longer exists is locked', (await pictureType(a)).startsWith('image/svg'));
db.prepare('UPDATE creators SET avatar_source = ? WHERE id = ?').run(realSource.replace(/.$/, (ch) => (ch === '0' ? '1' : '0')), a);
expect('a crop whose row holds other bytes now is locked', (await pictureType(a)).startsWith('image/svg'));
db.prepare('UPDATE creators SET avatar_source = ? WHERE id = ?').run(realSource, a);
expect('the restored picture is served again', (await pictureType(a)).startsWith('image/webp'));
// Purging an 18+ post takes the picture cropped from it along.
const { purgePosts } = await import('../jobs/maintenance.js');
const pg = mkCreator('purged');
await writeImage('purged/one.png', '#ff0000');
const purgedPost = mkPost(pg, 'purged/one.png', 'image');
await avatarFromPosts(pg);
db.prepare('UPDATE posts SET adult = 1, deleted = 1 WHERE id = ?').run(purgedPost);
await purgePosts([purgedPost]);
expect('purging an 18+ post removes the picture cropped from it', creator(pg).avatar_path === null && creator(pg).avatar_source === null);
const pk = mkCreator('kept');
await writeImage('kept/one.png', '#ff0000');
const keptPost = mkPost(pk, 'kept/one.png', 'image');
await avatarFromPosts(pk);
db.prepare('UPDATE posts SET deleted = 1 WHERE id = ?').run(keptPost);
await purgePosts([keptPost]);
expect('purging an ordinary post keeps the picture', !!creator(pk).avatar_path && creator(pk).avatar_source === null);
server.close();
const r = mkCreator('rita');
await writeImage('rita/held.png', '#00ff00');
mkPost(r, 'rita/held.png', 'image', { audience: 'review' });
expect('a post held for review never becomes the picture', (await avatarFromPosts(r)) === false && creator(r).avatar_path === null);

// --- Never replaces ----------------------------------------------------------
expect('a second call changes nothing', (await avatarFromPosts(a)) === false && creator(a).avatar_path === ar.avatar_path);
expect('no second file was left behind', fs.readdirSync(path.join(MEDIA, '_avatars')).filter((f) => f.startsWith(`c${a}_`)).length === 1);

// --- Nothing usable ----------------------------------------------------------
const b = mkCreator('bob');
await writeImage('bob/adult.png', '#00ff00');
mkPost(b, 'bob/adult.png', 'image', { adult: 1 });
expect('a creator with only 18+ posts stays without a picture', (await avatarFromPosts(b)) === false && creator(b).avatar_path === null);
const e = mkCreator('empty');
expect('a creator without posts stays without a picture', (await avatarFromPosts(e)) === false && creator(e).avatar_path === null);

// --- An unreadable newest file falls back to the next one --------------------
const c = mkCreator('carol');
await writeImage('carol/good.png', '#0000ff');
fs.writeFileSync(path.join(MEDIA, 'carol/broken.png'), 'not a picture');
mkPost(c, 'carol/good.png', 'image', { createdAt: NOW + 1000 });
mkPost(c, 'carol/broken.png', 'image', { createdAt: NOW + 2000 });
expect('an unreadable newest image falls back to the one before it', (await avatarFromPosts(c)) === true && (await colourOf(creator(c).avatar_path!)) === BLUE);
const g = mkCreator('gone');
fs.mkdirSync(path.join(MEDIA, 'gone'), { recursive: true });
fs.writeFileSync(path.join(MEDIA, 'gone/broken.png'), 'not a picture');
mkPost(g, 'gone/broken.png', 'image');
let threw = false;
await avatarFromPosts(g).catch(() => (threw = true));
expect('a creator whose only file is unreadable reports the error and stays without', threw && creator(g).avatar_path === null);

// --- Video only --------------------------------------------------------------
const v = mkCreator('vera');
fs.mkdirSync(path.join(MEDIA, 'vera'), { recursive: true });
execFileSync(config.ffmpegBin, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x96:d=2:r=10', '-pix_fmt', 'yuv420p', path.join(MEDIA, 'vera/clip.mp4')]);
mkPost(v, 'vera/clip.mp4', 'video');
expect('a creator with only videos gets a frame as picture', (await avatarFromPosts(v)) === true);
expect('the frame shows the video', (await colourOf(creator(v).avatar_path!)) === RED);
expect('its source is the video post', /^post:\d+-[0-9a-f]{12}$/.test(creator(v).avatar_source ?? ''));
const w = mkCreator('wanda');
await writeImage('wanda/pic.png', '#0000ff');
fs.copyFileSync(path.join(MEDIA, 'vera/clip.mp4'), path.join(MEDIA, 'wanda/clip.mp4'));
mkPost(w, 'wanda/pic.png', 'image', { createdAt: NOW + 1000 });
mkPost(w, 'wanda/clip.mp4', 'video', { createdAt: NOW + 2000 });
expect('an image wins over a newer video', (await avatarFromPosts(w)) === true && (await colourOf(creator(w).avatar_path!)) === BLUE);

// --- createPost fills the picture --------------------------------------------
const d = mkCreator('dora');
const drop = path.join(path.resolve(T), 'drop');
fs.mkdirSync(drop, { recursive: true });
await sharp({ create: { width: 80, height: 80, channels: 3, background: '#ff0000' } }).png().toFile(path.join(drop, 'first.png'));
const made = await createPost({ author: { creatorId: d }, files: [{ abs: path.join(drop, 'first.png'), name: 'first.png' }] });
expect('createPost stores the post', !!made.postId && made.added === 1);
expect('and gives the creator its picture at once', !!creator(d).avatar_path && (await colourOf(creator(d).avatar_path!)) === RED);
const before = creator(d).avatar_path;
await sharp({ create: { width: 80, height: 80, channels: 3, background: '#0000ff' } }).png().toFile(path.join(drop, 'second.png'));
await createPost({ author: { creatorId: d }, files: [{ abs: path.join(drop, 'second.png'), name: 'second.png' }] });
expect('a later post does not change the picture', creator(d).avatar_path === before);
const x = mkCreator('xena');
await sharp({ create: { width: 80, height: 80, channels: 3, background: '#00ff00' } }).png().toFile(path.join(drop, 'x.png'));
const xp = await createPost({ author: { creatorId: x }, adult: true, files: [{ abs: path.join(drop, 'x.png'), name: 'x.png' }] });
expect('an 18+ post is stored but never becomes the picture', !!xp.postId && creator(x).avatar_path === null);

// --- The job fills everyone in one run ---------------------------------------
// More creators with nothing usable than the old batch of 200 held: they used
// to fill the batch on every run, so nobody after them ever got a picture.
db.transaction(() => {
  for (let i = 0; i < 230; i++) mkCreator(`stub${i}`, { origin: i % 2 ? 'mention' : undefined });
})();
const late: number[] = [];
for (let i = 0; i < 12; i++) {
  const id = mkCreator(`late${i}`, { origin: i === 0 ? 'mention' : undefined, adult: i === 1 ? 1 : 0 });
  await writeImage(`late${i}/pic.png`, '#0000ff');
  mkPost(id, `late${i}/pic.png`, 'image');
  late.push(id);
}
const withoutBefore = db.prepare('SELECT COUNT(*) FROM creators WHERE avatar_path IS NULL').pluck().get() as number;
const result = await runAvatarBackfill(ctx);
console.log('   job:', result);
expect('the job gives every creator with a usable post a picture', late.every((id) => !!creator(id).avatar_path));
expect('creators with nothing usable are left alone', creator(b).avatar_path === null && creator(e).avatar_path === null && creator(x).avatar_path === null && creator(r).avatar_path === null);
expect('the unreadable one is logged, not fatal', logs.some((l) => l.startsWith('gone:')) && creator(g).avatar_path === null);
expect('the result counts what happened', result.startsWith(`${withoutBefore} creators without a picture: 0 from Instagram, 12 from their own posts, 1 failed; ${withoutBefore - 12} still without`));
const again = await runAvatarBackfill(ctx);
expect('a second run finds nothing more to do', again.includes('0 from their own posts'));
expect('pictures set earlier were not touched', creator(a).avatar_path === ar.avatar_path);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
