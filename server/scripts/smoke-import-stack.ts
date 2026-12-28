/**
 * Smoke test for the import-singles / import-cleanup / posts-merge package:
 * unkeyed import files become one post each, a finished source folder is
 * removed from the import folder, and posts can be stacked by hand through
 * POST /api/posts-merge. Runs on a throwaway DATA_DIR, MEDIA_ROOT and
 * IMPORT_DIR, never on a real library:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-import-stack.ts
 * IMPORT_MIN_AGE_SEC defaults to 0 inside the script, so dropped files are
 * never "too new" here; the folder-keeping case is covered with an unmatched
 * file instead. Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (path.resolve(process.env.IMPORT_DIR || '') !== path.join(path.resolve(T), 'import')) throw new Error('Set IMPORT_DIR=$T/import');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
if (!process.env.IMPORT_MIN_AGE_SEC) process.env.IMPORT_MIN_AGE_SEC = '0';
const imp = path.join(T, 'import');
const mediaRoot = path.join(T, 'media');
fs.mkdirSync(imp, { recursive: true });
fs.mkdirSync(mediaRoot, { recursive: true });

const { db } = await import('../db/index.js');
const { runImport, profilePictureUrl } = await import('../jobs/importer.js');
const { posts } = await import('../routes/posts.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};
const logs: string[] = [];
const ctx = { log: (m: string) => logs.push(m), stopped: () => false };

const png = (color: string, w = 48) => sharp({ create: { width: w, height: w, channels: 3, background: color } }).png().toBuffer();
const drop = (rel: string, data: Buffer | string) => {
  const abs = path.join(imp, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
};
const creatorId = (handle: string) => (db.prepare('SELECT id FROM creators WHERE handle = ?').pluck().get(handle) as number) ?? null;
const postsOf = (cid: number) => db.prepare('SELECT id, caption, source_key, adult, audience, deleted FROM posts WHERE creator_id = ? AND deleted = 0 ORDER BY id').all(cid) as any[];
const mediaOf = (pid: number) => db.prepare('SELECT id, path, position FROM media WHERE post_id = ? ORDER BY position, id').all(pid) as any[];

// --- (1) Unkeyed folder: one post per file --------------------------------
drop('alice/image_0.png', await png('#c33'));
drop('alice/image_1.png', await png('#3c3'));
drop('alice/image_2.png', await png('#33c'));
drop('alice/image_1.txt', 'caption for one');
const summary1 = await runImport(ctx);
console.log('run1:', summary1);
const alice = creatorId('alice');
const alicePosts = postsOf(alice);
expect('unkeyed folder imports 3 posts', alicePosts.length === 3);
expect('each unkeyed post holds exactly 1 media', alicePosts.every((p) => mediaOf(p.id).length === 1));
expect('unkeyed posts carry no source_key', alicePosts.every((p) => p.source_key === null));
expect('caption sidecar is found by full stem', alicePosts.some((p) => p.caption === 'caption for one'));
expect('handled creator folder is removed from import', !fs.existsSync(path.join(imp, 'alice')));

// --- (2) Keyed files still group ------------------------------------------
drop('bob/pic_0.png', await png('#cc3'));
drop('bob/pic_0.json', JSON.stringify({ post_key: 'test:1', media_index: 0 }));
drop('bob/pic_1.png', await png('#3cc'));
drop('bob/pic_1.json', JSON.stringify({ post_key: 'test:1', media_index: 1 }));
const summary2 = await runImport(ctx);
console.log('run2:', summary2);
const bob = creatorId('bob');
const bobPosts = postsOf(bob);
expect('postKey files still import as 1 grouped post', bobPosts.length === 1);
expect('grouped post holds both media', bobPosts.length === 1 && mediaOf(bobPosts[0].id).length === 2);
expect('grouped post keeps its source_key', bobPosts.length === 1 && bobPosts[0].source_key === 'grabbit:test:1');

// --- (3) Cleanup: leftover file goes, unmatched folder stays ---------------
drop('carol/solo.png', await png('#c3c'));
drop('carol/notes.xyz', 'a stray file that is neither media nor a sidecar');
drop('bad folder/keep.png', await png('#999'));
const summary3 = await runImport(ctx);
console.log('run3:', summary3);
expect('fully handled folder is removed', !fs.existsSync(path.join(imp, 'carol')));
expect('leftover non-media file is named in the log', logs.some((l) => l.includes('carol') && l.includes('notes.xyz')));
expect('folder with an unmatched media file is kept', fs.existsSync(path.join(imp, 'bad folder', 'keep.png')));
expect('dot-folders are never removed', fs.existsSync(path.join(imp, '.processed')));

// --- (4) posts-merge over HTTP ---------------------------------------------
db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, permissions, created_at) VALUES (1, 'admin', 'Admin', 'x', 'admin', '[]', ?)").run(Date.now());
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as any).user = { id: 1, username: 'admin', display_name: 'Admin', role: 'admin', permissions: [], has_pin: false };
  next();
});
app.use('/api', posts);
const srv = app.listen(0);
const port = (srv.address() as any).port;
const merge = async (body: unknown) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/posts-merge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j: any = await res.json().catch(() => ({}));
  console.log('POST /posts-merge', res.status, JSON.stringify(j).slice(0, 200));
  return Object.assign(j, { status: res.status });
};

// Same-creator merge of two of alice's imported singles.
const [a1, a2] = postsOf(alice);
const a1Before = mediaOf(a1.id);
const a2Before = mediaOf(a2.id);
const okMerge = await merge({ into: a1.id, from: [a2.id] });
expect('merge answers ok', okMerge.status === 200 && okMerge.ok === true);
const a1Media = mediaOf(a1.id);
expect('merge moves the media into the target', a1Media.length === 2 && a1Media[0].id === a1Before[0].id && a1Media[1].id === a2Before[0].id);
expect('merged media is appended after the current max position', a1Media[1].position === a1Media[0].position + 1);
expect('emptied source post is soft-deleted', (db.prepare('SELECT deleted FROM posts WHERE id = ?').pluck().get(a2.id) as number) === 1);

// Cross-creator merge is refused and changes nothing.
const cross = await merge({ into: a1.id, from: [bobPosts[0].id] });
expect('cross-creator merge is refused', cross.status === 409);
expect('refused merge leaves the source post live', (db.prepare('SELECT deleted FROM posts WHERE id = ?').pluck().get(bobPosts[0].id) as number) === 0);

// A keyed post cannot be stacked into a different (unkeyed) post of the same creator.
const nowMs = Date.now();
const keyed = db
  .prepare("INSERT INTO posts (creator_id, caption, created_at, imported_at, source_key) VALUES (?, 'keyed', ?, ?, 'ig:abc123')")
  .run(alice, nowMs, nowMs);
const keyedId = Number(keyed.lastInsertRowid);
const keyedRefusal = await merge({ into: a1.id, from: [keyedId] });
expect('keyed source post merge is refused', keyedRefusal.status === 409);
expect('refused keyed post stays live', (db.prepare('SELECT deleted FROM posts WHERE id = ?').pluck().get(keyedId) as number) === 0);

// An adult source makes the target adult, and a general target is held for review.
const putMedia = async (rel: string, color: string) => {
  const abs = path.join(mediaRoot, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, await png(color, 40));
};
await putMedia('alice/extra1.png', '#111');
await putMedia('alice/extra2.png', '#222');
const mkPost = (caption: string, adult: number, audience: string, rel: string) => {
  const r = db.prepare('INSERT INTO posts (creator_id, caption, created_at, imported_at, adult, audience) VALUES (?, ?, ?, ?, ?, ?)').run(alice, caption, nowMs, nowMs, adult, audience);
  const pid = Number(r.lastInsertRowid);
  db.prepare("INSERT INTO media (post_id, position, kind, mime, path, size, sha256, created_at) VALUES (?, 0, 'image', 'image/png', ?, 1, ?, ?)").run(pid, rel, `sha-${pid}`, nowMs);
  return pid;
};
const generalTarget = mkPost('general target', 0, 'general', 'alice/extra1.png');
const adultSource = mkPost('adult source', 1, 'unknown', 'alice/extra2.png');
const adultMerge = await merge({ into: generalTarget, from: [adultSource] });
const after = db.prepare('SELECT adult, audience FROM posts WHERE id = ?').get(generalTarget) as any;
expect('adult merge answers ok', adultMerge.status === 200);
expect('adult source makes the target adult', after.adult === 1);
expect('general target with a non-general source is held for review', after.audience === 'review');

// A sidecar's profile picture URL: the host is read from the parsed URL.
const pic = 'https://scontent-arn2-1.cdninstagram.com/v/t51/a.jpg?x=1';
expect('profile picture on an Instagram CDN host is kept', profilePictureUrl(pic) === pic);
expect('profile picture on a TikTok CDN host is kept', profilePictureUrl('https://p16-sign.tiktokcdn-eu.com/a.jpeg') !== null);
expect('profile picture host is matched case-insensitively', profilePictureUrl('https://X.FBCDN.NET/a.jpg') !== null);
const refusedPictures: [string, unknown][] = [
  ['http', 'http://x.cdninstagram.com/a.jpg'],
  ['a port', 'https://x.cdninstagram.com:8443/a.jpg'],
  ['credentials', 'https://user:pw@x.cdninstagram.com/a.jpg'],
  ['the bare domain', 'https://cdninstagram.com/a.jpg'],
  ['an allowed name as a suffix of another domain', 'https://evilcdninstagram.com/a.jpg'],
  ['an allowed name as a subdomain label', 'https://x.cdninstagram.com.evil.example/a.jpg'],
  ['an allowed name in the query', 'https://evil.example/a.jpg?u=.cdninstagram.com'],
  ['an allowed name in the fragment', 'https://evil.example/a.jpg#x.fbcdn.net'],
  ['an allowed name as userinfo', 'https://x.cdninstagram.com@evil.example/a.jpg'],
  ['a loopback address', 'https://127.0.0.1/a.jpg'],
  ['an unparseable string', 'not a url'],
  ['a non-string', 42],
  ['an overlong URL', `https://x.cdninstagram.com/${'a'.repeat(2000)}`],
];
for (const [name, raw] of refusedPictures) expect(`profile picture with ${name} is refused`, profilePictureUrl(raw) === null);

srv.close();
console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
