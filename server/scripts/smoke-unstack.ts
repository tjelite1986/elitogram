/**
 * Smoke test for the unstack package: POST /api/posts/:id/unstack splits a
 * multi-item post into one post per item (the original keeps the first item,
 * caption and classification are copied exactly), and the unstack sweep job
 * splits unkeyed posts with more than 10 items, at most 25 per run, never
 * touching keyed carousels. Runs on a throwaway DATA_DIR and MEDIA_ROOT,
 * never on a real library:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media npx tsx server/scripts/smoke-unstack.ts
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
fs.mkdirSync(path.join(T, 'media'), { recursive: true });

const { db } = await import('../db/index.js');
const { posts } = await import('../routes/posts.js');
const { runUnstackSweep } = await import('../jobs/maintenance.js');
const { unstackPost, UnstackRefused } = await import('../library.js');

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
const mkCreator = (handle: string) =>
  Number(db.prepare('INSERT INTO creators (handle, created_at) VALUES (?, ?)').run(handle, NOW).lastInsertRowid);
let seq = 0;
const mkPost = (creatorId: number, n: number, opts: { caption?: string; adult?: number; audience?: string; sourceKey?: string | null; sourceUrl?: string | null; createdAt?: number } = {}) => {
  const r = db
    .prepare('INSERT INTO posts (creator_id, caption, created_at, imported_at, source_url, source_key, adult, audience) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(creatorId, opts.caption ?? '', opts.createdAt ?? NOW, NOW, opts.sourceUrl ?? null, opts.sourceKey ?? null, opts.adult ?? 0, opts.audience ?? 'unknown');
  const pid = Number(r.lastInsertRowid);
  const ins = db.prepare("INSERT INTO media (post_id, position, kind, mime, path, size, sha256, created_at) VALUES (?, ?, 'image', 'image/png', ?, 1, ?, ?)");
  for (let i = 0; i < n; i++) {
    seq++;
    ins.run(pid, i, `c${creatorId}/m${seq}.png`, `sha-${seq}`, NOW);
  }
  return pid;
};
const mediaOf = (pid: number) => db.prepare('SELECT id, path, position FROM media WHERE post_id = ? ORDER BY position, id').all(pid) as any[];
const postRow = (pid: number) => db.prepare('SELECT id, creator_id, caption, created_at, source_url, source_key, adult, audience, deleted FROM posts WHERE id = ?').get(pid) as any;
const livePostsOf = (cid: number) => db.prepare('SELECT id FROM posts WHERE creator_id = ? AND deleted = 0').all(cid) as { id: number }[];

// --- Users + app -------------------------------------------------------------
db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, permissions, created_at) VALUES (1, 'admin', 'Admin', 'x', 'admin', '[]', ?), (2, 'plain', 'Plain', 'x', 'member', '[]', ?)").run(NOW, NOW);
const app = express();
app.use(express.json());
app.use((await import('cookie-parser')).default());
app.use((req, _res, next) => {
  const plain = req.header('x-test-user') === 'plain';
  (req as any).user = plain
    ? { id: 2, username: 'plain', display_name: 'Plain', role: 'member', permissions: [], has_pin: false }
    : { id: 1, username: 'admin', display_name: 'Admin', role: 'admin', permissions: [], has_pin: false };
  next();
});
app.use('/api', posts);
app.use('/api', (await import('../routes/creators.js')).creators);
const srv = app.listen(0);
const port = (srv.address() as any).port;
const unstack = async (id: number, plain = false) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/posts/${id}/unstack`, { method: 'POST', headers: plain ? { 'x-test-user': 'plain' } : {} });
  const j: any = await res.json().catch(() => ({}));
  console.log(`POST /posts/${id}/unstack${plain ? ' (plain user)' : ''}`, res.status, JSON.stringify(j).slice(0, 200));
  return Object.assign(j, { status: res.status });
};

// --- (1) Manual unstack of a keyed 3-media post ------------------------------
const carol = mkCreator('carol');
const stack = mkPost(carol, 3, { caption: 'a caption #tagone', adult: 0, audience: 'review', sourceKey: 'ig:xyz789', sourceUrl: 'https://www.instagram.com/p/xyz789/', createdAt: NOW - 5000 });
const before = mediaOf(stack);
const r1 = await unstack(stack);
expect('unstack answers ok with 2 created', r1.status === 200 && r1.ok === true && r1.created === 2);
const origAfter = mediaOf(stack);
expect('original keeps only the position-0 item', origAfter.length === 1 && origAfter[0].id === before[0].id && origAfter[0].position === 0);
expect('original keeps its source_key', postRow(stack).source_key === 'ig:xyz789');
const created: any[] = (r1.posts as number[]).map(postRow);
expect('split-off posts carry no source_key', created.every((p) => p.source_key === null));
expect('split-off posts copy caption, adult, audience, source_url and created_at exactly', created.every((p) => p.caption === 'a caption #tagone' && p.adult === 0 && p.audience === 'review' && p.source_url === 'https://www.instagram.com/p/xyz789/' && p.created_at === NOW - 5000));
const createdMedia = (r1.posts as number[]).map((pid: number) => mediaOf(pid));
expect('each split-off post holds exactly one item at position 0', createdMedia.every((ms) => ms.length === 1 && ms[0].position === 0));
expect('items move in position order', createdMedia[0][0].id === before[1].id && createdMedia[1][0].id === before[2].id);
const tagCount = (pid: number) => (db.prepare('SELECT COUNT(*) FROM post_hashtags WHERE post_id = ?').pluck().get(pid) as number) ?? 0;
expect('hashtags are re-read from the copied caption', created.every((p) => tagCount(p.id) === 1));

// The core copies an 18+ classification exactly (checked directly: the route
// only ever sees adult posts for callers who have 18+ unlocked).
const adultStack = mkPost(carol, 2, { caption: 'adult stack', adult: 1, audience: 'unknown', createdAt: NOW - 4500 });
const core = await unstackPost(adultStack);
const coreCreated: any[] = core.createdIds.map(postRow);
expect('core unstack of an adult post creates 1 post', core.createdIds.length === 1);
expect('the split-off post stays adult with its audience and created_at', coreCreated.every((p) => p.adult === 1 && p.audience === 'unknown' && p.created_at === NOW - 4500));
let coreRefusal = 0;
try {
  await unstackPost(adultStack); // now down to one item
} catch (err) {
  if (err instanceof UnstackRefused) coreRefusal = err.status;
}
expect('core unstack of a 1-item post refuses with 400', coreRefusal === 400);

// --- (2) Refusals --------------------------------------------------------------
const carolLiveBefore = livePostsOf(carol).length;
const single = mkPost(carol, 1, {});
const r2 = await unstack(single);
expect('a 1-item post is refused with 400', r2.status === 400);
expect('refused unstack changes nothing', mediaOf(single).length === 1 && livePostsOf(carol).length === carolLiveBefore + 1);
const r3 = await unstack(999999);
expect('a missing post is refused with 404', r3.status === 404);
const gone = mkPost(carol, 2, {});
db.prepare('UPDATE posts SET deleted = 1, deleted_at = ? WHERE id = ?').run(NOW, gone);
const r4 = await unstack(gone);
expect('a deleted post is refused with 404', r4.status === 404);
const plainTarget = mkPost(carol, 2, {});
const r5 = await unstack(plainTarget, true);
expect('a user without edit rights is refused with 403', r5.status === 403);
expect('forbidden unstack changes nothing', mediaOf(plainTarget).length === 2);

// --- (3) Sweep: only unkeyed posts over 10 items ------------------------------
const dave = mkCreator('dave');
const bigUnkeyed = mkPost(dave, 11, { createdAt: NOW - 4000 });
const bigKeyed = mkPost(dave, 11, { sourceKey: 'grabbit:test:big', createdAt: NOW - 3000 });
const tenUnkeyed = mkPost(dave, 10, { createdAt: NOW - 2000 });
const sweep1 = await runUnstackSweep(ctx);
console.log('sweep1:', sweep1);
expect('sweep reports 1 post unstacked into 10 new posts', sweep1 === 'unstacked 1 posts into 10 new posts');
expect('the 11-item unkeyed post is down to one item', mediaOf(bigUnkeyed).length === 1);
expect('the 11-item keyed post is untouched', mediaOf(bigKeyed).length === 11);
expect('the 10-item unkeyed post is untouched', mediaOf(tenUnkeyed).length === 10);
expect('the sweep made 10 new single-item posts', livePostsOf(dave).length === 3 + 10 && livePostsOf(dave).every((p) => p.id === bigKeyed || p.id === tenUnkeyed || mediaOf(p.id).length === 1));

// --- (4) Sweep cap: at most 25 posts per run ----------------------------------
const erin = mkCreator('erin');
for (let i = 0; i < 27; i++) mkPost(erin, 11, { createdAt: NOW - 1000 + i });
const sweep2 = await runUnstackSweep(ctx);
console.log('sweep2:', sweep2);
expect('a run unstacks at most 25 posts', sweep2 === 'unstacked 25 posts into 250 new posts');
const sweep3 = await runUnstackSweep(ctx);
console.log('sweep3:', sweep3);
expect('the next run finishes the remaining 2', sweep3 === 'unstacked 2 posts into 20 new posts');
const sweep4 = await runUnstackSweep(ctx);
expect('a run with nothing to do reports zero', sweep4 === 'unstacked 0 posts into 0 new posts');

// --- Only stacks on a profile ---------------------------------------------------
const fay = mkCreator('only.stacks');
const fayStacks: number[] = [];
for (let i = 0; i < 80; i++) {
  const id = mkPost(fay, i % 2 ? 2 : 1, { createdAt: NOW + i });
  if (i % 2) fayStacks.push(id);
}
const profilePosts = async (query: string) => {
  const ids: number[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const res: Response = await fetch(`http://127.0.0.1:${port}/api/creators/only.stacks/posts?${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    const j: any = await res.json();
    ids.push(...j.items.map((t: any) => t.id));
    cursor = j.next;
    pages++;
  } while (cursor && pages < 10);
  return { ids, pages };
};
const everyPost = await profilePosts('');
expect('the profile grid lists every post without the filter', everyPost.ids.length === 80);
const onlyStacked = await profilePosts('stacked=1');
expect('?stacked=1 lists exactly the stacked posts, newest first, across pages', onlyStacked.pages === 2 && JSON.stringify(onlyStacked.ids) === JSON.stringify([...fayStacks].reverse()));
expect('any other value of stacked is no filter', (await profilePosts('stacked=0')).ids.length === 80);

// Photos and Videos tabs: a post is listed under each kind it holds.
db.prepare("UPDATE media SET kind = 'video', mime = 'video/mp4' WHERE post_id = ? AND position = 0").run(fayStacks[0]);
db.prepare("UPDATE media SET kind = 'video', mime = 'video/mp4' WHERE post_id IN (SELECT id FROM posts WHERE creator_id = ? AND id NOT IN (SELECT post_id FROM media GROUP BY post_id HAVING COUNT(*) > 1) ORDER BY id LIMIT 3)").run(fay);
const videos = await profilePosts('kind=video');
const photos = await profilePosts('kind=image');
expect('?kind=video lists the posts holding a video, ?kind=image those holding a picture', videos.ids.length === 4 && photos.ids.length === 77);
expect('a mixed stack is listed under both kinds', videos.ids.includes(fayStacks[0]) && photos.ids.includes(fayStacks[0]));
expect('kind and stacked combine', JSON.stringify((await profilePosts('kind=video&stacked=1')).ids) === JSON.stringify([fayStacks[0]]));
expect('an unknown kind is no filter', (await profilePosts('kind=audio')).ids.length === 80);

// --- Owned scenes and movies ------------------------------------------------------
const { setAdultUnlock } = await import('../auth.js');
let unlockCookie = '';
setAdultUnlock({ cookie: (name: string, value: string) => (unlockCookie = `${name}=${value}`) } as any, 1);
const ownWork = async (body: unknown, opts: { unlocked?: boolean; plain?: boolean } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.unlocked !== false) headers.cookie = unlockCookie;
  if (opts.plain) headers['x-test-user'] = 'plain';
  const res = await fetch(`http://127.0.0.1:${port}/api/posts-work`, { method: 'POST', headers, body: JSON.stringify(body) });
  const j: any = await res.json().catch(() => ({}));
  return Object.assign(j, { status: res.status });
};
const gia = mkCreator('own.works');
const insWork = db.prepare("INSERT INTO creator_performer_works (creator_id, source, work_id, type, title, fetched_at) VALUES (?, 'tpdb', ?, ?, ?, ?)");
insWork.run(gia, 's1', 'scene', 'First Scene', NOW);
insWork.run(gia, 'm1', 'movie', 'Big Movie', NOW);
insWork.run(fay, 's9', 'scene', 'Other Profile Scene', NOW);
const gVid = mkPost(gia, 1);
db.prepare("UPDATE media SET kind = 'video', mime = 'video/mp4' WHERE post_id = ?").run(gVid);
const gPic = mkPost(gia, 2);
const gFree = mkPost(gia, 1);
const giaPosts = async (kind: string, unlocked = true) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/creators/own.works/posts?kind=${kind}`, { headers: unlocked ? { cookie: unlockCookie } : {} });
  return ((await res.json()) as any).items.map((t: any) => t.id) as number[];
};
expect('a profile that is not 18+ cannot have matches', (await ownWork({ creator: gia, ids: [gVid], work_id: 's1' })).status === 400);
db.prepare('UPDATE creators SET adult = 1 WHERE id = ?').run(gia);
expect('matching needs 18+ unlocked', (await ownWork({ creator: gia, ids: [gVid], work_id: 's1' }, { unlocked: false })).status === 403);
expect('matching needs the profiles permission', (await ownWork({ creator: gia, ids: [gVid], work_id: 's1' }, { plain: true })).status === 403);
expect('a work of another profile is refused 404', (await ownWork({ creator: gia, ids: [gVid], work_id: 's9' })).status === 404);
expect('a call without a profile is refused 400', (await ownWork({ ids: [gVid], work_id: 's1' })).status === 400);
const asScene = await ownWork({ creator: gia, ids: [gVid, fayStacks[1], 999999], work_id: 's1' });
expect('a post is matched to a scene; a post of another profile and an unknown id are not counted', asScene.status === 200 && asScene.posts === 1 && asScene.kind === 'scene' && asScene.title === 'First Scene');
const asMovie = await ownWork({ creator: gia, ids: [gPic], work_id: 'm1' });
expect('the kind follows the matched work', asMovie.status === 200 && asMovie.kind === 'movie');
expect('Scenes and Movies list the matched posts', JSON.stringify(await giaPosts('scene')) === JSON.stringify([gVid]) && JSON.stringify(await giaPosts('movie')) === JSON.stringify([gPic]));
// Owned works are shown as work cards: the tile names its work, and the
// filmography list says which works the library holds.
db.prepare("UPDATE creator_performer_works SET date = '2019-04-02', site_name = 'Studio One', image_url = 'https://cdn.theporndb.net/s1-wide.jpg', poster_url = 'https://cdn.theporndb.net/s1-tall.jpg' WHERE creator_id = ? AND work_id = 's1'").run(gia);
db.prepare("UPDATE creator_performer_works SET poster_url = 'https://cdn.theporndb.net/m1-tall.jpg', image_url = 'https://cdn.theporndb.net/m1-wide.jpg' WHERE creator_id = ? AND work_id = 'm1'").run(gia);
const giaTiles = async (kind: string, unlocked = true) =>
  ((await (await fetch(`http://127.0.0.1:${port}/api/creators/own.works/posts?kind=${kind}`, { headers: unlocked ? { cookie: unlockCookie } : {} })).json()) as any).items as any[];
const sceneTile = (await giaTiles('scene'))[0];
const movieTile = (await giaTiles('movie'))[0];
expect('an owned scene tile carries its work: title, year, studio and the wide still', sceneTile?.work?.title === 'First Scene' && sceneTile.work.kind === 'scene' && sceneTile.work.year === '2019' && sceneTile.work.site === 'Studio One' && sceneTile.work.cover === 'https://cdn.theporndb.net/s1-wide.jpg');
expect('an owned movie tile carries the poster', movieTile?.work?.title === 'Big Movie' && movieTile.work.kind === 'movie' && movieTile.work.cover === 'https://cdn.theporndb.net/m1-tall.jpg');
expect('tiles outside Scenes and Movies carry no work', (await giaTiles('image')).every((t) => t.work === undefined));
const giaWorks = async (type: string, unlocked = true) =>
  ((await (await fetch(`http://127.0.0.1:${port}/api/creators/${gia}/performer/tpdb/works?type=${type}`, { headers: unlocked ? { cookie: unlockCookie } : {} })).json()) as any).works as any[] | undefined;
expect('the filmography list marks an owned scene with its post', (await giaWorks('scene'))?.find((w) => w.work_id === 's1')?.post === gVid);
expect('the filmography list marks an owned movie with its post', (await giaWorks('movie'))?.find((w) => w.work_id === 'm1')?.post === gPic);
insWork.run(gia, 's2', 'scene', 'Unowned Scene', NOW);
expect('a work the library does not hold is listed with no post', (await giaWorks('scene'))?.find((w) => w.work_id === 's2')?.post === null);
expect('a matched post leaves Photos and Videos', (await giaPosts('video')).length === 0 && JSON.stringify(await giaPosts('image')) === JSON.stringify([gFree]));
db.prepare('UPDATE creators SET adult = 0 WHERE id = ?').run(gia);
expect('on a profile no longer 18+ the matches do not exist: nothing under Scenes or Movies, the posts back under Photos and Videos', (await giaPosts('scene')).length === 0 && (await giaPosts('movie', false)).length === 0 && JSON.stringify(await giaPosts('video', false)) === JSON.stringify([gVid]) && (await giaPosts('image')).length === 2);
db.prepare('UPDATE creators SET adult = 1 WHERE id = ?').run(gia);
db.prepare('UPDATE posts SET creator_id = ? WHERE id = ?').run(fay, gPic);
db.prepare('UPDATE creators SET adult = 1 WHERE id = ?').run(fay);
const fayMovies = ((await (await fetch(`http://127.0.0.1:${port}/api/creators/only.stacks/posts?kind=movie`, { headers: { cookie: unlockCookie } })).json()) as any).items.length;
expect('a match does not follow a post to another profile', fayMovies === 0 && (await giaPosts('movie')).length === 0);
db.prepare('UPDATE posts SET creator_id = ? WHERE id = ?').run(gia, gPic);
db.prepare('UPDATE creators SET adult = 0 WHERE id = ?').run(fay);
const rematch = await ownWork({ creator: gia, ids: [gVid], work_id: 'm1' });
expect('matching again replaces the match', rematch.kind === 'movie' && (await giaPosts('scene')).length === 0 && (await giaPosts('movie')).length === 2);
db.prepare("DELETE FROM creator_performer_works WHERE creator_id = ?").run(gia);
expect('re-fetching the filmography does not drop what is owned', (await giaPosts('movie')).length === 2);
expect('an owned tile keeps its matched title when the filmography row is gone', (await giaTiles('movie')).every((t) => t.work?.title === 'Big Movie' && t.work.cover === null));
const cleared = await ownWork({ creator: gia, ids: [gVid, gPic, gFree], work_id: null });
expect('removing the match puts the posts back', cleared.status === 200 && cleared.posts === 2 && (await giaPosts('movie')).length === 0 && JSON.stringify(await giaPosts('video')) === JSON.stringify([gVid]));

// --- Bulk unstack ---------------------------------------------------------------
const bulk = async (body: unknown, plain = false) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/posts-unstack`, { method: 'POST', headers: { 'content-type': 'application/json', ...(plain ? { 'x-test-user': 'plain' } : {}) }, body: JSON.stringify(body) });
  const j: any = await res.json().catch(() => ({}));
  return Object.assign(j, { status: res.status });
};
const dora = mkCreator('bulk.one');
const bA = mkPost(dora, 3);
const bB = mkPost(dora, 2, { sourceKey: 'ig:bulk1' });
const bSingle = mkPost(dora, 1);
const bHand = mkPost(dora, 4);
db.prepare('UPDATE posts SET manual_stack = 1 WHERE id = ?').run(bHand);
const bCover = mkPost(dora, 5, { sourceKey: 'thenude-cover:77' });
const other = mkCreator('bulk.two');
const bOther = mkPost(other, 3);
expect('a member without the profiles permission cannot bulk unstack', (await bulk({ creator: dora }, true)).status === 403);
expect('a call without posts or a profile is refused 400', (await bulk({})).status === 400);
const dry = await bulk({ creator: dora, dry: true });
expect('the dry run counts the stacks and changes nothing', dry.status === 200 && dry.count === 2 && livePostsOf(dora).length === 5);
const all = await bulk({ creator: dora });
expect('the whole-profile unstack splits every ordinary stack', all.status === 200 && all.posts === 2 && all.created === 3 && all.more === false && mediaOf(bA).length === 1 && mediaOf(bB).length === 1);
expect('hand-made stacks and TheNude cover albums are left alone', mediaOf(bHand).length === 4 && mediaOf(bCover).length === 5);
expect('another profile is untouched', mediaOf(bOther).length === 3);
expect('a second run finds nothing', (await bulk({ creator: dora, dry: true })).count === 0);
const picked = await bulk({ ids: [bHand, bSingle, bOther, 999999] });
expect('picked posts are split, also a hand-made stack; a single item and an unknown id are not counted', picked.status === 200 && picked.posts === 2 && picked.created === 5 && mediaOf(bHand).length === 1 && mediaOf(bOther).length === 1 && mediaOf(bSingle).length === 1);
expect('every post of the profile ends with exactly one item, except the cover album', livePostsOf(dora).every((r) => r.id === bCover || mediaOf(r.id).length === 1) && livePostsOf(dora).length === 5 + 3 + 3);

srv.close();
console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
