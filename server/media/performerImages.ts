import fsp from 'node:fs/promises';
import path from 'node:path';
import { APP_DIRS, mediaAbs, sniffBuffer } from './files.js';
import { MAX_PERFORMER_IMAGES } from '../tpdb.js';

/**
 * Local caching of ThePornDB performer pictures.
 *
 * The app's CSP only allows images from itself, so a performer poster may
 * never be hotlinked: on attach / refresh / change-match the reported
 * gallery is downloaded here, verified as an image by its bytes, and stored
 * under the media root's _performers folder. The database keeps the served
 * paths (/m/pf/<file>, poster first); the media route serves a file only
 * while a stored link still lists it. A picture that will not download
 * never fails the link -- the gallery simply keeps what succeeded, and an
 * empty gallery renders as the initials placeholder.
 *
 * Fetching follows the importer's avatar precedent, tightened: https only
 * (http is allowed solely for a loopback stub provider, as in tpdb.ts),
 * an image/* content type, a per-image size cap and a timeout.
 */

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

export const PERFORMER_IMAGE_FILE = /^p\d+_\d+_\d+\.(jpg|png|gif|webp|avif)$/;

/** The file name behind a served performer-image path, or null. */
export function performerImageFile(servedPath: string): string | null {
  const m = /^\/m\/pf\/([A-Za-z0-9_.-]+)$/.exec(servedPath);
  return m && PERFORMER_IMAGE_FILE.test(m[1]) ? m[1] : null;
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

/**
 * Downloads up to MAX_PERFORMER_IMAGES pictures for a creator and returns
 * the served paths of those that arrived intact, in the input's order
 * (poster first). `stamp` makes the file names unique per fetch, so a
 * refresh never overwrites a file a client may still be holding.
 */
export async function cachePerformerImages(
  creatorId: number,
  urls: string[],
  stamp: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const served: string[] = [];
  const list = [...new Set(urls)].slice(0, MAX_PERFORMER_IMAGES);
  for (let i = 0; i < list.length; i++) {
    const url = list[i];
    if (!fetchable(url)) continue;
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'User-Agent': 'Elitogram performer metadata' } });
      if (!res.ok) continue;
      if (!/^image\//.test(res.headers.get('content-type') ?? '')) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > MAX_IMAGE_BYTES) continue;
      const sniffed = sniffBuffer(buf);
      if (!sniffed || sniffed.kind !== 'image') continue;
      const name = `p${creatorId}_${stamp}_${served.length}${sniffed.ext}`;
      const abs = mediaAbs(path.join(APP_DIRS.performers, name));
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, buf);
      served.push(`/m/pf/${name}`);
    } catch {
      /* one bad picture never fails the link; the gallery keeps the rest */
    }
  }
  return served;
}

/** Removes cached files a newer fetch replaced. Best effort. */
export async function removePerformerImageFiles(servedPaths: string[]): Promise<void> {
  for (const p of servedPaths) {
    const file = performerImageFile(p);
    if (!file) continue;
    await fsp.rm(mediaAbs(path.join(APP_DIRS.performers, file)), { force: true }).catch(() => undefined);
  }
}
