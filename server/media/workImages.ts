import fsp from 'node:fs/promises';
import path from 'node:path';
import { APP_DIRS, mediaAbs, sniffBuffer } from './files.js';
import { db } from '../db/index.js';

/**
 * Local caching of ThePornDB filmography pictures (scene backdrops and
 * movie posters), the works counterpart of performerImages.ts: the
 * app's CSP only allows images from itself, so until a picture is
 * cached the profile serves it through the candidate image proxy, and
 * afterwards from /m/pf/<file> like the performer gallery. A picture
 * that will not download never fails anything -- the row simply keeps
 * its remote URL and the proxy keeps serving it.
 *
 * Caching runs in the background after a filmography fetch: the fetch
 * answers at once and the pictures land one by one, each row updated
 * only while it still belongs to the fetch that started the run (the
 * fetched_at stamp guards against writing into a newer fetch's rows).
 * File names carry a stamp unique to the run that wrote them.
 * Downloads follow the performer precedent: https only (http solely
 * for a loopback stub), an image content type, a per-image size cap
 * and a timeout, bytes sniffed before anything is stored.
 */

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_WORK_IMAGES = 900;

export const WORK_IMAGE_FILE = /^w\d+_\d+_\d+\.(jpg|png|gif|webp|avif)$/;

/** The file name behind a served work-image path, or null. */
export function workImageFile(servedPath: string): string | null {
  const m = /^\/m\/pf\/([A-Za-z0-9_.-]+)$/.exec(servedPath);
  return m && WORK_IMAGE_FILE.test(m[1]) ? m[1] : null;
}

function fetchable(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.username || u.password) return false;
    if (u.protocol === 'https:') return !!u.hostname;
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

/** A stamp no other call in this process gets, for file names that never collide. */
let lastStamp = 0;
export function uniqueImageStamp(): number {
  lastStamp = Math.max(lastStamp + 1, Date.now());
  return lastStamp;
}

/** Writes through a temporary name, so a served name never holds half a picture. */
export async function writeImageFile(abs: string, buf: Buffer): Promise<void> {
  const tmp = `${abs}.tmp`;
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  try {
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, abs);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

const cachingNow = new Set<number>();
/** The newest fetch that asked for caching while a run of its creator was going. */
const queued = new Map<number, { fetchedAt: number; fetchImpl: typeof fetch }>();

/**
 * Downloads the not-yet-cached pictures of one creator's stored works
 * (the rows stamped `fetchedAt`) and writes each served path back to
 * its row. Returns how many pictures were cached. One run per creator
 * at a time; a call while a run is going returns 0 at once, and the
 * newest fetch that asked meanwhile gets its own run as soon as the
 * current one ends (a re-fetch replaces the rows a run works on, so
 * without that the new rows would never be cached). A run stops as
 * soon as its rows are gone, and every file it wrote that no row lists
 * in the end is removed again.
 */
export async function cacheWorksImages(creatorId: number, fetchedAt: number, fetchImpl: typeof fetch = fetch): Promise<number> {
  if (cachingNow.has(creatorId)) {
    const waiting = queued.get(creatorId);
    if (!waiting || fetchedAt >= waiting.fetchedAt) queued.set(creatorId, { fetchedAt, fetchImpl });
    return 0;
  }
  cachingNow.add(creatorId);
  let cached = 0;
  const written: string[] = [];
  try {
    const rows = db
      .prepare("SELECT work_id, poster_url, image_url, poster_path, image_path FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb' AND fetched_at = ?")
      .all(creatorId, fetchedAt) as { work_id: string; poster_url: string | null; image_url: string | null; poster_path: string | null; image_path: string | null }[];
    const current = db.prepare("SELECT 1 FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb' AND work_id = ? AND fetched_at = ?");
    const byUrl = new Map<string, string>();
    // Unique per run, not per fetch: a second run over the same fetch must
    // not write over the files the first one already handed to rows.
    const token = uniqueImageStamp();
    let seq = 0;
    const grab = async (url: string | null): Promise<string | null> => {
      if (!url || seq >= MAX_WORK_IMAGES) return null;
      const hit = byUrl.get(url);
      if (hit) return hit;
      if (!fetchable(url)) return null;
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'User-Agent': 'Elitogram performer metadata' } });
        if (!res.ok) return null;
        if (!/^image\//.test(res.headers.get('content-type') ?? '')) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length || buf.length > MAX_IMAGE_BYTES) return null;
        const sniffed = sniffBuffer(buf);
        if (!sniffed || sniffed.kind !== 'image') return null;
        const name = `w${creatorId}_${token}_${seq++}${sniffed.ext}`;
        await writeImageFile(mediaAbs(path.join(APP_DIRS.performers, name)), buf);
        const served = `/m/pf/${name}`;
        written.push(served);
        byUrl.set(url, served);
        cached++;
        return served;
      } catch {
        return null;
      }
    };
    for (const row of rows) {
      // The fetch this run belongs to was replaced or its link removed:
      // nothing more is downloaded for it.
      if (!current.get(creatorId, row.work_id, fetchedAt)) break;
      const posterPath = row.poster_path ?? (await grab(row.poster_url));
      const imagePath = row.image_path ?? (await grab(row.image_url));
      if (posterPath !== row.poster_path || imagePath !== row.image_path) {
        const landed = db
          .prepare("UPDATE creator_performer_works SET poster_path = ?, image_path = ? WHERE creator_id = ? AND source = 'tpdb' AND work_id = ? AND fetched_at = ?")
          .run(posterPath, imagePath, creatorId, row.work_id, fetchedAt).changes;
        if (!landed) break;
      }
    }
  } finally {
    // Files this run wrote that no row lists now (the rows went away while
    // a picture was downloading) would never be served nor removed again.
    try {
      if (written.length) {
        const listed = new Set<string>();
        for (const r of db.prepare('SELECT poster_path, image_path FROM creator_performer_works WHERE creator_id = ?').all(creatorId) as { poster_path: string | null; image_path: string | null }[]) {
          if (r.poster_path) listed.add(r.poster_path);
          if (r.image_path) listed.add(r.image_path);
        }
        const abandoned = written.filter((w) => !listed.has(w));
        cached -= abandoned.length;
        await removeWorkImageFiles(abandoned);
      }
    } finally {
      cachingNow.delete(creatorId);
      const next = queued.get(creatorId);
      queued.delete(creatorId);
      if (next && next.fetchedAt !== fetchedAt) void cacheWorksImages(creatorId, next.fetchedAt, next.fetchImpl).catch(() => undefined);
    }
  }
  return cached;
}

/** Starts a background caching run; the caller never waits for it. */
export function startWorkImageCaching(creatorId: number, fetchedAt: number): void {
  void cacheWorksImages(creatorId, fetchedAt).catch(() => undefined);
}

/** Removes cached work-image files (refresh replace, unlink). Best effort. */
export async function removeWorkImageFiles(servedPaths: (string | null)[]): Promise<void> {
  for (const p of servedPaths) {
    if (!p) continue;
    const file = workImageFile(p);
    if (!file) continue;
    await fsp.rm(mediaAbs(path.join(APP_DIRS.performers, file)), { force: true }).catch(() => undefined);
  }
}

const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const CACHED_IMAGE_FILE = /^[pw]\d+_\d+_\d+\.(jpg|png|gif|webp|avif)(\.tmp)?$/;

/**
 * Removes cached performer and work pictures that nothing lists any more:
 * what an interrupted caching run, a restart or a deleted profile left in
 * the folder. Only files with this cache's own names are considered, and
 * only once they are a day old, so a run that is still writing — and has
 * not stored its paths yet — is never touched. Returns how many went.
 */
export async function sweepOrphanImageFiles(minAgeMs: number = ORPHAN_AGE_MS): Promise<number> {
  const dir = mediaAbs(APP_DIRS.performers);
  const names = await fsp.readdir(dir).catch(() => [] as string[]);
  const candidates: string[] = [];
  for (const name of names) {
    if (!CACHED_IMAGE_FILE.test(name)) continue;
    const st = await fsp.lstat(path.join(dir, name)).catch(() => null);
    if (st && st.isFile() && Date.now() - st.mtimeMs >= minAgeMs) candidates.push(name);
  }
  if (!candidates.length) return 0;
  // Read after the listing: a path stored since then is seen here.
  const listed = new Set<string>();
  for (const r of db.prepare('SELECT poster_path, image_path FROM creator_performer_works').all() as { poster_path: string | null; image_path: string | null }[]) {
    if (r.poster_path) listed.add(r.poster_path);
    if (r.image_path) listed.add(r.image_path);
  }
  for (const r of db.prepare('SELECT images FROM creator_performer_meta').all() as { images: string }[]) {
    try {
      const list: unknown = JSON.parse(r.images || '[]');
      if (Array.isArray(list)) for (const p of list) if (typeof p === 'string') listed.add(p);
    } catch {
      // A gallery list that cannot be read cannot be checked against: nothing is removed.
      return 0;
    }
  }
  let removed = 0;
  for (const name of candidates) {
    if (listed.has(`/m/pf/${name}`)) continue;
    if (await fsp.rm(path.join(dir, name), { force: true }).then(() => true, () => false)) removed++;
  }
  return removed;
}
