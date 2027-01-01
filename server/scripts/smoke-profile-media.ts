/**
 * Smoke test for the profile Media tab package (P5): the creator-posts list
 * honours the shared `orient` facet, /creators/:handle/mentioned returns
 * exactly the post_mentions set (never the creator's own posts) under the
 * same kind/stacked/orient filters, and the profile's mentioned_count states
 * that same set. Runs on a throwaway DATA_DIR and MEDIA_ROOT, never on a
 * real library:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media npx tsx server/scripts/smoke-profile-media.ts
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
fs.mkdirSync(path.join(T, 'media'), { recursive: true });

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { posts } = await import('../routes/posts.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};
const sameSet = (a: number[], b: number[]) => JSON.stringify([...a].sort((x, y) => x - y)) === JSON.stringify([...b].sort((x, y) => x - y));

const NOW = 1_700_000_000_000;
let seq = 0;
const mkPost = (creatorId: number, createdAt: number, media: { kind: 'image' | 'video'; w: number; h: number }[]) => {
  const r = db
    .prepare("INSERT INTO posts (creator_id, caption, created_at, imported_at, source_url, source_key, adult, audience) VALUES (?, '', ?, ?, NULL, NULL, 0, 'unknown')")
    .run(creatorId, createdAt, NOW);
  const pid = Number(r.lastInsertRowid);
  media.forEach((m, i) => {
    seq++;
    db.prepare('INSERT INTO media (post_id, position, kind, mime, path, size, sha256, width, height, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)')
      .run(pid, i, m.kind, m.kind === 'video' ? 'video/mp4' : 'image/png', `c${creatorId}/m${seq}.png`, `sha-${seq}`, m.w, m.h, NOW);
  });
  return pid;
};
const img = (w: number, h: number) => ({ kind: 'image' as const, w, h });
const vid = (w: number, h: number) => ({ kind: 'video' as const, w, h });

const alice = Number(db.prepare('INSERT INTO creators (handle, created_at) VALUES (?, ?)').run('alice', NOW).lastInsertRowid);
const beth = Number(db.prepare('INSERT INTO creators (handle, created_at) VALUES (?, ?)').run('beth', NOW).lastInsertRowid);
const carol = Number(db.prepare('INSERT INTO creators (handle, created_at) VALUES (?, ?)').run('carol', NOW).lastInsertRowid);

// Alice's own posts, one per orientation class of the shared facet
// (portrait: h > w*1.1; square: within 10% either way; landscape: w > h*1.1;
// the facet reads the FIRST media item only).
const pPortrait = mkPost(alice, NOW - 1_000, [img(100, 200)]);
const pEdge = mkPost(alice, NOW - 2_000, [img(100, 111)]); // 111 > 100*1.1: portrait, not square
const pLand = mkPost(alice, NOW - 3_000, [img(200, 100)]);
const pSquare = mkPost(alice, NOW - 4_000, [img(100, 100)]);
const pNearSquare = mkPost(alice, NOW - 5_000, [img(100, 105)]); // within 10%: square
const pVideo = mkPost(alice, NOW - 6_000, [vid(200, 100)]);
const pStack = mkPost(alice, NOW - 7_000, [img(100, 200), img(200, 100)]); // first item portrait
const pSelf = mkPost(alice, NOW - 8_000, [img(200, 100)]); // alice's own post, mentions alice

// Beth's posts: three mention alice, one does not.
const mPortrait = mkPost(beth, NOW - 1_500, [img(100, 200)]);
const mVideo = mkPost(beth, NOW - 2_500, [vid(200, 100)]);
const mStack = mkPost(beth, NOW - 3_500, [img(100, 200), img(100, 100)]);
const mPlain = mkPost(beth, NOW - 4_500, [img(100, 100)]);

const mention = (postId: number, creatorId: number) =>
  db.prepare('INSERT INTO post_mentions (post_id, creator_id, name) VALUES (?, ?, ?)').run(postId, creatorId, 'Alice');
mention(mPortrait, alice);
mention(mVideo, alice);
mention(mStack, alice);
mention(pSelf, alice); // a self-mention: not part of the mentioned set

db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, permissions, created_at) VALUES (1, 'admin', 'Admin', 'x', 'admin', '[]', ?)").run(NOW);

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use((req, _res, next) => {
  (req as any).user = { id: 1, username: 'admin', display_name: 'Admin', role: 'admin', permissions: [], has_pin: false };
  next();
});
app.use('/api', posts, creators);
const srv = app.listen(0);
const port = (srv.address() as any).port;
const call = async (p: string) => {
  const res = await fetch(`http://127.0.0.1:${port}${p}`);
  const j: any = await res.json().catch(() => ({}));
  return Object.assign(j, { status: res.status });
};
const ids = (j: any) => (j.items as any[]).map((x) => x.id);

// --- The creator-posts list honours orient --------------------------------
const allImages = await call('/api/creators/alice/posts?kind=image');
expect('posts?kind=image lists every image post of the creator', sameSet(ids(allImages), [pPortrait, pEdge, pLand, pSquare, pNearSquare, pStack, pSelf]));
const portrait = await call('/api/creators/alice/posts?kind=image&orient=portrait');
expect('orient=portrait keeps the portrait posts (edge 100x111 and first-of-stack included)', sameSet(ids(portrait), [pPortrait, pEdge, pStack]));
const landscape = await call('/api/creators/alice/posts?kind=image&orient=landscape');
expect('orient=landscape keeps the landscape posts', sameSet(ids(landscape), [pLand, pSelf]));
const square = await call('/api/creators/alice/posts?kind=image&orient=square');
expect('orient=square keeps the square posts (100x105 within 10% counts as square)', sameSet(ids(square), [pSquare, pNearSquare]));
const videos = await call('/api/creators/alice/posts?kind=video');
expect('posts?kind=video lists the video post', sameSet(ids(videos), [pVideo]));
const videosLand = await call('/api/creators/alice/posts?kind=video&orient=landscape');
expect('kind and orient compose on the creator-posts list', sameSet(ids(videosLand), [pVideo]));
const bogus = await call('/api/creators/alice/posts?kind=image&orient=diagonal');
expect('an unknown orient value is ignored, not an error', sameSet(ids(bogus), ids(allImages)));

// --- The mentioned list is exactly the post_mentions set --------------------
const mentioned = await call('/api/creators/alice/mentioned');
expect('mentioned lists exactly the posts of others that mention the creator (no self-mention, no unmentioned post)', sameSet(ids(mentioned), [mPortrait, mVideo, mStack]) && !ids(mentioned).includes(mPlain) && !ids(mentioned).includes(pSelf));
const mentionedImages = await call('/api/creators/alice/mentioned?kind=image');
expect('mentioned?kind=image keeps the image posts', sameSet(ids(mentionedImages), [mPortrait, mStack]));
const mentionedVideos = await call('/api/creators/alice/mentioned?kind=video');
expect('mentioned?kind=video keeps the video post', sameSet(ids(mentionedVideos), [mVideo]));
const mentionedPortrait = await call('/api/creators/alice/mentioned?orient=portrait');
expect('mentioned honours orient (first media item)', sameSet(ids(mentionedPortrait), [mPortrait, mStack]));
const mentionedLand = await call('/api/creators/alice/mentioned?orient=landscape');
expect('mentioned orient=landscape keeps the landscape video', sameSet(ids(mentionedLand), [mVideo]));
const mentionedStacked = await call('/api/creators/alice/mentioned?stacked=1');
expect('mentioned?stacked=1 keeps only the multi-item post', sameSet(ids(mentionedStacked), [mStack]));

// --- The profile count states the same set ----------------------------------
const profile = await call('/api/creators/alice');
expect('profile mentioned_count equals the mentioned list size', profile.mentioned_count === 3 && ids(mentioned).length === 3);
const carolProfile = await call('/api/creators/carol');
const carolMentioned = await call('/api/creators/carol/mentioned');
expect('a creator without mentions has count 0 and an empty mentioned list', carolProfile.id === carol && carolProfile.mentioned_count === 0 && Array.isArray(carolMentioned.items) && carolMentioned.items.length === 0 && carolMentioned.next === null);

// --- The Explore facet still behaves after the orientSql move ---------------
const explorePortrait = await call('/api/explore?orient=portrait');
expect('explore orient=portrait still filters by the first media item', sameSet(ids(explorePortrait), [pPortrait, pEdge, pStack, mPortrait, mStack]));

srv.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
