/**
 * Smoke test for the P1 Collections package: the collections endpoint
 * contract the viewer "save to" sheet and the /collections pages render
 * against (server/routes/social.ts — the endpoints predate the package;
 * this suite pins their behaviour):
 *   GET    /api/collections                  caller's collections, with visible-post counts and covers
 *   POST   /api/collections                  create (unique name per user)
 *   PATCH  /api/collections/:id              rename
 *   DELETE /api/collections/:id              delete the collection only, never its posts
 *   GET    /api/collections/:id/posts        the collection's posts as grid tiles
 *   POST   /api/collections/:id/items        add a post (idempotent)
 *   DELETE /api/collections/:id/items/:postId  remove a post (the post survives)
 *   GET    /api/posts/:id/collections        which of the caller's collections hold a post
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR, never on a real library:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-collections.ts
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';

const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (path.resolve(process.env.IMPORT_DIR || '') !== path.join(path.resolve(T), 'import')) throw new Error('Set IMPORT_DIR=$T/import');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
fs.mkdirSync(path.join(T, 'media'), { recursive: true });
fs.mkdirSync(path.join(T, 'import'), { recursive: true });

const { db } = await import('../db/index.js');
const { social } = await import('../routes/social.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};

// --- App under test ------------------------------------------------------------
const USERS: Record<string, any> = {
  admin: { id: 1, username: 'admin', display_name: 'Admin', role: 'admin', permissions: [], has_pin: false, hide_splus: false },
  member: { id: 2, username: 'member', display_name: 'Member', role: 'member', permissions: [], has_pin: false, hide_splus: false },
};
const app = express();
app.use(cookieParser());
app.use(express.json());
app.use((req, _res, next) => {
  (req as any).user = USERS[String(req.headers['x-test-role'] || 'admin')];
  next();
});
app.use('/api', social);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(err?.status || 500).json({ error: err?.message || 'error' });
});
const srv = app.listen(0);
const port = (srv.address() as any).port;

const call = async (method: string, url: string, role = 'admin', body?: unknown) => {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: { 'x-test-role': role, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {
    j = null;
  }
  return { status: res.status, j };
};
const listCollections = async (role = 'admin'): Promise<any[]> => (await call('GET', '/api/collections', role)).j?.items ?? [];
const membership = async (postId: number, role = 'admin'): Promise<number[]> => (await call('GET', `/api/posts/${postId}/collections`, role)).j?.items ?? [];
const collectionPostIds = async (id: number, role = 'admin'): Promise<number[]> =>
  ((await call('GET', `/api/collections/${id}/posts`, role)).j?.items ?? []).map((t: any) => t.id);

// --- Seed: the two test users as real rows, one creator, two posts --------------
db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (1, 'admin', 'Admin', 'unused', 'admin', ?)").run(Date.now());
db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (2, 'member', 'Member', 'unused', 'member', ?)").run(Date.now());
const creatorId = Number(
  db.prepare("INSERT INTO creators (handle, display_name, bio, avatar_path, adult, created_at) VALUES ('coll.test', 'Coll Test', '', NULL, 0, ?)").run(Date.now())
    .lastInsertRowid,
);
const seedPost = (caption: string): number => {
  const postId = Number(
    db.prepare('INSERT INTO posts (creator_id, caption, created_at, imported_at, adult) VALUES (?, ?, ?, ?, 0)').run(creatorId, caption, Date.now(), Date.now())
      .lastInsertRowid,
  );
  db.prepare("INSERT INTO media (post_id, position, kind, mime, path, size, width, height, created_at) VALUES (?, 0, 'image', 'image/jpeg', ?, 3, 10, 10, ?)").run(
    postId,
    `coll/${postId}.jpg`,
    Date.now(),
  );
  return postId;
};
const postA = seedPost('first post');
const postB = seedPost('second post');

// --- Creating --------------------------------------------------------------------
expect('the collection list starts empty', (await listCollections()).length === 0);
expect('creating without a name is a 400', (await call('POST', '/api/collections', 'admin', { name: '  ' })).status === 400);
const created = await call('POST', '/api/collections', 'admin', { name: 'Favourites' });
expect('creating answers 201 with the new id', created.status === 201 && typeof created.j?.id === 'number' && created.j?.name === 'Favourites');
const colId = created.j.id as number;
expect('a duplicate name is a 409', (await call('POST', '/api/collections', 'admin', { name: 'Favourites' })).status === 409);
const listed = await listCollections();
expect('the list shows the new collection empty and coverless', listed.length === 1 && listed[0].id === colId && listed[0].count === 0 && listed[0].cover === null);

// --- Membership --------------------------------------------------------------------
expect('no collection holds post A yet', (await membership(postA)).length === 0);
expect('membership of a missing post is a 404', (await call('GET', '/api/posts/999999/collections')).status === 404);
expect('adding a missing post is a 404', (await call('POST', `/api/collections/${colId}/items`, 'admin', { post_id: 999999 })).status === 404);
expect('adding post A answers ok', (await call('POST', `/api/collections/${colId}/items`, 'admin', { post_id: postA })).j?.ok === true);
expect('post A now reports the collection', JSON.stringify(await membership(postA)) === JSON.stringify([colId]));
expect('adding post A again answers ok', (await call('POST', `/api/collections/${colId}/items`, 'admin', { post_id: postA })).j?.ok === true);
expect('a duplicate add does not duplicate the membership', (await membership(postA)).length === 1);
expect('adding post B answers ok', (await call('POST', `/api/collections/${colId}/items`, 'admin', { post_id: postB })).j?.ok === true);

const withItems = await listCollections();
expect('the list count follows the membership', withItems[0].count === 2);
const cover = withItems[0].cover;
expect('the cover is a grid tile of a member post', !!cover && (cover.id === postA || cover.id === postB) && cover.thumb === `/m/${cover.media_id}/t`);

const postsPage = await call('GET', `/api/collections/${colId}/posts`);
expect('the posts page names the collection', postsPage.j?.collection?.id === colId && postsPage.j?.collection?.name === 'Favourites');
expect(
  'the posts page lists both posts as tiles, newest addition first',
  JSON.stringify((postsPage.j?.items ?? []).map((t: any) => t.id)) === JSON.stringify([postB, postA]),
);

// --- Renaming ----------------------------------------------------------------------
expect('renaming answers with the new name', (await call('PATCH', `/api/collections/${colId}`, 'admin', { name: 'Best of' })).j?.name === 'Best of');
const second = await call('POST', '/api/collections', 'admin', { name: 'Other' });
expect('renaming onto an existing name is a 409', (await call('PATCH', `/api/collections/${second.j.id}`, 'admin', { name: 'Best of' })).status === 409);
await call('DELETE', `/api/collections/${second.j.id}`);

// --- Removing an item ----------------------------------------------------------------
expect('removing post B answers ok', (await call('DELETE', `/api/collections/${colId}/items/${postB}`)).j?.ok === true);
expect('post B no longer reports the collection', (await membership(postB)).length === 0);
expect('the collection now holds only post A', JSON.stringify(await collectionPostIds(colId)) === JSON.stringify([postA]));
expect('the removed post itself still exists', !!db.prepare('SELECT 1 FROM posts WHERE id = ?').get(postB));
expect('the removed post can be saved again', (await call('POST', `/api/collections/${colId}/items`, 'admin', { post_id: postB })).j?.ok === true);

// --- Per-user isolation ----------------------------------------------------------------
expect("the other account's list is empty", (await listCollections('member')).length === 0);
expect("the other account's membership view is empty", (await membership(postA, 'member')).length === 0);
expect("the other account cannot read the collection's posts", (await call('GET', `/api/collections/${colId}/posts`, 'member')).status === 404);
expect('the other account cannot add to the collection', (await call('POST', `/api/collections/${colId}/items`, 'member', { post_id: postA })).status === 404);
expect('the other account cannot rename the collection', (await call('PATCH', `/api/collections/${colId}`, 'member', { name: 'Stolen' })).status === 404);
expect('the other account cannot delete the collection', (await call('DELETE', `/api/collections/${colId}`, 'member')).status === 404);
expect('the collection survived the other account', (await listCollections()).length === 1);

// --- Deleting the collection -------------------------------------------------------------
expect('deleting answers ok', (await call('DELETE', `/api/collections/${colId}`)).j?.ok === true);
expect('the list is empty after deleting', (await listCollections()).length === 0);
expect('membership is gone with the collection', (await membership(postA)).length === 0);
expect('both posts survive the collection delete', db.prepare('SELECT COUNT(*) c FROM posts').pluck().get() === 2);

srv.close();
console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
