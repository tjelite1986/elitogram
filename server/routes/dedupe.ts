import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import fsp from 'node:fs/promises';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { db, now } from '../db/index.js';
import { effectiveAudience } from '../audience.js';
import { ah } from '../http.js';
import { indexPost, linkMentionsSafely } from '../library.js';
import { isReferenced, purgePosts } from '../jobs/maintenance.js';
import { config } from '../config.js';
import { APP_DIRS, mediaAbs, mediaIdentity, moveFile, sha256File } from '../media/files.js';
import { cacheClean, cacheRebuild, cacheStatus, parseCursor, type Cancel } from '../media/cache.js';

/**
 * Grabbit dedupe v1: Elitogram's side of Grabbit's Smart Duplicate Manager.
 *
 * Grabbit reads the media folder (read-only) and never writes to it. It asks
 * here which posts use a file, and asks this app to tidy the thumbnail cache,
 * which only this app may change.
 *
 *   POST /api/dedupe/v1/lookup        { paths: [mediaRel] } -> which posts, creators or stories use each file
 *   POST /api/dedupe/v1/delete-post   { path, sha256, op?, survivor? } -> { id, uid, bytes, postId, ... }
 *   POST /api/dedupe/v1/hold-import   { path, sha256, survivor, op? }  -> hold a .processed import file
 *   POST /api/dedupe/v1/restore       { id, uid? }          -> undo a delete-post or hold-import
 *   POST /api/dedupe/v1/purge         { id, uid? }          -> permanently remove a held entry
 *   GET  /api/dedupe/v1/cache                               -> thumbnail cache counts
 *   POST /api/dedupe/v1/cache/clean   { dryRun }            -> removes unused thumbnails
 *   POST /api/dedupe/v1/cache/rebuild { dryRun, retryFailed, cursor } -> makes missing thumbnails, a batch at a time
 *
 * cache/rebuild answers within about 15 s, counted from the request's arrival
 * (the cache walk and DB query included), with:
 *   made          thumbnails made by this call
 *   failed        thumbnails that failed in this call
 *   failures      [{ id, error, at }]: media ids parked as failed (this call or
 *                 earlier ones), newest first, at most 20; error is short text
 *   skipped       media skipped because their thumbnail is still being made in
 *                 the background (an earlier call ran out of time on it) or
 *                 failed within the last 30 minutes
 *   missing       media still without a thumbnail, skipped ones included
 *   remaining     of those, the ones a next call would try: skipped and just
 *                 failed media are not counted, so looping while remaining > 0
 *                 ends
 *   inProgress    1 when this call ran out of time on a thumbnail that goes on
 *                 in the background (that media is skipped from then on)
 *   stoppedEarly  true when the call stopped before its batch was done
 *   stopReason    'time' | 'disconnected' | null
 *   cursor        where the next call continues ("v1.<n>"), or null once
 *                 this call reached the end of the library with nothing
 *                 left to try. Send it back verbatim as the request's cursor;
 *                 any other value is refused with 400. Without one a call
 *                 starts at the newest media.
 *   discoveryIncomplete  true when this call did not look at every media
 *                 row up to the end (time ran out, or a full batch was
 *                 found); missing and remaining then count only the part
 *                 covered, and the cursor names where to go on
 * retryFailed: true forgets the parked failures first, so this call tries
 * them again (in-flight ones stay skipped until they finish). The memory is
 * per process and lasts 30 minutes per media id. dryRun answers
 * { dryRun, missing, skipped, limit, cursor, discoveryIncomplete } and
 * changes nothing; it covers what fits in the time budget, like a rebuild.
 *
 * delete-post is how a duplicate post is removed from Grabbit: this app
 * verifies the file's bytes against sha256, soft-deletes the single-media
 * post that uses it (the same deleted flag the UI sets; the file stays) and
 * records a held entry in dedupe_deletes. The answer's id (and uid) name
 * that entry, not the post; postId is the post, or null for an orphan file
 * no post, creator or story uses, which is held the same way. A post that
 * was already soft-deleted is adopted as it is. Multi-media posts, creator
 * pictures/banners, stories and thumbnails are refused with 409 { error,
 * fix }: only a whole single-media post (or an orphan) can be held, so a
 * purge can never take media the caller did not name. op is an idempotency
 * key: the same op with the same path and sha256 answers the same held
 * entry instead of deleting twice (after a restore it holds the post
 * again under the same id); the same op for anything else is refused.
 *
 * survivor ({ path, sha256 }, a media path) names the copy that stays:
 * for a near duplicate its bytes differ from the victim's, for an exact
 * one they match. When given, it is verified before anything is held --
 * a regular file, not a symlink, hashing to sha256, used by a live post
 * (deleted = 0) -- and stored on the entry; the answer then carries it.
 * purge re-verifies a stored survivor the same way and refuses (409, the
 * entry stays held) when it is gone, changed or no longer live, so the
 * last copy is never purged on the word of an earlier check. Without a
 * survivor, delete-post behaves exactly as before.
 *
 * hold-import is the same idea for a file the importer already processed:
 * path is import-relative and must lie under .processed/ (anything else
 * is refused; a file still waiting to be imported is never taken), the
 * survivor is required, and the file moves to import/.dedupe-held/<uid>,
 * which the importer never scans (it skips dot folders). The entry is
 * kind 'import' with postId null; restore moves the file back to its
 * .processed path (refusing when something is there again) and purge
 * unlinks the held file after re-verifying the survivor. A purged import
 * entry is no tombstone: the same bytes may be imported again. When the
 * file is already gone and no entry holds it, a verified live survivor
 * answers { ok: true, alreadyGone: true, id: null } with no entry made;
 * without a verifiable survivor that is a 409, like any other refusal.
 *
 * restore undoes a held entry (the post is un-deleted, as in the UI; an
 * orphan's file was never touched). purge permanently removes a held
 * entry's post, media row and file through the same purgePosts the
 * cleaning page uses, so a file another table still references is kept
 * and reported, and thumbnails are left for cache/clean, exactly as a UI
 * purge leaves them. Only held entries can be purged: a restored entry,
 * or a post someone restored in the UI meanwhile, is refused with 409.
 * Purging twice answers the same purged entry. The held row stays behind
 * as a tombstone (path, sha256, source_key): sync and import check it, so
 * a purged post is not recreated by a redelivery or the next sync. A
 * manual upload of the same bytes is still allowed; only the automatic
 * paths treat the tombstone as already known.
 *
 * There is no link here: posts never share a media file in this app.
 *
 * Machine to machine only: X-Grabbit-Dedupe-Token must match the secret in
 * GRABBIT_DEDUPE_TOKEN_FILE (the only source), at least 32 characters.
 * Unset means every route refuses. Mounted before the session and origin
 * checks, so a browser cookie never reaches these routes and never helps.
 */
export const dedupe = Router();

function expectedToken(): string | null {
  // The mounted file is the only source, the same one Grabbit reads. It is
  // read on every request, so a rotated or removed token takes effect at
  // once; a missing or unreadable file switches the routes off.
  let value: string | null = null;
  const file = process.env.GRABBIT_DEDUPE_TOKEN_FILE;
  if (file) {
    try {
      value = fs.readFileSync(file, 'utf8').trim() || null;
    } catch {
      value = null;
    }
  }
  if (value && value.length < 32) value = null;
  return value;
}

function tokenOk(given: string | undefined): boolean {
  const expected = expectedToken();
  if (!expected || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

dedupe.use((req: Request, res: Response, next: NextFunction) => {
  // Rebuild's time budget starts here, before auth, body parsing and the walk.
  res.locals.startedAt = Date.now();
  if (!tokenOk(req.get('x-grabbit-dedupe-token'))) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
});

// The body is parsed only after the token matched, and a bad body gets a 4xx
// here (the app's own error handler sits after the session middleware).
dedupe.use(express.json({ limit: '1mb' }));
dedupe.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (err && typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
    res.status(err.status).json({ error: err.type === 'entity.parse.failed' ? 'Invalid JSON' : 'Bad request body' });
    return;
  }
  next(err);
});

const dryRunOf = (req: Request) => req.body?.dryRun !== false;

// The response closing before it was sent means the client gave up (Grabbit
// stops waiting after 20 s): clean and rebuild then stop starting new work
// and release the cache lock.
function cancelOnClose(res: Response): Cancel {
  let gone = false;
  res.on('close', () => {
    if (!res.writableEnded) gone = true;
  });
  return { cancelled: () => gone };
}

dedupe.get('/cache', ah(async (_req, res) => res.json(await cacheStatus())));
dedupe.post('/cache/clean', ah(async (req, res) => {
  const cancel = cancelOnClose(res);
  const out = await cacheClean(dryRunOf(req), cancel);
  if (!cancel.cancelled()) res.json(out);
}));
dedupe.post('/cache/rebuild', ah(async (req, res) => {
  const cancel = cancelOnClose(res);
  const startedAt = typeof res.locals.startedAt === 'number' ? res.locals.startedAt : Date.now();
  // Absent or null starts at the top; anything else must be a cursor this
  // app handed out.
  const raw = req.body?.cursor;
  const cursor = raw === undefined || raw === null ? null : parseCursor(raw);
  if (raw !== undefined && raw !== null && cursor === null) {
    res.status(400).json({ error: 'Invalid cursor' });
    return;
  }
  const out = await cacheRebuild(dryRunOf(req), cancel, { startedAt, retryFailed: req.body?.retryFailed === true, cursor });
  if (!cancel.cancelled()) res.json(out);
}));

interface Ref {
  type: string;
  id: number;
  label: string;
  audience?: string;
  likes?: number;
  comments?: number;
  deleted?: boolean;
}

const postRefs = db.prepare(
  `SELECT p.id, p.caption, p.deleted, p.adult, p.audience, c.adult AS c_adult, c.audience AS c_audience,
          COALESCE(c.handle, u.username) AS who,
          (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS likes,
          (SELECT COUNT(*) FROM comments k WHERE k.post_id = p.id) AS comments
     FROM media m JOIN posts p ON p.id = m.post_id LEFT JOIN creators c ON c.id = p.creator_id LEFT JOIN users u ON u.id = p.user_id
    WHERE m.id = ?`,
);

function postRef(mediaId: number, type: string): Ref | null {
  const p = postRefs.get(mediaId) as any;
  if (!p) return null;
  return {
    type,
    id: p.id,
    label: [p.who ? `@${p.who}` : null, p.caption ? String(p.caption).slice(0, 60) : null].filter(Boolean).join(' ') || `#${p.id}`,
    audience: effectiveAudience(p),
    likes: p.likes,
    comments: p.comments,
    deleted: !!p.deleted,
  };
}

const THUMB = /^_thumbs\/[^/]+\/m(\d+)(?:-([0-9a-f]{12}))?_\d+\.webp$/;

function describe(rel: string): { role: string; regenerable: boolean; refs: Ref[] } {
  const thumb = THUMB.exec(rel);
  if (thumb) {
    const row = db.prepare('SELECT id, sha256, path, created_at FROM media WHERE id = ?').get(Number(thumb[1])) as any;
    const current = !!row && !!thumb[2] && mediaIdentity(row) === `${thumb[1]}-${thumb[2]}`;
    const ref = current ? postRef(row.id, 'thumbnail of post') : null;
    return { role: current ? 'thumbnail' : 'unused thumbnail', regenerable: true, refs: ref ? [ref] : [] };
  }
  const top = rel.split('/')[0];
  if (top === APP_DIRS.avatars || top === APP_DIRS.banners) {
    const col = top === APP_DIRS.avatars ? 'avatar_path' : 'banner_path';
    const what = top === APP_DIRS.avatars ? 'picture' : 'banner';
    const refs: Ref[] = (db.prepare(`SELECT id, handle FROM creators WHERE ${col} = ?`).all(rel) as any[]).map((c) => ({ type: `${what} of creator`, id: c.id, label: `@${c.handle}` }));
    if (col === 'avatar_path') {
      for (const u of db.prepare('SELECT id, username FROM users WHERE avatar_path = ?').all(rel) as any[]) refs.push({ type: 'picture of account', id: u.id, label: `@${u.username}` });
    }
    return { role: refs.length ? what : 'none', regenerable: false, refs };
  }
  if (top === APP_DIRS.stories) {
    const refs = (db.prepare('SELECT s.id, u.username FROM stories s JOIN users u ON u.id = s.user_id WHERE s.path = ?').all(rel) as any[]).map((s) => ({ type: 'story', id: s.id, label: `@${s.username}` }));
    return { role: refs.length ? 'story' : 'none', regenerable: false, refs };
  }
  const refs = (db.prepare('SELECT id FROM media WHERE path = ?').all(rel) as any[]).map((m) => postRef(m.id, 'post')).filter((r): r is Ref => !!r);
  return { role: refs.length ? 'media' : 'none', regenerable: false, refs };
}

dedupe.post('/lookup', (req, res) => {
  const paths = req.body?.paths;
  if (!Array.isArray(paths) || paths.length > 500) {
    res.status(400).json({ error: 'paths must be a list of at most 500' });
    return;
  }
  const items = [];
  for (const p of paths) {
    if (typeof p !== 'string' || !p || p.length > 1024 || p.includes('\0') || p.startsWith('/') || p.split('/').includes('..')) {
      res.status(400).json({ error: 'Not a media path' });
      return;
    }
    let abs: string;
    try {
      abs = mediaAbs(p);
    } catch {
      res.status(400).json({ error: 'Not a media path' });
      return;
    }
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(abs);
    } catch {
      st = null;
    }
    items.push({ path: p, nlink: st ? st.nlink : 0, ino: st ? String(st.ino) : null, ...describe(p) });
  }
  res.json({ items });
});


// --- delete-post / restore / purge ------------------------------------------
//
// A held entry (dedupe_deletes) is the only thing restore and purge accept,
// so Grabbit can only ever undo or finish a delete it started here, never
// purge a post someone deleted in the UI for another reason. The row has no
// foreign key to posts on purpose: after a purge it is the tombstone that
// stops sync/import recreating the post (see library.ts, importer.ts and
// sync/sources.ts).

interface Held {
  id: number;
  uid: string;
  op: string | null;
  post_id: number | null;
  media_id: number | null;
  path: string;
  sha256: string;
  bytes: number;
  source_key: string | null;
  was_deleted: number;
  state: 'held' | 'restored' | 'purged';
  kind: 'post' | 'import';
  survivor_path: string | null;
  survivor_sha256: string | null;
  held_path: string | null;
  created_at: number;
  updated_at: number;
}

interface Survivor {
  path: string;
  sha256: string;
}

function fail(res: Response, status: number, error: string, fix?: string): void {
  res.status(status).json(fix ? { error, fix } : { error });
}

function heldOut(h: Held, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    id: h.id,
    uid: h.uid,
    bytes: h.bytes,
    postId: h.post_id,
    path: h.path,
    sha256: h.sha256,
    state: h.state,
    kind: h.kind,
    orphan: h.kind === 'post' && h.post_id === null,
    alreadyDeleted: !!h.was_deleted,
    ...(h.kind === 'import' ? { alreadyGone: false } : {}),
    ...(h.survivor_path && h.survivor_sha256 ? { survivor: { path: h.survivor_path, sha256: h.survivor_sha256 } } : {}),
    ...extra,
  };
}

const storedSurvivor = (h: Held): Survivor | null =>
  h.survivor_path && h.survivor_sha256 ? { path: h.survivor_path, sha256: h.survivor_sha256 } : null;

const sameSurvivor = (a: Survivor | null, b: Survivor | null): boolean =>
  !!a && !!b && a.path === b.path && a.sha256 === b.sha256;

const heldById = (id: number) => db.prepare('SELECT * FROM dedupe_deletes WHERE id = ?').get(id) as Held | undefined;
const heldByUid = (uid: string) => db.prepare('SELECT * FROM dedupe_deletes WHERE uid = ?').get(uid) as Held | undefined;
const heldByOp = (op: string) => db.prepare('SELECT * FROM dedupe_deletes WHERE op = ?').get(op) as Held | undefined;

/** The entry restore/purge named: id, uid, or both (which must agree). */
function namedHeld(req: Request, res: Response): Held | null {
  const { id, uid } = req.body ?? {};
  const hasId = id !== undefined && id !== null;
  const hasUid = uid !== undefined && uid !== null;
  if (!hasId && !hasUid) {
    fail(res, 400, 'id or uid is required', 'Send the id (and uid) delete-post answered');
    return null;
  }
  if (hasId && (!Number.isInteger(id) || id <= 0)) {
    fail(res, 400, 'id must be a positive integer');
    return null;
  }
  if (hasUid && (typeof uid !== 'string' || !uid || uid.length > 128)) {
    fail(res, 400, 'uid must be a string');
    return null;
  }
  const h = hasId ? heldById(id) : heldByUid(uid);
  if (!h || (hasId && hasUid && h.uid !== uid)) {
    fail(res, 404, 'No such dedupe delete', 'Use the id and uid delete-post answered; an entry purged before this app recorded them cannot be restored');
    return null;
  }
  return h;
}

function validMediaRel(p: unknown): p is string {
  return (
    typeof p === 'string' &&
    !!p &&
    p.length <= 1024 &&
    !p.includes('\0') &&
    !p.startsWith('/') &&
    !p.endsWith('/') &&
    p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
  );
}

type SurvivorParse = { survivor: Survivor | null } | { status: number; error: string; fix: string };

function parseSurvivor(raw: unknown, required: boolean): SurvivorParse {
  if (raw === undefined || raw === null) {
    return required
      ? { status: 409, error: 'survivor is required', fix: 'Name the surviving copy as survivor: { path, sha256 }; nothing is held without a verified survivor' }
      : { survivor: null };
  }
  const s = raw as { path?: unknown; sha256?: unknown };
  if (typeof raw !== 'object' || !validMediaRel(s.path) || typeof s.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(s.sha256)) {
    return { status: 400, error: 'survivor must be { path, sha256 } with a media path and 64 hex characters', fix: 'Send the media-relative path lookup was given for the surviving copy' };
  }
  return { survivor: { path: s.path, sha256: s.sha256.toLowerCase() } };
}

const parseOp = (op: unknown): string | null | undefined =>
  op === undefined || op === null ? null : typeof op === 'string' && op && op.length <= 200 ? op : undefined;

/** A live post (deleted = 0) uses the survivor file, by media row. */
function survivorLive(s: Survivor): boolean {
  return !!db
    .prepare('SELECT 1 FROM media m JOIN posts p ON p.id = m.post_id WHERE m.path = ? AND p.deleted = 0 LIMIT 1')
    .get(s.path);
}

/**
 * The survivor must still be the copy that stays: a regular file (never a
 * symlink), hashing to the named sha256, used by a live post. Answers an
 * error message, or null when the survivor checks out. The live-post part
 * is asked again after hashing, since hashing takes time.
 */
async function verifySurvivor(s: Survivor): Promise<string | null> {
  let abs: string;
  try {
    abs = mediaAbs(s.path);
  } catch {
    return 'The survivor path is not a media path';
  }
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return 'The survivor file is not there';
  }
  if (st.isSymbolicLink() || !st.isFile()) return 'The survivor path is not a regular file';
  if ((await sha256File(abs).catch(() => null)) !== s.sha256) return 'The survivor sha256 does not match its file';
  if (!survivorLive(s)) return 'No live post uses the survivor file';
  return null;
}

const SURVIVOR_FIX = 'Keep a live post holding the survivor file, or name another survivor; nothing was changed';

// --- hold-import -------------------------------------------------------------
//
// Held import files wait in import/.dedupe-held/<uid>: the importer skips
// dot folders at every level, so it never scans them, and the folder sits
// on the import filesystem, so the move is a rename in the usual case
// (moveFile still handles EXDEV by copying, never replacing).

const HELD_DIR = '.dedupe-held';

function importAbs(rel: string): string {
  const root = config.importDir;
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error(`Path escapes import folder: ${rel}`);
  return abs;
}

/** No ancestor folder of an import-relative path may be a symlink out. */
function importAncestorsOk(rel: string): boolean {
  const parts = rel.split('/').slice(0, -1);
  let cur = config.importDir;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return true; // Missing folders are made on restore; nothing to escape through yet.
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

/** Where a held import file waits, or null when the row names nowhere safe. */
function heldImportAbs(h: Held): string | null {
  if (!h.held_path || !/^\.dedupe-held\/[0-9a-f]{32}$/.test(h.held_path)) return null;
  return importAbs(h.held_path);
}

dedupe.post(
  '/delete-post',
  ah(async (req, res) => {
    const { path: rel, sha256, op, survivor: rawSurvivor } = req.body ?? {};
    if (!validMediaRel(rel)) {
      fail(res, 400, 'Not a media path', 'Send the media-relative path lookup was given');
      return;
    }
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) {
      fail(res, 400, 'sha256 must be 64 hex characters');
      return;
    }
    const sha = sha256.toLowerCase();
    if (op !== undefined && op !== null && (typeof op !== 'string' || !op || op.length > 200)) {
      fail(res, 400, 'op must be a string of at most 200 characters');
      return;
    }
    const parsed = parseSurvivor(rawSurvivor, false);
    if (!('survivor' in parsed)) {
      fail(res, parsed.status, parsed.error, parsed.fix);
      return;
    }
    const survivor = parsed.survivor;
    if (survivor && survivor.path === rel) {
      fail(res, 409, 'The survivor is the file being deleted', 'Name the copy that stays, not the duplicate being removed');
      return;
    }
    let abs: string;
    try {
      abs = mediaAbs(rel);
    } catch {
      fail(res, 400, 'Not a media path');
      return;
    }
    // Idempotent replay: the same op for the same file answers the entry it
    // already made, even when the file is gone by now (purged). A restored
    // entry falls through and holds the post again under the same id.
    const replay = op ? heldByOp(op) : undefined;
    if (replay) {
      if (replay.kind !== 'post' || replay.path !== rel || replay.sha256 !== sha) {
        fail(res, 409, 'op was already used for another file', 'Use a new op for a new delete');
        return;
      }
      const stored = storedSurvivor(replay);
      if (survivor && stored && !sameSurvivor(survivor, stored)) {
        fail(res, 409, 'op was already used with another survivor', 'Use a new op for a new delete');
        return;
      }
      if (replay.state !== 'restored') {
        if (survivor && !stored) {
          // Adding a survivor to an entry that has none only ever strengthens
          // it, so a held entry adopts a verified one; a purged entry is
          // finished and its terms no longer change.
          if (replay.state === 'purged') {
            fail(res, 409, 'op was already used without a survivor and purged', 'Use a new op for a new delete');
            return;
          }
          const bad = await verifySurvivor(survivor);
          if (bad) {
            fail(res, 409, bad, SURVIVOR_FIX);
            return;
          }
          db.prepare('UPDATE dedupe_deletes SET survivor_path = ?, survivor_sha256 = ?, updated_at = ? WHERE id = ?').run(
            survivor.path,
            survivor.sha256,
            now(),
            replay.id,
          );
          res.json(heldOut(heldById(replay.id)!));
          return;
        }
        res.json(heldOut(replay));
        return;
      }
    }
    // The survivor that will guard this hold: the one named now, or the one
    // a restored entry already carries (re-holding never drops it). It is
    // verified before anything is deleted; adopting an entry that is
    // already held is decided in the transaction below, where a different
    // stored survivor is refused and a missing one is filled in -- a stored
    // survivor is never replaced or weakened by a later call.
    const effectiveSurvivor = survivor ?? (replay ? storedSurvivor(replay) : null);
    if (effectiveSurvivor) {
      const bad = await verifySurvivor(effectiveSurvivor);
      if (bad) {
        fail(res, 409, bad, SURVIVOR_FIX);
        return;
      }
    }
    const top = rel.split('/')[0];
    if (top === APP_DIRS.thumbs) {
      fail(res, 409, 'That is a thumbnail, not a post', 'Remove unused thumbnails with cache/clean');
      return;
    }
    if (top === APP_DIRS.tmp) {
      fail(res, 409, 'That is a temporary file, not a post', 'Temporary files are cleaned up by the app itself');
      return;
    }
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      fail(res, 409, 'The file is not there', 'Re-run lookup; if the post is still listed, delete it in Elitogram');
      return;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      fail(res, 409, 'That path is not a regular file', 'Delete it in Elitogram or on disk, not through dedupe');
      return;
    }
    if ((await sha256File(abs).catch(() => null)) !== sha) {
      fail(res, 409, 'sha256 does not match the file', 'The file changed since it was hashed; re-hash it and retry');
      return;
    }
    // Everything is decided again inside the transaction: hashing took time,
    // and the post may have gained media, been purged or been held meanwhile.
    type Outcome = { held: Held } | { status: number; error: string; fix: string };
    const outcome = db.transaction((): Outcome => {
      const media = db.prepare('SELECT id, post_id FROM media WHERE path = ?').get(rel) as { id: number; post_id: number } | undefined;
      if (!media) {
        // No post uses it. A creator picture, banner or story is not a post
        // and is never held; a file nothing references is an orphan and is.
        const d = describe(rel);
        if (d.refs.length) {
          return { status: 409, error: `That file is a ${d.refs[0].type}, not a post`, fix: 'Remove it in Elitogram; dedupe only deletes posts and orphan files' };
        }
        if (top === APP_DIRS.avatars || top === APP_DIRS.banners || top === APP_DIRS.stories) {
          return { status: 409, error: 'That file belongs to the app, not to a post', fix: 'Remove it in Elitogram; dedupe only deletes posts and orphan files' };
        }
      } else {
        const count = db.prepare('SELECT COUNT(*) FROM media WHERE post_id = ?').pluck().get(media.post_id) as number;
        if (count !== 1) {
          return { status: 409, error: `Post ${media.post_id} has ${count} media files`, fix: 'Only single-media posts can be deleted here; delete the whole post in Elitogram, or remove its other media first' };
        }
        if (isReferenced(rel, { mediaId: media.id })) {
          return { status: 409, error: 'Another part of Elitogram also uses that file', fix: 'Remove the other reference (creator picture, banner or story) in Elitogram first' };
        }
      }
      const post = media
        ? (db.prepare('SELECT id, deleted, source_key FROM posts WHERE id = ?').get(media.post_id) as { id: number; deleted: number; source_key: string | null } | undefined)
        : undefined;
      if (media && !post) return { status: 409, error: 'The post is gone', fix: 'Re-run lookup' };
      // Asked again inside the transaction: the survivor post may have been
      // deleted while the victim was hashed.
      if (effectiveSurvivor && !survivorLive(effectiveSurvivor)) {
        return { status: 409, error: 'No live post uses the survivor file', fix: SURVIVOR_FIX };
      }
      // Adopt an entry already holding this post or file (an earlier call
      // without op, or with another op) instead of making a second one.
      const existing =
        (post
          ? (db.prepare("SELECT * FROM dedupe_deletes WHERE kind = 'post' AND post_id = ? AND state = 'held' ORDER BY id LIMIT 1").get(post.id) as Held | undefined)
          : (db.prepare("SELECT * FROM dedupe_deletes WHERE kind = 'post' AND post_id IS NULL AND path = ? AND state = 'held' ORDER BY id LIMIT 1").get(rel) as Held | undefined)) ??
        replay;
      const t = now();
      if (existing) {
        if (existing.path !== rel || existing.sha256 !== sha) {
          return { status: 409, error: 'That post is already held for another file', fix: 'Restore or purge the earlier delete first' };
        }
        const stored = storedSurvivor(existing);
        if (effectiveSurvivor && stored && !sameSurvivor(effectiveSurvivor, stored)) {
          return { status: 409, error: 'That post is already held with another survivor', fix: 'Restore or purge the earlier delete first' };
        }
        // was_deleted records the state before this hold began; adopting an
        // entry that already holds the post must not rewrite it (the post is
        // deleted by then, by the first call).
        db.prepare(
          'UPDATE dedupe_deletes SET state = ?, op = COALESCE(op, ?), was_deleted = ?, survivor_path = COALESCE(survivor_path, ?), survivor_sha256 = COALESCE(survivor_sha256, ?), updated_at = ? WHERE id = ?',
        ).run(
          'held',
          op ?? null,
          existing.state === 'restored' ? (post?.deleted ? 1 : 0) : existing.was_deleted,
          effectiveSurvivor?.path ?? null,
          effectiveSurvivor?.sha256 ?? null,
          t,
          existing.id,
        );
        if (post && !post.deleted) db.prepare('UPDATE posts SET deleted = 1, deleted_at = ? WHERE id = ?').run(t, post.id);
        return { held: heldById(existing.id)! };
      }
      const uid = crypto.randomBytes(16).toString('hex');
      const ins = db
        .prepare(
          `INSERT INTO dedupe_deletes (uid, op, post_id, media_id, path, sha256, bytes, source_key, was_deleted, state, kind, survivor_path, survivor_sha256, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'held', 'post', ?, ?, ?, ?)`,
        )
        .run(uid, op ?? null, post?.id ?? null, media?.id ?? null, rel, sha, st.size, post?.source_key ?? null, post?.deleted ? 1 : 0, effectiveSurvivor?.path ?? null, effectiveSurvivor?.sha256 ?? null, t, t);
      if (post && !post.deleted) db.prepare('UPDATE posts SET deleted = 1, deleted_at = ? WHERE id = ?').run(t, post.id);
      return { held: heldById(Number(ins.lastInsertRowid))! };
    })();
    if (!('held' in outcome)) {
      fail(res, outcome.status, outcome.error, outcome.fix);
      return;
    }
    if (outcome.held.post_id !== null) indexPost(outcome.held.post_id);
    res.json(heldOut(outcome.held));
  }),
);

dedupe.post(
  '/hold-import',
  ah(async (req, res) => {
    const { path: rel, sha256, op, survivor: rawSurvivor } = req.body ?? {};
    if (!validMediaRel(rel)) {
      fail(res, 400, 'Not an import path', 'Send the import-relative path of the processed file');
      return;
    }
    if (!rel.startsWith('.processed/')) {
      fail(res, 409, 'Only a processed import file can be held', 'The path must lie under .processed/; a file still waiting to be imported is never taken');
      return;
    }
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) {
      fail(res, 400, 'sha256 must be 64 hex characters');
      return;
    }
    const sha = sha256.toLowerCase();
    if (parseOp(op) === undefined) {
      fail(res, 400, 'op must be a string of at most 200 characters');
      return;
    }
    const parsed = parseSurvivor(rawSurvivor, true);
    if (!('survivor' in parsed) || !parsed.survivor) {
      if (!('survivor' in parsed)) fail(res, parsed.status, parsed.error, parsed.fix);
      return;
    }
    const survivor = parsed.survivor;
    // Idempotent replay: the same op for the same file and survivor answers
    // the entry it already made. A restored entry falls through and holds
    // the file again under the same id; anything else under this op is a
    // different operation and is refused.
    const replay = op ? heldByOp(op) : undefined;
    if (replay) {
      if (replay.kind !== 'import' || replay.path !== rel || replay.sha256 !== sha || !sameSurvivor(storedSurvivor(replay), survivor)) {
        fail(res, 409, 'op was already used for another file or survivor', 'Use a new op for a new hold');
        return;
      }
      if (replay.state !== 'restored') {
        res.json(heldOut(replay));
        return;
      }
    }
    let abs: string;
    try {
      abs = importAbs(rel);
    } catch {
      fail(res, 400, 'Not an import path');
      return;
    }
    if (!importAncestorsOk(rel)) {
      fail(res, 409, 'That import path leads through a symlink', 'Remove the symlink in the import folder, or hold the real file');
      return;
    }
    // The survivor is verified before the file is touched, and also before
    // an already-gone file is answered as such: alreadyGone is only ever
    // said on the word of a live survivor.
    const badSurvivor = await verifySurvivor(survivor);
    if (badSurvivor) {
      fail(res, 409, badSurvivor, SURVIVOR_FIX);
      return;
    }
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(abs);
    } catch {
      st = null;
    }
    if (!st) {
      // Already held by an earlier call (with no op, or another one): that
      // entry is the answer, provided it names the same bytes and survivor.
      const held = db
        .prepare("SELECT * FROM dedupe_deletes WHERE kind = 'import' AND path = ? AND state = 'held' ORDER BY id LIMIT 1")
        .get(rel) as Held | undefined;
      if (held) {
        if (held.sha256 !== sha || !sameSurvivor(storedSurvivor(held), survivor)) {
          fail(res, 409, 'That import file is already held with other terms', 'Restore or purge the earlier hold first');
          return;
        }
        res.json(heldOut(held));
        return;
      }
      if (replay) {
        // A restored entry whose file vanished meanwhile: not the race
        // below, since an entry exists and names this file.
        fail(res, 409, 'The import file is not there', 'Re-check the import folder; restore or purge the earlier hold first');
        return;
      }
      // The race this answers: the file was removed after it was hashed,
      // and the survivor verified above is live, so the duplicate is gone
      // and the copy that stays is safe. No entry is made.
      res.json({ ok: true, id: null, uid: null, bytes: 0, postId: null, path: rel, sha256: sha, kind: 'import', alreadyGone: true, survivor });
      return;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      fail(res, 409, 'That path is not a regular file', 'Remove it in the import folder, not through dedupe');
      return;
    }
    if ((await sha256File(abs).catch(() => null)) !== sha) {
      fail(res, 409, 'sha256 does not match the file', 'The file changed since it was hashed; re-hash it and retry');
      return;
    }
    if (!survivorLive(survivor)) {
      fail(res, 409, 'No live post uses the survivor file', SURVIVOR_FIX);
      return;
    }
    // The row is recorded before the file moves, so a crash in between
    // leaves a held entry naming both places instead of an orphan file
    // nobody knows about. A failed move removes the row again (a restored
    // entry being re-held keeps its row and goes back to restored).
    const uid = replay ? replay.uid : crypto.randomBytes(16).toString('hex');
    const heldRel = `${HELD_DIR}/${uid}`;
    const heldAbs = importAbs(heldRel);
    const heldDirAbs = importAbs(HELD_DIR);
    try {
      const dirSt = fs.lstatSync(heldDirAbs);
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
        fail(res, 409, 'The held import folder is not a plain folder', 'Remove import/.dedupe-held if it is a symlink or a file, then retry');
        return;
      }
    } catch {
      await fsp.mkdir(heldDirAbs, { recursive: true });
    }
    const t = now();
    let entryId: number;
    if (replay) {
      db.prepare("UPDATE dedupe_deletes SET state = 'held', bytes = ?, held_path = ?, updated_at = ? WHERE id = ?").run(st.size, heldRel, t, replay.id);
      entryId = replay.id;
    } else {
      const ins = db
        .prepare(
          `INSERT INTO dedupe_deletes (uid, op, post_id, media_id, path, sha256, bytes, source_key, was_deleted, state, kind, survivor_path, survivor_sha256, held_path, created_at, updated_at)
           VALUES (?, ?, NULL, NULL, ?, ?, ?, NULL, 0, 'held', 'import', ?, ?, ?, ?, ?)`,
        )
        .run(uid, op ?? null, rel, sha, st.size, survivor.path, survivor.sha256, heldRel, t, t);
      entryId = Number(ins.lastInsertRowid);
    }
    const undoRow = () => {
      if (replay) db.prepare("UPDATE dedupe_deletes SET state = 'restored', updated_at = ? WHERE id = ?").run(now(), entryId);
      else db.prepare('DELETE FROM dedupe_deletes WHERE id = ?').run(entryId);
    };
    try {
      await moveFile(abs, heldAbs);
    } catch (err) {
      undoRow();
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // Gone between the hash and the move: the same race as above, and
        // the survivor was verified before it.
        if (replay) fail(res, 409, 'The import file is not there', 'Re-check the import folder');
        else res.json({ ok: true, id: null, uid: null, bytes: 0, postId: null, path: rel, sha256: sha, kind: 'import', alreadyGone: true, survivor });
        return;
      }
      throw err;
    }
    // The bytes that landed must be the bytes that were hashed; if the file
    // changed under the move, put it back and refuse.
    if ((await sha256File(heldAbs).catch(() => null)) !== sha) {
      await moveFile(heldAbs, abs).catch(() => undefined);
      undoRow();
      fail(res, 409, 'The file changed while it was held', 'Re-hash it and retry');
      return;
    }
    res.json(heldOut(heldById(entryId)!));
  }),
);

dedupe.post(
  '/restore',
  ah(async (req, res) => {
  const h = namedHeld(req, res);
  if (!h) return;
  if (h.state === 'purged') {
    fail(res, 409, 'That delete was already purged', 'The post and its file are permanently gone; there is nothing to restore');
    return;
  }
  if (h.kind === 'import') {
    if (h.state === 'restored') {
      res.json(heldOut(h));
      return;
    }
    const heldAbs = heldImportAbs(h);
    if (!heldAbs) {
      fail(res, 409, 'That hold does not name a held file', 'Restore it by hand from import/.dedupe-held');
      return;
    }
    let st: fs.Stats;
    try {
      st = fs.lstatSync(heldAbs);
    } catch {
      // A crash between recording the row and moving the file leaves the
      // original in place: that is already restored, in effect.
      const target = importAbs(h.path);
      const orig = fs.existsSync(target) ? fs.lstatSync(target) : null;
      if (orig && !orig.isSymbolicLink() && orig.isFile() && (await sha256File(target).catch(() => null)) === h.sha256) {
        db.prepare("UPDATE dedupe_deletes SET state = 'restored', updated_at = ? WHERE id = ?").run(now(), h.id);
        res.json(heldOut(heldById(h.id)!));
        return;
      }
      fail(res, 409, 'The held import file is not there', 'There is nothing to restore; purge this entry to finish it');
      return;
    }
    if (st.isSymbolicLink() || !st.isFile() || (await sha256File(heldAbs).catch(() => null)) !== h.sha256) {
      fail(res, 409, 'The held import file changed since hold-import', 'Restore it by hand from import/.dedupe-held');
      return;
    }
    if (!importAncestorsOk(h.path)) {
      fail(res, 409, 'That import path leads through a symlink', 'Remove the symlink in the import folder first');
      return;
    }
    const target = importAbs(h.path);
    if (fs.existsSync(target)) {
      fail(res, 409, 'Something is already at the original import path', 'Move it away first, then restore; the held file stays where it is');
      return;
    }
    try {
      await moveFile(heldAbs, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        fail(res, 409, 'Something is already at the original import path', 'Move it away first, then restore; the held file stays where it is');
        return;
      }
      throw err;
    }
    db.prepare("UPDATE dedupe_deletes SET state = 'restored', updated_at = ? WHERE id = ?").run(now(), h.id);
    res.json(heldOut(heldById(h.id)!));
    return;
  }
  if (
    h.state === 'restored' &&
    db.prepare("SELECT 1 FROM dedupe_deletes WHERE id != ? AND kind = 'post' AND state = 'purged' AND path = ? AND sha256 = ?").get(h.id, h.path, h.sha256)
  ) {
    fail(res, 409, 'That file was already purged', 'The post and its file are permanently gone; there is nothing to restore');
    return;
  }
  if (h.state === 'held' && h.post_id !== null) {
    const post = db.prepare('SELECT id, deleted FROM posts WHERE id = ?').get(h.post_id) as { id: number; deleted: number } | undefined;
    if (!post) {
      fail(res, 409, 'The post was already purged in Elitogram', 'There is nothing to restore; purge this entry to finish it');
      return;
    }
    if (post.deleted) {
      db.prepare('UPDATE posts SET deleted = 0, deleted_at = NULL WHERE id = ?').run(post.id);
      // The same as a UI restore: mentions and the search row come back.
      linkMentionsSafely(post.id);
      indexPost(post.id);
    }
  }
  // An orphan's file was never touched, and a post someone already restored
  // in the UI is simply adopted as restored.
  db.prepare("UPDATE dedupe_deletes SET state = 'restored', updated_at = ? WHERE id = ?").run(now(), h.id);
  res.json(heldOut(heldById(h.id)!));
  }),
);

dedupe.post(
  '/purge',
  ah(async (req, res) => {
    const h = namedHeld(req, res);
    if (!h) return;
    if (h.state === 'purged') {
      res.json(heldOut(h, { files: 0, kept: 0, alreadyPurged: true }));
      return;
    }
    if (h.state === 'restored') {
      fail(res, 409, 'That delete was restored, so nothing is held', 'Delete it again with delete-post before purging');
      return;
    }
    // A stored survivor is re-verified before anything is removed, for post
    // and import entries alike: when it is gone, changed or no longer a
    // live post, the purge is refused and the entry stays held, so the
    // held copy can still be restored instead of becoming the last one lost.
    const survivor = storedSurvivor(h);
    if (survivor) {
      const bad = await verifySurvivor(survivor);
      if (bad) {
        fail(res, 409, bad, SURVIVOR_FIX);
        return;
      }
    }
    if (h.kind === 'import') {
      const heldAbs = heldImportAbs(h);
      if (!heldAbs) {
        fail(res, 409, 'That hold does not name a held file', 'Remove it by hand from import/.dedupe-held');
        return;
      }
      let files = 0;
      let st: fs.Stats | null = null;
      try {
        st = fs.lstatSync(heldAbs);
      } catch {
        st = null;
      }
      if (!st && fs.existsSync(importAbs(h.path))) {
        // The held file is missing but the original is still in .processed
        // (a crash before the move): purging would claim bytes are gone
        // that are not. Restore finishes that hold instead.
        fail(res, 409, 'The held import file is missing but the original is still there', 'Restore this entry first, then hold-import and purge it');
        return;
      }
      if (st) {
        if (st.isSymbolicLink() || !st.isFile() || (await sha256File(heldAbs).catch(() => null)) !== h.sha256) {
          fail(res, 409, 'The held import file changed since hold-import', 'Restore this entry, then hold-import the file as it is now');
          return;
        }
        await fsp.unlink(heldAbs).then(
          () => files++,
          (err: NodeJS.ErrnoException) => {
            if (err.code !== 'ENOENT') throw err;
          },
        );
      }
      // No tombstone: a purged import hold never blocks importing the same
      // bytes again (the tombstone checks only look at kind 'post').
      db.prepare("UPDATE dedupe_deletes SET state = 'purged', updated_at = ? WHERE id = ?").run(now(), h.id);
      res.json(heldOut(heldById(h.id)!, { files, kept: 0 }));
      return;
    }
    // The bytes must still be the ones delete-post verified. A file that is
    // already gone is fine (its bytes are freed either way); a changed file
    // is not ours to remove.
    let abs: string;
    try {
      abs = mediaAbs(h.path);
    } catch {
      fail(res, 409, 'The held path is not a media path');
      return;
    }
    const present = fs.existsSync(abs);
    if (present && (await sha256File(abs).catch(() => null)) !== h.sha256) {
      fail(res, 409, 'The file changed since delete-post', 'Restore this entry, then delete-post the file as it is now');
      return;
    }
    let files = 0;
    let kept = 0;
    if (h.post_id !== null) {
      const post = db.prepare('SELECT id, deleted FROM posts WHERE id = ?').get(h.post_id) as { id: number; deleted: number } | undefined;
      if (post && !post.deleted) {
        fail(res, 409, 'The post was restored in Elitogram, so it is live', 'Delete it again with delete-post before purging');
        return;
      }
      if (post) {
        const media = db.prepare('SELECT id, path FROM media WHERE post_id = ?').all(h.post_id) as { id: number; path: string }[];
        if (media.length !== 1 || media[0].path !== h.path) {
          fail(res, 409, `Post ${h.post_id} no longer holds only that file`, 'Purge it in Elitogram cleaning instead');
          return;
        }
        const r = await purgePosts([h.post_id]);
        files = r.files;
        kept = r.kept;
      }
    }
    if (present && fs.existsSync(abs)) {
      // An orphan, a post purged in the UI meanwhile, or a file purgePosts
      // kept: remove it only when nothing references it any more.
      if (isReferenced(h.path)) {
        kept = Math.max(kept, 1);
      } else {
        await fsp.unlink(abs).then(
          () => files++,
          (err: NodeJS.ErrnoException) => {
            if (err.code !== 'ENOENT') throw err;
          },
        );
      }
    }
    db.prepare("UPDATE dedupe_deletes SET state = 'purged', updated_at = ? WHERE id = ?").run(now(), h.id);
    res.json(heldOut(heldById(h.id)!, { files, kept }));
  }),
);

dedupe.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Unknown failures answer 422, not 5xx: a proxy may replace a 5xx body with its own page.
dedupe.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const status = (err as { status?: number })?.status;
  if ((err as any)?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Invalid JSON' });
    return;
  }
  console.error('[dedupe]', err);
  res.status(status === 409 ? 409 : 422).json({ error: (err as Error)?.message || 'Dedupe failed' });
});
