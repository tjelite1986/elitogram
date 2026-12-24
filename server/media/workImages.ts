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

const cachingNow = new Set<number>();

/**
 * Downloads the not-yet-cached pictures of one creator's stored works
 * (the rows stamped `fetchedAt`) and writes each served path back to
 * its row. Returns how many pictures were cached. One run per creator
 * at a time; a second call while a run is going is a no-op.
 */
export async function cacheWorksImages(creatorId: number, fetchedAt: number, fetchImpl: typeof fetch = fetch): Promise<number> {
  if (cachingNow.has(creatorId)) return 0;
  cachingNow.add(creatorId);
  let cached = 0;
  try {
    const rows = db
      .prepare("SELECT work_id, poster_url, image_url, poster_path, image_path FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb' AND fetched_at = ?")
      .all(creatorId, fetchedAt) as { work_id: string; poster_url: string | null; image_url: string | null; poster_path: string | null; image_path: string | null }[];
    const byUrl = new Map<string, string>();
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
        const name = `w${creatorId}_${fetchedAt}_${seq++}${sniffed.ext}`;
        const abs = mediaAbs(path.join(APP_DIRS.performers, name));
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        await fsp.writeFile(abs, buf);
        const served = `/m/pf/${name}`;
        byUrl.set(url, served);
        cached++;
        return served;
      } catch {
        return null;
      }
    };
    for (const row of rows) {
      const posterPath = row.poster_path ?? (await grab(row.poster_url));
      const imagePath = row.image_path ?? (await grab(row.image_url));
      if (posterPath !== row.poster_path || imagePath !== row.image_path) {
        db.prepare("UPDATE creator_performer_works SET poster_path = ?, image_path = ? WHERE creator_id = ? AND source = 'tpdb' AND work_id = ? AND fetched_at = ?").run(
          posterPath,
          imagePath,
          creatorId,
          row.work_id,
          fetchedAt,
        );
      }
    }
  } finally {
    cachingNow.delete(creatorId);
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
