/**
 * Smoke test for the P2 History package: viewing-history recording, the
 * per-user history list (newest first, grid-tile shaped) and clearing it.
 *
 * The endpoints themselves predate the package (server/routes/social.ts);
 * this suite pins the contract the /history page renders against:
 *   POST /api/posts/:id/view   records (or refreshes) a view
 *   GET    /api/history        the signed-in user's tiles, newest first
 *   DELETE /api/history        clears only the caller's own history
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR, never on a real library:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-history.ts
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

const call = async (method: string, url: string, role = 'admin') => {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'x-test-role': role } });
  const text = await res.text();
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {
    j = null;
  }
  return { status: res.status, j };
};
const historyIds = async (role = 'admin'): Promise<number[]> => {
  const r = await call('GET', '/api/history', role);
  return (r.j?.items ?? []).map((t: any) => t.id);
};

// --- Seed: the two test users as real rows (post_views references users), ------
// --- one creator, and two posts with one image each ------------------------------
db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (1, 'admin', 'Admin', 'unused', 'admin', ?)").run(Date.now());
db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (2, 'member', 'Member', 'unused', 'member', ?)").run(Date.now());
const creatorId = Number(
  db.prepare("INSERT INTO creators (handle, display_name, bio, avatar_path, adult, created_at) VALUES ('hist.test', 'Hist Test', '', NULL, 0, ?)").run(Date.now())
    .lastInsertRowid,
);
const seedPost = (caption: string): number => {
  const postId = Number(
    db.prepare('INSERT INTO posts (creator_id, caption, created_at, imported_at, adult) VALUES (?, ?, ?, ?, 0)').run(creatorId, caption, Date.now(), Date.now())
      .lastInsertRowid,
  );
  db.prepare("INSERT INTO media (post_id, position, kind, mime, path, size, width, height, created_at) VALUES (?, 0, 'image', 'image/jpeg', ?, 3, 10, 10, ?)").run(
    postId,
    `hist/${postId}.jpg`,
    Date.now(),
  );
  return postId;
};
const postA = seedPost('first post');
const postB = seedPost('second post');

// --- Recording -------------------------------------------------------------------
expect('history starts empty', (await historyIds()).length === 0);
expect('viewing a missing post is a 404', (await call('POST', '/api/posts/999999/view')).status === 404);
expect('viewing post A answers ok', (await call('POST', `/api/posts/${postA}/view`)).j?.ok === true);
expect('viewing post B answers ok', (await call('POST', `/api/posts/${postB}/view`)).j?.ok === true);

// Deterministic order: A viewed a minute before B, whatever the wall clock did.
const T0 = 1_700_000_000_000;
db.prepare('UPDATE post_views SET viewed_at = ? WHERE post_id = ?').run(T0, postA);
db.prepare('UPDATE post_views SET viewed_at = ? WHERE post_id = ?').run(T0 + 60_000, postB);
expect('history is newest first', JSON.stringify(await historyIds()) === JSON.stringify([postB, postA]));

const first = await call('GET', '/api/history');
const tile = first.j?.items?.[0];
expect('tiles carry the grid shape', tile?.id === postB && typeof tile?.media_id === 'number' && tile?.thumb === `/m/${tile?.media_id}/t` && tile?.count === 1);

expect('re-viewing post A answers ok', (await call('POST', `/api/posts/${postA}/view`)).j?.ok === true);
expect('a re-view moves the post to the top without duplicating it', JSON.stringify(await historyIds()) === JSON.stringify([postA, postB]));

// --- Per-user isolation ------------------------------------------------------------
expect("the other account's history is still empty", (await historyIds('member')).length === 0);
expect('the other account can view post A', (await call('POST', `/api/posts/${postA}/view`, 'member')).j?.ok === true);
expect("the other account's history holds only its own view", JSON.stringify(await historyIds('member')) === JSON.stringify([postA]));
expect('the first account is unaffected by the other account viewing', JSON.stringify(await historyIds()) === JSON.stringify([postA, postB]));

// --- Clearing ----------------------------------------------------------------------
const cleared = await call('DELETE', '/api/history');
expect('clearing answers ok with the removed count', cleared.j?.ok === true && cleared.j?.removed === 2);
expect('history is empty after clearing', (await historyIds()).length === 0);
expect("clearing one account leaves the other account's history alone", JSON.stringify(await historyIds('member')) === JSON.stringify([postA]));
expect('clearing an already-empty history removes nothing', (await call('DELETE', '/api/history')).j?.removed === 0);

srv.close();
console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
