/**
 * Web performer sources: IAFD, Boobpedia, Adult Film Database,
 * EuroPornstar, PornTeenGirl, Eurobabeindex, Babepedia, Indexxx, AuntMia,
 * BabesAndStars, IAmXXX, EroticBeauties, Eporner and TikTok --
 * performer profile pages the editor links by pasting the profile URL,
 * exactly like TheNude (server/thenude.ts).
 *
 * With one exception these sites have no API the adapter reads: the
 * server validates the pasted URL strictly (https, the source's own
 * hosts, the source's profile path shape), fetches the page itself and
 * parses the labelled fields it carries. The exception is TMDB, whose
 * official API answers instead of the page when a credential is
 * configured (TMDB_API_KEY / TMDB_ACCESS_TOKEN in the environment);
 * without one it is read from its pages like the rest. Nothing is
 * hotlinked -- picture URLs found on a page go through the same local
 * caching as the other sources (server/media/performerImages.ts) before
 * anything is shown.
 *
 * Honesty rules, mirroring thenude.ts: every field is optional and only
 * stored when the page actually carries it; a birth date is stored in
 * the exact `born` column only when the page states a full date -- a
 * partial date stays text in extras (born_text) and no day is ever
 * invented. Sources disagree with each other often enough that the
 * caller keeps one stored row per source and never merges values across
 * sources. A 429 or a block stops the fetch; nothing is retried in a
 * loop. Redirects are followed only while they stay on the source's
 * hosts.
 *
 * Babepedia and Indexxx answer server requests with a bot challenge. That block is
 * left alone: the fetch reports `blocked`, and the editor can instead hand
 * over the page as saved from their own browser (parseSavedPage). The
 * saved page must name the pasted profile as its canonical URL.
 *
 * WEBSRC_<KEY>_BASE exists so tests can point a source at a local stub,
 * the THENUDE_BASE pattern; it is never set in production.
 */

import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fetchPerformerImage } from './media/performerImages.js';

const TIMEOUT_MS = 15_000;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

export class WebSourceError extends Error {
  constructor(
    public code: 'bad-url' | 'rate-limited' | 'blocked' | 'http' | 'network' | 'bad-response',
    message: string,
  ) {
    super(message);
    this.name = 'WebSourceError';
  }
}

export interface WebRef {
  /** The source's own performer id (uuid, slug or numeric id, per source). */
  id: string;
  /** Canonical profile URL on the source's www host. */
  url: string;
}

export interface WebMeta {
  source_id: string;
  source_url: string;
  name: string;
  image_url: string | null;
  bio: string | null;
  /** Full ISO date only when the page states one; partial dates stay in extras.born_text. */
  born: string | null;
  birthplace: string | null;
  nationality: string | null;
  gender: string | null;
  aliases: string[];
  extras: Record<string, string>;
  sites: { name: string; url: string }[];
  studios: string[];
  counts: { scenes: number | null; movies: number | null };
  image_urls: string[];
  /** Picture sets the page lists: a title, the set's own page, a thumbnail. */
  galleries: WebGallery[];
}

export interface WebGallery {
  title: string;
  url: string;
  thumb: string | null;
}

/** One picture set's own page: its title, its date when stated, and its pictures at full size. */
export interface WebGalleryPage {
  id: string;
  url: string;
  title: string;
  /** ISO date the set was published, when the page states one. */
  date: string | null;
  image_urls: string[];
  /**
   * The performers the set's own page names, when it names any (the
   * import-from-link flow finds or creates their profiles from this).
   * Each id is the performer's slug on the source, name as printed.
   */
  performers?: { id: string; name: string }[];
  /**
   * A downloadable video on the page instead of (or besides) pictures --
   * an Eporner video page. `url` is the page on the source's own host
   * that yields the file when fetched at download time (it redirects to
   * a signed, short-lived CDN URL, so it is never resolved earlier);
   * `bytes` and `quality` are what the page states for the chosen file.
   */
  video?: { url: string; bytes: number | null; quality: string | null; poster: string | null };
}

export const MAX_GALLERIES = 40;
export const MAX_GALLERY_IMAGES = 60;
export const MAX_SITES = 60;

// --- HTML helpers (the thenude.ts set, kept local so that module stays untouched) ---

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&nbsp;': ' ',
  '&raquo;': '»',
  '&laquo;': '«',
  '&ndash;': '-',
  '&mdash;': '-',
  '&middot;': '·',
  '&rsquo;': "'",
  '&lsquo;': "'",
  '&prime;': "'",
};
function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_m, n: string) => {
      const code = Number(n);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
    })
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? ' ');
}

const splitList = (v: string | null, cap: number): string[] =>
  (v ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter((a) => a && a.length <= 60)
    .slice(0, cap);

// A tag never contains "<": stopping there keeps a run of unclosed "<" linear.
const stripTags = (s2: string): string => s2.replace(/<[^<>]*>/g, ' ');

/**
 * `html` without its script, style and noscript blocks. One pass: an
 * opening tag is matched to the next closing tag of its own name, and a
 * block that is never closed is left as it is (its tag is stripped later).
 */
function dropBlocks(html: string): string {
  const open = /<(script|style|noscript)/gi;
  const close = /<\/(script|style|noscript)>/gi;
  let out = '';
  let at = 0;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    close.lastIndex = open.lastIndex;
    let end = close.exec(html);
    while (end && end[1].toLowerCase() !== m[1].toLowerCase()) end = close.exec(html);
    if (!end) break;
    out += `${html.slice(at, m.index)} `;
    at = close.lastIndex;
    open.lastIndex = at;
  }
  return out + html.slice(at);
}

const clean = (v: unknown, max = 300): string | null => {
  const s = typeof v === 'string' ? decodeEntities(v).replace(/\s+/g, ' ').trim() : '';
  return s ? s.slice(0, max) : null;
};

/** Page HTML -> plain text lines (block tags become line breaks). */
function textLines(html: string): string[] {
  const withBreaks = dropBlocks(html)
    .replace(/<br\s{0,20}\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|td|th|h[1-6]|section|article)>/gi, '\n')
    .replace(/<[^<>]*>/g, ' ');
  return decodeEntities(withBreaks)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

/**
 * A stated birth date -> the exact ISO date when the page gives a full
 * one ("July 15, 1978", "15 July 1978", "7/15/1978"); anything partial
 * stays text only. Trailing age notes ("(48 years old)") are dropped.
 */
function bornOf(raw: string | null): { born: string | null; bornText: string | null } {
  if (!raw) return { born: null, bornText: null };
  const text = raw.replace(/\s*\([^)]*\)\s*$/, '').slice(0, 60).trim();
  if (!text) return { born: null, bornText: null };
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) return { born: `${iso[1]}-${iso[2]}-${iso[3]}`, bornText: text };
  const mdy = /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(text);
  if (mdy) {
    const mo = MONTHS[mdy[1].toLowerCase()];
    const day = Number(mdy[2]);
    if (mo && day >= 1 && day <= 31) return { born: `${mdy[3]}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`, bornText: text };
  }
  const dmy = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/.exec(text);
  if (dmy) {
    const mo = MONTHS[dmy[2].toLowerCase()];
    const day = Number(dmy[1]);
    if (mo && day >= 1 && day <= 31) return { born: `${dmy[3]}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`, bornText: text };
  }
  const numeric = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (numeric) {
    const mo = Number(numeric[1]);
    const day = Number(numeric[2]);
    if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31) return { born: `${numeric[3]}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`, bornText: text };
  }
  return { born: null, bornText: text };
}

/**
 * Labelled fields from text lines, in the two layouts these sites use:
 * "Label: value" on one line, or the label alone on a line with the value
 * on the next. `block` labels instead collect every following line until
 * the next known label (AKA / alias lists).
 */
function labelledFields(lines: string[], labels: string[], block: string[] = []): Map<string, string[]> {
  const norm = (s: string) => s.toLowerCase().replace(/:$/, '').trim();
  const known = new Set(labels.map(norm));
  const blockSet = new Set(block.map(norm));
  const out = new Map<string, string[]>();
  const push = (key: string, value: string) => {
    const v = value.trim();
    if (!v) return;
    const list = out.get(key) ?? [];
    list.push(v);
    out.set(key, list);
  };
  let currentBlock: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const inline = /^([^:]{2,40}):\s+(.+)$/.exec(line);
    if (inline && known.has(norm(inline[1]))) {
      push(norm(inline[1]), inline[2]);
      currentBlock = blockSet.has(norm(inline[1])) ? norm(inline[1]) : null;
      continue;
    }
    if (known.has(norm(line))) {
      const key = norm(line);
      if (blockSet.has(key)) {
        currentBlock = key;
        continue;
      }
      currentBlock = null;
      if (lines[i + 1] && !known.has(norm(lines[i + 1]))) push(key, lines[i + 1]);
      continue;
    }
    if (currentBlock) {
      if (line.length > 60 || /[:;]$/.test(line)) {
        currentBlock = null;
      } else {
        push(currentBlock, line);
      }
    }
  }
  return out;
}

const first = (fields: Map<string, string[]>, key: string): string | null => clean(fields.get(key)?.[0] ?? null);
const all = (fields: Map<string, string[]>, key: string): string[] => fields.get(key) ?? [];

function h1Of(html: string): string | null {
  const m = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  return m ? clean(m[1].replace(/<[^>]*>/g, ' '), 120) : null;
}

function emptyMeta(ref: WebRef, name: string): WebMeta {
  return {
    source_id: ref.id,
    source_url: ref.url,
    name,
    image_url: null,
    bio: null,
    born: null,
    birthplace: null,
    nationality: null,
    gender: null,
    aliases: [],
    extras: {},
    sites: [],
    studios: [],
    counts: { scenes: null, movies: null },
    image_urls: [],
    galleries: [],
  };
}

/** An http(s) URL found on a page, made absolute against the profile; else null. */
function absUrl(raw: string, base: string): string | null {
  try {
    const u = new URL(decodeEntities(raw).trim(), base);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * A picture URL found on a page, kept only when it is https on the
 * source's own hosts: the server fetches these to cache them, so a page
 * must not be able to point that fetch anywhere else.
 */
function ownImageUrl(raw: string, base: string, hosts: Set<string>): string | null {
  const abs = absUrl(raw, base);
  if (!abs) return null;
  const u = new URL(abs);
  return u.protocol === 'https:' && !u.port && !u.username && !u.password && hosts.has(u.hostname.toLowerCase()) ? abs : null;
}

function putExtra(meta: WebMeta, key: string, value: string | null): void {
  if (value) meta.extras[key] = value;
}

/**
 * "Met-Art.com" -> https://met-art.com/ when a page prints a site as a
 * bare domain; null for anything else. Index sites link their site lists
 * through their own click counters, so the site is linked directly.
 */
function domainUrl(name: string): string | null {
  const d = name.trim().toLowerCase();
  return d.length <= 80 && /^[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,63}){0,2}\.[a-z]{2,24}$/.test(d) ? `https://${d}/` : null;
}

function pushSite(meta: WebMeta, name: string | null, url: string | null): void {
  if (!name || !url || meta.sites.length >= MAX_SITES || meta.sites.some((x) => x.url === url)) return;
  meta.sites.push({ name, url });
}

/** The scene kinds a site list states per row ("solo", "lez, b/g"), collected once each. */
function addActs(into: string[], raw: string | null | undefined): void {
  for (const a of splitList(raw ?? null, 12)) {
    if (a.length <= 20 && a !== '?' && !into.some((x) => x.toLowerCase() === a.toLowerCase())) into.push(a);
  }
}

// --- Source adapters -----------------------------------------------------------

export interface WebSourceDef {
  key: string;
  label: string;
  hosts: Set<string>;
  parseUrl: (raw: unknown) => WebRef | null;
  parse: (html: string, ref: WebRef) => WebMeta | null;
  /** Largest page this source is read from (default MAX_PAGE_BYTES). */
  maxPageBytes?: number;
  /**
   * Set on a source that can be read from a page the editor saved in
   * their own browser: true when the saved page is this profile's page.
   */
  savedPageMatches?: (html: string, ref: WebRef) => boolean;
  /**
   * Set on a saved-page source that still answers a plain request some of
   * the time: it is fetched first, and the saved page is asked for only
   * when the site refuses.
   */
  fetchFirst?: boolean;
  /**
   * Set on a saved-page source whose pictures refuse server requests too:
   * the pictures are taken from the saved file instead of downloaded.
   */
  savedImages?: boolean;
  /**
   * Set on a source whose profile page is an empty app shell: the URL the
   * profile's data is read from instead (same hosts as the profile).
   */
  fetchUrl?: (ref: WebRef) => string;
  /** Accept header for the fetch (default text/html). */
  accept?: string;
  /**
   * Set on a source that cannot be read with a plain request: gets the
   * body `parse` reads by its own means, instead of fetching the page.
   */
  load?: (ref: WebRef) => Promise<string>;
  /**
   * Set on a source that can answer a profile from an API instead of a
   * page (TMDB): the meta the API gives, or null when the API path is
   * unavailable -- not configured, refused, or an id it does not know.
   * A null (or a throw) falls through to the page flow unchanged, so the
   * API is only ever a faster first answer, never a different contract.
   */
  loadMeta?: (ref: WebRef) => Promise<WebMeta | null>;
  /**
   * Set on a source whose picture sets can be downloaded: the shape of a
   * set's own page URL (the id is the set's id there) and its parser.
   */
  gallery?: {
    parseUrl: (raw: unknown) => WebRef | null;
    parse: (html: string, ref: WebRef) => WebGalleryPage | null;
    /**
     * Set when the body `parse` reads is not the set page fetched plainly:
     * an API answer (MetArt), a guarded fetch of a third-party page
     * (EuroBabeIndex's hosted TGP galleries), or a page the adapter first
     * enriches with the picture URLs it resolves from further pages
     * (Pornhub albums). Throwing a WebSourceError refuses the set with
     * that message (a resolver whose target cannot be saved says so here).
     */
    load?: (ref: WebRef) => Promise<string>;
    /**
     * Set when a set page's video file is fetched by a downloader
     * sidecar (Pornhub via yt-dlp) instead of the streamed fetch
     * downloadWebGalleryVideo performs: same contract, bytes written or
     * null.
     */
    downloadVideo?: (page: WebGalleryPage, destAbs: string) => Promise<number | null>;
    /**
     * Set when a set's pictures need the adapter's own guarded fetch
     * (the hosted-TGP pictures) instead of the performer-image fetch.
     */
    imageFetch?: (url: string) => Promise<Buffer | null>;
  };
  /**
   * Set on a source the import-from-link flow can register a link for:
   * the canonical profile URL of a performer id, built from the id alone.
   */
  profileUrl?: (id: string) => string;
  /**
   * Host suffixes a video file download may redirect through beyond
   * `hosts` (the source's own CDN family, e.g. Eporner's signed
   * vid-*.eporner.com URLs): a redirect target qualifies when it equals
   * a suffix or sits under it.
   */
  videoHosts?: Set<string>;
}

function urlOf(raw: unknown, hosts: Set<string>): URL | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (!hosts.has(u.hostname.toLowerCase())) return null;
  return u;
}

/**
 * Impersonating fetch through the curl-cffi Python that ships in the
 * image with the downloaders (yt-dlp[default,curl-cffi]): a plain request
 * only carries a Chrome user-agent string, while IAFD's check reads the
 * TLS fingerprint, which impersonation answers. The sidecar pattern is
 * the one gallery-dl already uses (an external binary from the same
 * virtualenv, execFile, a timeout, a size cap); no dependency is added.
 * The script answers with a small header block (status, content type,
 * final URL) ahead of the raw body, so one channel carries both.
 */
const IMPERSONATE_SCRIPT = `
import sys

def main():
    url, accept = sys.argv[1], sys.argv[2]
    try:
        from curl_cffi import requests
    except Exception as e:
        sys.stderr.write('unavailable: %s' % e)
        return 4
    try:
        r = requests.get(url, impersonate='chrome', timeout=20,
                         headers={'Accept': accept} if accept else {},
                         allow_redirects=True)
    except Exception as e:
        sys.stderr.write('network: %s' % e)
        return 3
    out = sys.stdout.buffer
    head = 'STATUS %d\\r\\nTYPE %s\\r\\nURL %s\\r\\n\\r\\n' % (
        r.status_code, r.headers.get('content-type', ''), r.url)
    out.write(head.encode('utf-8', 'replace'))
    out.write(r.content)
    return 0

sys.exit(main())
`;

interface ImpersonatedResult {
  status: number;
  contentType: string | null;
  finalUrl: string;
  body: Buffer;
}

async function impersonatedGet(url: string, accept: string): Promise<ImpersonatedResult> {
  const [{ config }, { execFile }] = await Promise.all([import('./config.js'), import('node:child_process')]);
  const python = config.downloaderPython || (config.downloaderPip ? join(dirname(config.downloaderPip), 'python') : '/opt/dl/bin/python');
  const buf = await new Promise<Buffer>((resolve, reject) => {
    execFile(
      python,
      ['-c', IMPERSONATE_SCRIPT, url, accept],
      { encoding: 'buffer', maxBuffer: 24 * 1024 * 1024, timeout: 40_000, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout as unknown as Buffer)),
    );
  });
  const split = buf.indexOf('\r\n\r\n');
  if (split < 0) throw new WebSourceError('bad-response', 'The impersonating fetch answered in an unexpected shape');
  const head = buf.subarray(0, split).toString('utf8');
  const status = Number(/^STATUS (\d{3})$/m.exec(head)?.[1] ?? NaN);
  if (!Number.isInteger(status)) throw new WebSourceError('bad-response', 'The impersonating fetch answered in an unexpected shape');
  return {
    status,
    contentType: /^TYPE (.+)$/m.exec(head)?.[1]?.trim() || null,
    finalUrl: /^URL (.+)$/m.exec(head)?.[1]?.trim() || url,
    body: buf.subarray(split + 4),
  };
}

/**
 * A fetch-shaped front on impersonatedGet, for the image caching that
 * takes a fetch implementation: the caller still checks status, content
 * type and bytes itself. A sidecar that will not run answers 502, which
 * the image paths treat as "no picture", never as a failed link.
 */
export async function impersonatedFetch(input: unknown, init?: { headers?: unknown }): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : ((input as { url?: string })?.url ?? '');
  let accept = 'image/*';
  const h = (init as { headers?: Record<string, string> } | undefined)?.headers;
  if (h) for (const [k, v] of Object.entries(h)) if (k.toLowerCase() === 'accept' && typeof v === 'string') accept = v;
  try {
    const r = await impersonatedGet(url, accept);
    return new Response(r.body.length ? (r.body as unknown as BodyInit) : null, {
      status: r.status,
      headers: r.contentType ? { 'content-type': r.contentType } : undefined,
    });
  } catch {
    return new Response(null, { status: 502 });
  }
}

/**
 * Guarded fetching of pages outside every source's own hosts -- the
 * hosted-TGP galleries EuroBabeIndex links to. The gallery machinery
 * otherwise binds a fetch to the source's hosts; a TGP page is by
 * definition on a third-party host, so the binding is replaced by these
 * guards, applied to the page and to every picture, on every hop:
 * https only, the host must resolve (all of its addresses) to public IPs
 * only -- no private, loopback, link-local, multicast or reserved
 * ranges -- redirects are followed by hand (at most MAX_REDIRECTS) and
 * re-validated per hop, pictures must answer an image content type, and
 * the standing size caps apply. A name is resolved and then fetched by
 * name, so a hostile resolver could still rebind between the two; the
 * per-hop re-validation bounds that to the same public range.
 */
function ipIsPublic(ip: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || b === 0)) return false;
    if (a === 169 && b === 254) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  }
  const v6 = ip.toLowerCase();
  if (v6 === '::1' || v6 === '::') return false;
  if (/^fe[89ab]/.test(v6) || /^f[cd]/.test(v6) || /^ff/.test(v6)) return false;
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(v6);
  if (mapped) return ipIsPublic(mapped[1]);
  return true;
}

async function assertPublicHost(hostname: string): Promise<void> {
  const { lookup } = await import('node:dns/promises');
  let rows: { address: string }[];
  try {
    rows = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new WebSourceError('network', `Could not resolve ${hostname}`);
  }
  if (!rows.length || rows.some((r) => !ipIsPublic(r.address))) {
    throw new WebSourceError('blocked', `${hostname} does not resolve to a public address`);
  }
}

async function guardedFetch(rawUrl: string, accept: string, maxBytes: number): Promise<{ body: Buffer; contentType: string | null }> {
  let url = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new WebSourceError('bad-url', 'That is not a valid URL');
    }
    if (u.protocol !== 'https:' || u.username || u.password || u.port) {
      throw new WebSourceError('blocked', 'Only plain https addresses can be fetched');
    }
    await assertPublicHost(u.hostname.toLowerCase());
    let res: Response;
    try {
      res = await fetch(u.toString(), { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'User-Agent': BROWSER_UA, Accept: accept } });
    } catch {
      throw new WebSourceError('network', `Could not reach ${u.hostname}`);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || hop === MAX_REDIRECTS) throw new WebSourceError('http', `The page answered HTTP ${res.status}`);
      url = new URL(loc, u).toString();
      continue;
    }
    if (res.status === 429) throw new WebSourceError('rate-limited', 'The hosting site is rate-limiting requests; try again later');
    if (res.status === 403 || res.status === 401) throw new WebSourceError('blocked', 'The hosting site refused the request');
    if (!res.ok) throw new WebSourceError('http', `The page answered HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new WebSourceError('bad-response', 'The answer is unexpectedly large');
    return { body: buf, contentType: res.headers.get('content-type') };
  }
  throw new WebSourceError('http', 'The page redirected too often');
}

/** A third-party gallery page's text, through the guards above. */
async function guardedFetchText(rawUrl: string): Promise<string> {
  return (await guardedFetch(rawUrl, 'text/html', MAX_PAGE_BYTES)).body.toString('utf8');
}

/** One picture from a third-party host: image content type or nothing. */
async function guardedFetchImage(rawUrl: string): Promise<Buffer | null> {
  try {
    const { body, contentType } = await guardedFetch(rawUrl, 'image/*', 10 * 1024 * 1024);
    return /^image\//.test(contentType ?? '') && body.length ? body : null;
  } catch {
    return null;
  }
}

// IAFD: https://www.iafd.com/person.rme/id=<uuid> (older links use perfid=<slug>).
const IAFD_HOSTS = new Set(['www.iafd.com', 'iafd.com']);
const iafd: WebSourceDef = {
  key: 'iafd',
  label: 'IAFD',
  hosts: IAFD_HOSTS,
  // The site has put a browser check in front of its pages and pictures
  // (seen 31 Dec 2026): the check reads the TLS fingerprint, so the page
  // is read through the impersonating sidecar (load, below) and its
  // picture through the same hands. A saved page and its picture are
  // still accepted for when the check hardens again.
  fetchFirst: true,
  savedImages: true,
  async load(ref) {
    // Tests point the source at a local stub through the base override;
    // that path keeps the plain fetch it has always used.
    if (baseOverride('iafd')) return fetchPage(iafd, ref);
    let r: ImpersonatedResult;
    try {
      r = await impersonatedGet(ref.url, 'text/html');
    } catch {
      throw new WebSourceError('blocked', 'IAFD refused the request; open the profile in your browser, save the page and upload the saved file instead');
    }
    if (r.status === 429) throw new WebSourceError('rate-limited', 'IAFD is rate-limiting requests; try again later');
    if (r.status === 403 || r.status === 401) {
      throw new WebSourceError('blocked', 'IAFD refused the request; open the profile in your browser, save the page and upload the saved file instead');
    }
    if (r.status < 200 || r.status >= 300) throw new WebSourceError('http', `IAFD answered HTTP ${r.status}`);
    let host: string;
    try {
      host = new URL(r.finalUrl).hostname.toLowerCase();
    } catch {
      throw new WebSourceError('blocked', 'IAFD redirected off-site');
    }
    if (!IAFD_HOSTS.has(host)) throw new WebSourceError('blocked', 'IAFD redirected off-site');
    if (r.body.length > MAX_PAGE_BYTES) throw new WebSourceError('bad-response', 'The IAFD page is unexpectedly large');
    return r.body.toString('utf8');
  },
  savedPageMatches(html, ref) {
    const og = /<meta\b[^<>]{0,200}\bproperty=["']og:url["'][^<>]{0,600}>/i.exec(html);
    const hrefs = [canonicalHref(html), og ? (/\bcontent=["']([^"'<>]{1,400})["']/i.exec(og[0])?.[1] ?? null) : null];
    const ids = new Set<string>();
    for (const href of hrefs) {
      const own = href ? iafd.parseUrl(decodeEntities(href).replace(/^http:/, 'https:')) : null;
      if (own) ids.add(own.id);
    }
    // The head of the page also links the profile's own canonical address
    // (a share/self link); only the head is scanned, so a co-performer
    // named deeper in the filmography is never mistaken for the profile.
    for (const m of html.slice(0, 8192).matchAll(/person\.rme\/(?:id|perfid)=[0-9a-z_.-]{1,90}/gi)) {
      const own = iafd.parseUrl(`https://www.iafd.com/${m[0]}`);
      if (own) ids.add(own.id);
    }
    if (ids.has(ref.id)) return true;
    // Cross-form: the pasted URL names her by perfid while the saved page
    // canonicalises to the uuid form (IAFD's pages do exactly that), so
    // no id can match. The page then has to name the same performer: her
    // name, folded to the perfid's spelling, is the bridge -- nothing
    // else is. The other way round stays strict: a page carrying only a
    // perfid holds nothing that ties it to a pasted uuid, and a genuine
    // page saved from a uuid URL carries the uuid canonical anyway.
    const isUuid = (v: string) => /^[0-9a-f-]{36}$/.test(v);
    if (isUuid(ref.id) || ![...ids].some((x) => isUuid(x))) return false;
    const h1 = /<h1\b[^<>]{0,200}>([^<>]{1,200})<\/h1>/i.exec(html);
    const name = h1 ? clean(h1[1], 120) : null;
    return !!name && name.toLowerCase().replace(/[^a-z0-9]/g, '') === ref.id.replace(/[^a-z0-9]/g, '');
  },
  parseUrl(raw) {
    const u = urlOf(raw, IAFD_HOSTS);
    if (!u) return null;
    // IAFD profile URLs carry the id in the path: /person.rme/id=<uuid>
    // (older links: /person.rme/perfid=<slug>); the classic form carries a
    // trailing /<name>.htm after the gender segment. A query form is
    // accepted too.
    const path = /^\/person\.rme\/(?:id=([0-9a-f-]{36})|perfid=([a-z0-9_.-]{2,80}))(?:\/gender=[fm])?(?:\/[a-z0-9_.-]{1,120}\.htm)?\/?$/i.exec(u.pathname);
    const id = path?.[1] ?? u.searchParams.get('id');
    if (id && /^[0-9a-f-]{36}$/i.test(id)) return { id: id.toLowerCase(), url: `https://www.iafd.com/person.rme/id=${id.toLowerCase()}` };
    const perfid = path?.[2] ?? u.searchParams.get('perfid');
    if (perfid && /^[a-z0-9_.-]{2,80}$/i.test(perfid)) return { id: perfid.toLowerCase(), url: `https://www.iafd.com/person.rme/perfid=${perfid.toLowerCase()}` };
    return null;
  },
  parse(html, ref) {
    // Every pattern here is length-bounded and stays inside one tag or one
    // text run: the input may be an upload.
    const h1 = /<h1\b[^<>]{0,200}>([^<>]{1,200})<\/h1>/i.exec(html);
    const name = h1 ? clean(h1[1], 120) : null;
    if (!name) return null;
    const meta = emptyMeta(ref, name);
    const lines = textLines(html);
    const labels = ['AKA', 'Birthday', 'Astrology', 'Birthplace', 'Gender', 'Years Active', 'Ethnicity', 'Nationality', 'Hair Colors', 'Eye Color', 'Height', 'Weight', 'Measurements', 'Tattoos', 'Piercings', 'Shoe size'];
    const f = labelledFields(lines, labels, ['AKA']);
    const b = bornOf(first(f, 'birthday'));
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    meta.birthplace = first(f, 'birthplace');
    meta.nationality = first(f, 'nationality');
    meta.gender = first(f, 'gender');
    putExtra(meta, 'ethnicity', first(f, 'ethnicity'));
    putExtra(meta, 'hair', first(f, 'hair colors'));
    putExtra(meta, 'eye', first(f, 'eye color'));
    putExtra(meta, 'height', first(f, 'height'));
    putExtra(meta, 'weight', first(f, 'weight'));
    putExtra(meta, 'measurements', first(f, 'measurements'));
    putExtra(meta, 'years_active', first(f, 'years active'));
    // The word Astrology also appears in the page's search menu; the
    // profile value is the one that is a zodiac sign.
    const astro = all(f, 'astrology').find((v) => /^(aries|taurus|gemini|cancer|leo|virgo|libra|scorpio|sagittarius|capricorn|aquarius|pisces)$/i.test(v));
    putExtra(meta, 'astrology', astro ?? null);
    putExtra(meta, 'tattoos', first(f, 'tattoos'));
    putExtra(meta, 'piercings', first(f, 'piercings'));
    putExtra(meta, 'shoe_size', first(f, 'shoe size'));
    meta.aliases = all(f, 'aka').filter((a) => a.length <= 60).slice(0, 20);
    // The Databases list links the performer's page on sister databases
    // (EGAFD for European performers); keep them as external sites.
    for (const m of html.matchAll(/<a\b[^<>]{0,300}\bhref=["'](https?:\/\/[^"'<>]{1,300})["'][^<>]{0,300}>([^<>]{2,40})<\/a>/gi)) {
      const site = /egafd/i.test(m[1]) || /egafd/i.test(m[2]) ? absUrl(m[1], ref.url) : null;
      if (site && new URL(site).pathname.length > 1) pushSite(meta, clean(m[2], 40) ?? 'EGAFD', site);
    }
    // The credits button states the filmography size; the table itself
    // names every distributor she is credited with, which is the studio
    // list for this source (the titles themselves are IAFD's catalogue,
    // not imported).
    const credits = /Performer Credits \((\d+)\)/.exec(html);
    if (credits) putExtra(meta, 'credits', credits[1]);
    const dists = [...html.matchAll(/<a href="\/distrib\.rme\/[^"<>]{0,200}">([^<>]{1,100})<\/a>/gi)].map((m) => clean(m[1], 60)).filter((d): d is string => !!d);
    meta.studios = [...new Set(dists)].slice(0, 80);
    const shot = /<img\b[^<>]{0,300}\bsrc=["'](https:\/\/www\.iafd\.com\/graphics\/headshots\/[^"'<>]{1,200}\.jpe?g)["']/i.exec(html);
    if (shot) {
      meta.image_url = shot[1];
      meta.image_urls = [shot[1]];
    }
    return meta;
  },
};

// Boobpedia (MediaWiki): https://www.boobpedia.com/boobs/<Name_With_Underscores>
const BOOB_HOSTS = new Set(['www.boobpedia.com', 'boobpedia.com']);
const boobpedia: WebSourceDef = {
  key: 'boobpedia',
  label: 'Boobpedia',
  hosts: BOOB_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, BOOB_HOSTS);
    if (!u) return null;
    const m = /^\/boobs\/([A-Za-z0-9][A-Za-z0-9_.'-]*)$/.exec(u.pathname);
    if (!m) return null;
    return { id: m[1], url: `https://www.boobpedia.com/boobs/${m[1]}` };
  },
  parse(html, ref) {
    const name = h1Of(html);
    if (!name) return null;
    const meta = emptyMeta(ref, name);
    const lines = textLines(html);
    const labels = ['Born', 'Also known as', 'Years active', 'Ethnicity', 'Nationality', 'Measurements', 'Bra/cup size', 'Boobs', 'Height', 'Weight', 'Body type', 'Hair', 'Hair color', 'Hair colour', 'Eye color', 'Eye colour', 'Pubic hair', 'Solo', 'Girl/girl', 'Boy/girl', 'Special'];
    const f = labelledFields(lines, labels);
    // The infobox splits the Born value across elements; the article's
    // first paragraph states it whole: "(born July 15, 1978 in Prague)".
    const text = lines.join(' ');
    const intro = /\(born\s+([A-Z][a-z]+\s+\d{1,2},\s+\d{4})(?:\s+in\s+([^)]{2,60}))?\)/.exec(text);
    const b = bornOf(intro ? intro[1] : first(f, 'born'));
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    meta.birthplace = intro?.[2] ? clean(intro[2], 120) : null;
    meta.nationality = first(f, 'nationality');
    putExtra(meta, 'ethnicity', first(f, 'ethnicity'));
    putExtra(meta, 'measurements', first(f, 'measurements'));
    putExtra(meta, 'cupsize', first(f, 'bra/cup size'));
    putExtra(meta, 'height', first(f, 'height'));
    putExtra(meta, 'weight', first(f, 'weight'));
    putExtra(meta, 'body_type', first(f, 'body type'));
    for (const [k, v] of f) f.set(k, v.map((x) => x.replace(/\[\s*\d+\s*\]/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean));
    putExtra(meta, 'hair', first(f, 'hair') ?? first(f, 'hair color') ?? first(f, 'hair colour'));
    putExtra(meta, 'eye', first(f, 'eye color') ?? first(f, 'eye colour'));
    putExtra(meta, 'years_active', first(f, 'years active'));
    meta.aliases = splitList(first(f, 'also known as'), 20);
    putExtra(meta, 'breasts', first(f, 'boobs'));
    putExtra(meta, 'pubic_hair', first(f, 'pubic hair'));
    // The Performances rows are her activity list, in the wiki's own terms.
    const acts = [...splitList(first(f, 'solo'), 20), ...splitList(first(f, 'girl/girl'), 20), ...splitList(first(f, 'boy/girl'), 20), ...splitList(first(f, 'special'), 20)];
    putExtra(meta, 'activities', acts.length ? [...new Set(acts)].slice(0, 30).join(', ') : null);
    // Icon links in the infobox (Databases, Links and profiles): the
    // wrapping span's title names the target, the anchor is her page there.
    for (const m of html.matchAll(/<span[^>]*\btitle="([^"]{2,40})"[^>]*>\s*<span typeof="mw:File">\s*<a href="(https?:\/\/[^"]+)"/gi)) {
      const name = clean(m[1], 40);
      if (name && !meta.sites.some((x) => x.url === m[2])) meta.sites.push({ name, url: m[2] });
    }
    // The link lists (Big boob movies / pictures, External links) name
    // her page on each site: <a class="external" href="her page">name</a>
    // on <a href="/boobs/Site">Site</a>. Tracking parameters are dropped.
    for (const m of html.matchAll(/<a[^>]+class="external[^"]*"[^>]*href="(https?:\/\/[^"]+)"[^>]*>[^<]*<\/a>\s*on\s*(?:<span typeof="mw:File">[\s\S]*?<\/span>\s*)?<a href="\/boobs\/[^"]*"[^>]*>([^<]+)<\/a>/gi)) {
      const name = clean(m[2], 60);
      if (!name) continue;
      let url = m[1].replace(/&amp;/g, '&');
      try {
        const u = new URL(url);
        for (const k of [...u.searchParams.keys()]) if (k.startsWith('utm_')) u.searchParams.delete(k);
        url = u.toString();
      } catch { /* keep the URL as printed */ }
      if (!meta.sites.some((x) => x.url === url)) meta.sites.push({ name, url });
      if (meta.sites.length >= 40) break;
    }
    // Partial Filmography: the Company column is this source's studio
    // list (the titles themselves are the wiki's catalogue, not imported).
    const filmStart = html.indexOf('Partial Filmography');
    if (filmStart >= 0) {
      const seg = html.slice(filmStart, filmStart + 120_000);
      const companies: string[] = [];
      for (const row of seg.split('<tr').slice(1)) {
        const tds = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => clean(stripTags(x[1]), 60));
        const company = tds.length >= 6 ? tds[3] : null;
        if (company && !companies.includes(company)) companies.push(company);
        if (companies.length >= 40) break;
      }
      meta.studios = companies;
    }
    // Infobox portrait: a /wiki/images/thumb/ URL whose file is the page's
    // own portrait; the full-size original drops the thumb segments.
    const thumbs = [...html.matchAll(/<img[^>]+src=["'](\/wiki\/images\/thumb\/[^"']+)["']/gi)].map((m) => m[1]);
    const own = thumbs.find((t) => t.toLowerCase().includes(`/${ref.id.toLowerCase()}.jpg/`)) ?? thumbs[0];
    if (own) {
      const full = `https://www.boobpedia.com${own.replace('/thumb/', '/').replace(/\/[^/]+$/, '')}`;
      meta.image_url = full;
      meta.image_urls = [full];
    }
    return meta;
  },
};

// Adult Film Database: https://www.adultfilmdatabase.com/actor/<slug>-<numericId>/
const AFDB_HOSTS = new Set(['www.adultfilmdatabase.com', 'adultfilmdatabase.com']);
const afdb: WebSourceDef = {
  key: 'afdb',
  label: 'Adult Film Database',
  hosts: AFDB_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, AFDB_HOSTS);
    if (!u) return null;
    const m = /^\/actor\/([a-z0-9][a-z0-9-]*)-(\d+)\/?$/i.exec(u.pathname);
    if (!m) return null;
    return { id: m[2], url: `https://www.adultfilmdatabase.com/actor/${m[1].toLowerCase()}-${m[2]}/` };
  },
  parse(html, ref) {
    const name = h1Of(html);
    if (!name) return null;
    const meta = emptyMeta(ref, name);
    const lines = textLines(html);
    const labels = ['Aliases', 'Origin', 'Date of Birth', 'Links', 'Vendor Links', 'Timeline', 'Appearance'];
    const f = labelledFields(lines, labels, ['Aliases', 'Origin']);
    const b = bornOf(first(f, 'date of birth'));
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    // The Origin block lists ethnicity first, then nationality.
    const origin = all(f, 'origin');
    putExtra(meta, 'ethnicity', origin[0] ?? null);
    meta.nationality = origin[1] ?? null;
    // Feature tags on the page read "Blue eyes" / "Brunette hair".
    for (const line of lines.slice(0, 120)) {
      if (/^[A-Z][a-z]+(?: [A-Z][a-z]+)? eyes$/.test(line)) putExtra(meta, 'eye', line.replace(/ eyes$/, ''));
      if (/^[A-Z][a-z]+(?: [A-Z][a-z]+)? hair$/.test(line)) putExtra(meta, 'hair', line.replace(/ hair$/, ''));
    }
    meta.aliases = [...new Set(all(f, 'aliases'))]
      .filter((a) => a.length <= 60 && !/eyes$|hair$/.test(a) && !/^\d/.test(a))
      .slice(0, 20);
    return meta;
  },
};

// EuroPornstar: https://www.europornstar.com/<Name-With-Dashes>/ or, for a
// profile filed as a page inside that folder, /<Name-With-Dashes>/<File>.html
// (there the bare folder answers 403, so the file stays part of the URL).
const EPS_HOSTS = new Set(['www.europornstar.com', 'europornstar.com']);
const europornstar: WebSourceDef = {
  key: 'europornstar',
  label: 'EuroPornstar',
  hosts: EPS_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, EPS_HOSTS);
    if (!u) return null;
    const m = /^\/([A-Za-z][A-Za-z0-9-]{0,99})(?:\/([A-Za-z][A-Za-z0-9-]{0,99}\.html)?)?$/.exec(u.pathname);
    if (!m || /^(index|models|galleries|videos|search|contact|about|images|xxx)$/i.test(m[1])) return null;
    return { id: m[1].toLowerCase(), url: `https://www.europornstar.com/${m[1]}/${m[2] ?? ''}` };
  },
  parse(html, ref) {
    // "<Name> Porn Galleries at …"; for a softcore model "Nude Galleries" or "Free Galleries".
    const title = /<title>([^<]+?)\s+(?:Porn|Nude|Free) Galleries/i.exec(html);
    const name = title ? clean(title[1], 120) : null;
    if (!name) return null;
    const meta = emptyMeta(ref, name);
    const lines = textLines(html);
    const labels = ['Also Named', 'Nationality', 'Birth date', 'Natural Tits', 'Hardcore Scenes', 'Measurements', 'Model Status'];
    const f = labelledFields(lines, labels);
    // The page prints "?" for a field it does not know; that is no value.
    for (const [k, v] of f) f.set(k, v.filter((x) => x.trim() !== '?'));
    const b = bornOf(first(f, 'birth date'));
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    meta.nationality = first(f, 'nationality');
    putExtra(meta, 'measurements', first(f, 'measurements'));
    const natural = first(f, 'natural tits');
    if (natural) putExtra(meta, 'breasts', /^yes$/i.test(natural) ? 'Natural' : 'Enhanced');
    meta.aliases = (first(f, 'also named') ?? '')
      .split(',')
      .map((a) => a.trim())
      .filter((a) => a && a.length <= 60)
      .slice(0, 20);
    // The short editorial paragraph is the page's only long line of prose.
    const bio = lines.find((l) => l.length > 150 && !/visit|sample|galleries at/i.test(l));
    meta.bio = bio ? clean(bio, 2000) : null;
    // Sample pictures sit next to the page: <slug>.jpg and t/<slug><n>.jpg.
    const imgs = [...html.matchAll(/(?:src|href)=["']((?:t\/)?[A-Za-z0-9-]+\.jpe?g)["']/gi)]
      .map((m) => m[1])
      .filter((p) => p.toLowerCase().includes(ref.id.replace(/-/g, '')) || p.toLowerCase().includes(ref.id));
    const abs = [...new Set(imgs)].slice(0, 9).map((p) => new URL(p, ref.url).toString());
    if (abs.length) {
      meta.image_url = abs[0];
      meta.image_urls = abs;
    }
    // The Galleries block: one tile per picture set, <a class="model">
    // around a thumbnail and the set's title.
    const block = html.indexOf('block-galleries');
    if (block >= 0) {
      for (const m of html.slice(block).matchAll(/<a\s{1,10}href=["']([^"'<>]{1,400})["'][^<>]{0,200}class=["']model["'][^<>]{0,200}>\s{0,40}<img\b[^<>]{0,300}?\bsrc=["']([^"'<>]{1,400})["'][^<>]{0,300}>\s{0,40}<span>([^<>]{0,200})<\/span>/gi)) {
        const url = absUrl(m[1], ref.url);
        const title = clean(m[3], 120);
        if (!url || !title || meta.galleries.some((g) => g.url === url)) continue;
        meta.galleries.push({ title, url, thumb: absUrl(m[2], ref.url) });
        if (meta.galleries.length >= MAX_GALLERIES) break;
      }
    }
    // "Available In The Web": the sites she appears on and the name used there.
    const web = html.indexOf('block-availables');
    if (web >= 0) {
      for (const m of html.slice(web, web + 60_000).matchAll(/<strong>([^<>]{1,80})<\/strong>\s{0,60}<span>([^<>]{0,80})<\/span>/gi)) {
        const site = clean(m[1], 80);
        const as = clean(m[2], 60);
        if (site) pushSite(meta, as ? `${site} (${as})` : site, domainUrl(site));
      }
    }
    return meta;
  },
  profileUrl: (id) => `https://www.europornstar.com/${id}/`,
  gallery: {
    // A set lives at /<studio>/<set>/ (the profile's Galleries block
    // links them); a profile page is /<slug>/ or /<slug>/<page>.html, so
    // a two-segment path without the .html tail is a set.
    parseUrl(raw) {
      const u = urlOf(raw, EPS_HOSTS);
      if (!u) return null;
      const m = /^\/([A-Za-z0-9-]{1,40})\/([A-Za-z0-9-]{1,80})\/?$/.exec(u.pathname);
      if (!m || /\.html$/i.test(m[2])) return null;
      return { id: `${m[1]}/${m[2]}`.toLowerCase(), url: `https://www.europornstar.com/${m[1]}/${m[2]}/` };
    },
    parse(html, ref) {
      const title = clean(/<title>([^<]{1,300})<\/title>/i.exec(html)?.[1]?.replace(/\s+at Europornstar\.com\s*$/i, ''), 300);
      if (!title) return null;
      // The set's own page is a thumbnail sheet: every thumb links its
      // full size at pics/<name>.jpg beside the set folder, in page
      // (number) order. Nothing else on the page is a set picture.
      const seen = new Set<string>();
      const image_urls: string[] = [];
      for (const m of html.matchAll(/<a\b[^<>]{0,300}\bhref=["'](pics\/[^"'<>]{1,200}\.jpe?g)["']/gi)) {
        const url = absUrl(m[1], ref.url);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        image_urls.push(url);
        if (image_urls.length >= MAX_GALLERY_IMAGES) break;
      }
      if (!image_urls.length) return null;
      // The page links back to the model's profile ("<Name>" in the
      // heading line); that link, read through the profile parser, is
      // the performer -- never the title text.
      const performers: { id: string; name: string }[] = [];
      for (const m of html.matchAll(/<a\b[^<>]{0,300}\bhref=["'](\/[A-Za-z0-9-]{1,100}\/[A-Za-z0-9-]{0,100}\.html)["'][^<>]{0,200}>([^<>]{1,120})<\/a>/gi)) {
        const pref = europornstar.parseUrl(absUrl(m[1], ref.url));
        const name = clean(m[2], 120);
        if (pref && name && !performers.some((p) => p.id === pref.id)) performers.push({ id: pref.id, name });
      }
      return { id: ref.id, url: ref.url, title, date: null, image_urls, performers };
    },
  },
};

// PornTeenGirl: https://www.pornteengirl.com/model/<slug>.html
const PTG_HOSTS = new Set(['www.pornteengirl.com', 'pornteengirl.com']);
const pornteengirl: WebSourceDef = {
  key: 'pornteengirl',
  label: 'PornTeenGirl',
  hosts: PTG_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, PTG_HOSTS);
    if (!u) return null;
    const m = /^\/model\/([a-z0-9][a-z0-9-]{0,99})\.html$/i.exec(u.pathname);
    if (!m) return null;
    const id = m[1].toLowerCase();
    return { id, url: `https://www.pornteengirl.com/model/${id}.html` };
  },
  parse(html, ref) {
    const head = /<header>\s{0,40}Details of ([^<>]{1,120})<\/header>/i.exec(html);
    const name = head ? clean(head[1], 120) : null;
    if (!head || !name) return null;
    const meta = emptyMeta(ref, name);
    // The page opens with a strip of other models' latest scenes; her own
    // block runs from the "Details of" header to her scene list.
    const sceneAt = html.indexOf('scene list</header>', head.index);
    const detail = html.slice(head.index, sceneAt >= 0 ? sceneAt : head.index + 80_000);
    const f = new Map<string, string>();
    for (const m of detail.matchAll(/<plop\b[^<>]{0,100}>\s{0,10}([^<>:]{2,30}):\s{0,10}<\/plop>([^<>]{0,200})/gi)) {
      const value = clean(m[2], 120);
      if (value && value !== '?') f.set(m[1].trim().toLowerCase(), value);
    }
    // "1990-?-?" states a year only: the unknown parts are dropped, never guessed.
    const b = bornOf((f.get('birthday') ?? '').replace(/(?:-\?)+$/, '').replace(/^\?$/, '') || null);
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    meta.nationality = f.get('origin') ?? null;
    putExtra(meta, 'first_seen', /^\d{4}$/.test(f.get('debut year') ?? '') ? f.get('debut year')! : null);
    putExtra(meta, 'breast_size', f.get('breast') ?? null);
    putExtra(meta, 'hair', f.get('hair color') ?? null);
    putExtra(meta, 'piercings', f.get('piercings') ?? null);
    // Tattoos are pictures; their captions say where ("Tattoo on upper back").
    const tattoos: string[] = [];
    for (const m of detail.matchAll(/<a\b[^<>]{0,300}\btitle=["']Tattoo on ([^"'<>]{1,80})["'][^<>]{0,200}>/gi)) {
      const where = clean(m[1], 80);
      if (where && !tattoos.includes(where) && tattoos.length < 12) tattoos.push(where);
    }
    putExtra(meta, 'tattoos', tattoos.length ? clean(tattoos.join(', ').replace(/^./, (c) => c.toUpperCase()), 300) : null);
    const alias = /Alias:\s{0,10}<\/span>\s{0,80}<div\b[^<>]{0,80}>([^<>]{0,2000})<\/div>/i.exec(detail);
    meta.aliases = splitList(clean(alias?.[1] ?? '', 2000), 40)
      .filter((a) => a.toLowerCase() !== name.toLowerCase())
      .slice(0, 20);
    const img = /model-detail-img[^<>]{0,80}>\s{0,80}<img\b[^<>]{0,200}?\bsrc=["']([^"'<>]{1,300})["']/i.exec(detail);
    const imgUrl = img ? ownImageUrl(img[1], ref.url, PTG_HOSTS) : null;
    if (imgUrl) {
      meta.image_url = imgUrl;
      meta.image_urls = [imgUrl];
    }
    const agency = /<a\s{1,10}class=["']agency["']\s{1,10}href=["']([^"'<>]{1,400})["'][^<>]{0,100}\btitle=["']([^"'<>]{1,80})["']/i.exec(detail);
    if (agency) pushSite(meta, `Agency: ${clean(agency[2], 80) ?? 'agency'}`, absUrl(agency[1], ref.url));
    const socialsAt = detail.indexOf('Socials:');
    if (socialsAt >= 0) {
      for (const m of detail.slice(socialsAt, socialsAt + 4000).matchAll(/<a\s{1,10}href=["']([^"'<>]{1,400})["'][^<>]{0,200}>\s{0,40}<img\b[^<>]{0,300}?\btitle=["']([^"'<>]{1,40})["']/gi)) {
        const url = absUrl(m[1], ref.url);
        if (!url) continue;
        const u = new URL(url);
        u.searchParams.delete('aff');
        pushSite(meta, clean(m[2], 40)?.replace(/^./, (c) => c.toUpperCase()) ?? null, u.toString());
      }
    }
    // Websites: the site, the name she uses there and the kind of scenes.
    const acts: string[] = [];
    const sitesAt = detail.indexOf('websites-list');
    if (sitesAt >= 0) {
      for (const m of detail.slice(sitesAt).matchAll(/<a\s{1,10}href=["'](\/out\/[^"'<>]{1,120})["'][^<>]{0,200}>\s{0,20}<span\b[^<>]{0,80}>([^<>]{1,80})<\/span>\s{0,20}<\/a>\s{0,20}<span\b[^<>]{0,80}>([^<>]{0,80})<\/span>\s{0,20}<span\b[^<>]{0,80}>([^<>]{0,80})<\/span>/gi)) {
        const site = clean(m[2], 80);
        const as = clean(m[3], 60);
        addActs(acts, clean(m[4], 80));
        if (site) pushSite(meta, as ? `${site} (as ${as})` : site, absUrl(m[1], ref.url));
      }
    }
    putExtra(meta, 'activities', acts.length ? acts.join(', ') : null);
    // Her scene list: a thumbnail linking to the scene, its date and its site.
    // The page shows only her latest few, so their number is not a scene count.
    if (sceneAt >= 0) {
      const list = html.slice(sceneAt, sceneAt + 600_000);
      const tiles = [...list.matchAll(/<a\s{1,10}href=["']([^"'<>]{1,600})["'][^<>]{0,200}class=["']screenshot guest["'][^<>]{0,80}\brel=["']([^"'<>]{1,300})["']/gi)];
      for (let i = 0; i < tiles.length && meta.galleries.length < MAX_GALLERIES; i++) {
        const t = tiles[i];
        // Date and site are read from this tile only, never from the next one.
        const tile = list.slice(t.index + t[0].length, tiles[i + 1]?.index ?? t.index + 3000);
        const when = /<span>(\d{4}-\d{2}-\d{2})<\/span>\s{0,60}<span>([^<>]{0,80})<\/span>/.exec(tile);
        const url = absUrl(t[1], ref.url);
        const title = clean(when ? `${when[2]} ${when[1]}` : '', 120);
        if (!url || !title || meta.galleries.some((g) => g.url === url)) continue;
        meta.galleries.push({ title, url, thumb: absUrl(t[2], ref.url) });
      }
    }
    return meta;
  },
  profileUrl: (id) => `https://www.pornteengirl.com/model/${id}.html`,
  // PornTeenGirl hosts no sets: her scene tiles link out to the sites
  // themselves. The resolver below is the whole adapter -- a tile that
  // points at a MetArt-network gallery (access.<site>.com/track/...)
  // resolves to that gallery and is read through the network's API,
  // exactly like a MetArt set (member session rules included); a tile
  // pointing anywhere elitogram has no machinery for (an AnalVids watch
  // page) is recognised so the answer can say plainly that it cannot be
  // saved, instead of pretending it is not a set at all.
  gallery: {
    parseUrl(raw) {
      if (typeof raw !== 'string' || raw.length > 2048) return null;
      let u: URL;
      try {
        u = new URL(raw.trim());
      } catch {
        return null;
      }
      if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.port) return null;
      const host = u.hostname.toLowerCase();
      const track = /^access\.(metart|metartx|sexart)\.com$/.exec(host);
      if (track) {
        const m = /^\/track\/[A-Za-z0-9._-]{1,200}\/model\/([a-z0-9][a-z0-9-]{0,99})\/gallery\/(\d{8})\/([A-Za-z0-9_.-]{1,100})\/?$/i.exec(u.pathname);
        if (!m) return null;
        const model = m[1].toLowerCase();
        return { id: `ma:${track[1]}:${model}:${m[2]}:${m[3]}`, url: `https://access.${track[1]}.com${u.pathname}` };
      }
      if (host === 'www.analvids.com' || host === 'analvids.com') {
        const m = /^\/watch\/(\d{4,12})(?:\/[a-z0-9_-]{0,200})?\/?$/i.exec(u.pathname);
        if (!m) return null;
        return { id: `av:${m[1]}`, url: `https://www.analvids.com/watch/${m[1]}` };
      }
      return null;
    },
    async load(ref) {
      if (ref.id.startsWith('av:')) {
        throw new WebSourceError('blocked', 'That PornTeenGirl tile is an AnalVids watch page -- a video page on a site elitogram has no set machinery for -- so this set cannot be saved');
      }
      const [, site, model, date, name] = ref.id.split(':');
      return loadMetartNetworkGallery('pornteengirl', `www.${site}.com`, model, date, name);
    },
    parse(body, ref) {
      const [, , model, date, name] = ref.id.split(':');
      return parseMetartNetworkGallery(body, { model, date, name }, ref.url);
    },
  },
};

// Eurobabeindex: https://www.eurobabeindex.com/sbandoindex/<slug>.html
const EBI_HOSTS = new Set(['www.eurobabeindex.com', 'eurobabeindex.com']);
const eurobabeindex: WebSourceDef = {
  key: 'eurobabeindex',
  label: 'Eurobabeindex',
  hosts: EBI_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, EBI_HOSTS);
    if (!u) return null;
    const m = /^\/sbandoindex\/([a-z0-9][a-z0-9_-]{0,79})\.html$/i.exec(u.pathname);
    // The same folder holds the index's own list pages.
    if (!m || /^(thumbs_|appendix_|eurobabe_|new_babes$)/i.test(m[1])) return null;
    const id = m[1].toLowerCase();
    return { id, url: `https://www.eurobabeindex.com/sbandoindex/${id}.html` };
  },
  parse(html, ref) {
    const shout = /<span class=["']babename["']>([^<>]{1,120})<\/span>/i.exec(html);
    if (!shout) return null;
    // The header prints the name in capitals; the page title has it as written.
    const title = /<title>\s{0,10}Eurobabeindex\s{0,5}-\s{0,5}([^<>]{1,120})<\/title>/i.exec(html);
    const name = clean(title?.[1] ?? '', 120) ?? clean(shout[1], 120);
    if (!name) return null;
    const meta = emptyMeta(ref, name);
    const infoAt = html.indexOf('id="babeinfo"');
    const leftAt = html.indexOf('id="babeleft"', Math.max(infoAt, 0));
    const info = infoAt >= 0 ? html.slice(infoAt, leftAt >= 0 ? leftAt : infoAt + 200_000) : '';
    // Header: the country's flag and the debut year.
    const idAt = info.indexOf('class="babeid"');
    if (idAt >= 0) {
      const idBlock = info.slice(idAt, idAt + 800).split('</span>')[0];
      meta.nationality = clean(/<img\b[^<>]{0,300}?\balt=["']([^"'<>]{1,60})["']/i.exec(idBlock)?.[1] ?? '', 60);
      putExtra(meta, 'first_seen', /\b((?:19|20)\d{2})\s*$/.exec(stripTags(idBlock).trim())?.[1] ?? null);
    }
    const acts: string[] = [];
    const mags: string[] = [];
    let videos = 0;
    for (const part of info.split(/<h2>/i).slice(1)) {
      const cut = part.indexOf('</h2>');
      if (cut < 0 || cut > 60) continue;
      const heading = part.slice(0, cut).trim().toUpperCase();
      // A section is its heading and one list or table; nothing after that belongs to it.
      const body = part.slice(cut + 5).split(/<\/(?:table|ul)>/i)[0];
      const rows = body.split(/<tr\b/i).slice(1, 400);
      if (heading === 'ALSO KNOWN AS') {
        meta.aliases = splitList(clean(stripTags(body), 2000), 20);
      } else if (heading === 'INFO') {
        // Her pages elsewhere (agency, other indexes), linked as the page links them.
        for (const m of body.matchAll(/<a\s{1,10}href=["']([^"'<>]{1,600})["'][^<>]{0,200}>([^<>]{1,120})<\/a>/gi)) {
          const url = absUrl(m[1], ref.url);
          if (!url) continue;
          const u = new URL(url);
          u.searchParams.delete('partner_id');
          pushSite(meta, clean(m[2], 90), u.toString());
        }
      } else if (heading === 'WEB') {
        // One row per site: "<domain> as <name used there> (solo, lez)".
        for (const row of rows) {
          const as = clean(/<span>([^<>]{0,80})<\/span>/i.exec(row)?.[1] ?? '', 60);
          const text = clean(stripTags(row.replace(/<span>[^<>]{0,80}<\/span>/gi, ' ').replace(/^[^<>]{0,200}>/, '')), 200) ?? '';
          const m = /^(\S{1,80})(?:\s+\(([^()]{1,60})\))?$/.exec(text);
          if (!m) continue;
          addActs(acts, m[2]);
          pushSite(meta, as ? `${m[1]} (${as})` : m[1], domainUrl(m[1]));
        }
      } else if (heading === 'VIDEOS') {
        // "<Title> as <name> (<Studio>) (lez)": the studio is the capitalised bracket.
        for (const row of rows) {
          const text = clean(stripTags(row.replace(/<span>[^<>]{0,80}<\/span>/gi, ' ').replace(/^[^<>]{0,200}>/, '')), 300);
          if (!text) continue;
          videos++;
          for (const m of text.matchAll(/\(([^()]{1,60})\)/g)) {
            const inner = m[1].trim();
            if (inner === inner.toLowerCase()) addActs(acts, inner);
            else if (!meta.studios.includes(inner) && meta.studios.length < 40) meta.studios.push(inner);
          }
        }
      } else if (heading === 'MAGS') {
        for (const row of rows) {
          const text = clean(stripTags(row.replace(/^[^<>]{0,200}>/, '')), 90);
          if (text && !mags.includes(text) && mags.length < 30) mags.push(text);
        }
      }
    }
    meta.counts.movies = videos || null;
    putExtra(meta, 'activities', acts.length ? acts.join(', ') : null);
    putExtra(meta, 'magazines', mags.length ? clean(mags.join(', '), 600) : null);
    const img = /id=["']babeimg["']>\s{0,60}<img\b[^<>]{0,200}?\bsrc=["']([^"'<>]{1,300})["']/i.exec(html);
    const imgUrl = img ? ownImageUrl(img[1], ref.url, EBI_HOSTS) : null;
    if (imgUrl) {
      meta.image_url = imgUrl;
      meta.image_urls = [imgUrl];
    }
    // Galleries: one thumbnail per sample set, captioned with the site it is on.
    const galAt = html.indexOf('id="babegal"');
    if (galAt >= 0) {
      const gal = html.slice(galAt, infoAt > galAt ? infoAt : galAt + 200_000);
      for (const m of gal.matchAll(/<div class=["']tgpthumb["']>\s{0,40}<a\s{1,10}href=["']([^"'<>]{1,600})["'][^<>]{0,100}>\s{0,40}<img\b[^<>]{0,200}?\bsrc=["']([^"'<>]{1,300})["'][^<>]{0,200}>\s{0,40}<\/a>\s{0,40}<br\s{0,3}\/?>\s{0,40}<a\b[^<>]{0,700}>([^<>]{0,80})<\/a>/gi)) {
        const url = absUrl(m[1], ref.url);
        const title = clean(m[3], 120);
        if (!url || !title || meta.galleries.some((g) => g.url === url)) continue;
        meta.galleries.push({ title, url, thumb: absUrl(m[2], ref.url) });
        if (meta.galleries.length >= MAX_GALLERIES) break;
      }
    }
    return meta;
  },
  profileUrl: (id) => `https://www.eurobabeindex.com/sbandoindex/${id}.html`,
  // Her sample galleries live on third-party hosted-TGP pages, outside
  // this source's own hosts. The adapter is a generic TGP set parser --
  // a thumbnail grid whose pictures sit in the gallery's own folder,
  // grouped by a size segment, the largest group being the set -- and it
  // only ever runs on a URL with that shape: one the linked profile's
  // gallery list carries, or the same shape pasted into web import. The
  // host binding every other source enjoys is replaced by the guarded
  // fetch (guardedFetchText/guardedFetchImage above): https only,
  // public IPs only, every redirect hop re-validated.
  gallery: {
    parseUrl(raw) {
      if (typeof raw !== 'string' || raw.length > 2048) return null;
      let u: URL;
      try {
        u = new URL(raw.trim());
      } catch {
        return null;
      }
      if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.port) return null;
      const host = u.hostname.toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) return null;
      const m = /^\/galleries\/([a-z0-9][a-z0-9_-]{0,60})\/([a-z0-9][a-z0-9_-]{0,120})(?:\/index\.html?)?\/?$/i.exec(u.pathname);
      if (!m) return null;
      const folder = `${m[1].toLowerCase()}/${m[2].toLowerCase()}`;
      return { id: `${host}/${folder}`, url: `https://${host}/galleries/${folder}/` };
    },
    async load(ref) {
      // Tests point the source at a local stub, like every other source:
      // fetchPage swaps the stub origin in for the page's own.
      if (baseOverride('eurobabeindex')) return fetchPage(eurobabeindex, ref);
      return guardedFetchText(ref.url);
    },
    parse(html, ref) {
      const title = clean(/<title>([^<]{1,300})<\/title>/i.exec(html)?.[1]?.replace(/\s*\|\s*[^|]{1,80}$/, ''), 200);
      if (!title) return null;
      // The set's pictures: every image URL under the gallery's own
      // folder, on whatever CDN host the page uses, grouped by their
      // size segment (no segment counts as the original, i.e. largest).
      const folder = ref.id.split('/').slice(1).join('/');
      const esc = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`https://[a-z0-9.-]+/galleries/${esc}/(?:(\\d{2,5})/)?(\\d{1,4})\\.(jpg|jpeg|png|webp|avif)`, 'gi');
      const groups = new Map<number, Map<number, string>>();
      for (const m of html.matchAll(re)) {
        const size = m[1] ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
        const num = Number(m[2]);
        if (!Number.isInteger(num) || num < 1) continue;
        const g = groups.get(size) ?? new Map<number, string>();
        if (!g.has(num)) g.set(num, m[0]);
        groups.set(size, g);
      }
      if (!groups.size) return null;
      const best = [...groups.entries()].sort((a, b) => b[0] - a[0])[0][1];
      const image_urls = [...best.entries()].sort((a, b) => a[0] - b[0]).slice(0, MAX_GALLERY_IMAGES).map(([, url]) => url);
      if (!image_urls.length) return null;
      // The page names its model in the pictures' own alt text
      // ("Photo #3 of Milla posing in ..."): that name, folded the way
      // EuroBabeIndex folds its slugs, is the performer suggestion --
      // the import flow still confirms it like every other suggestion.
      const performers: { id: string; name: string }[] = [];
      const alt = /alt=["']Photo #\d{1,4} of ([^"'<>]{1,80}?) posing/i.exec(html)?.[1] ?? /<meta name=["']description["'] content=["']Discover ([^"'<>]{1,80}?)['’]/i.exec(html)?.[1];
      const name = clean(alt ?? '', 120);
      if (name) {
        const id = name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '');
        if (id) performers.push({ id, name });
      }
      return { id: ref.id, url: ref.url, title, date: null, image_urls, performers };
    },
    imageFetch: (url) => guardedFetchImage(url),
  },
};

/** The page's <link rel="canonical"> address, read with bounded patterns only. */
function canonicalHref(html: string): string | null {
  for (const tag of html.matchAll(/<link\b[^<>]{1,600}>/gi)) {
    if (!/\brel=["']?canonical["']?/i.test(tag[0])) continue;
    return /\bhref=["']([^"'<>]{1,400})["']/i.exec(tag[0])?.[1] ?? null;
  }
  return null;
}

// Babepedia: https://www.babepedia.com/babe/<Name_With_Underscores>
const BABE_HOSTS = new Set(['www.babepedia.com', 'babepedia.com']);
/** "5'7\" (or 170 cm)" -> "170 cm": the metric half of a two-unit value. */
const metricOf = (v: string | null, unit: string): string | null => {
  if (!v) return null;
  const m = new RegExp(`\\(or (\\d+(?:\\.\\d+)?) ${unit}\\)`).exec(v);
  return m ? `${m[1]} ${unit}` : v;
};
const babepedia: WebSourceDef = {
  key: 'babepedia',
  label: 'Babepedia',
  hosts: BABE_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, BABE_HOSTS);
    if (!u) return null;
    let name: string;
    try {
      name = decodeURIComponent(u.pathname.replace(/^\/babe\//, ''));
    } catch {
      return null;
    }
    if (!u.pathname.startsWith('/babe/') || !/^[\p{L}0-9][\p{L}0-9_.'-]{0,99}$/u.test(name)) return null;
    return { id: name, url: `https://www.babepedia.com/babe/${encodeURIComponent(name)}` };
  },
  savedPageMatches(html, ref) {
    // Every pattern run over a saved page is length-bounded and never
    // crosses a tag boundary, so a hostile upload cannot make it backtrack.
    const href = canonicalHref(html);
    const own = href ? babepedia.parseUrl(href.replace(/^http:/, 'https:')) : null;
    return !!own && own.id.toLowerCase() === ref.id.toLowerCase();
  },
  parse(html, ref) {
    const h1 = /<h1\b[^<>]{0,200}\bid=["']?babename["']?[^<>]{0,200}>([\s\S]{0,400}?)<\/h1>/i.exec(html);
    const name = h1 ? clean(stripTags(h1[1]), 120) : null;
    if (!name) return null;
    const meta = emptyMeta(ref, name);
    // The Biography grid: <span class="label">Born:</span> <span class="value">…</span>
    // per row. A value nests links and spans, so it runs to the row's end.
    const f = new Map<string, string>();
    for (const m of html.matchAll(/<span class=["']label["']>([^<>]{2,40}?):?\s{0,10}<\/span>\s{0,40}<span class=["']value["']>([\s\S]{0,1500}?)<\/span>\s{0,40}<\/div>/gi)) {
      // Hidden helper text (cup-size conversions) is not part of the value.
      const shown = m[2].replace(/<small>[\s\S]{0,600}?<\/small>/gi, ' ').replace(/<span\b[^<>]{0,200}display:\s{0,5}none[^<>]{0,200}>[\s\S]{0,600}?<\/span>/gi, ' ');
      const value = clean(stripTags(shown), 300)?.replace(/\s+,/g, ',') ?? null;
      const key = m[1].trim().toLowerCase();
      if (value && !f.has(key)) f.set(key, value);
    }
    const val = (k: string): string | null => f.get(k) ?? null;
    // "Wednesday 22nd of May 1996"; a page that states less stays text.
    const bornRaw = val('born');
    const full = bornRaw ? /(\d{1,2})(?:st|nd|rd|th)? of ([A-Za-z]+),? (\d{4})/.exec(bornRaw) : null;
    const b = bornOf(full ? `${full[1]} ${full[2]} ${full[3]}` : bornRaw);
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    const place = val('birthplace')?.replace(/\s*\(#\d+\)\s*$/, '').replace(/\s+,/g, ',').trim();
    meta.birthplace = place || null;
    meta.nationality = val('nationality')?.replace(/^\(|\)$/g, '').trim() || null;
    putExtra(meta, 'ethnicity', val('ethnicity'));
    putExtra(meta, 'hair', val('hair color'));
    putExtra(meta, 'eye', val('eye color'));
    putExtra(meta, 'height', metricOf(val('height'), 'cm'));
    putExtra(meta, 'weight', metricOf(val('weight'), 'kg'));
    putExtra(meta, 'body_type', val('body type'));
    const measures = /^\d{2}[A-Z]{0,3}\s*-\s*\d{2}\s*-\s*\d{2}/.exec(val('measurements') ?? '');
    putExtra(meta, 'measurements', measures ? measures[0].replace(/\s+/g, '') : null);
    putExtra(meta, 'cupsize', /^\d{2}[A-Z]{1,3}\b/.exec(val('bra/cup size') ?? '')?.[0] ?? null);
    const boobs = val('boobs');
    if (boobs) putExtra(meta, 'breasts', /fake|enhanced/i.test(boobs) ? 'Enhanced' : /real|natural/i.test(boobs) ? 'Natural' : boobs);
    putExtra(meta, 'tattoos', val('tattoos'));
    putExtra(meta, 'piercings', val('piercings'));
    putExtra(meta, 'years_active', val('years active')?.replace(/\s*\([^)]*\)\s*$/, '') ?? null);
    putExtra(meta, 'professions', val('professions'));
    putExtra(meta, 'sexuality', val('sexuality'));
    const acts = ['solo', 'girl/girl', 'boy/girl', 'special'].flatMap((k) => splitList(val(k), 20));
    putExtra(meta, 'activities', acts.length ? [...new Set(acts)].slice(0, 30).join(', ') : null);
    meta.aliases = splitList((val('aka') ?? val('also known as') ?? '').replace(/\s+\/\s+/g, ','), 20);
    // The About text: found by its opening tag alone, then cut at the next
    // </p> within a fixed window (a search, not a backtracking match).
    const aboutTag = /<p\b[^<>]{0,200}\bid=["']?biotext["']?[^<>]{0,200}>/i.exec(html);
    if (aboutTag) {
      const from = aboutTag.index + aboutTag[0].length;
      const window = html.slice(from, from + 8000);
      const end = window.indexOf('</p>');
      meta.bio = end >= 0 ? clean(stripTags(window.slice(0, end).replace(/<br\s{0,5}\/?>/gi, ' ')), 2000) : null;
    }
    // Galleries: one tile per picture set.
    for (const m of html.matchAll(/<div class=["']thumbshot["']>\s{0,40}<a href=["']([^"'<>]{1,400})["'][^<>]{0,200}>\s{0,40}<img\b[^<>]{0,400}?\b(?:data-src|src)=["']([^"'<>]{1,400})["'][^<>]{0,400}>\s{0,40}<span class=["']thumbtext["']>([^<>]{0,300})<\/span>/gi)) {
      const url = absUrl(m[1], ref.url);
      const title = clean(m[3], 120);
      const own = url ? new URL(url) : null;
      if (!url || !own || !title || !BABE_HOSTS.has(own.hostname) || !own.pathname.startsWith('/gallery/') || meta.galleries.some((g) => g.url === url)) continue;
      meta.galleries.push({ title, url, thumb: absUrl(m[2], ref.url) });
      if (meta.galleries.length >= MAX_GALLERIES) break;
    }
    // Photos: the profile's own pictures first, then the ones its users uploaded.
    // A page saved by a browser writes these links absolute; the raw page relative.
    const photos: string[] = [];
    for (const m of html.matchAll(/<a\s{1,10}href=["']((?:https:\/\/(?:www\.)?babepedia\.com)?\/(?:pics|user-uploads)\/[^"'<>]{1,300}\.(?:jpe?g|png|webp))["']/gi)) {
      const url = absUrl(m[1], ref.url);
      if (url && !photos.includes(url)) photos.push(url);
      if (photos.length >= 80) break;
    }
    photos.sort((a, b) => Number(b.includes('/pics/')) - Number(a.includes('/pics/')));
    meta.image_urls = photos;
    meta.image_url = photos[0] ?? null;
    // Links: the table of her pages elsewhere, newest first as printed.
    for (const m of html.matchAll(/<a\s{1,10}class=["']?outlink["']?\s{1,10}href=["']([^"'<>]{1,600})["'][^<>]{0,200}>([^<>]{0,300})<\/a>/gi)) {
      const url = absUrl(m[1], ref.url);
      const title = clean(m[2], 90);
      if (!url || !title || meta.sites.some((x) => x.url === url)) continue;
      meta.sites.push({ name: title, url });
      if (meta.sites.length >= MAX_SITES) break;
    }
    return meta;
  },
};

// Indexxx: https://www.indexxx.com/m/<slug>. The site refuses server
// requests for its pages and for its pictures alike, so the profile is
// read from a saved page and its picture from the same saved file.
const IDX_HOSTS = new Set(['www.indexxx.com', 'indexxx.com']);
const IDX_IMG_HOSTS = new Set(['img.indexxx.com']);
const indexxx: WebSourceDef = {
  key: 'indexxx',
  label: 'Indexxx',
  hosts: IDX_HOSTS,
  savedImages: true,
  parseUrl(raw) {
    const u = urlOf(raw, IDX_HOSTS);
    if (!u) return null;
    const m = /^\/m\/([a-z0-9][a-z0-9-]{0,99})\/?$/i.exec(u.pathname);
    if (!m) return null;
    const id = m[1].toLowerCase();
    return { id, url: `https://www.indexxx.com/m/${id}` };
  },
  savedPageMatches(html, ref) {
    const href = canonicalHref(html);
    const own = href ? indexxx.parseUrl(href.replace(/^http:/, 'https:')) : null;
    return !!own && own.id === ref.id;
  },
  parse(html, ref) {
    // Every pattern here is length-bounded and stays inside one tag or one
    // text run: the input is an upload.
    const h1 = /<h1\b[^<>]{0,200}\bid=["']model-name["'][^<>]{0,200}>([^<>]{1,200})<\/h1>/i.exec(html);
    const name = h1 ? clean(h1[1], 120) : null;
    if (!name) return null;
    const meta = emptyMeta(ref, name);
    // The country is the flag next to the name.
    const titleAt = html.indexOf('id="modelTitleSection"');
    if (titleAt >= 0) {
      const flag = /class=["']flag-badge[^"'<>]{0,40}["']\s{1,10}title=["']([^"'<>]{1,60})["']/i.exec(html.slice(titleAt, titleAt + 1500));
      meta.nationality = flag ? clean(flag[1], 60) : null;
    }
    const img = /<img\b[^<>]{0,200}\bclass=["'][^"'<>]{0,80}\bmodel-img\b[^<>]{0,600}?\bsrc=["']([^"'<>]{1,300})["']/i.exec(html);
    const imgUrl = img ? ownImageUrl(img[1], ref.url, IDX_IMG_HOSTS) : null;
    if (imgUrl) {
      meta.image_url = imgUrl;
      meta.image_urls = [imgUrl];
    }
    // Websites: one row per site, with the name(s) she uses there and
    // either the scene kinds ("solo, lez") or her handles on that site.
    const sitesAt = html.indexOf('id="model-websites-box"');
    const sitesEnd = sitesAt >= 0 ? html.indexOf('id="comments-box"', sitesAt) : -1;
    const box = sitesAt >= 0 ? html.slice(sitesAt, sitesEnd >= 0 ? sitesEnd : sitesAt + 300_000) : '';
    const acts: string[] = [];
    const lower = name.toLowerCase();
    for (const row of box.split(/class=["']websiteLink["']>/i).slice(1, 400)) {
      const domain = clean(/^([^<>]{1,80})<\/a>/.exec(row)?.[1] ?? '', 80);
      if (!domain) continue;
      const used: string[] = [];
      for (const m of row.matchAll(/<span class=["']alias["']>([^<>]{1,80})<\/span>/gi)) {
        const alias = clean(m[1], 60);
        if (!alias) continue;
        if (!used.includes(alias) && used.length < 3) used.push(alias);
        if (alias.toLowerCase() !== lower && meta.aliases.length < 20 && !meta.aliases.some((a) => a.toLowerCase() === alias.toLowerCase())) meta.aliases.push(alias);
      }
      for (const m of row.matchAll(/<span class=["']descr["']>([^<>]{1,200})<\/span>/gi)) {
        if (!m[1].includes('@')) addActs(acts, clean(m[1], 100));
      }
      pushSite(meta, used.length ? `${domain} (${used.join(' / ')})` : domain, domainUrl(domain));
    }
    putExtra(meta, 'activities', acts.length ? acts.join(', ') : null);
    // Tags: the few that state a fact ("birth.year=1996", "breast.size=34d").
    const tagsAt = html.indexOf('id="tagBox"');
    if (tagsAt >= 0) {
      const tags = [...html.slice(tagsAt, tagsAt + 20_000).split(/<\/ul>/i)[0].matchAll(/<a\s{1,10}href=["'][^"'<>]{1,300}["']>([^<>]{1,60})<\/a>/gi)].map((m) => m[1].trim().toLowerCase());
      const tag = (re: RegExp): string | null => tags.map((t) => re.exec(t)?.[1] ?? null).find((v) => v) ?? null;
      putExtra(meta, 'born_text', tag(/^birth\.year=((?:19|20)\d{2})$/));
      putExtra(meta, 'cupsize', tag(/^breast\.size=(\d{2}[a-z]{1,3})$/)?.toUpperCase() ?? null);
      const eye = tag(/^([a-z]{3,10})\.eyes$/);
      putExtra(meta, 'eye', eye ? eye[0].toUpperCase() + eye.slice(1) : null);
    }
    // Portfolio: one tile per set, named by its site and date. The tile's
    // picture is not kept: the server cannot fetch it later.
    for (const tile of html.split(/<div class=["']pset card\b/i).slice(1, 400)) {
      const part = tile.slice(0, 3000);
      const site = clean(/itemprop=["']provider["'][^<>]{0,400}>([^<>]{1,80})<\/a>/i.exec(part)?.[1] ?? '', 80);
      const link = /<a\s{1,10}href=["']([^"'<>]{1,400})["']\s{1,10}itemprop=["']url["']>\s{0,20}<time\b[^<>]{0,100}>(\d{4}-\d{2}-\d{2})<\/time>/i.exec(part);
      const url = link ? absUrl(link[1], ref.url) : null;
      const own = url ? new URL(url) : null;
      if (!site || !link || !url || !own || !IDX_HOSTS.has(own.hostname) || !own.pathname.startsWith('/set/') || meta.galleries.some((g) => g.url === url)) continue;
      meta.galleries.push({ title: `${site} ${link[2]}`, url, thumb: null });
      if (meta.galleries.length >= MAX_GALLERIES) break;
    }
    return meta;
  },
};

// TikTok: https://www.tiktok.com/@<handle>
const TIKTOK_HOSTS = new Set(['www.tiktok.com', 'tiktok.com', 'm.tiktok.com']);
const compact = (n: unknown): string | null => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? String(Math.trunc(n)) : null);
const tiktok: WebSourceDef = {
  key: 'tiktok',
  label: 'TikTok',
  hosts: TIKTOK_HOSTS,
  maxPageBytes: 4 * 1024 * 1024,
  parseUrl(raw) {
    const u = urlOf(raw, TIKTOK_HOSTS);
    if (!u) return null;
    const m = /^\/@([A-Za-z0-9_.]{2,24})\/?$/.exec(u.pathname);
    if (!m) return null;
    const id = m[1].toLowerCase();
    return { id, url: `https://www.tiktok.com/@${id}` };
  },
  parse(html, ref) {
    // The profile is server-rendered into one JSON island; nothing is
    // read from the markup around it.
    const island = /<script[^>]+id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
    if (!island) return null;
    let detail: any;
    try {
      detail = JSON.parse(island[1])?.__DEFAULT_SCOPE__?.['webapp.user-detail'];
    } catch {
      return null;
    }
    const user = detail?.userInfo?.user;
    const stats = detail?.userInfo?.stats;
    if (!user || typeof user.uniqueId !== 'string' || user.uniqueId.toLowerCase() !== ref.id) return null;
    const name = (typeof user.nickname === 'string' && user.nickname.trim().slice(0, 120)) || user.uniqueId;
    const meta = emptyMeta(ref, name);
    const bio = typeof user.signature === 'string' ? user.signature.trim().slice(0, 2000) : '';
    meta.bio = bio || null;
    // The avatar URL is signed and expires: it is only good for the
    // download that happens right after this parse.
    const avatar = [user.avatarLarger, user.avatarMedium].find((a) => typeof a === 'string' && /^https:\/\//.test(a));
    if (avatar) {
      meta.image_url = avatar;
      meta.image_urls = [avatar];
    }
    putExtra(meta, 'followers', compact(stats?.followerCount));
    putExtra(meta, 'likes', compact(stats?.heartCount));
    putExtra(meta, 'videos', compact(stats?.videoCount));
    if (user.verified === true) putExtra(meta, 'verified', 'Yes');
    const link = typeof user.bioLink?.link === 'string' ? user.bioLink.link.trim() : '';
    const linkUrl = link ? absUrl(/^https?:\/\//i.test(link) ? link : `https://${link}`, ref.url) : null;
    if (linkUrl) meta.sites.push({ name: new URL(linkUrl).hostname.replace(/^www\./, ''), url: linkUrl });
    return meta;
  },
};

// Instagram: https://www.instagram.com/<handle>/ -- the page says nothing
// to a visitor who is not signed in, so the profile is read the way the
// Instagram sync reads posts: gallery-dl with the configured session cookie.
const IG_HOSTS = new Set(['www.instagram.com', 'instagram.com']);
const IG_RESERVED = new Set(['p', 'reel', 'reels', 'tv', 'explore', 'accounts', 'stories', 'direct', 'about', 'developer', 'legal', 'web', 'api', 'graphql', 'challenge']);
const IG_BLOCK_RE = /\b429\b|too many requests|login required|redirect(ed)? to login|checkpoint|challenge_required|please wait a few minutes|401 unauthorized|feedback_required/i;
const igCount = (v: unknown): string | null => compact(typeof v === 'number' ? v : (v as any)?.count);
const igPicture = (raw: unknown): string | null => {
  if (typeof raw !== 'string' || raw.length > 2000) return null;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && (host.endsWith('.cdninstagram.com') || host.endsWith('.fbcdn.net')) ? u.toString() : null;
  } catch {
    return null;
  }
};
const instagram: WebSourceDef = {
  key: 'instagram',
  label: 'Instagram',
  hosts: IG_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, IG_HOSTS);
    if (!u) return null;
    const m = /^\/([A-Za-z0-9._]{1,30})\/?$/.exec(u.pathname);
    if (!m) return null;
    const id = m[1].toLowerCase();
    if (IG_RESERVED.has(id) || id.startsWith('.') || id.endsWith('.') || id.includes('..')) return null;
    return { id, url: `https://www.instagram.com/${id}/` };
  },
  async load(ref) {
    // Imported here so that parsing a page never needs the database.
    const [{ cookieFor, markCookie }, { config }, { execFile }] = await Promise.all([import('./sync/cookies.js'), import('./config.js'), import('node:child_process')]);
    const c = cookieFor(ref.id);
    if (!c) throw new WebSourceError('blocked', 'Instagram needs a session cookie: add one under Settings > Sources');
    if ('waiting' in c) throw new WebSourceError('rate-limited', `Instagram is paused: ${c.waiting}`);
    const res = await new Promise<{ failed: boolean; stdout: string; stderr: string }>((resolve) => {
      execFile(
        config.galleryDlBin,
        ['--cookies', c.path, '--dump-json', `https://www.instagram.com/${ref.id}/info/`],
        { timeout: 60_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
        (err, stdout, stderr) => resolve({ failed: !!err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }),
      );
    });
    let reported = '';
    try {
      const first = (JSON.parse(res.stdout) as unknown[][])[0];
      const err = first?.[0] === -1 ? (first.find((x) => x && typeof x === 'object') as any) : null;
      if (err) reported = `${String(err.error ?? '')} ${String(err.message ?? '')}`;
    } catch {
      /* no JSON at all is handled below */
    }
    if (IG_BLOCK_RE.test(res.stderr) || IG_BLOCK_RE.test(reported)) {
      // Same rule as the sync: a refused session rests before it is used again.
      markCookie(c.cookie.id, (res.stderr || reported).slice(-500), 6);
      throw new WebSourceError('rate-limited', 'Instagram refused the session; the cookie is paused for 6 h');
    }
    if (/NotFoundError|could not be found/i.test(reported)) throw new WebSourceError('http', `Instagram has no profile @${ref.id} that this session can see`);
    if (res.failed || !res.stdout.trim()) throw new WebSourceError('network', 'Could not read the profile from Instagram');
    markCookie(c.cookie.id, null);
    return res.stdout;
  },
  parse(body, ref) {
    // gallery-dl prints a list of messages; the profile is the one object
    // among them that names a user.
    let user: any = null;
    try {
      const msgs = JSON.parse(body);
      for (const msg of Array.isArray(msgs) ? msgs.slice(0, 20) : []) {
        if (!Array.isArray(msg) || msg[0] === -1) continue;
        user = msg.find((x: unknown) => x && typeof x === 'object' && typeof (x as any).username === 'string') ?? user;
      }
    } catch {
      return null;
    }
    if (!user || user.username.toLowerCase() !== ref.id) return null;
    const meta = emptyMeta(ref, clean(user.full_name, 120) ?? user.username);
    const bio = typeof user.biography === 'string' ? user.biography.trim().slice(0, 2000) : '';
    meta.bio = bio || null;
    // The picture URL is signed and expires, like TikTok's: it is only
    // good for the download that follows this parse.
    const picture = igPicture(user.profile_pic_url_hd) ?? igPicture(user.profile_pic_url);
    if (picture) {
      meta.image_url = picture;
      meta.image_urls = [picture];
    }
    putExtra(meta, 'followers', igCount(user.edge_followed_by ?? user.follower_count));
    putExtra(meta, 'posts', igCount(user.edge_owner_to_timeline_media ?? user.media_count));
    if (user.is_verified === true) putExtra(meta, 'verified', 'Yes');
    putExtra(meta, 'category', clean(user.category_name ?? user.category, 60));
    const links: unknown[] = [user.external_url, ...(Array.isArray(user.bio_links) ? user.bio_links.slice(0, 10).map((l: any) => l?.url) : [])];
    for (const raw of links) {
      const link = typeof raw === 'string' ? raw.trim() : '';
      const url = link && link.length <= 600 ? absUrl(/^https?:\/\//i.test(link) ? link : `https://${link}`, ref.url) : null;
      if (url) pushSite(meta, new URL(url).hostname.replace(/^www\./, ''), url);
    }
    return meta;
  },
};

// PornPics: https://www.pornpics.com/pornstars/<slug>/ -- a picture-gallery
// index, not a database. A name it has no model page for is answered by
// its search (/?q=<words>), and the model URL of such a name redirects
// there, so both shapes are one profile: the slug, read from the model URL.
const PP_HOSTS = new Set(['www.pornpics.com', 'pornpics.com']);
const PP_IMG_HOSTS = new Set(['cdni.pornpics.com']);
const pornpics: WebSourceDef = {
  key: 'pornpics',
  label: 'PornPics',
  hosts: PP_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, PP_HOSTS);
    if (!u) return null;
    let id: string | null = null;
    const m = /^\/pornstars\/([a-z0-9][a-z0-9-]{0,99})\/?$/i.exec(u.pathname);
    if (m) id = m[1].toLowerCase();
    else if (u.pathname === '/' || u.pathname === '/search/') {
      const words = (u.searchParams.get('q') ?? '').toLowerCase().trim().split(/[\s+_-]+/).filter(Boolean);
      if (words.length && words.length <= 6 && words.every((w) => /^[a-z0-9]{1,40}$/.test(w))) id = words.join('-');
    }
    if (!id || id.length > 100) return null;
    return { id, url: `https://www.pornpics.com/pornstars/${id}/` };
  },
  parse(html, ref) {
    const h1 = h1Of(html);
    const name = clean((h1 ?? '').replace(/\s+(?:porn|nude|naked)\s+pics$/i, ''), 120);
    if (!name || name === h1) return null;
    const meta = emptyMeta(ref, name);
    for (const m of html.matchAll(/<a\s{1,10}class=['"]rel-link['"]\s{1,10}href=['"]([^'"<>]{1,400})['"][^<>]{0,300}?\btitle=(?:'([^'<>]{1,300})'|"([^"<>]{1,300})")\s{0,10}>\s{0,40}<img\b[^<>]{0,400}?\bdata-src=['"]([^'"<>]{1,300})['"]/gi)) {
      if (meta.galleries.length >= MAX_GALLERIES) break;
      const url = absUrl(m[1], ref.url);
      const title = clean(m[2] ?? m[3], 200);
      if (!url || !title) continue;
      const u = new URL(url);
      if (u.protocol !== 'https:' || !PP_HOSTS.has(u.hostname.toLowerCase()) || !u.pathname.startsWith('/galleries/')) continue;
      if (meta.galleries.some((g) => g.url === url)) continue;
      meta.galleries.push({ title, url, thumb: ownImageUrl(m[4], ref.url, PP_IMG_HOSTS) });
    }
    // A name with no galleries is a search that found nothing, not a profile.
    return meta.galleries.length ? meta : null;
  },
  profileUrl: (id) => `https://www.pornpics.com/pornstars/${id}/`,
  gallery: {
    parseUrl(raw) {
      const u = urlOf(raw, PP_HOSTS);
      if (!u) return null;
      const m = /^\/galleries\/([a-z0-9][a-z0-9-]{0,200})-(\d{3,12})\/?$/i.exec(u.pathname);
      return m ? { id: m[2], url: `https://www.pornpics.com/galleries/${m[1].toLowerCase()}-${m[2]}/` } : null;
    },
    parse(html, ref) {
      const title = clean(/<title>([^<]{1,400})<\/title>/i.exec(html)?.[1]?.replace(/\s*-\s*PornPics\.com\s*$/i, ''), 300);
      if (!title) return null;
      // The set's pictures at the largest size the page carries (1280):
      // each file lives in a folder named by the set's id and is named
      // <id>_<number>_<hash>; the 460-wide twins are the same pictures.
      // Requiring the id twice binds the pictures to this set -- the
      // page also thumbs other sets, under their own ids.
      const found = new Map<number, string>();
      for (const m of html.matchAll(/https:\/\/cdni\.pornpics\.com\/1280\/[0-9/]{1,40}?\/(\d{3,12})_(\d{3,4})_[a-f0-9]{3,8}\.jpg/gi)) {
        if (!m[0].includes(`/${ref.id}/${ref.id}_`)) continue;
        found.set(Number(m[2]), m[0]);
      }
      const image_urls = [...found.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, u]) => u)
        .slice(0, MAX_GALLERY_IMAGES);
      if (!image_urls.length) return null;
      // The models the page's own info block names; a collection page
      // names none, and then the import is aimed by hand.
      const performers: { id: string; name: string }[] = [];
      const modelsAt = html.indexOf('gallery-info__title">Models:');
      if (modelsAt >= 0) {
        for (const m of html.slice(modelsAt, modelsAt + 4000).matchAll(/<a\s{1,10}href="\/pornstars\/([a-z0-9][a-z0-9-]{0,99})\/"[^<>]{0,200}?>(?:<span>)?([^<]{1,120})/gi)) {
          const name = clean(m[2], 120);
          const id = m[1].toLowerCase();
          if (name && !performers.some((p) => p.id === id)) performers.push({ id, name });
        }
      }
      return { id: ref.id, url: ref.url, title, date: null, image_urls, performers };
    },
  },
};

// --- The MetArt network's gallery API -------------------------------------
// One gallery on any MetArt-network site (metart.com itself, and the
// MetArtX / SexArt pages PornTeenGirl's tiles resolve to) is read from
// the site's own JSON API: /api/gallery?model=<slug>&date=<yyyymmdd>&
// name=<NAME>. Unauthenticated, that API names every photo but serves no
// reachable full-size file -- the only addressable per-photo file is a
// 213x320 thumbnail, and elitogram never saves thumbnails as a set. With
// a member session (METART_SESSION_COOKIE, supplied by Thomas in the
// server environment like TPDB_API_KEY) the same answer carries the
// photos' full-size paths / download permission, and only then does a
// set exist here. Without one, a save attempt answers exactly that.
async function loadMetartNetworkGallery(sourceKey: string, apiHost: string, model: string, date: string, name: string): Promise<string> {
  const { config } = await import('./config.js');
  const qs = `model=${encodeURIComponent(model)}&date=${encodeURIComponent(date)}&name=${encodeURIComponent(name)}`;
  const override = baseOverride(sourceKey);
  const url = override ? `${override}/api/gallery?${qs}` : `https://${apiHost}/api/gallery?${qs}`;
  let res: Response;
  try {
    res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'application/json',
        ...(config.metartSessionCookie ? { Cookie: config.metartSessionCookie } : {}),
      },
    });
  } catch {
    throw new WebSourceError('network', `Could not reach ${apiHost}`);
  }
  if (res.status === 429) throw new WebSourceError('rate-limited', 'The MetArt network is rate-limiting requests; try again later');
  if (res.status === 403 || res.status === 401) throw new WebSourceError('blocked', 'The MetArt network refused the request');
  if (!res.ok) throw new WebSourceError('http', `The MetArt network answered HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_PAGE_BYTES) throw new WebSourceError('bad-response', 'The MetArt network answer is unexpectedly large');
  return buf.toString('utf8');
}

/**
 * Parses one MetArt-network gallery API answer into a set. Throws the
 * "needs a member session" refusal when the answer carries no full-size
 * photo -- the state every unauthenticated answer is in.
 */
function parseMetartNetworkGallery(body: string, expect: { model: string; date: string; name: string }, pageUrl: string): WebGalleryPage {
  let j: any;
  try {
    j = JSON.parse(body);
  } catch {
    throw new WebSourceError('bad-response', 'The MetArt network answer was not the expected JSON');
  }
  const wantPath = `/model/${expect.model}/gallery/${expect.date}/${expect.name}`.toLowerCase();
  if (!j || typeof j !== 'object' || String(j.path ?? '').toLowerCase() !== wantPath) {
    throw new WebSourceError('bad-response', 'The MetArt network answered with a different gallery');
  }
  const title = clean(j.name, 200);
  if (!title) throw new WebSourceError('bad-response', 'The MetArt network answer names no gallery');
  const siteUUID = typeof j.siteUUID === 'string' && /^[0-9A-F]{32}$/i.test(j.siteUUID) ? j.siteUUID : null;
  const image_urls: string[] = [];
  for (const e of Array.isArray(j.photos?.media) ? j.photos.media : []) {
    if (image_urls.length >= MAX_GALLERY_IMAGES) break;
    let url: string | null = null;
    if (typeof e?.path === 'string') {
      // A photo the answer itself addresses on the network CDN: full
      // size only -- the thumbnail files carry an s_/t_ prefix and are
      // never a set. (The public answer carries no path at all; a path
      // is what a member session's answer adds.)
      const file = e.path.split('/').pop() ?? '';
      if (!/^(s_|t_)/i.test(file) && /^https:\/\/(?:cdn|gccdn)\.metartnetwork\.com\/[0-9A-Za-z_./-]{0,200}\/media\/[0-9A-Za-z_./-]{1,200}\.(?:jpe?g|webp)$/i.test(e.path)) url = e.path;
    } else if (j.hasPermissions === true && siteUUID && typeof e?.UUID === 'string' && /^[0-9A-F]{32}$/i.test(e.UUID) && typeof e?.galleryUUID === 'string' && /^\d{6,10}$/.test(e.galleryUUID)) {
      // A member answer that grants the gallery but lists its photos by
      // id only: the network serves a photo at the canonical CDN layout
      // (site id / media / numeric gallery id / photo id).
      const built = `https://cdn.metartnetwork.com/${siteUUID.toLowerCase()}/media/${e.galleryUUID}/${e.UUID.toLowerCase()}.jpg`;
      if (/^https:\/\/cdn\.metartnetwork\.com\/[0-9a-f]{32}\/media\/\d{6,10}\/[0-9a-f]{32}\.jpg$/.test(built)) url = built;
    }
    if (url && !image_urls.includes(url)) image_urls.push(url);
  }
  if (!image_urls.length) {
    if (j.hasPermissions === true) {
      throw new WebSourceError('bad-response', 'The MetArt member session answered, but no full-size photo could be read from it');
    }
    throw new WebSourceError(
      'blocked',
      'MetArt picture sets need a member session: the public API serves thumbnails only, and a set is never saved from thumbnails. Set METART_SESSION_COOKIE in the server environment (the session cookie of a MetArt member account) and try again; a configured session that has expired answers the same way.',
    );
  }
  const performers: { id: string; name: string }[] = [];
  for (const m of Array.isArray(j.models) ? j.models : []) {
    const slug = /^\/model\/([a-z0-9][a-z0-9-]{0,99})$/i.exec(typeof m?.path === 'string' ? m.path : '')?.[1]?.toLowerCase();
    const name = clean(m?.name, 120);
    if (slug && name && !performers.some((p) => p.id === slug)) performers.push({ id: slug, name });
  }
  const day = /^(\d{4}-\d{2}-\d{2})T/.exec(typeof j.publishedAt === 'string' ? j.publishedAt : '')?.[1] ?? null;
  return { id: `${expect.model}/${expect.date}/${expect.name}`, url: pageUrl, title, date: day, image_urls, performers };
}

// MetArt: https://www.metart.com/model/<slug> -- the page is an empty app
// shell; the profile is read from the JSON the site's own page loads.
const MA_HOSTS = new Set(['www.metart.com', 'metart.com']);
const MA_CDN = 'https://gccdn.metartnetwork.com';
const maWord = (v: unknown, max = 60): string | null => clean(v, max)?.replace(/^./, (c) => c.toUpperCase()) ?? null;
const maPicture = (site: unknown, path: unknown, shape: RegExp): string | null =>
  typeof site === 'string' && /^[0-9A-F]{32}$/.test(site) && typeof path === 'string' && path.length <= 200 && shape.test(path) ? `${MA_CDN}/${site}${path}` : null;
const metart: WebSourceDef = {
  key: 'metart',
  label: 'MetArt',
  hosts: MA_HOSTS,
  accept: 'application/json',
  parseUrl(raw) {
    const u = urlOf(raw, MA_HOSTS);
    if (!u) return null;
    // A model's tabs (/photos/latest, /movies/...) are all her one profile.
    const m = /^\/model\/([a-z0-9][a-z0-9-]{0,99})(?:\/[a-z0-9/_-]{0,100})?$/i.exec(u.pathname);
    if (!m) return null;
    const id = m[1].toLowerCase();
    return { id, url: `https://www.metart.com/model/${id}` };
  },
  fetchUrl: (ref) => `https://www.metart.com/api/model?name=${encodeURIComponent(ref.id)}`,
  parse(body, ref) {
    let j: any;
    try {
      j = JSON.parse(body);
    } catch {
      return null;
    }
    const name = clean(j?.name, 120);
    // The answer must be this profile's own record, not another model's.
    if (!j || typeof j !== 'object' || !name || String(j.path ?? '').toLowerCase() !== `/model/${ref.id}`) return null;
    const meta = emptyMeta(ref, name);
    meta.bio = clean(j.biography, 4000);
    meta.nationality = clean(j.country?.name, 80);
    meta.gender = clean(j.gender, 20);
    putExtra(meta, 'ethnicity', maWord(j.ethnicity));
    putExtra(meta, 'eye', maWord(j.eyes));
    putExtra(meta, 'hair', maWord(j.hair));
    putExtra(meta, 'breast_size', maWord(j.breasts));
    putExtra(meta, 'pubic_hair', maWord(j.pubicHair));
    // Numbers arrive as numbers or as digit strings, field by field.
    const num = (v: unknown, lo: number, hi: number): number | null => {
      const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : NaN;
      return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
    };
    const height = num(j.height, 100, 230);
    const weight = num(j.weight, 30, 200);
    putExtra(meta, 'height', height ? `${height} cm` : null);
    putExtra(meta, 'weight', weight ? `${weight} kg` : null);
    const size = /^(\d{2,3})\/(\d{2,3})\/(\d{2,3})$/.exec(typeof j.size === 'string' ? j.size.trim() : '');
    putExtra(meta, 'measurements', size ? `${size[1]}-${size[2]}-${size[3]}` : null);
    const debut = num(j.debutYear, 1950, 2100);
    putExtra(meta, 'first_seen', debut ? String(debut) : null);
    meta.counts.scenes = num(j.moviesCount, 0, 100_000);
    const head = maPicture(j.siteUUID, j.headshotImagePath, /^\/media\/headshots\/[A-Za-z0-9_.-]{1,120}$/);
    if (head) {
      meta.image_url = head;
      meta.image_urls = [head];
    }
    for (const g of Array.isArray(j.latestGalleries) ? j.latestGalleries.slice(0, 200) : []) {
      if (meta.galleries.length >= MAX_GALLERIES) break;
      const title = clean(g?.name, 120);
      const path = typeof g?.path === 'string' ? g.path : '';
      if (!title || path.length > 200 || !/^\/model\/[a-z0-9-]{1,100}\/gallery\/\d{8}\/[A-Za-z0-9_.-]{1,100}$/i.test(path)) continue;
      const url = `https://www.metart.com${path}`;
      if (meta.galleries.some((x) => x.url === url)) continue;
      const day = /^(\d{4}-\d{2}-\d{2})T/.exec(typeof g.publishedAt === 'string' ? g.publishedAt : '')?.[1];
      meta.galleries.push({
        title: day ? `${title} (${day})` : title,
        url,
        thumb: maPicture(g.siteUUID, g.thumbnailCoverPath, /^\/media\/[0-9A-F]{32}\/[A-Za-z0-9_.-]{1,120}$/),
      });
    }
    return meta;
  },
  profileUrl: (id) => `https://www.metart.com/model/${id}`,
  gallery: {
    // A set is the gallery page the profile lists; it is read from the
    // network's API (load/parseMetartNetworkGallery above), which needs
    // a member session before it serves any full-size photo.
    parseUrl(raw) {
      const u = urlOf(raw, MA_HOSTS);
      if (!u) return null;
      const m = /^\/model\/([a-z0-9][a-z0-9-]{0,99})\/gallery\/(\d{8})\/([A-Za-z0-9_.-]{1,100})\/?$/i.exec(u.pathname);
      if (!m) return null;
      const model = m[1].toLowerCase();
      return { id: `${model}/${m[2]}/${m[3]}`, url: `https://www.metart.com/model/${model}/gallery/${m[2]}/${m[3]}` };
    },
    load: (ref) => {
      const [model, date, name] = ref.id.split('/');
      return loadMetartNetworkGallery('metart', 'www.metart.com', model, date, name);
    },
    parse(body, ref) {
      const [model, date, name] = ref.id.split('/');
      return parseMetartNetworkGallery(body, { model, date, name }, ref.url);
    },
  },
};

// MetArt Magazine: https://www.metartmagazine.com/models/<slug>/ -- a
// gallery index per model: her name and her picture sets, nothing else.
const MAM_HOSTS = new Set(['www.metartmagazine.com', 'metartmagazine.com']);
const metartmagazine: WebSourceDef = {
  key: 'metartmagazine',
  label: 'MetArt Magazine',
  hosts: MAM_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, MAM_HOSTS);
    if (!u) return null;
    const m = /^\/models\/([a-z0-9][a-z0-9-]{0,99})\/?$/i.exec(u.pathname);
    if (!m) return null;
    const id = m[1].toLowerCase();
    return { id, url: `https://www.metartmagazine.com/models/${id}/` };
  },
  parse(html, ref) {
    // The page lists every model in its menu before her own block, which
    // opens with her name as the heading, followed by her sets.
    const h1 = /<h1[^<>]{0,100}>([^<>]{1,120})<\/h1>\s{0,200}<div\s{1,10}class="thumbs\b/i.exec(html);
    const name = h1 ? clean(h1[1], 120) : null;
    if (!h1 || !name) return null;
    const meta = emptyMeta(ref, name);
    for (const m of html.slice(h1.index).matchAll(/<a\s{1,10}href="(\/gallery\/[a-z0-9-]{1,200}\/)"[^<>]{0,200}>\s{0,80}<img\b[^<>]{0,100}?\bsrc="(\/thumbs\/[A-Za-z0-9/_.-]{1,100})"[^<>]{0,100}?\balt="([^"<>]{1,300})"/gi)) {
      if (meta.galleries.length >= MAX_GALLERIES) break;
      const url = absUrl(m[1], ref.url);
      const title = clean(m[3], 200);
      if (!url || !title || meta.galleries.some((g) => g.url === url)) continue;
      meta.galleries.push({ title, url, thumb: ownImageUrl(m[2], ref.url, MAM_HOSTS) });
    }
    return meta;
  },
  profileUrl: (id) => `https://www.metartmagazine.com/models/${id}/`,
  gallery: {
    parseUrl(raw) {
      const u = urlOf(raw, MAM_HOSTS);
      if (!u) return null;
      const m = /^\/gallery\/([a-z0-9][a-z0-9-]{0,200})\/?$/i.exec(u.pathname);
      return m ? { id: m[1].toLowerCase(), url: `https://www.metartmagazine.com/gallery/${m[1].toLowerCase()}/` } : null;
    },
    parse(html, ref) {
      const title = clean(/<title>([^<]{1,400})<\/title>/i.exec(html)?.[1]?.replace(/\s*-\s*ametart\.com\s*$/i, ''), 300);
      if (!title) return null;
      // The set's pictures are served full size by the sister host
      // ametart.com as /photos/<a>/<b>/<nn>.jpg; the same page thumbs
      // them (and other sets) under /thumbs/. The set itself is the
      // largest numbered group on the photos host.
      const image_urls = largestNumberedGroup(
        html.matchAll(/https:\/\/www\.ametart\.com\/photos\/(\d{1,8})\/(\d{1,8})\/(\d{1,4})\.jpg/gi),
      ).map((m) => m[0]);
      if (!image_urls.length) return null;
      // The page links the model's own index page; that link is the
      // performer, with the name as printed there.
      const performers: { id: string; name: string }[] = [];
      for (const m of html.matchAll(/<a\b[^<>]{0,300}\bhref=["']\/models\/([a-z0-9][a-z0-9-]{0,99})\/["'][^<>]{0,200}>([^<>]{1,120})<\/a>/gi)) {
        const name = clean(m[2], 120);
        const id = m[1].toLowerCase();
        if (name && !performers.some((p) => p.id === id)) performers.push({ id, name });
      }
      return { id: ref.id, url: ref.url, title, date: null, image_urls, performers };
    },
  },
};

// AuntMia: https://www.auntmia.com/models/<Name> -- a gallery index with a
// profile box per model. A model is filed under her name as written
// ("Alyx%20Star", "Katrin%201"); the site redirects every other spelling
// of it there, so the id is the lowercase hyphenated one ("alyx-star").
const AM_HOSTS = new Set(['www.auntmia.com', 'auntmia.com']);
const AM_IMG_HOSTS = new Set(['pics.auntmia.com']);

function auntmiaRef(u: URL): WebRef | null {
  // A model's later gallery pages (/models/<Name>/2/) are the same profile.
  const m = /^\/models\/([^/]{1,300})(?:\/\d{1,4})?\/?$/.exec(u.pathname);
  if (!m) return null;
  let written: string;
  try {
    written = decodeURIComponent(m[1]).replace(/\s+/g, ' ').trim();
  } catch {
    return null;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9 -]{0,99}$/.test(written)) return null;
  const id = written.toLowerCase().replace(/[ -]+/g, '-').replace(/-$/, '');
  return id ? { id, url: `https://www.auntmia.com/models/${encodeURIComponent(written)}` } : null;
}

/** A set's page, https://www.auntmia.com/gallery/<words>-<number>/; the number is the set's id. */
function auntmiaGalleryRef(u: URL): WebRef | null {
  const m = /^\/gallery\/([a-z0-9][a-z0-9-]{0,200}-(\d{3,12}))(?:\/\d{1,4})?\/?$/i.exec(u.pathname);
  return m ? { id: m[2], url: `https://www.auntmia.com/gallery/${m[1].toLowerCase()}/` } : null;
}

const auntmia: WebSourceDef = {
  key: 'auntmia',
  label: 'AuntMia',
  hosts: AM_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, AM_HOSTS);
    return u ? auntmiaRef(u) : null;
  },
  parse(html, ref) {
    const h1 = /<h1>([^<>]{1,120})<span class="h1-sub">/i.exec(html);
    const name = h1 ? clean(h1[1], 120) : null;
    if (!name) return null;
    // The page names its own model; a page of another model is no profile here.
    const canonical = urlOf(canonicalHref(html) ?? '', AM_HOSTS);
    const own = canonical ? auntmiaRef(canonical) : null;
    if (!own || own.id !== ref.id) return null;
    const meta = emptyMeta(ref, name);
    meta.source_url = own.url;

    const face = /<div class="mh-face">\s{0,60}<img\s{1,10}src="([^"<>]{1,300})"/i.exec(html);
    const faceUrl = face ? ownImageUrl(face[1], ref.url, AM_IMG_HOSTS) : null;
    if (faceUrl) {
      meta.image_url = faceUrl;
      meta.image_urls = [faceUrl];
    }
    meta.bio = clean(stripTags(/<p class="mh-lead">([^]{1,3000}?)<\/p>/i.exec(html)?.[1] ?? ''), 2000);

    // The header strip: classifications the profile box does not repeat.
    const head = new Map<string, string>();
    const factsAt = html.indexOf('<div class="facts">');
    if (factsAt >= 0) {
      for (const m of html.slice(factsAt, factsAt + 4000).split('class="mh-lead"')[0].matchAll(/<i>([^<>]{1,30})<\/i><b>([^<>]{1,60})<\/b>/gi)) {
        const value = clean(m[2], 60);
        if (value && !head.has(m[1].trim().toLowerCase())) head.set(m[1].trim().toLowerCase(), value);
      }
    }
    putExtra(meta, 'ethnicity', head.get('race') ?? null);
    putExtra(meta, 'body_type', head.get('body') ?? null);
    const breasts = head.get('breasts') ?? null;
    if (breasts) putExtra(meta, /^(fake|natural)$/i.test(breasts) ? 'breasts' : 'breast_size', /^fake$/i.test(breasts) ? 'Enhanced' : breasts);

    // The profile box: a grid of labelled values, then labelled rows.
    const infoAt = html.indexOf('id="model-info"');
    const info = infoAt >= 0 ? html.slice(infoAt, infoAt + 60_000).split('class="mi-rev"')[0] : '';
    const grid = new Map<string, string>();
    for (const m of info.matchAll(/<div class="pf"><i>([^<>]{1,40})<\/i><b>([^]{0,400}?)<\/b><\/div>/gi)) {
      const value = clean(stripTags(m[2]), 200);
      if (value && !grid.has(m[1].trim().toLowerCase())) grid.set(m[1].trim().toLowerCase(), value);
    }
    // "178 cm · 5′10″": the metric half.
    const metric = (v: string | undefined): string | null => clean((v ?? '').split('·')[0], 30);
    const b = bornOf(grid.get('born') ?? null);
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    meta.birthplace = grid.get('birthplace') ?? null;
    meta.nationality = grid.get('nationality') ?? head.get('nationality') ?? null;
    putExtra(meta, 'height', metric(grid.get('height')));
    putExtra(meta, 'weight', metric(grid.get('weight')));
    putExtra(meta, 'measurements', grid.get('measurements') ?? null);
    putExtra(meta, 'hair', grid.get('hair') ?? null);
    putExtra(meta, 'eye', grid.get('eyes') ?? null);
    putExtra(meta, 'years_active', grid.get('career')?.replace(/[\u2013\u2014]/g, '-') ?? null);

    const chips = (body: string, cap: number): string[] => {
      const out: string[] = [];
      for (const m of body.matchAll(/<span>([^<>]{1,80})<\/span>/gi)) {
        const text = clean(m[1], 60);
        if (text && out.length < cap && !out.some((x) => x.toLowerCase() === text.toLowerCase())) out.push(text);
      }
      return out;
    };
    for (const part of info.split('<div class="mi-row">').slice(1)) {
      const label = /^\s{0,40}<span class="mi-k">([^<>]{1,40})<\/span>/i.exec(part);
      if (!label) continue;
      const key = label[1].trim().toLowerCase();
      const body = part.slice(label[0].length);
      if (key === 'tattoos' || key === 'piercings') {
        putExtra(meta, key, clean(stripTags(body), 200));
      } else if (key === 'known as') {
        putExtra(meta, 'professions', clean(stripTags(body), 200));
      } else if (key === 'official' || key === 'profile source') {
        // Her own pages and her pages in other databases, linked as the page links them.
        for (const m of body.matchAll(/<a\s{1,10}href="(https:\/\/[^"<>]{1,600})"[^<>]{0,200}>([^<>]{1,90})<\/a>/gi)) pushSite(meta, clean(m[2], 90), absUrl(m[1], ref.url));
      } else if (key === 'sites') {
        meta.studios = chips(body, 41).filter((x) => x.toLowerCase() !== 'all galleries').slice(0, 40);
      } else if (key === 'genres') {
        const genres = chips(body, 12);
        putExtra(meta, 'activities', genres.length ? genres.join(', ') : null);
      } else if (key === 'also known as') {
        meta.aliases = chips(body, 21).filter((x) => x.toLowerCase() !== name.toLowerCase()).slice(0, 20);
      }
    }

    // Her sets: the grid also carries category tiles and adverts, which are not sets.
    const galAt = html.search(/\bid=['"]gal['"]/);
    if (galAt >= 0) {
      for (const m of html.slice(galAt).matchAll(/<div class=['"]c['"] data-g=['"][^'"<>]{0,80}['"]>\s{0,20}<a class=['"]c-link['"] href=['"](\/gallery\/[^'"<>]{1,300})['"]>[^]{0,200}?<img src=['"]([^'"<>]{1,300})['"] alt=(?:'([^'<>]{1,300})'|"([^"<>]{1,300})")(?:[^<>]{0,200}>\s{0,20}<time class=['"]c-date['"] datetime=['"](\d{4}-\d{2}-\d{2})['"])?/gi)) {
        if (meta.galleries.length >= MAX_GALLERIES) break;
        const url = absUrl(m[1], 'https://www.auntmia.com/');
        const title = clean(m[3] ?? m[4], 180);
        if (!url || !title || meta.galleries.some((g) => g.url === url)) continue;
        meta.galleries.push({ title: m[5] ? `${title} (${m[5]})` : title, url, thumb: ownImageUrl(m[2], ref.url, AM_IMG_HOSTS) });
      }
    }
    return meta;
  },
  gallery: {
    parseUrl(raw) {
      const u = urlOf(raw, AM_HOSTS);
      return u ? auntmiaGalleryRef(u) : null;
    },
    parse(html, ref) {
      // The page names its own set; the sets listed under it are other sets.
      const canonical = urlOf(canonicalHref(html) ?? '', AM_HOSTS);
      const own = canonical ? auntmiaGalleryRef(canonical) : null;
      if (!own || own.id !== ref.id) return null;
      const title = h1Of(html);
      if (!title) return null;
      const image_urls: string[] = [];
      for (const m of html.matchAll(/<a class=['"]c-link gal-i['"] href=['"]([^'"<>]{1,300})['"]/gi)) {
        const url = ownImageUrl(m[1], ref.url, AM_IMG_HOSTS);
        if (url && image_urls.length < MAX_GALLERY_IMAGES && !image_urls.includes(url)) image_urls.push(url);
      }
      if (!image_urls.length) return null;
      // The set's own model card names the model this set belongs to:
      // its gm-n link is the profile. (The c-model credits under the
      // sets listed below are those sets' models, not this one's.)
      const performers: { id: string; name: string }[] = [];
      for (const m of html.matchAll(/<a\s{1,10}class=['"]gm-n['"]\s{1,10}href=['"](\/models\/[^'"<>]{1,300})['"][^<>]{0,100}>([^<]{1,120})<\/a>/gi)) {
        const u = urlOf(absUrl(m[1], ref.url) ?? '', AM_HOSTS);
        const r = u ? auntmiaRef(u) : null;
        const name = clean(m[2], 120);
        if (r && name && !performers.some((p) => p.id === r.id)) performers.push({ id: r.id, name });
      }
      return { id: ref.id, url: own.url, title, date: /"datePublished":"(\d{4}-\d{2}-\d{2})"/.exec(html)?.[1] ?? null, image_urls, performers };
    },
  },
  profileUrl: (id) => `https://www.auntmia.com/models/${id}`,
};

/** "Kristina Fey" -> "kristina-fey": how the gallery sites spell a name in a URL. */
const slugOfName = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/**
 * A page's full-size picture sequence, grouped by the folder pair the
 * pictures share (match groups 1 and 2 are the folder, 3 the number): a
 * set page also shows other sets (one preview each), so the set itself
 * is the largest group. Its matches come back in numbered order.
 */
function largestNumberedGroup(matches: Iterable<RegExpMatchArray>): RegExpMatchArray[] {
  const groups = new Map<string, Map<number, RegExpMatchArray>>();
  for (const m of matches) {
    const key = `${m[1]}/${m[2]}`;
    if (!groups.has(key)) groups.set(key, new Map());
    groups.get(key)!.set(Number(m[3]), m);
  }
  let best: Map<number, RegExpMatchArray> | null = null;
  for (const g of groups.values()) if (!best || g.size > best.size) best = g;
  if (!best) return [];
  return [...best.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, m]) => m)
    .slice(0, MAX_GALLERY_IMAGES);
}

// BabesAndStars: https://www.babesandstars.com/k/<slug>/ -- a gallery index
// per performer; one set is /k/<slug>/<code>/, and the set's page carries
// its pictures at full size under /galleries/<a>/<b>/<NN>.jpg, next to a
// 460x preview and a t thumbnail of each (only the bare numbered files are
// the set). The set's title names the performer before its first colon.
const BAS_HOSTS = new Set(['www.babesandstars.com']);
const basSlug = (v: string): string | null => (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v) && v.length <= 100 ? v : null);
function basProfileRef(u: URL | null): WebRef | null {
  const m = u ? /^\/k\/([a-z0-9][a-z0-9-]{0,99})\/?$/.exec(u.pathname) : null;
  const id = m ? basSlug(m[1].toLowerCase()) : null;
  return id ? { id, url: `https://www.babesandstars.com/k/${id}/` } : null;
}
function basGalleryRef(u: URL | null): WebRef | null {
  const m = u ? /^\/k\/([a-z0-9][a-z0-9-]{0,99})\/([a-z0-9]{3,12})\/?$/i.exec(u.pathname) : null;
  if (!m) return null;
  const slug = basSlug(m[1].toLowerCase());
  if (!slug) return null;
  const code = m[2].toLowerCase();
  // The set id joins slug and code: it keys the downloaded post, so the
  // same set is never stored twice, whoever's profile it came from.
  return { id: `${slug}--${code}`, url: `https://www.babesandstars.com/k/${slug}/${code}/` };
}
const babesandstars: WebSourceDef = {
  key: 'babesandstars',
  label: 'BabesAndStars',
  hosts: BAS_HOSTS,
  parseUrl(raw) {
    return basProfileRef(urlOf(raw, BAS_HOSTS));
  },
  parse(html, ref) {
    const h1 = /<h1[^>]*\bid="bas-profile-name"[^>]*>([^<]{1,160})<\/h1>/i.exec(html)?.[1];
    const titleName = /<title>([^<]{1,200})<\/title>/i.exec(html)?.[1]?.replace(/\s+Porn Pics.*$/i, '');
    const name = clean(h1 ?? titleName, 120);
    // The page must be this performer's own index, not another's.
    if (!name || slugOfName(name) !== ref.id) return null;
    const meta = emptyMeta(ref, name);
    const og = /<meta[^>]{0,200}?\bproperty="og:image"[^>]{0,200}?\bcontent="([^"<>]{1,500})"/i.exec(html)?.[1];
    meta.image_url = og ? ownImageUrl(og, ref.url, BAS_HOSTS) : null;
    if (meta.image_url) meta.image_urls.push(meta.image_url);
    for (const m of html.matchAll(/<a\s{1,10}href="(\/k\/[a-z0-9-]{1,100}\/[a-z0-9]{3,12}\/)"[^<>]{0,200}>\s{0,20}<img\b[^<>]{0,600}?\bsrc="([^"<>]{1,400})"[^<>]{0,600}?\balt="([^"<>]{1,300})"/gi)) {
      if (meta.galleries.length >= MAX_GALLERIES) break;
      const url = absUrl(m[1], ref.url);
      const title = clean(m[3], 200);
      if (!url || !title || !url.startsWith(ref.url)) continue;
      if (meta.galleries.some((g) => g.url === url)) continue;
      meta.galleries.push({ title, url, thumb: ownImageUrl(m[2], ref.url, BAS_HOSTS) });
    }
    return meta;
  },
  gallery: {
    parseUrl(raw) {
      return basGalleryRef(urlOf(raw, BAS_HOSTS));
    },
    parse(html, ref) {
      const canonical = urlOf(canonicalHref(html) ?? '', BAS_HOSTS);
      const own = canonical ? basGalleryRef(canonical) : null;
      if (!own || own.id !== ref.id) return null;
      const title = clean(/<title>([^<]{1,400})<\/title>/i.exec(html)?.[1]?.replace(/\s*-\s*BabesAndStars\.com\s*$/i, ''), 300);
      if (!title) return null;
      const image_urls = largestNumberedGroup(html.matchAll(/(?:https:\/\/www\.babesandstars\.com)?\/galleries\/(\d{1,8})\/(\d{1,8})\/(\d{2,3})\.jpg/gi)).map(
        (m) => `https://www.babesandstars.com/galleries/${m[1]}/${m[2]}/${m[3]}.jpg`,
      );
      if (!image_urls.length) return null;
      const [slug] = ref.id.split('--');
      const namePart = title.split(':')[0];
      const performers = slug && namePart && slugOfName(namePart) === slug ? [{ id: slug, name: clean(namePart, 120)! }] : [];
      return { id: ref.id, url: own.url, title, date: null, image_urls, performers };
    },
  },
  profileUrl: (id) => `https://www.babesandstars.com/k/${id}/`,
};

// IAmXXX: https://www.iamxxx.com/<slug>/ -- a model index per performer.
// A post page (a long descriptive slug) carries the scene's stills on the
// CDN under /photos/<hash>/<a>/<b>/<NN>.jpg -- the hash differs per
// picture, the <a>/<b> pair is the set -- and names its models in
// "model chip" links. Categories are root paths too, so a profile slug
// must look like a person's name (one or two hyphenated words, short)
// and a post slug never does.
const IAM_HOSTS = new Set(['www.iamxxx.com', 'iamxxx.com']);
const IAM_IMG_HOSTS = new Set(['cdn.iamxxx.com']);
const iamNameSlug = (v: string): string | null => (/^[a-z0-9]+(?:-[a-z0-9]+){1,2}$/.test(v) && v.length <= 40 ? v : null);
function iamProfileRef(u: URL | null): WebRef | null {
  const m = u ? /^\/([a-z0-9][a-z0-9-]{0,60})\/?$/.exec(u.pathname) : null;
  const id = m ? iamNameSlug(m[1].toLowerCase()) : null;
  return id ? { id, url: `https://www.iamxxx.com/${id}/` } : null;
}
function iamPostRef(u: URL | null): WebRef | null {
  const m = u ? /^\/([a-z0-9][a-z0-9-]{0,220})\/?$/.exec(u.pathname) : null;
  if (!m) return null;
  const id = m[1].toLowerCase();
  if (id.length < 20 || (id.match(/-/g) ?? []).length < 2 || iamNameSlug(id)) return null;
  return { id, url: `https://www.iamxxx.com/${id}/` };
}
const iamxxx: WebSourceDef = {
  key: 'iamxxx',
  label: 'IAmXXX',
  hosts: IAM_HOSTS,
  parseUrl(raw) {
    return iamProfileRef(urlOf(raw, IAM_HOSTS));
  },
  parse(html, ref) {
    const rawTitle = /<title>([^<]{1,200})<\/title>/i.exec(html)?.[1] ?? '';
    const name = clean(
      rawTitle
        .replace(/\s*-\s*IamXXX\.com\s*$/i, '')
        .replace(/\s+Porn Pics\s*$/i, ''),
      120,
    );
    if (!name || slugOfName(name) !== ref.id) return null;
    const meta = emptyMeta(ref, name);
    const og = /<meta[^>]{0,200}?\bproperty="og:image"[^>]{0,200}?\bcontent="([^"<>]{1,500})"/i.exec(html)?.[1];
    meta.image_url = og ? ownImageUrl(og, ref.url, IAM_IMG_HOSTS) : null;
    if (meta.image_url) meta.image_urls.push(meta.image_url);
    for (const m of html.matchAll(/<a\s{1,10}href="(\/[a-z0-9-]{20,220}\/)"[^<>]{0,200}>\s{0,20}<img\b[^<>]{0,600}?\bdata-src="([^"<>]{1,400})"[^<>]{0,600}?\balt="([^"<>]{1,300})"/gi)) {
      if (meta.galleries.length >= MAX_GALLERIES) break;
      const url = absUrl(m[1], ref.url);
      const title = clean(m[3], 200);
      if (!url || !title || !iamPostRef(urlOf(url, IAM_HOSTS))) continue;
      if (meta.galleries.some((g) => g.url === url)) continue;
      meta.galleries.push({ title, url, thumb: ownImageUrl(m[2], ref.url, IAM_IMG_HOSTS) });
    }
    return meta;
  },
  gallery: {
    parseUrl(raw) {
      return iamPostRef(urlOf(raw, IAM_HOSTS));
    },
    parse(html, ref) {
      const canonical = urlOf(canonicalHref(html) ?? '', IAM_HOSTS);
      const own = canonical ? iamPostRef(canonical) : null;
      if (!own || own.id !== ref.id) return null;
      const title = clean(/<title>([^<]{1,400})<\/title>/i.exec(html)?.[1]?.replace(/\s*-\s*IamXXX\.com\s*$/i, ''), 300);
      if (!title) return null;
      // The page's models, named by its own chips -- never guessed from
      // the title: a post without chips names nobody.
      const performers: { id: string; name: string }[] = [];
      for (const m of html.matchAll(/<a\s{1,10}class="gallery-chip model-chip"\s{1,10}href="\/([a-z0-9-]{1,60})\/"[^<>]{0,200}?>(?:<img\b[^<>]{0,400}?>)?\s{0,10}([^<]{1,120})/gi)) {
        const id = iamNameSlug(m[1].toLowerCase());
        const name = clean(m[2], 120);
        if (id && name && slugOfName(name) === id && !performers.some((p) => p.id === id)) performers.push({ id, name });
      }
      // An IAmXXX picture's URL carries its own hash, so the page's own
      // URLs are kept, not rebuilt from the folder.
      const image_urls = largestNumberedGroup(html.matchAll(/https:\/\/cdn\.iamxxx\.com\/photos\/[a-f0-9]{32}\/(\d{1,8})\/(\d{1,8})\/(\d{2,3})\.jpg/gi)).map((m) => m[0]);
      if (!image_urls.length) return null;
      return { id: ref.id, url: own.url, title, date: null, image_urls, performers };
    },
  },
  profileUrl: (id) => `https://www.iamxxx.com/${id}/`,
};

// EroticBeauties: https://www.eroticbeauties.net/model/<slug>/ -- a model
// index per performer; one set is /pics/<model>-by-<studio>-<id>.html,
// and the set's page carries its own pictures at full size under
// cdn.eroticbeauties.net/content/<studio>_<hash>/full/ (the same page
// thumbs many other sets, but only this set's folder has /full/ files).
// The set page links its model by name.
const EB_HOSTS = new Set(['www.eroticbeauties.net', 'eroticbeauties.net']);
const EB_IMG_HOSTS = new Set(['cdn.eroticbeauties.net']);
function ebProfileRef(u: URL | null): WebRef | null {
  const m = u ? /^\/model\/([a-z0-9][a-z0-9-]{0,99})\/?$/i.exec(u.pathname) : null;
  const id = m ? m[1].toLowerCase() : null;
  return id && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) ? { id, url: `https://www.eroticbeauties.net/model/${id}/` } : null;
}
function ebGalleryRef(u: URL | null): WebRef | null {
  const m = u ? /^\/pics\/([a-z0-9][a-z0-9-]{0,200})-(\d{3,12})\.html$/i.exec(u.pathname) : null;
  if (!m) return null;
  // The numeric tail is the set's id: it keys the downloaded post.
  return { id: m[2], url: `https://www.eroticbeauties.net/pics/${m[1].toLowerCase()}-${m[2]}.html` };
}
const eroticbeauties: WebSourceDef = {
  key: 'eroticbeauties',
  label: 'EroticBeauties',
  hosts: EB_HOSTS,
  parseUrl(raw) {
    return ebProfileRef(urlOf(raw, EB_HOSTS));
  },
  parse(html, ref) {
    const name = h1Of(html);
    if (!name || slugOfName(name) !== ref.id) return null;
    const meta = emptyMeta(ref, name);
    const full = /https:\/\/cdn\.eroticbeauties\.net\/content\/[^"'<>\s]{1,300}?\/full\/[^"'<>\s]{1,200}/i.exec(html)?.[0];
    meta.image_url = full ? ownImageUrl(full, ref.url, EB_IMG_HOSTS) : null;
    if (meta.image_url) meta.image_urls.push(meta.image_url);
    for (const m of html.matchAll(/<a\s{1,10}[^<>]{0,300}?href="([^"<>]{1,300})"[^<>]{0,300}?title="([^"<>]{1,300})"[^<>]{0,200}?>/gi)) {
      if (meta.galleries.length >= MAX_GALLERIES) break;
      const url = absUrl(m[1], ref.url);
      const gref = url ? ebGalleryRef(urlOf(url, EB_HOSTS)) : null;
      const title = clean(m[2], 200);
      // Only her own sets: a set's slug starts with her slug and "by".
      if (!url || !gref || !title || !url.includes(`/pics/${ref.id}-by-`)) continue;
      if (meta.galleries.some((g) => g.url === url)) continue;
      const ahead = html.slice(m.index, m.index + 900);
      const thumb = /<img\b[^<>]{0,400}?\bsrc="([^"<>]{1,400})"/i.exec(ahead)?.[1];
      meta.galleries.push({ title, url, thumb: thumb ? ownImageUrl(thumb, ref.url, EB_IMG_HOSTS) : null });
    }
    return meta;
  },
  gallery: {
    parseUrl(raw) {
      return ebGalleryRef(urlOf(raw, EB_HOSTS));
    },
    parse(html, ref) {
      const canonical = urlOf(canonicalHref(html) ?? '', EB_HOSTS);
      const own = canonical ? ebGalleryRef(canonical) : null;
      if (!own || own.id !== ref.id) return null;
      const title = clean(/<title>([^<]{1,400})<\/title>/i.exec(html)?.[1]?.replace(/\s*\|\s*Erotic Beauties\s*$/i, ''), 300);
      if (!title) return null;
      // The set's pictures at full size, grouped by their content
      // folder: other sets on the page are thumbed only, so the folder
      // carrying /full/ files -- the largest such group -- is this set.
      const groups = new Map<string, Map<number, string>>();
      for (const m of html.matchAll(/https:\/\/cdn\.eroticbeauties\.net\/content\/([a-z0-9_]{3,160})\/full\/([^"'<>\s]{1,200})_(\d{1,3})\.jpg/gi)) {
        const url = ownImageUrl(m[0], ref.url, EB_IMG_HOSTS);
        if (!url) continue;
        if (!groups.has(m[1])) groups.set(m[1], new Map());
        groups.get(m[1])!.set(Number(m[3]), url);
      }
      let best: Map<number, string> | null = null;
      for (const g of groups.values()) if (!best || g.size > best.size) best = g;
      const image_urls = best
        ? [...best.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, u]) => u)
            .slice(0, MAX_GALLERY_IMAGES)
        : [];
      if (!image_urls.length) return null;
      // The model the page links, named as printed; accepted only when
      // the name is the link's own slug.
      const performers: { id: string; name: string }[] = [];
      const link = /<a\s{1,10}href="(?:https:\/\/www\.eroticbeauties\.net)?\/model\/([a-z0-9][a-z0-9-]{0,99})\/"[^<>]{0,200}?>([^<]{1,120})<\/a>/i.exec(html);
      if (link) {
        const name = clean(link[2], 120);
        if (name && slugOfName(name) === link[1].toLowerCase()) performers.push({ id: link[1].toLowerCase(), name });
      }
      return { id: ref.id, url: own.url, title, date: null, image_urls, performers };
    },
  },
  profileUrl: (id) => `https://www.eroticbeauties.net/model/${id}/`,
};

// Eporner: https://www.eporner.com/pornstar/<slug>/ -- a video index per
// performer (some slugs carry a token suffix, kept exactly as printed).
// A video page (/video-<id>/<slug>/) names its cast in its JSON-LD actor
// list and its vit-pornstar info items -- a video whose performer has no
// pornstar page names nobody, and is never guessed from the title. The
// file itself is offered by the page's own /dload/ links in several
// qualities (the JSON-LD contentUrl host refuses server requests, so it
// is not used); a /dload/ fetch redirects to a signed URL on the site's
// CDN family, resolved at download time. A photo gallery
// (/gallery/<id>/<slug>/) lists its pictures as sized thumbs under
// gallery/xG/tb/<id>/ on the CDN; the full size is the same URL without
// the size suffix.
const EP_HOSTS = new Set(['www.eporner.com', 'eporner.com']);
const EP_IMG_HOSTS = new Set(['static-eu-cdn.eporner.com']);
const epSlug = (v: string): string | null => (/^[A-Za-z0-9][A-Za-z0-9-]{1,119}$/.test(v) ? v : null);
function epProfileRef(u: URL | null): WebRef | null {
  const m = u ? /^\/pornstar\/([A-Za-z0-9][A-Za-z0-9-]{1,119})\/?$/.exec(u.pathname) : null;
  const id = m ? epSlug(m[1]) : null;
  return id ? { id, url: `https://www.eporner.com/pornstar/${id}/` } : null;
}
function epSetRef(u: URL | null): WebRef | null {
  if (!u) return null;
  const v = /^\/video-([A-Za-z0-9]{6,20})\/([a-z0-9-]{0,200})\/?$/i.exec(u.pathname);
  if (v) return { id: v[1], url: `https://www.eporner.com/video-${v[1]}/${v[2]}/` };
  const g = /^\/gallery\/([A-Za-z0-9]{6,20})\/([a-z0-9-]{0,200})\/?$/i.exec(u.pathname);
  if (g) return { id: g[1], url: `https://www.eporner.com/gallery/${g[1]}/${g[2]}/` };
  return null;
}
/** The objects a page's JSON-LD blocks carry (roots, arrays and @graph members). */
function epLdObjects(html: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const m of html.matchAll(/<script type="application\/ld\+json">([^<]{1,40000})<\/script>/gi)) {
    try {
      const j: unknown = JSON.parse(m[1]);
      const items = Array.isArray(j) ? j : [j];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        out.push(item as Record<string, unknown>);
        const graph = (item as Record<string, unknown>)['@graph'];
        if (Array.isArray(graph)) for (const g of graph) if (g && typeof g === 'object') out.push(g as Record<string, unknown>);
      }
    } catch {
      // Not JSON: another block may be.
    }
  }
  return out;
}
/** The performers a video or gallery page names, from its own cast markup only. */
function epPerformers(html: string): { id: string; name: string }[] {
  const out: { id: string; name: string }[] = [];
  const push = (slugRaw: string, nameRaw: string | null) => {
    const id = epSlug(slugRaw);
    const name = clean(nameRaw, 120);
    if (id && name && !out.some((p) => p.id === id)) out.push({ id, name });
  };
  for (const obj of epLdObjects(html)) {
    const actors = Array.isArray(obj.actor) ? obj.actor : obj.actor ? [obj.actor] : [];
    for (const a of actors) {
      if (!a || typeof a !== 'object') continue;
      const rec = a as Record<string, unknown>;
      const pm = typeof rec.url === 'string' ? /\/pornstar\/([A-Za-z0-9][A-Za-z0-9-]{1,119})\/?$/.exec(rec.url) : null;
      if (pm) push(pm[1], typeof rec.name === 'string' ? rec.name : null);
    }
  }
  for (const m of html.matchAll(/<li class="vit-pornstar[^"]*">\s*<a\s{1,10}href="\/pornstar\/([A-Za-z0-9][A-Za-z0-9-]{1,119})\/"[^<>]{0,200}?>([^<]{1,120})<\/a>/gi)) {
    push(m[1], m[2]);
  }
  return out;
}
const eporner: WebSourceDef = {
  key: 'eporner',
  label: 'Eporner',
  hosts: EP_HOSTS,
  videoHosts: new Set(['eporner.com']),
  parseUrl(raw) {
    return epProfileRef(urlOf(raw, EP_HOSTS));
  },
  parse(html, ref) {
    const name = h1Of(html);
    if (!name) return null;
    // The page must be this performer's own index: her slug is her
    // name's slug, with or without the site's token suffix.
    const base = slugOfName(name);
    if (!base || (ref.id !== base && !ref.id.startsWith(`${base}-`))) return null;
    const meta = emptyMeta(ref, name);
    for (const m of html.matchAll(/<a\s{1,10}href="(\/video-[A-Za-z0-9]{6,20}\/[a-z0-9-]{1,200}\/)"[^<>]{0,200}?>([\s\S]{0,600}?)<\/a>/gi)) {
      if (meta.galleries.length >= MAX_GALLERIES) break;
      const url = absUrl(m[1], ref.url);
      const img = /<img\b[^<>]{0,600}?>/i.exec(m[2])?.[0];
      const alt = img ? /\balt="([^"<>]{1,300})"/i.exec(img)?.[1] : null;
      const src = img ? (/\bdata-src="([^"<>]{1,400})"/i.exec(img)?.[1] ?? /\bsrc="([^"<>]{1,400})"/i.exec(img)?.[1]) : null;
      const title = clean(alt, 200);
      if (!url || !title || meta.galleries.some((g) => g.url === url)) continue;
      meta.galleries.push({ title, url, thumb: src ? ownImageUrl(src, ref.url, EP_IMG_HOSTS) : null });
    }
    return meta;
  },
  gallery: {
    parseUrl(raw) {
      return epSetRef(urlOf(raw, EP_HOSTS));
    },
    parse(html, ref) {
      const isVideo = ref.url.includes('/video-');
      const canonical = urlOf(canonicalHref(html) ?? '', EP_HOSTS);
      const own = canonical ? epSetRef(canonical) : null;
      if (canonical && (!own || own.id !== ref.id)) return null;
      const performers = epPerformers(html);
      const rawTitle = /<title>([^<]{1,400})<\/title>/i.exec(html)?.[1] ?? '';
      if (isVideo) {
        const ld = epLdObjects(html).find((o) => typeof o.contentUrl === 'string' || o['@type'] === 'VideoObject');
        const title = clean((typeof ld?.name === 'string' ? ld.name : null) ?? rawTitle.replace(/\s*-\s*EPORNER\s*$/i, ''), 300);
        if (!title) return null;
        // The page's own download offers, h264 only (the av1 twins are
        // named in the file name): the largest at or under the video
        // cap, else the smallest there is.
        const offers: { url: string; quality: string; bytes: number }[] = [];
        for (const m of html.matchAll(/<a\s{1,10}href="(\/dload\/([A-Za-z0-9]{6,20})\/(\d{3,4})\/[^"<>]{1,160}?\.mp4)"[^<>]{0,600}?>[^<]{0,120}?MP4 \((\d{3,4})p, h264, ([\d.]+) MB\)/gi)) {
          if (m[2] !== ref.id || m[1].toLowerCase().endsWith('-av1.mp4')) continue;
          offers.push({ url: `https://www.eporner.com${m[1]}`, quality: m[4], bytes: Math.round(parseFloat(m[5]) * 1_000_000) });
        }
        if (!offers.length) return null;
        offers.sort((a, b) => a.bytes - b.bytes);
        const chosen = [...offers].reverse().find((o) => o.bytes <= MAX_VIDEO_BYTES) ?? offers[0];
        const thumb = Array.isArray(ld?.thumbnailUrl) ? ld.thumbnailUrl.find((t: unknown) => typeof t === 'string') : typeof ld?.thumbnailUrl === 'string' ? ld.thumbnailUrl : null;
        const poster = ownImageUrl((thumb as string | null) ?? /<video\b[^<>]{0,400}?\bposter="([^"<>]{1,400})"/i.exec(html)?.[1] ?? '', ref.url, EP_IMG_HOSTS);
        const upload = typeof ld?.uploadDate === 'string' ? /^(\d{4}-\d{2}-\d{2})/.exec(ld.uploadDate)?.[1] : null;
        return {
          id: ref.id,
          url: own?.url ?? ref.url,
          title,
          date: upload ?? null,
          image_urls: [],
          performers,
          video: { url: chosen.url, bytes: chosen.bytes, quality: chosen.quality, poster },
        };
      }
      const title = clean(rawTitle.replace(/\s+Photo Gallery\s*-\s*EPORNER\s*$/i, '').replace(/\s*-\s*EPORNER\s*$/i, ''), 300);
      if (!title) return null;
      // This gallery's pictures: sized thumbs in the folder named by
      // the gallery's id; the full size drops the size suffix. Other
      // galleries' thumbs live under their own ids.
      const image_urls: string[] = [];
      for (const m of html.matchAll(/https:\/\/static-eu-cdn\.eporner\.com\/gallery\/xG\/tb\/([A-Za-z0-9]{6,20})\/(\d{5,12})-([a-z0-9-]{1,80})_\d{2,4}x\d{2,4}\.jpg/gi)) {
        if (m[1] !== ref.id) continue;
        const full = `https://static-eu-cdn.eporner.com/gallery/xG/tb/${m[1]}/${m[2]}-${m[3]}.jpg`;
        if (!image_urls.includes(full)) image_urls.push(full);
        if (image_urls.length >= MAX_GALLERY_IMAGES) break;
      }
      if (!image_urls.length) return null;
      return { id: ref.id, url: own?.url ?? ref.url, title, date: null, image_urls, performers };
    },
  },
  profileUrl: (id) => `https://www.eporner.com/pornstar/${id}/`,
};

// TMDB: https://www.themoviedb.org/person/<id>-<slug>. The page answers a
// plain request, but the site puts a browser check in front of it after a
// few of them, so a page saved in the editor's browser is accepted too.
// With a TMDB credential configured, the official API answers first (the
// loadMeta block below) and the page is only the fallback.
const TMDB_HOSTS = new Set(['www.themoviedb.org', 'themoviedb.org']);
const TMDB_IMG_HOSTS = new Set(['image.tmdb.org', 'media.themoviedb.org']);
const TMDB_SITE_NAMES: Record<string, string> = {
  'imdb.com': 'IMDb',
  'wikidata.org': 'Wikidata',
  'instagram.com': 'Instagram',
  'twitter.com': 'Twitter',
  'x.com': 'Twitter',
  'facebook.com': 'Facebook',
  'tiktok.com': 'TikTok',
  'youtube.com': 'YouTube',
};
function tmdbRef(u: URL | null): WebRef | null {
  const m = u ? /^\/person\/(\d{1,10})(-[^/]{1,200})?\/?$/.exec(u.pathname) : null;
  if (!m) return null;
  // The name after the id is decoration: the site redirects a bare id to it.
  const slug = m[2] && /^-[a-z0-9-]{1,120}$/.test(m[2]) ? m[2] : '';
  return { id: m[1], url: `https://www.themoviedb.org/person/${m[1]}${slug}` };
}
/** The page's schema.org Person block, when it has one (a saved page may not). */
function tmdbPersonLd(html: string): Record<string, unknown> | null {
  for (const m of html.matchAll(/<script type=["']application\/ld\+json["']>([^<]{1,20000})<\/script>/gi)) {
    try {
      const j = JSON.parse(m[1]) as Record<string, unknown>;
      if (j && typeof j === 'object' && j['@type'] === 'Person') return j;
    } catch {
      // Not JSON: another block may be.
    }
  }
  return null;
}
// --- TMDB's official API ------------------------------------------------------
// The site rate-refuses page fetches after a few of them, but TMDB runs a
// free official API that answers the same profile as JSON. With a
// credential configured the adapter reads the API first and falls back to
// the page (and then a saved page) only when the API cannot answer;
// without one, nothing changes. The credential comes from the environment
// only, read at call time like TPDB_API_KEY, and is never logged, stored
// or returned: TMDB_API_KEY is a v3 key (sent as the api_key query
// parameter), TMDB_ACCESS_TOKEN a v4 read token (sent as a Bearer
// header); the token wins when both are set. One request per attach or
// refresh: append_to_response carries the credits and the external ids
// along with the person, so nothing is fetched in parallel or retried.

const tmdbApiKey = (): string | null => String(process.env.TMDB_API_KEY || '').trim() || null;
const tmdbAccessToken = (): string | null => String(process.env.TMDB_ACCESS_TOKEN || '').trim() || null;
export const tmdbApiConfigured = (): boolean => tmdbAccessToken() !== null || tmdbApiKey() !== null;

const TMDB_GENDERS: Record<number, string> = { 1: 'Female', 2: 'Male', 3: 'Non-binary' };

/** A TMDB API person answer (combined_credits and external_ids appended) -> the same WebMeta the page parser builds. */
function tmdbApiMetaOf(person: any, ref: WebRef): WebMeta | null {
  if (!person || typeof person !== 'object') return null;
  const name = clean(person.name, 120);
  if (!name) return null;
  const meta = emptyMeta(ref, name);
  const b = bornOf(clean(person.birthday, 60));
  meta.born = b.born;
  putExtra(meta, 'born_text', b.born ? null : b.bornText);
  meta.birthplace = clean(person.place_of_birth);
  meta.gender = (typeof person.gender === 'number' ? (TMDB_GENDERS[person.gender] ?? null) : null) ?? clean(person.gender, 30);
  if (meta.gender === '-') meta.gender = null;
  const aka: unknown[] = Array.isArray(person.also_known_as) ? person.also_known_as : [];
  meta.aliases = aka
    .map((a) => clean(a, 60))
    .filter((a): a is string => !!a && a !== '-' && a.toLowerCase() !== name.toLowerCase())
    .filter((a, i, list) => list.indexOf(a) === i)
    .slice(0, 20);
  putExtra(meta, 'professions', clean(person.known_for_department));
  meta.bio = clean(typeof person.biography === 'string' ? stripTags(person.biography) : null, 4000);
  const file = /^\/([A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(?:jpe?g|png|webp))$/i.exec(typeof person.profile_path === 'string' ? person.profile_path : '');
  const imgUrl = file ? ownImageUrl(`https://image.tmdb.org/t/p/original/${file[1]}`, ref.url, TMDB_IMG_HOSTS) : null;
  if (imgUrl) {
    meta.image_url = imgUrl;
    meta.image_urls = [imgUrl];
  }
  // Her pages elsewhere: the ids TMDB keeps for her, as site links.
  const ext: Record<string, unknown> = person.external_ids && typeof person.external_ids === 'object' ? person.external_ids : {};
  if (typeof ext.imdb_id === 'string' && /^nm\d{1,10}$/.test(ext.imdb_id)) pushSite(meta, 'IMDb', `https://www.imdb.com/name/${ext.imdb_id}/`);
  if (typeof ext.wikidata_id === 'string' && /^Q\d{1,12}$/.test(ext.wikidata_id)) pushSite(meta, 'Wikidata', `https://www.wikidata.org/wiki/${ext.wikidata_id}`);
  const handle = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v) ? v : null);
  const ig = handle(ext.instagram_id);
  if (ig) pushSite(meta, 'Instagram', `https://www.instagram.com/${ig}`);
  const tw = handle(ext.twitter_id);
  if (tw) pushSite(meta, 'Twitter', `https://twitter.com/${tw}`);
  const fb = handle(ext.facebook_id);
  if (fb) pushSite(meta, 'Facebook', `https://www.facebook.com/${fb}`);
  // Filmography: the websource meta model carries no works list (the
  // works table is written only by ThePornDB's own on-demand fetch), so
  // the credits land the way the page parser stores them -- the count in
  // extras.credits and counts.movies -- plus the best-known titles.
  const cast: any[] = Array.isArray(person.combined_credits?.cast) ? person.combined_credits.cast : [];
  if (cast.length) {
    putExtra(meta, 'credits', String(cast.length));
    meta.counts.movies = cast.length;
    const seen = new Set<string>();
    const titles: string[] = [];
    for (const row of [...cast].sort((x, y) => (Number(y?.popularity) || 0) - (Number(x?.popularity) || 0))) {
      const title = clean(row?.title ?? row?.name, 120);
      if (!title || seen.has(title.toLowerCase())) continue;
      seen.add(title.toLowerCase());
      const year = /^(\d{4})/.exec(String(row?.release_date ?? row?.first_air_date ?? ''))?.[1];
      titles.push(year ? `${title} (${year})` : title);
      if (titles.length >= 8) break;
    }
    putExtra(meta, 'known_for_titles', titles.length ? titles.join(', ') : null);
  }
  return meta;
}

/**
 * One TMDB API request for this profile, mapped onto the page parser's
 * meta; null whenever the API path cannot answer (no credential, a
 * refusal, a body that is not the person), so the caller falls through
 * to the page flow with its own error semantics.
 */
async function tmdbApiMeta(ref: WebRef): Promise<WebMeta | null> {
  const token = tmdbAccessToken();
  const key = token ? null : tmdbApiKey();
  if (!token && !key) return null;
  const { config } = await import('./config.js');
  const url = `${config.tmdbApiBase}/3/person/${ref.id}?append_to_response=combined_credits,external_ids${key ? `&api_key=${encodeURIComponent(key)}` : ''}`;
  let res: Response;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const text = await res.text().catch(() => '');
  if (!text || text.length > MAX_PAGE_BYTES) return null;
  try {
    return tmdbApiMetaOf(JSON.parse(text), ref);
  } catch {
    return null;
  }
}

const tmdb: WebSourceDef = {
  key: 'tmdb',
  label: 'TMDB',
  hosts: TMDB_HOSTS,
  fetchFirst: true,
  loadMeta: tmdbApiMeta,
  parseUrl(raw) {
    return tmdbRef(urlOf(raw, TMDB_HOSTS));
  },
  savedPageMatches(html, ref) {
    const href = canonicalHref(html);
    const own = href ? tmdb.parseUrl(href.replace(/^http:/, 'https:')) : null;
    return !!own && own.id === ref.id;
  },
  parse(html, ref) {
    // Every pattern here is length-bounded: the input may be an upload.
    const ld = tmdbPersonLd(html);
    const title = /<h2 class=["']title["']>\s{0,200}<a\b[^<>]{0,400}\/person\/(\d{1,10})[^<>]{0,400}>([^<>]{1,200})<\/a>/i.exec(html);
    // The heading links the profile itself; a page of another person is not this profile.
    if (title && title[1] !== ref.id) return null;
    const name = clean(typeof ld?.name === 'string' ? ld.name : (title?.[2] ?? ''), 120);
    const factsAt = html.search(/<section class=["']facts["']>/i);
    if (!name || (!ld && factsAt < 0)) return null;
    const meta = emptyMeta(ref, name);
    // Personal Info: each label is a <strong>, its value the text after it.
    const facts = factsAt >= 0 ? html.slice(factsAt, factsAt + 20_000).split(/<\/section>/i)[0] : '';
    const labels = ['Known For', 'Known Credits', 'Gender', 'Adult Actor', 'Birthday', 'Day of Death', 'Place of Birth', 'Also Known As'];
    const f = labelledFields(textLines(facts.replace(/<\/strong>/gi, '\n')), labels, ['Also Known As']);
    const ldBorn = typeof ld?.birthDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(ld.birthDate) ? ld.birthDate : null;
    const b = ldBorn ? { born: ldBorn, bornText: null } : bornOf(first(f, 'birthday'));
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    meta.birthplace = first(f, 'place of birth');
    meta.gender = clean(typeof ld?.gender === 'string' ? ld.gender : first(f, 'gender'), 30);
    if (meta.gender === '-') meta.gender = null;
    meta.aliases = all(f, 'also known as')
      .map((a) => clean(a, 60))
      .filter((a): a is string => !!a && a !== '-' && a.toLowerCase() !== name.toLowerCase())
      .slice(0, 20);
    putExtra(meta, 'professions', first(f, 'known for'));
    const credits = /^\d{1,6}$/.exec(first(f, 'known credits') ?? '')?.[0] ?? null;
    putExtra(meta, 'credits', credits);
    meta.counts.movies = credits ? Number(credits) : null;
    const bio = /<div\b[^<>]{0,100}\bclass=["']biography[^"'<>]{0,40}["'][^<>]{0,100}>([\s\S]{0,20000}?)<\/div>/i.exec(html);
    const bioText = bio ? clean(stripTags(bio[1]), 4000) : null;
    meta.bio = bioText && !/^We don't have a biography for /i.test(bioText) ? bioText : null;
    // Pictures live on the image CDN under one file name per size; take the original.
    const shown = /<img\b[^<>]{0,100}\bclass=["']profile\b[^<>]{0,200}?\bsrc=["']([^"'<>]{1,300})["']/i.exec(html);
    const file = /\/([A-Za-z0-9]{8,60}\.(?:jpe?g|png|webp))$/i.exec(typeof ld?.image === 'string' ? ld.image : (shown?.[1] ?? ''));
    const imgUrl = file ? ownImageUrl(`https://image.tmdb.org/t/p/original/${file[1]}`, ref.url, TMDB_IMG_HOSTS) : null;
    if (imgUrl) {
      meta.image_url = imgUrl;
      meta.image_urls = [imgUrl];
    }
    // Her pages elsewhere: the ids TMDB keeps (IMDb, Wikidata) and the social icons.
    const links: string[] = Array.isArray(ld?.sameAs) ? ld.sameAs.filter((x): x is string => typeof x === 'string').slice(0, 20) : [];
    const socialAt = html.search(/<div class=["']social_links["']>/i);
    if (socialAt >= 0) {
      for (const m of html.slice(socialAt, socialAt + 6000).split(/<h3\b/i)[0].matchAll(/<a\b[^<>]{0,300}\bhref=["'](https:\/\/[^"'<>]{1,300})["']/gi)) links.push(m[1]);
    }
    for (const raw of links) {
      const url = absUrl(raw, ref.url);
      if (!url || !url.startsWith('https://')) continue;
      const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
      if (host.endsWith('themoviedb.org') || host.endsWith('tmdb.org')) continue;
      pushSite(meta, TMDB_SITE_NAMES[host] ?? host, url);
    }
    return meta;
  },
};

// Pornhub: https://www.pornhub.com/pornstar/<slug>, or /model/<slug> for a
// performer who runs her own account. Both are the same kind of page.
const PH_HOSTS = new Set(['www.pornhub.com', 'pornhub.com']);

/** A Pornhub page URL on any language edition, validated like a profile URL. */
function phPageUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !/^(?:www\.|[a-z]{2}\.)?pornhub\.com$/i.test(u.hostname)) return null;
  return u;
}

/**
 * A photo page's main picture: the image in the photo section, else the
 * widest signed variant the page carries. Pornhub signs each size
 * separately, so only a size the page itself offers can be fetched --
 * the main view (575 wide) is the largest anonymous one; the unsigned
 * original answers 403.
 */
function phMainPhoto(html: string): string | null {
  const secAt = html.indexOf('id="photoImageSection"');
  if (secAt >= 0) {
    const src = /<img\b[^<>]{0,300}?\bsrc=["'](https:\/\/[a-z0-9-]+\.phncdn\.com\/[^"'<>]{1,700})["']/i.exec(html.slice(secAt, secAt + 4000))?.[1];
    if (src) return src;
  }
  let best: { w: number; url: string } | null = null;
  for (const m of html.matchAll(/https:\/\/[a-z0-9-]+\.phncdn\.com\/[^"'<> ]*?rs:fit:(\d{2,5}):(\d{2,5})[^"'<> ]*/gi)) {
    const w = Number(m[1]);
    if (!best || w > best.w) best = { w, url: m[0] };
  }
  return best?.url ?? null;
}
const PH_IMG_HOSTS = new Set(['ei.phncdn.com', 'di.phncdn.com', 'ci.phncdn.com']);
const PH_MONTHS: Record<string, string> = { jan: 'January', feb: 'February', mar: 'March', apr: 'April', jun: 'June', jul: 'July', aug: 'August', sep: 'September', oct: 'October', nov: 'November', dec: 'December' };
const pornhub: WebSourceDef = {
  key: 'pornhub',
  label: 'Pornhub',
  hosts: PH_HOSTS,
  // The page carries the whole site menu and a video grid: about 1 MB.
  maxPageBytes: 4 * 1024 * 1024,
  parseUrl(raw) {
    if (typeof raw !== 'string' || raw.length > 2048) return null;
    let u: URL;
    try {
      u = new URL(raw.trim());
    } catch {
      return null;
    }
    // Language editions (de.pornhub.com) show the same profile.
    if (u.protocol !== 'https:' || u.username || u.password || u.port || !/^(?:www\.|[a-z]{2}\.)?pornhub\.com$/i.test(u.hostname)) return null;
    const m = /^\/(pornstar|model)\/([a-z0-9][a-z0-9_-]{0,99})(?:\/(?:videos|photos|about|gifs|clips)?)?\/?$/i.exec(u.pathname);
    if (!m) return null;
    const kind = m[1].toLowerCase();
    const slug = m[2].toLowerCase();
    return { id: kind === 'model' ? `model/${slug}` : slug, url: `https://www.pornhub.com/${kind}/${slug}` };
  },
  parse(html, ref) {
    const h1 = /<h1\b[^<>]{0,200}>\s{0,200}([^<>]{1,200}?)\s{0,200}<\/h1>/i.exec(html);
    const name = h1 ? clean(h1[1], 120) : null;
    // A name that no longer exists answers the pornstar list, which has no profile box.
    if (!name || !/id=["']getAvatar["']|class=["']infoPiece["']/i.test(html)) return null;
    // The site moves a performer between /pornstar/ and /model/; the page says which it is.
    const href = canonicalHref(html);
    const own = href ? pornhub.parseUrl(href.replace(/^http:/, 'https:')) : null;
    const meta = emptyMeta(own ?? ref, name);
    const info = new Map<string, string>();
    for (const m of html.matchAll(/<div class=["']infoPiece["']>\s{0,200}<span>([^<>:]{2,40}):<\/span>\s{0,200}<span\b[^<>]{0,120}>([^<>]{1,400})<\/span>/gi)) {
      const key = m[1].trim().toLowerCase();
      const value = clean(m[2], 300);
      if (value && !info.has(key)) info.set(key, value);
    }
    const get = (key: string): string | null => info.get(key) ?? null;
    // "Jul 15, 1990": the month is abbreviated.
    const bornRaw = (get('born') ?? get('birthday'))?.replace(/^([A-Za-z]{3})\.?\s/, (all0, mon: string) => (PH_MONTHS[mon.toLowerCase()] ? `${PH_MONTHS[mon.toLowerCase()]} ` : all0)) ?? null;
    const b = bornOf(bornRaw);
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    meta.birthplace = get('birth place') ?? get('birthplace');
    meta.nationality = get('background');
    meta.gender = get('gender');
    putExtra(meta, 'ethnicity', get('ethnicity'));
    putExtra(meta, 'hair', get('hair color'));
    putExtra(meta, 'eye', get('eye color'));
    putExtra(meta, 'height', get('height'));
    putExtra(meta, 'weight', get('weight'));
    putExtra(meta, 'measurements', get('measurements'));
    putExtra(meta, 'fake_boobs', get('fake boobs'));
    putExtra(meta, 'tattoos', get('tattoos'));
    putExtra(meta, 'piercings', get('piercings'));
    putExtra(meta, 'sexuality', get('interested in'));
    putExtra(meta, 'years_active', get('career start and end'));
    const stat = (label: string): string | null => new RegExp(`data-title=["']${label}: ([0-9][0-9,]{0,18})["']`, 'i').exec(html)?.[1].replace(/,/g, '') ?? null;
    putExtra(meta, 'followers', stat('Subscribers'));
    const shown = /Showing \d{1,4}-\d{1,4} of (\d{1,6})\b/.exec(html)?.[1] ?? null;
    putExtra(meta, 'videos', shown);
    meta.counts.scenes = shown ? Number(shown) : null;
    const about = /<section class=["']aboutMeSection\b[^<>]{0,100}>\s{0,300}<div class=["']title["']>[^<>]{0,200}<\/div>\s{0,300}<div>([^<>]{1,6000})/i.exec(html) ?? /<div\b[^<>]{0,60}\bitemprop=["']description["'][^<>]{0,60}>([^<>]{1,6000})/i.exec(html);
    meta.bio = about ? clean(about[1], 2000) : null;
    // "Featured in": the channels she appears on.
    const featuredAt = html.search(/<div class=["']featuredIn["']>/i);
    if (featuredAt >= 0) {
      const names = [...html.slice(featuredAt, featuredAt + 8000).split(/<\/div>/i)[0].matchAll(/<a\b[^<>]{0,200}>\s{0,100}([^<>]{1,80}?)\s{0,100}<\/a>/gi)].map((m) => clean(m[1], 60)).filter((s): s is string => !!s);
      meta.studios = [...new Set(names)].slice(0, 80);
    }
    const socialAt = html.search(/<ul class=["']socialList\b/i);
    if (socialAt >= 0) {
      for (const li of html.slice(socialAt, socialAt + 12_000).split(/<\/ul>/i)[0].split(/<li\b/i).slice(1, 20)) {
        const link = /<a\b[^<>]{0,300}\bhref=["'](https:\/\/[^"'<>]{1,300})["']/i.exec(li);
        const label = /class=["']socialText\b[^<>]{0,120}>([^<>]{1,40})<\/span>/i.exec(li);
        // The site prints a TikTok link with its own prefix doubled.
        const url = link ? absUrl(link[1].replace(/^https:\/\/www\.tiktok\.com\/@(?:https?:\/\/)?(?:www\.)?tiktok\.com\/@/i, 'https://www.tiktok.com/@'), ref.url) : null;
        if (url && !/^https:\/\/(?:[a-z0-9-]+\.)?pornhub\.com\//i.test(url)) pushSite(meta, clean(label?.[1] ?? '', 40) ?? new URL(url).hostname.replace(/^www\./, ''), url);
      }
    }
    const pics: string[] = [];
    for (const id of ['getAvatar', 'coverPictureDefault']) {
      const img = new RegExp(`<img\\b[^<>]{0,100}\\bid=["']${id}["'][^<>]{0,100}?\\bsrc=["']([^"'<>]{1,400})["']`, 'i').exec(html);
      const url = img ? ownImageUrl(img[1], ref.url, PH_IMG_HOSTS) : null;
      if (url && !/\/default|pornstars\/default/i.test(url) && !pics.includes(url)) pics.push(url);
    }
    meta.image_url = pics[0] ?? null;
    meta.image_urls = pics;
    // Her own albums: the loader appended her /photos page's album
    // listing (id="ph-own-albums"); the profile page itself lists none.
    const albAt = html.indexOf('id="ph-own-albums"');
    if (albAt >= 0) {
      const seg = html.slice(albAt, albAt + 80_000);
      for (const m of seg.matchAll(/id=["']albumphoto(\d{4,12})["']/gi)) {
        if (meta.galleries.length >= MAX_GALLERIES) break;
        const item = seg.slice(m.index, m.index + 4000);
        const title = clean(/title-album["']>([^<>]{1,200})</i.exec(item)?.[1] ?? '', 200);
        const url = `https://www.pornhub.com/album/${m[1]}`;
        if (!title || meta.galleries.some((g) => g.url === url)) continue;
        const thumb = /data-bkg=["'](https:\/\/[^"'<>]{1,600})["']/i.exec(item)?.[1] ?? null;
        meta.galleries.push({ title, url, thumb });
      }
    }
    return meta;
  },
  // The profile page does not list her albums; her /photos page does.
  // The loader reads both and appends the album listing to the profile
  // page for the parser above; a /photos page that will not load simply
  // leaves the profile without an album list.
  async load(ref) {
    const html = await fetchPage(pornhub, ref);
    try {
      const photos = await fetchPage(pornhub, { id: ref.id, url: `${ref.url}/photos` });
      const at = photos.indexOf('photosAlbumsListing');
      if (at < 0) return html;
      const end = photos.indexOf('</ul>', at);
      if (end < 0) return html;
      return `${html}\n<div id="ph-own-albums">${photos.slice(at, end + 5)}</div>`;
    } catch {
      return html;
    }
  },
  profileUrl: (id) => (id.startsWith('model/') ? `https://www.pornhub.com/model/${id.slice('model/'.length)}` : `https://www.pornhub.com/pornstar/${id}`),
  gallery: {
    // Two page kinds: a photo album (its pictures save as one post) and
    // a video page (its file saves as one post, through yt-dlp).
    parseUrl(raw) {
      const u = phPageUrl(raw);
      if (!u) return null;
      const album = /^\/album\/(\d{4,12})\/?$/i.exec(u.pathname);
      if (album) return { id: `album-${album[1]}`, url: `https://www.pornhub.com/album/${album[1]}` };
      if (u.pathname.toLowerCase() === '/view_video.php') {
        const key = u.searchParams.get('viewkey') ?? '';
        if (/^[a-z0-9]{6,24}$/i.test(key)) return { id: `video-${key.toLowerCase()}`, url: `https://www.pornhub.com/view_video.php?viewkey=${key.toLowerCase()}` };
      }
      return null;
    },
    async load(ref) {
      if (ref.id.startsWith('video-')) return fetchPage(pornhub, ref);
      // An album page lists its photos as thumbnails linking to photo
      // pages; each photo page carries that picture's main view. The
      // loader resolves them (bounded by the standing picture cap) and
      // appends them as plain img tags for the parser.
      const html = await fetchPage(pornhub, ref);
      const ids: string[] = [];
      for (const m of html.matchAll(/photoAlbumListContainer["'] id=["']photo_\d{4,12}_(\d{4,14})["']/gi)) {
        if (!ids.includes(m[1]) && ids.length < MAX_GALLERY_IMAGES) ids.push(m[1]);
      }
      if (!ids.length) {
        for (const m of html.matchAll(/href=["']\/photo\/(\d{4,14})["']/gi)) {
          if (!ids.includes(m[1]) && ids.length < MAX_GALLERY_IMAGES) ids.push(m[1]);
        }
      }
      const imgs: string[] = [];
      for (const pid of ids) {
        try {
          const page = await fetchPage(pornhub, { id: pid, url: `https://www.pornhub.com/photo/${pid}` });
          const src = phMainPhoto(page);
          if (src) imgs.push(`<img class="ph-full" src="${src}">`);
        } catch {
          /* a photo page that will not load is skipped, like a failed picture */
        }
      }
      return `${html}\n<div id="ph-album-full">${imgs.join('\n')}</div>`;
    },
    parse(html, ref) {
      if (ref.id.startsWith('video-')) {
        const title =
          clean(/<meta property="og:title" content="([^"]{1,300})"/i.exec(html)?.[1], 300) ??
          clean(/<h1\b[^<>]{0,160}>(?:\s*<[^<>]{0,60}>)*\s*([^<>]{1,300})<\/h1>/i.exec(html)?.[1], 300);
        if (!title) return null;
        const poster = /<meta property="og:image" content="([^"]{1,700})"/i.exec(html)?.[1] ?? null;
        const performers: { id: string; name: string }[] = [];
        const uwAt = html.indexOf('usernameWrap');
        const up = uwAt >= 0 ? /href="\/(pornstar|model)\/([a-z0-9_-]{1,100})"[^<>]{0,200}?>([^<>]{1,120})<\/a>/i.exec(html.slice(uwAt, uwAt + 3000)) : null;
        if (up) {
          const name = clean(up[3], 120);
          if (name) performers.push({ id: up[1] === 'model' ? `model/${up[2].toLowerCase()}` : up[2].toLowerCase(), name });
        }
        return { id: ref.id, url: ref.url, title, date: null, image_urls: [], video: { url: ref.url, bytes: null, quality: null, poster }, performers };
      }
      const title = clean(
        /<title>([^<]{1,300})<\/title>/i
          .exec(html)?.[1]
          ?.replace(/\s*\|\s*Pornhub\s*$/i, '')
          .replace(/\s+-\s+[^<>]{1,80}['’]s Albums\s*$/i, ''),
        300,
      );
      if (!title) return null;
      const image_urls: string[] = [];
      for (const m of html.matchAll(/<img class="ph-full" src="([^"]{1,700})"/gi)) {
        if (!image_urls.includes(m[1]) && image_urls.length < MAX_GALLERY_IMAGES) image_urls.push(m[1]);
      }
      if (!image_urls.length) return null;
      // The album page names its owner only in the title's tail, with no
      // slug to build a profile from: no performer is guessed, so the
      // import flow asks the editor to pick the profile, as designed.
      return { id: ref.id, url: ref.url, title, date: null, image_urls, performers: [] };
    },
    // A video page links no file: yt-dlp (already in the image, the
    // TikTok pattern) fetches it, capped like every other video import.
    async downloadVideo(page, destAbs) {
      const target0 = page.video?.url;
      if (!target0) return null;
      const { config } = await import('./config.js');
      const { execFile } = await import('node:child_process');
      const { stat, unlink } = await import('node:fs/promises');
      const override = baseOverride('pornhub');
      let target = target0;
      if (override) {
        const u = new URL(target0);
        target = `${override}${u.pathname}${u.search}`;
      }
      try {
        await new Promise<void>((resolve, reject) => {
          execFile(
            config.ytDlpBin,
            ['--no-progress', '--no-warnings', '-f', 'bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b', '-S', 'vcodec:h264', '--merge-output-format', 'mp4', '-o', destAbs, target],
            { timeout: VIDEO_DEADLINE_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
            (err) => (err ? reject(err) : resolve()),
          );
        });
      } catch {
        await unlink(destAbs).catch(() => undefined);
        return null;
      }
      const st = await stat(destAbs).catch(() => null);
      if (!st || !st.size || st.size > MAX_VIDEO_BYTES) {
        await unlink(destAbs).catch(() => undefined);
        return null;
      }
      return st.size;
    },
  },
};

export const WEB_SOURCES: Record<string, WebSourceDef> = {
  iafd,
  boobpedia,
  afdb,
  europornstar,
  pornteengirl,
  eurobabeindex,
  babepedia,
  indexxx,
  pornpics,
  metart,
  metartmagazine,
  auntmia,
  babesandstars,
  iamxxx,
  eroticbeauties,
  eporner,
  tmdb,
  pornhub,
  instagram,
  tiktok,
};

export const WEB_SOURCE_KEYS = Object.keys(WEB_SOURCES);

export function isWebSource(source: string): boolean {
  return Object.prototype.hasOwnProperty.call(WEB_SOURCES, source);
}

export function parseWebUrl(source: string, raw: unknown): WebRef | null {
  const def = WEB_SOURCES[source];
  return def ? def.parseUrl(raw) : null;
}

// --- Fetching -------------------------------------------------------------------

function baseOverride(source: string): string | null {
  const v = process.env[`WEBSRC_${source.toUpperCase()}_BASE`];
  return v ? v.replace(/\/$/, '') : null;
}

async function fetchPage(def: WebSourceDef, ref: WebRef): Promise<string> {
  const override = baseOverride(def.key);
  const target = new URL(def.fetchUrl ? def.fetchUrl(ref) : ref.url);
  let url = override ? `${override}${target.pathname}${target.search}` : target.toString();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'User-Agent': BROWSER_UA, Accept: def.accept ?? 'text/html' },
      });
    } catch {
      throw new WebSourceError('network', `Could not reach ${def.label}`);
    }
    if (res.status === 429) throw new WebSourceError('rate-limited', `${def.label} is rate-limiting requests; try again later`);
    if (res.status === 403 || res.status === 401) {
      throw new WebSourceError('blocked', def.savedPageMatches ? `${def.label} refused the request; open the profile in your browser, save the page and upload the saved file instead` : `${def.label} refused the request`);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || hop === MAX_REDIRECTS) throw new WebSourceError('http', `${def.label} answered HTTP ${res.status}`);
      const next = new URL(loc, url);
      if (!override && !def.hosts.has(next.hostname.toLowerCase())) throw new WebSourceError('blocked', `${def.label} redirected off-site`);
      url = next.toString();
      continue;
    }
    if (!res.ok) throw new WebSourceError('http', `${def.label} answered HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > (def.maxPageBytes ?? MAX_PAGE_BYTES)) throw new WebSourceError('bad-response', `The ${def.label} page is unexpectedly large`);
    return buf.toString('utf8');
  }
  throw new WebSourceError('http', `${def.label} redirected too often`);
}

/** Fetch and parse one performer profile page from a web source. */
export async function getWebPerformer(source: string, rawUrl: string): Promise<WebMeta> {
  const def = WEB_SOURCES[source];
  if (!def) throw new WebSourceError('bad-url', 'Unknown performer source');
  const ref = def.parseUrl(rawUrl);
  if (!ref) throw new WebSourceError('bad-url', `Paste a ${def.label} profile URL`);
  try {
    // An API-backed source answers from its API when it can; anything
    // else falls through to the page flow below, unchanged.
    if (def.loadMeta) {
      const apiMeta = await def.loadMeta(ref).catch(() => null);
      if (apiMeta) return apiMeta;
    }
    const html = def.load ? await def.load(ref) : await fetchPage(def, ref);
    const meta = def.parse(html, ref);
    if (!meta) throw new WebSourceError('bad-response', `No performer profile was found on that ${def.label} page`);
    return meta;
  } catch (e) {
    // Some sources are case-sensitive about the name in the URL while
    // other databases store it lowercased (ThePornDB stores Boobpedia
    // and EuroPornstar links in lowercase, which those sites 404). On a
    // 404, retry once with each name segment capitalised.
    if (!(e instanceof WebSourceError) || e.code !== 'http' || !/404/.test(e.message)) throw e;
    const altId = ref.id.replace(/(^|[_-])([a-z])/g, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
    if (altId === ref.id) throw e;
    const altRef = def.parseUrl(ref.url.replace(ref.id, altId));
    // A source whose URLs are lowercase by rule has no other spelling to try.
    if (!altRef || altRef.url === ref.url) throw e;
    const html = def.load ? await def.load(altRef) : await fetchPage(def, altRef);
    const meta = def.parse(html, altRef);
    if (!meta) throw e;
    return meta;
  }
}

/** True for a source whose picture sets can be downloaded. */
export function hasGalleryDownload(source: string): boolean {
  return !!WEB_SOURCES[source]?.gallery;
}

export function parseWebGalleryUrl(source: string, raw: unknown): WebRef | null {
  return WEB_SOURCES[source]?.gallery?.parseUrl(raw) ?? null;
}

/** Fetch and parse one picture set's own page from a source that offers its sets. */
export async function getWebGallery(source: string, rawUrl: string): Promise<WebGalleryPage> {
  const def = WEB_SOURCES[source];
  if (!def?.gallery) throw new WebSourceError('bad-url', 'This source has no downloadable picture sets');
  const ref = def.gallery.parseUrl(rawUrl);
  if (!ref) throw new WebSourceError('bad-url', `That is not a ${def.label} picture set`);
  const page = def.gallery.parse(def.gallery.load ? await def.gallery.load(ref) : await fetchPage(def, ref), ref);
  if (!page) throw new WebSourceError('bad-response', `No picture set was found on that ${def.label} page`);
  return page;
}

/** The largest video file an import downloads, and how long it may take. */
export const MAX_VIDEO_BYTES = 300 * 1024 * 1024;
const VIDEO_DEADLINE_MS = 8 * 60_000;

/**
 * A set page's video file, streamed to disk (never held in memory): the
 * URL the page offers is fetched at download time and its redirects are
 * followed only while they stay on the source's own hosts or its CDN
 * family (videoHosts) -- Eporner's /dload/ path answers with a redirect
 * to a signed, short-lived URL there. Returns the bytes written, or null
 * when the file refuses, overflows the cap or runs out of time; a
 * partial file is removed.
 */
export async function downloadWebGalleryVideo(source: string, page: WebGalleryPage, destAbs: string): Promise<number | null> {
  const def = WEB_SOURCES[source];
  const video = page.video;
  if (!def || !video) return null;
  // A source whose file no page links directly (Pornhub) fetches it with
  // its own downloader instead of the streamed fetch below.
  if (def.gallery?.downloadVideo) return def.gallery.downloadVideo(page, destAbs);
  const start = urlOf(video.url, def.hosts);
  if (!start) return null;
  const override = baseOverride(source);
  let url = override ? `${override}${start.pathname}` : start.toString();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), VIDEO_DEADLINE_MS);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(url, {
        redirect: 'manual',
        signal: ctl.signal,
        headers: { 'User-Agent': BROWSER_UA, Accept: '*/*', Referer: page.url },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc || hop === MAX_REDIRECTS) return null;
        const next = new URL(loc, url);
        if (!override) {
          const host = next.hostname.toLowerCase();
          const ok = def.hosts.has(host) || [...(def.videoHosts ?? [])].some((d) => host === d || host.endsWith(`.${d}`));
          if (!ok) return null;
        }
        url = next.toString();
        continue;
      }
      if (!res.ok || !res.body) return null;
      const stated = Number(res.headers.get('content-length'));
      if (Number.isFinite(stated) && stated > MAX_VIDEO_BYTES) return null;
      let bytes = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > MAX_VIDEO_BYTES) cb(new Error('video over the size cap'));
          else cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), counter, createWriteStream(destAbs));
      return bytes;
    }
    return null;
  } catch {
    await unlink(destAbs).catch(() => undefined);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One picture of a set, as bytes; null when it will not download. The URL
 * came out of the set's page already bound to the source's picture hosts.
 */
export async function getWebGalleryImage(source: string, url: string): Promise<Buffer | null> {
  const override = baseOverride(source);
  const target = new URL(url);
  try {
    if (override) return await fetchPerformerImage(`${override}${target.pathname}`, { timeoutMs: 30_000 });
    // A set whose pictures sit outside the source's own hosts (the
    // hosted-TGP galleries) fetches them through its own guarded fetch.
    const own = WEB_SOURCES[source]?.gallery?.imageFetch;
    if (own) return await own(url);
    return await fetchPerformerImage(url, { timeoutMs: 30_000 });
  } catch {
    return null;
  }
}

/** True when the source can be read from a page saved in the editor's browser. */
/** True for a saved-page source whose pictures come out of the saved file. */
export function takesSavedImages(source: string): boolean {
  return !!WEB_SOURCES[source]?.savedPageMatches && !!WEB_SOURCES[source]?.savedImages;
}

export function acceptsSavedPage(source: string): boolean {
  return !!WEB_SOURCES[source]?.savedPageMatches;
}

/** True when the source is only ever read from a saved page (it is not tried with a request first). */
export function savedPageOnly(source: string): boolean {
  return acceptsSavedPage(source) && !WEB_SOURCES[source]?.fetchFirst;
}

/**
 * Parse a profile page the editor saved in their own browser, for a source
 * that refuses server requests. Nothing is fetched here; the page must
 * name the pasted profile as its own canonical URL, so a page saved from
 * another profile is never stored under this one.
 */
export function parseSavedPage(source: string, rawUrl: string, html: unknown): WebMeta {
  const def = WEB_SOURCES[source];
  if (!def) throw new WebSourceError('bad-url', 'Unknown performer source');
  if (!def.savedPageMatches) throw new WebSourceError('bad-url', `${def.label} is fetched directly; no saved page is needed`);
  const ref = def.parseUrl(rawUrl);
  if (!ref) throw new WebSourceError('bad-url', `Paste a ${def.label} profile URL`);
  if (typeof html !== 'string' || !html.trim()) throw new WebSourceError('bad-response', 'The saved page is empty');
  if (html.length > (def.maxPageBytes ?? MAX_PAGE_BYTES)) throw new WebSourceError('bad-response', 'The saved page is unexpectedly large');
  if (!def.savedPageMatches(html, ref)) throw new WebSourceError('bad-response', `The saved page is not the ${def.label} page of that profile URL`);
  const meta = def.parse(html, ref);
  if (!meta) throw new WebSourceError('bad-response', `No performer profile was found on that ${def.label} page`);
  return meta;
}
