import fsp from 'node:fs/promises';
import path from 'node:path';
import { APP_DIRS, mediaAbs, sniffBuffer } from './files.js';
import { MAX_PERFORMER_IMAGES } from '../tpdb.js';
import { writeImageFile } from './workImages.js';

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

/**
 * Hosts the performer sources serve their pictures from (a host itself or
 * any subdomain). The preview proxy fetches from these only; a download
 * that starts elsewhere may still be redirected onto one of them.
 */
export const PERFORMER_IMG_HOSTS = ['theporndb.net', 'thenude.com', 'iafd.com', 'boobpedia.com', 'adultfilmdatabase.com', 'europornstar.com', 'pornteengirl.com', 'eurobabeindex.com', 'babepedia.com', 'pornpics.com', 'metartnetwork.com', 'metartmagazine.com', 'ametart.com', 'auntmia.com', 'babesandstars.com', 'iamxxx.com', 'eroticbeauties.net', 'eporner.com', 'tmdb.org', 'themoviedb.org', 'phncdn.com', 'cdninstagram.com', 'fbcdn.net', 'tiktokcdn.com', 'tiktokcdn-eu.com', 'tiktokcdn-us.com'];

export function onPerformerImgHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return PERFORMER_IMG_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
}

const MAX_REDIRECTS = 3;

function fetchableUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.username || u.password) return null;
    if (u.protocol === 'https:') return u.hostname ? u : null;
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname) ? u : null;
  } catch {
    return null;
  }
}

/**
 * Whether a redirect from the picture's first URL may be followed to
 * `next`. A source decides where a download starts, but not where it ends:
 * a hop must stay on the starting host or land on a performer source's
 * image host. The loopback stub (plain http) may only redirect to itself,
 * port included, so a redirect never reaches another local service.
 */
function redirectAllowed(start: URL, next: URL): boolean {
  if (next.protocol !== 'https:') return start.protocol === 'http:' && next.host === start.host;
  if (start.protocol !== 'https:' || next.port) return false;
  return next.hostname.toLowerCase() === start.hostname.toLowerCase() || onPerformerImgHost(next.hostname);
}

/**
 * Downloads one performer picture and returns its bytes, or null when it
 * is refused or will not download. Redirects are followed by hand so that
 * every hop is checked like the first URL; the caller still sniffs the
 * bytes before storing them.
 */
export async function fetchPerformerImage(
  raw: string,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<Buffer | null> {
  const start = fetchableUrl(raw);
  if (!start) return null;
  const doFetch = opts.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS);
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await doFetch(url.toString(), { redirect: 'manual', signal, headers: { 'User-Agent': 'Elitogram performer metadata' } });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      const next = loc ? fetchableUrl(new URL(loc, url).toString()) : null;
      if (!next || !redirectAllowed(start, next)) return null;
      url = next;
      continue;
    }
    if (!res.ok) return null;
    if (!/^image\//.test(res.headers.get('content-type') ?? '')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length && buf.length <= MAX_IMAGE_BYTES ? buf : null;
  }
  return null;
}

/**
 * Downloads up to MAX_PERFORMER_IMAGES pictures for a creator and returns
 * the served paths of those that arrived intact, in the input's order
 * (poster first). With `provided`, nothing is downloaded: a picture is
 * the bytes given for its URL, or skipped. `stamp` makes the file names unique per fetch, so a
 * refresh never overwrites a file a client may still be holding.
 */
export async function cachePerformerImages(
  creatorId: number,
  urls: string[],
  stamp: number,
  fetchImpl: typeof fetch = fetch,
  provided?: Map<string, Buffer>,
): Promise<string[]> {
  const served: string[] = [];
  const list = [...new Set(urls)].slice(0, MAX_PERFORMER_IMAGES);
  for (let i = 0; i < list.length; i++) {
    try {
      // A source that refuses the server its pictures hands them over with
      // its saved page; those bytes are sniffed like a download's.
      const buf = provided ? (provided.get(list[i]) ?? null) : await fetchPerformerImage(list[i], { fetchImpl });
      if (!buf || buf.length > MAX_IMAGE_BYTES) continue;
      const sniffed = sniffBuffer(buf);
      if (!sniffed || sniffed.kind !== 'image') continue;
      const name = `p${creatorId}_${stamp}_${served.length}${sniffed.ext}`;
      await writeImageFile(mediaAbs(path.join(APP_DIRS.performers, name)), buf);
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
