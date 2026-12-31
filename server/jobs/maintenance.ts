import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from '../config.js';
import { db, now } from '../db/index.js';
import { APP_DIRS, mediaAbs } from '../media/files.js';
import { AVATAR_SOURCE_POSTS, avatarFromPosts, squareAvatar } from '../media/avatars.js';
import { dHash } from '../media/probe.js';
import { sweepOrphanImageFiles } from '../media/workImages.js';
import { BACKFILL_CURSOR_KEY, indexPost, metadataBackfillApply, unstackPost, type BackfillPassReport } from '../library.js';
import { cookieFor } from '../sync/cookies.js';
import { runProc } from '../sync/runner.js';
import { downloaderVersions } from '../sync/sources.js';
import { sleep, type JobContext } from './scheduler.js';

// --- Duplicates ---------------------------------------------------------------

const DUP_THRESHOLD = Number(process.env.DUP_THRESHOLD || 5);

function popcount32(n: number): number {
  n = n - ((n >>> 1) & 0x55555555);
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Fingerprints images that lack one, then groups lookalikes. Reports only; never deletes. */
export async function runDuplicateScan(ctx: JobContext): Promise<string> {
  const todo = db.prepare("SELECT id, path FROM media WHERE kind = 'image' AND phash IS NULL AND missing = 0 LIMIT 5000").all() as any[];
  const upd = db.prepare('UPDATE media SET phash = ? WHERE id = ?');
  let hashed = 0;
  for (const m of todo) {
    if (ctx.stopped()) break;
    try {
      upd.run(await dHash(mediaAbs(m.path)), m.id);
      hashed++;
    } catch {
      upd.run('error', m.id);
    }
  }
  const rows = db
    .prepare("SELECT m.id, m.phash FROM media m JOIN posts p ON p.id = m.post_id WHERE m.kind = 'image' AND m.missing = 0 AND p.deleted = 0 AND m.phash IS NOT NULL AND m.phash != 'error'")
    .all() as { id: number; phash: string }[];
  const n = rows.length;
  const hi = new Int32Array(n);
  const lo = new Int32Array(n);
  rows.forEach((r, i) => {
    hi[i] = parseInt(r.phash.slice(0, 8), 16) | 0;
    lo[i] = parseInt(r.phash.slice(8, 16), 16) | 0;
  });
  // Union-find over every pair within the threshold.
  const parent = new Int32Array(n).map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  const dist = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    if (i % 2000 === 0) {
      if (ctx.stopped()) return 'Stopped';
      await new Promise((r) => setImmediate(r));
    }
    const a = hi[i];
    const b = lo[i];
    for (let j = i + 1; j < n; j++) {
      const d = popcount32(a ^ hi[j]) + popcount32(b ^ lo[j]);
      if (d <= DUP_THRESHOLD) {
        parent[find(j)] = find(i);
        dist.set(rows[j].id, Math.max(dist.get(rows[j].id) ?? 0, d));
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const list = groups.get(r) ?? [];
    list.push(rows[i].id);
    groups.set(r, list);
  }
  let created = 0;
  const seen = new Set<string>();
  db.transaction(() => {
    for (const members of groups.values()) {
      if (members.length < 2) continue;
      const sig = [...members].sort((x, y) => x - y).join(',');
      seen.add(sig);
      const existing = db.prepare('SELECT id FROM dup_groups WHERE signature = ?').get(sig);
      if (existing) continue;
      const g = db.prepare("INSERT INTO dup_groups (signature, status, created_at) VALUES (?, 'open', ?)").run(sig, now());
      const ins = db.prepare('INSERT INTO dup_members (group_id, media_id, distance) VALUES (?, ?, ?)');
      for (const id of members) ins.run(g.lastInsertRowid, id, dist.get(id) ?? 0);
      created++;
    }
    // Open groups that no longer match anything disappear; decisions (ignored/resolved) are kept.
    const open = db.prepare("SELECT id, signature FROM dup_groups WHERE status = 'open'").all() as any[];
    for (const g of open) if (!seen.has(g.signature)) db.prepare('DELETE FROM dup_groups WHERE id = ?').run(g.id);
  })();
  const openCount = db.prepare("SELECT COUNT(*) FROM dup_groups WHERE status = 'open'").pluck().get();
  return `${hashed} images fingerprinted, ${n} compared, ${created} new groups, ${openCount} open`;
}

// --- Missing files ------------------------------------------------------------

/** Flags rows whose file is gone (and un-flags files that came back). Never deletes rows or files. */
export async function runMissingCheck(ctx: JobContext): Promise<string> {
  const rows = db.prepare('SELECT id, path, missing, post_id FROM media').iterate() as Iterable<any>;
  const changed: { id: number; missing: number; post: number }[] = [];
  let checked = 0;
  for (const r of rows) {
    const gone = fs.existsSync(mediaAbs(r.path)) ? 0 : 1;
    if (gone !== r.missing) changed.push({ id: r.id, missing: gone, post: r.post_id });
    checked++;
  }
  const upd = db.prepare('UPDATE media SET missing = ? WHERE id = ?');
  db.transaction(() => changed.forEach((c) => upd.run(c.missing, c.id)))();
  const posts = new Set(changed.map((c) => c.post));
  posts.forEach(indexPost);
  const nowMissing = changed.filter((c) => c.missing).length;
  ctx.log(`${nowMissing} newly missing, ${changed.length - nowMissing} back`);
  const total = db.prepare('SELECT COUNT(*) FROM media WHERE missing = 1').pluck().get();
  return `${checked} files checked, ${nowMissing} newly missing, ${changed.length - nowMissing} found again, ${total} missing in total`;
}

// --- References & purge -------------------------------------------------------

/** True when any table still points at this media-root path. */
export function isReferenced(rel: string, except: { mediaId?: number; storyId?: number } = {}): boolean {
  const q = [
    ['SELECT 1 FROM media WHERE path = ? AND id != ?', except.mediaId ?? -1],
    ['SELECT 1 FROM stories WHERE path = ? AND id != ?', except.storyId ?? -1],
    ['SELECT 1 FROM creators WHERE (avatar_path = ? OR banner_path = ?)', null],
    ['SELECT 1 FROM users WHERE avatar_path = ?', null],
  ] as const;
  for (const [sql, ex] of q) {
    const args: unknown[] = sql.includes('banner_path') ? [rel, rel] : [rel];
    if (ex !== null) args.push(ex);
    if (db.prepare(sql).get(...args)) return true;
  }
  return false;
}

/**
 * Permanently removes soft-deleted posts. Only posts already flagged deleted
 * are touched, and a file is unlinked only when no table references it.
 */
export async function purgePosts(ids: number[]): Promise<{ posts: number; files: number; kept: number }> {
  let files = 0;
  let kept = 0;
  let posts = 0;
  for (const id of ids) {
    const p = db.prepare('SELECT p.id, (p.adult = 1 OR COALESCE(c.adult, 0) = 1) AS adult FROM posts p LEFT JOIN creators c ON c.id = p.creator_id WHERE p.id = ? AND p.deleted = 1').get(id) as { id: number; adult: number } | undefined;
    if (!p) continue;
    const media = db.prepare('SELECT id, path FROM media WHERE post_id = ?').all(id) as any[];
    const unlink: string[] = [];
    for (const m of media) {
      if (isReferenced(m.path, { mediaId: m.id })) kept++;
      else unlink.push(m.path);
    }
    db.transaction(() => {
      // A creator picture cropped from this post loses its source and turns neutral in scoped reads.
      for (const m of media) {
        const ref = `post:${m.id}`;
        // A crop of an 18+ post goes with it: without its source nothing could keep it behind the 18+ lock.
        if (p.adult) {
          db.prepare("UPDATE creators SET avatar_path = NULL WHERE avatar_source = ? OR avatar_source LIKE ? || '-%'").run(ref, ref);
          db.prepare("UPDATE creators SET banner_path = NULL WHERE banner_source = ? OR banner_source LIKE ? || '-%'").run(ref, ref);
        }
        db.prepare("UPDATE creators SET avatar_source = NULL WHERE avatar_source = ? OR avatar_source LIKE ? || '-%'").run(ref, ref);
        db.prepare("UPDATE creators SET banner_source = NULL WHERE banner_source = ? OR banner_source LIKE ? || '-%'").run(ref, ref);
      }
      db.prepare('DELETE FROM dup_members WHERE media_id IN (SELECT id FROM media WHERE post_id = ?)').run(id);
      db.prepare('DELETE FROM media WHERE post_id = ?').run(id);
      db.prepare('DELETE FROM posts WHERE id = ?').run(id);
      db.prepare('DELETE FROM search_fts WHERE rowid = ?').run(id);
    })();
    posts++;
    for (const rel of unlink) {
      await fsp.unlink(mediaAbs(rel)).then(() => files++, () => undefined);
    }
  }
  return { posts, files, kept };
}

// --- Stories ------------------------------------------------------------------

export async function runStoryExpiry(): Promise<string> {
  const expired = db.prepare('UPDATE stories SET expired = 1 WHERE expired = 0 AND expires_at <= ?').run(now()).changes;
  // A week after expiry the file goes, once nothing else references it.
  const old = db.prepare('SELECT id, path FROM stories WHERE expired = 1 AND expires_at <= ?').all(now() - 7 * 86_400_000) as any[];
  let removed = 0;
  for (const s of old) {
    const shared = isReferenced(s.path, { storyId: s.id });
    db.prepare('DELETE FROM stories WHERE id = ?').run(s.id);
    if (!shared) await fsp.unlink(mediaAbs(s.path)).then(() => removed++, () => undefined);
  }
  return `${expired} stories expired, ${removed} old story files removed`;
}

// --- Backups ------------------------------------------------------------------

const BACKUP_DB_RE = /^elitogram-\d{8}-\d{6}\.db$/;
const BACKUP_SIDECAR_RE = /^elitogram-\d{8}-\d{6}\.db-(shm|wal)$/;

async function unlinkQuiet(file: string): Promise<void> {
  await fsp.unlink(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
  });
}

/** Removes a backup file together with its -shm and -wal sidecars (missing files are ignored). */
async function removeBackupFiles(dbFile: string): Promise<void> {
  for (const suffix of ['', '-shm', '-wal']) await unlinkQuiet(dbFile + suffix);
}

/** Uses SQLite's online backup API: consistent even while the database is in WAL mode. */
export async function runBackup(ctx: JobContext): Promise<string> {
  await fsp.mkdir(config.backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const dest = path.join(config.backupDir, `elitogram-${stamp}.db`);
  await db.backup(dest);
  // db.backup() copies the WAL journal mode; switch the copy to DELETE so it is one self-contained file.
  try {
    const check = new Database(dest);
    try {
      check.pragma('journal_mode = DELETE');
      const ok = check.pragma('quick_check', { simple: true });
      if (ok !== 'ok') throw new Error(`Backup failed its integrity check: ${ok}`);
    } finally {
      check.close();
    }
  } catch (err) {
    await removeBackupFiles(dest);
    throw err;
  }
  const names = await fsp.readdir(config.backupDir);
  const all = names.filter((f) => BACKUP_DB_RE.test(f)).sort();
  const remove = all.slice(0, Math.max(0, all.length - config.backupKeep));
  for (const f of remove) await removeBackupFiles(path.join(config.backupDir, f));
  // Sweep sidecars left behind by earlier runs. Only exact backup names are touched; every backup is finished here.
  for (const f of names) {
    if (BACKUP_SIDECAR_RE.test(f)) await unlinkQuiet(path.join(config.backupDir, f));
  }
  const size = (await fsp.stat(dest)).size;
  ctx.log(`Wrote ${dest}`);
  return `Backup ${path.basename(dest)} (${(size / 1048576).toFixed(1)} MB), ${remove.length} old removed, ${all.length - remove.length} kept`;
}

export async function runDbMaintenance(): Promise<string> {
  // Cached performer and filmography pictures nothing lists any more.
  const orphans = await sweepOrphanImageFiles().catch(() => 0);
  const sessions = db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now()).changes;
  const notes = db.prepare('DELETE FROM notifications WHERE created_at < ? AND read_at IS NOT NULL').run(now() - 90 * 86_400_000).changes;
  db.prepare("INSERT INTO search_fts(search_fts) VALUES('optimize')").run();
  db.pragma('optimize');
  db.pragma('wal_checkpoint(TRUNCATE)');
  return `${sessions} expired sessions and ${notes} old notifications removed; search index optimised; WAL checkpointed${orphans ? `; ${orphans} unlisted cached pictures removed` : ''}`;
}

// --- Avatars ------------------------------------------------------------------

const IG_AVATAR_TRIES = 10;


export { squareAvatar };

/**
 * Fills missing creator pictures. Instagram's profile picture is tried first
 * for a few linked creators when a cookie is set; every creator still without
 * one then gets its newest image (or video frame) that is not 18+.
 */
export async function runAvatarBackfill(ctx: JobContext): Promise<string> {
  const missing = db.prepare('SELECT COUNT(*) FROM creators WHERE deleted = 0 AND avatar_path IS NULL').pluck().get() as number;
  let fromIg = 0;
  let fromPost = 0;
  let failed = 0;
  // A random handful per run: a fixed first few that keep failing would block the rest for good.
  const linked = db.prepare(`SELECT id, handle, ig_handle FROM creators WHERE deleted = 0 AND avatar_path IS NULL AND origin IS NOT 'mention' AND ig_handle IS NOT NULL ORDER BY RANDOM() LIMIT ${IG_AVATAR_TRIES}`).all() as any[];
  for (const c of linked) {
    if (ctx.stopped()) break;
    const ck = cookieFor(c.handle);
    if (!ck || !('cookie' in ck)) continue;
    const dir = mediaAbs(`${APP_DIRS.tmp}/avatar-${c.id}-${Date.now()}`);
    await fsp.mkdir(dir, { recursive: true });
    try {
      await runProc(config.galleryDlBin, ['--cookies', ck.path, '-D', dir, '--range', '1', `https://www.instagram.com/${c.ig_handle}/avatar/`], { timeoutMs: 120_000 });
      const file = (await fsp.readdir(dir)).find((f) => /\.(jpe?g|png|webp)$/i.test(f));
      if (file) {
        db.prepare("UPDATE creators SET avatar_path = ?, avatar_source = 'profile' WHERE id = ?").run(await squareAvatar(path.join(dir, file), `c${c.id}`), c.id);
        fromIg++;
      }
    } catch (err) {
      ctx.log(`${c.handle}: ${(err as Error).message}`);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
      await sleep(20_000 + Math.random() * 20_000, ctx);
    }
  }
  // Everyone with something usable, in one run: no cap, so a large import is
  // caught up at once and creators with nothing usable never fill the batch.
  const list = db
    .prepare(`SELECT c.id, c.handle FROM creators c WHERE c.deleted = 0 AND c.avatar_path IS NULL AND EXISTS (SELECT 1 FROM posts p JOIN media m ON m.post_id = p.id WHERE p.creator_id = c.id AND ${AVATAR_SOURCE_POSTS})`)
    .all() as any[];
  for (const c of list) {
    if (ctx.stopped()) break;
    try {
      if (await avatarFromPosts(c.id)) fromPost++;
    } catch (err) {
      failed++;
      ctx.log(`${c.handle}: ${(err as Error).message}`);
    }
  }
  const left = db.prepare('SELECT COUNT(*) FROM creators WHERE deleted = 0 AND avatar_path IS NULL').pluck().get() as number;
  return `${missing} creators without a picture: ${fromIg} from Instagram, ${fromPost} from their own posts${failed ? `, ${failed} failed` : ''}; ${left} still without (no usable post)`;
}

// --- Downloaders --------------------------------------------------------------

export async function runDownloaderUpdate(ctx: JobContext): Promise<string> {
  if (!config.downloaderPip) return `DOWNLOADER_PIP is not set; current versions: ${JSON.stringify(await downloaderVersions())}`;
  const r = await runProc(config.downloaderPip, ['install', '--no-cache-dir', '--upgrade', 'yt-dlp[default,curl-cffi]', 'gallery-dl'], { timeoutMs: 10 * 60_000 });
  if (r.code !== 0) throw new Error(`pip failed: ${r.stderr.trim().split('\n').slice(-2).join(' ')}`);
  const v = await downloaderVersions();
  ctx.log(r.stdout.trim().split('\n').pop() ?? '');
  return `yt-dlp ${v.ytDlp}, gallery-dl ${v.galleryDl}`;
}

// --- Mentions and hashtags backfill (Grabbit 3.0.3) ------------------------------

const BACKFILL_BATCH = 200;
const BACKFILL_PAUSE_MS = 150;

/**
 * Links @mentions and #hashtags in the captions already in the library, in
 * batches of 200 posts with a pause between them so the Pi stays responsive.
 * Resumable: the checkpoint and the pass are kept in settings, and a stopped or
 * failed run continues from there. A pass that made creators is followed by a
 * reconciliation pass over every post (at most 3 passes; see
 * metadataBackfillApplyBatch). Captions, posts and files are never changed.
 * Throws BackfillStopped (failing the job, checkpoint before the failed post)
 * when a post's mentions cannot be stored.
 */
export async function runMetadataBackfill(ctx: JobContext): Promise<string> {
  const after = Number(db.prepare('SELECT value FROM settings WHERE key = ?').pluck().get(BACKFILL_CURSOR_KEY) ?? 0) || 0;
  if (after) ctx.log(`Resuming after post ${after}`);
  const run = await metadataBackfillApply({
    batch: BACKFILL_BATCH,
    pause: () => sleep(BACKFILL_PAUSE_MS, ctx),
    stopped: () => ctx.stopped(),
    log: (m) => ctx.log(m),
  });
  if (!run.done) ctx.log('Stopped; the next run resumes where this one ended');
  const line = ({ pass, stats }: BackfillPassReport) => {
    const skipped = Object.entries(stats.skipped).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
    return `pass ${pass}: ${stats.scanned} posts read; ${stats.newCreators} creators made, ${stats.newRelations} mention links added, ${stats.removedRelations} removed; ${stats.postsWithStaleTags} posts retagged (${stats.newHashtags} new hashtags); skipped: ${skipped}`;
  };
  return run.passes.map(line).join(' | ') || 'nothing to do';
}

// --- Unstack sweep --------------------------------------------------------------

const UNSTACK_SWEEP_LIMIT = 25;
const UNSTACK_SWEEP_MIN_MEDIA = 10;

/**
 * Splits the old folder-import stacks a few at a time: posts that arrived
 * without a source key (the folder importer used to group a whole folder of
 * image_N files into one post) and still hold more than 10 items are
 * unstacked into one post per item, oldest first. Keyed posts are real
 * carousels and are never touched here — unstacking one of those is a manual
 * choice in the post menu. Albums made by hand are never touched either: a
 * stack built with posts-merge (manual_stack), a post somebody uploaded, and a
 * user's own post. At most 25 posts per run so the Pi stays
 * responsive; the next run continues with what is left.
 */
export async function runUnstackSweep(ctx: JobContext): Promise<string> {
  const ids = db
    .prepare(
      `SELECT p.id FROM posts p WHERE p.source_key IS NULL AND p.deleted = 0
       AND p.manual_stack = 0 AND p.uploader_id IS NULL AND p.user_id IS NULL
       AND (SELECT COUNT(*) FROM media m WHERE m.post_id = p.id) > ?
       ORDER BY p.created_at ASC, p.id ASC LIMIT ?`,
    )
    .pluck()
    .all(UNSTACK_SWEEP_MIN_MEDIA, UNSTACK_SWEEP_LIMIT) as number[];
  let posts = 0;
  let created = 0;
  for (const id of ids) {
    if (ctx.stopped()) break;
    try {
      const r = await unstackPost(id, { automatic: true });
      posts++;
      created += r.createdIds.length;
    } catch (err) {
      // A post that changed since the selection (deleted, or already down to
      // one item) is skipped, never retried in a loop within this run.
      ctx.log(`Post ${id} not unstacked: ${(err as Error).message}`);
    }
  }
  if (posts) ctx.log(`Unstacked ${posts} posts into ${created} new posts`);
  return `unstacked ${posts} posts into ${created} new posts`;
}
