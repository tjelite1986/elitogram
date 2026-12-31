import { config } from './config.js';

/**
 * TheNude (thenude.com) performer metadata: the second performer source,
 * for performers ThePornDB does not carry.
 *
 * TheNude has no API: a profile is a plain HTML page with labelled fields
 * (https://www.thenude.com/<Name>_<numericId>.htm). The user pastes that
 * URL; the server validates it strictly, fetches the page itself and
 * parses the labels. Nothing is hotlinked -- picture URLs found on the
 * page go through the same local caching as TPDB pictures
 * (server/media/performerImages.ts) before anything is shown.
 *
 * Honesty rules, mirroring tpdb.ts: every field is optional and only
 * stored when the page actually carries it (blank labels stay empty);
 * a partial birth date ("July 1985") is stored as text in extras
 * (born_text) and the exact `born` column stays empty -- no day is ever
 * invented. A 429 or a block stops the fetch; nothing is retried in a
 * loop. Redirects are followed only while they stay on the fetched host.
 */

const TIMEOUT_MS = 15_000;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

export class ThenudeError extends Error {
  constructor(
    public code: 'bad-url' | 'rate-limited' | 'blocked' | 'http' | 'network' | 'bad-response',
    message: string,
  ) {
    super(message);
    this.name = 'ThenudeError';
  }
}

const THENUDE_HOSTS = new Set(['www.thenude.com', 'thenude.com']);

export interface ThenudeRef {
  /** Numeric performer id from the URL path. */
  id: string;
  /** Canonical profile URL, always on www.thenude.com. */
  url: string;
}

/**
 * Strict profile-URL validation: https only, the thenude.com hosts only,
 * and a /<Name>_<numericId>.htm path only (the name may be empty:
 * /_<numericId>.htm). Anything else is refused
 * before any fetch happens.
 */
export function parseThenudeUrl(raw: unknown): ThenudeRef | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (!THENUDE_HOSTS.has(u.hostname.toLowerCase())) return null;
  // TheNude's canonical profile URLs carry the performer's full name with
  // literal spaces ("Veronica da Souza_50.htm"), which arrive %20-encoded in
  // the pathname; single-word names (Eufrat_3278.htm) are the simple case.
  let path = u.pathname;
  try {
    path = decodeURIComponent(u.pathname);
  } catch {
    return null;
  }
  // The name part is decoration: TheNude serves the same profile for the id
  // alone, and links some profiles that way (https://www.thenude.com/_8581.htm).
  const m = /^\/((?:[A-Za-z0-9][A-Za-z0-9.' -]*)?)_(\d+)\.htm$/.exec(path);
  if (!m) return null;
  return { id: m[2], url: `https://www.thenude.com/${encodeURIComponent(m[1])}_${m[2]}.htm` };
}

// --- HTML helpers -------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&raquo;': '»',
  '&laquo;': '«',
};
function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_m, n: string) => {
      const code = Number(n);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
    })
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? ' ');
}

const clean = (v: unknown, max = 300): string | null => {
  const s = typeof v === 'string' ? decodeEntities(v).replace(/\s+/g, ' ').trim() : '';
  return s ? s.slice(0, max) : null;
};

/** Page HTML -> plain text lines (block tags become line breaks). */
function textLines(html: string): string[] {
  const noScripts = html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ');
  const withBreaks = noScripts
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|td|th|h[1-6]|section|article)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ');
  return decodeEntities(withBreaks)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

const LABELS = [
  'AKA',
  'Born',
  'Birthplace',
  'Ethnicity',
  'Measurements',
  'Body Type',
  'Breasts',
  'Height',
  'Weight',
  'Hair Colour',
  'Hair Color',
  'Eye Colour',
  'Eye Color',
  'Tattoos',
  'Piercings',
  'First Seen',
  'Last Seen',
  'Activities',
  'Tags',
  'ICGID',
  'Ranking',
  'Favourite of',
  'Official Site',
];
const LABEL_RE = new RegExp(`^(${LABELS.map((l) => l.replace(/ /g, '\\s+')).join('|')})\\s*:\\s*(.*)$`, 'i');
const labelKey = (label: string): string => label.toLowerCase().replace(/\s+/g, ' ');

/** Labelled profile fields: label -> value (continuation lines joined). */
function labelledFields(lines: string[]): Map<string, string> {
  const out = new Map<string, string>();
  let current: string | null = null;
  for (const line of lines) {
    const m = LABEL_RE.exec(line);
    if (m) {
      current = labelKey(m[1]);
      if (!out.has(current)) out.set(current, m[2].trim());
      else if (m[2].trim()) out.set(current, `${out.get(current)} ${m[2].trim()}`.trim());
      continue;
    }
    // A value may wrap onto the next line; headings and list sections end it.
    if (current && line.length <= 300 && !/^(home|model pages|most popular|web links|other links|appears with)\b/i.test(line)) {
      const prev = out.get(current) || '';
      // Only AKA lists and tag lists plausibly wrap; keep the rest single-line.
      if ((current === 'aka' || current === 'tags' || current === 'activities') && prev) {
        out.set(current, `${prev} ${line}`.trim());
      } else {
        current = null;
      }
    } else {
      current = null;
    }
  }
  return out;
}

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

/**
 * A birth date as the page states it. A full date becomes ISO (born);
 * a month + year stays text only (born_text) -- the day is never guessed.
 */
function bornOf(raw: string | null): { born: string | null; bornText: string | null } {
  if (!raw) return { born: null, bornText: null };
  const text = raw.slice(0, 60);
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) return { born: `${iso[1]}-${iso[2]}-${iso[3]}`, bornText: text };
  const dmy = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/.exec(text) || /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(text);
  if (dmy) {
    const a = MONTHS[(dmy[1].length > 2 ? dmy[2] : dmy[1]).toLowerCase()];
    const day = Number(dmy[1].length > 2 ? dmy[1] : dmy[2]);
    const year = dmy[3];
    if (a && day >= 1 && day <= 31) return { born: `${year}-${String(a).padStart(2, '0')}-${String(day).padStart(2, '0')}`, bornText: text };
  }
  return { born: null, bornText: text };
}

// Picture URLs worth caching: https anywhere (the cache step re-checks
// bytes), http only on a loopback stub, as in tpdb.ts/performerImages.ts.
function imageUrlOf(raw: string, base: URL): string | null {
  try {
    const u = new URL(raw, base);
    if (u.username || u.password) return null;
    if (u.protocol === 'https:' && u.hostname) return u.toString();
    if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) return u.toString();
    return null;
  } catch {
    return null;
  }
}

/** True for a TheNude picture URL that is page decoration rather than a picture of the model. */
export function isSiteChromeImage(url: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return true;
  }
  return /\/templates\//i.test(pathname) || /\.(png|gif)$/i.test(pathname);
}

function imageUrlsOf(html: string, pageUrl: URL): string[] {
  const out: string[] = [];
  const push = (raw: string | null | undefined) => {
    if (!raw) return;
    const url = imageUrlOf(raw.trim(), pageUrl);
    if (!url || out.includes(url)) return;
    if (/\.(jpe?g|png|webp|gif|avif)(\?|#|$)/i.test(url) === false && !url.includes('/img/')) return;
    if (/(logo|icon|sprite|blank|pixel|spacer|banner|button)/i.test(url)) return;
    // Site chrome, not the model: the template's own graphics (the strap
    // line, which used to become the poster) and every PNG/GIF on the page
    // (country flags, rank medals, RTA and safe-browsing badges). The
    // model's pictures are JPEGs under /models/.
    if (isSiteChromeImage(url)) return;
    out.push(url);
  };
  const og = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html) || /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i.exec(html);
  if (og) push(og[1]);
  for (const m of html.matchAll(/<img[^>]+(?:src|data-src)=["']([^"']+)["']/gi)) push(m[1]);
  return out.slice(0, 24);
}

const BIO_SOURCES = ['THENUDE', 'METART', 'BRAZZERS', 'GIRLFOLIO', 'CZECHCASTING', 'DORCEL', 'BARELIST'];

/** Quoted per-source biographies; the THENUDE one wins, else the first. */
function bioOf(text: string): string | null {
  const found: { source: string; bio: string }[] = [];
  for (const src of BIO_SOURCES) {
    const re = new RegExp(`${src}\\s*(?:biography)?\\s*:?\\s*[\\u201C"]([^\\u201D"]{30,4000})[\\u201D"]`, 'i');
    const m = re.exec(text);
    if (m) found.push({ source: src, bio: m[1].replace(/\s+/g, ' ').trim() });
  }
  if (!found.length) return null;
  const own = found.find((f) => f.source === 'THENUDE');
  return clean(own ? own.bio : found[0].bio, 4000);
}

/** Studio/site names from the "Model Pages" list: "METART (Eufrat A)" -> "METART". */
function studiosOf(lines: string[]): string[] {
  const out: string[] = [];
  let inList = false;
  for (const line of lines) {
    if (/model pages/i.test(line) && line.length < 80) {
      inList = true;
      continue;
    }
    if (!inList) continue;
    if (/^(most popular|web links|other links|appears with|galleries)/i.test(line)) break;
    const m = /^([A-Za-z0-9][A-Za-z0-9 .&'-]{1,60})\s*\(/.exec(line);
    if (m) {
      const name = m[1].trim();
      if (name && !out.includes(name)) out.push(name);
      if (out.length >= 60) break;
    }
  }
  return out;
}

export interface ThenudeMeta {
  source_id: string;
  source_url: string;
  name: string;
  image_url: string | null;
  bio: string | null;
  /** Full ISO date only when the page states one; partial dates stay in extras.born_text. */
  born: string | null;
  birthplace: string | null;
  aliases: string[];
  extras: Record<string, string>;
  sites: { name: string; url: string }[];
  studios: string[];
  counts: { scenes: number | null; movies: number | null };
  image_urls: string[];
}

/** One profile page's HTML -> the stored metadata shape, or null without a name. */
export function parseThenudeHtml(html: string, ref: ThenudeRef): ThenudeMeta | null {
  if (typeof html !== 'string' || !html) return null;
  const lines = textLines(html);
  const fields = labelledFields(lines);
  const get = (key: string): string | null => clean(fields.get(key) ?? null, 500);

  // Name: breadcrumb ("'E' Models » Eufrat"), then <h1>, then <title>.
  let name: string | null = null;
  const crumb = lines.find((l) => /models\s*»/i.test(l));
  if (crumb) name = clean(crumb.split('»').pop(), 200);
  if (!name) {
    const h1 = /<h1[^>]*>([\s\S]{0,300}?)<\/h1>/i.exec(html);
    if (h1) name = clean(h1[1].replace(/<[^>]*>/g, ' '), 200);
  }
  if (!name) {
    const title = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(html);
    const m = title && /^(.+?)\s+(?:nude|aka)\b/i.exec(decodeEntities(title[1].replace(/<[^>]*>/g, ' ')));
    if (m) name = clean(m[1], 200);
  }
  if (!name) return null;

  const { born, bornText } = bornOf(get('born'));
  const extras: Record<string, string> = {};
  const set = (key: string, v: string | null) => {
    if (v) extras[key] = v;
  };
  if (born) set('birthday', born);
  set('born_text', bornText);
  set('birthplace', get('birthplace'));
  set('ethnicity', get('ethnicity'));
  const measurements = get('measurements');
  set('measurements', measurements);
  const heightRaw = get('height');
  set('height', heightRaw ? heightRaw.split(',')[0].trim().slice(0, 60) : null);
  set('weight', get('weight'));
  set('hair', get('hair colour') || get('hair color'));
  set('eye', get('eye colour') || get('eye color'));
  set('tattoos', get('tattoos'));
  set('piercings', get('piercings'));
  set('body_type', get('body type'));
  const breasts = get('breasts');
  set('breasts', breasts);
  if (breasts && /\(real\)/i.test(breasts)) set('fake_boobs', 'No');
  if (breasts && /\(fake\)/i.test(breasts)) set('fake_boobs', 'Yes');
  set('first_seen', get('first seen'));
  set('last_seen', get('last seen'));
  set('activities', get('activities'));
  set('tags', get('tags'));
  set('icgid', get('icgid'));
  const ranking = get('ranking');
  set('ranking', ranking ? ranking.replace(/^#/, '').split(/\s/)[0] : null);
  const favourites = get('favourite of');
  set('favourites', favourites ? favourites.replace(/\s*members?\s*$/i, '') : null);

  const flat = lines.join(' ');
  const countsMatch = /(\d[\d,]*)\s+covers,\s*(\d[\d,]*)\s+photosets?\s+and\s+(\d[\d,]*)\s+videos/i.exec(flat);
  if (countsMatch) {
    set('covers', countsMatch[1]);
    set('photosets', countsMatch[2]);
    set('videos', countsMatch[3]);
  }

  const aliasesRaw = get('aka');
  const aliases = aliasesRaw
    ? [...new Set(aliasesRaw.split(',').map((a) => a.trim()).filter((a) => a && a.toLowerCase() !== name!.toLowerCase()))].slice(0, 40)
    : [];

  let pageUrl: URL;
  try {
    pageUrl = new URL(ref.url);
  } catch {
    return null;
  }
  const image_urls = imageUrlsOf(html, pageUrl);

  return {
    source_id: ref.id,
    source_url: ref.url,
    name,
    image_url: image_urls[0] ?? null,
    bio: bioOf(flat),
    born,
    birthplace: get('birthplace'),
    aliases,
    extras,
    sites: [],
    studios: studiosOf(lines),
    counts: { scenes: null, movies: null },
    image_urls,
  };
}

// --- Shared favourites lists ----------------------------------------------------
// A shared favourites list (index.php?page=favourites&action=shared&
// member_id=<n>) loads without a login and carries a table of models
// with Born / Birthplace columns -- Born often as an exact DD-MM-YYYY
// where the profile page itself only states a month and year. The list
// is used ONLY to enrich performer links that already exist (see the
// enrichment routes in routes/creators.ts); it never creates profiles.

export interface ThenudeFavouritesRef {
  member_id: string;
  url: string;
}

/** Strict shared-favourites URL validation, same style as profile URLs. */
export function parseThenudeFavouritesUrl(raw: unknown): ThenudeFavouritesRef | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (!THENUDE_HOSTS.has(u.hostname.toLowerCase())) return null;
  if (u.pathname !== '/index.php') return null;
  const memberId = u.searchParams.get('member_id') || '';
  if (u.searchParams.get('page') !== 'favourites' || u.searchParams.get('action') !== 'shared' || !/^\d+$/.test(memberId)) return null;
  return { member_id: memberId, url: `https://www.thenude.com/index.php?page=favourites&action=shared&member_id=${memberId}` };
}

export interface ThenudeFavouriteRow {
  name: string;
  /** Exact ISO date when the row states DD-MM-YYYY, else null. */
  born: string | null;
  /** The stated year, also when the day/month are unknown ('??-??-1994'). */
  born_year: number | null;
  birthplace: string | null;
}

function bornCellOf(raw: string | null): { born: string | null; born_year: number | null } {
  if (!raw) return { born: null, born_year: null };
  const m = /^(\d{2}|\?\?)-(\d{2}|\?\?)-(\d{4})$/.exec(raw.trim());
  if (!m) return { born: null, born_year: null };
  const year = Number(m[3]);
  if (m[1] === '??' || m[2] === '??') return { born: null, born_year: year };
  const day = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return { born: null, born_year: year };
  return { born: `${m[3]}-${m[2]}-${m[1]}`, born_year: year };
}

/** The favourites table -> rows. Header and malformed rows are skipped. */
export function parseThenudeFavouritesHtml(html: string): ThenudeFavouriteRow[] {
  const out: ThenudeFavouriteRow[] = [];
  if (typeof html !== 'string' || !html) return out;
  for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => clean(c[1].replace(/<[^>]*>/g, ' '), 300));
    if (cells.length < 3) continue;
    const name = cells[0];
    if (!name || /^model name$/i.test(name)) continue;
    const { born, born_year } = bornCellOf(cells[1]);
    out.push({ name, born, born_year, birthplace: cells[2] || null });
    if (out.length >= 2000) break;
  }
  return out;
}

// --- Fetching -------------------------------------------------------------------

export interface ThenudeProvider {
  getPerformerByUrl(rawUrl: string): Promise<ThenudeMeta>;
  getFavourites(rawUrl: string): Promise<ThenudeFavouriteRow[]>;
}

export function createThenudeProvider({
  fetchImpl = fetch,
  baseUrl = config.thenudeBase,
  timeoutMs = TIMEOUT_MS,
}: { fetchImpl?: typeof fetch; baseUrl?: string; timeoutMs?: number } = {}): ThenudeProvider {
  // One page fetch with the package's safety rules: timeout, size cap,
  // no retry loop, and redirects only while they stay on the fetched host.
  async function fetchHtml(start: URL): Promise<string> {
    let url = start;
    let res: Response | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      try {
        res = await fetchImpl(url.toString(), {
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          headers: { 'User-Agent': 'Elitogram performer metadata', Accept: 'text/html' },
        });
      } catch (e: any) {
        const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
        throw new ThenudeError('network', timedOut ? 'TheNude did not answer in time' : 'TheNude could not be reached');
      }
      if (res.status === 429) throw new ThenudeError('rate-limited', 'TheNude rate limit reached; wait a while before trying again');
      if (res.status === 401 || res.status === 403) throw new ThenudeError('blocked', 'TheNude refused the request');
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc || hop === MAX_REDIRECTS) throw new ThenudeError('http', `TheNude answered HTTP ${res.status}`);
        const next = new URL(loc, url);
        // Redirects stay on the host being fetched -- never off-site.
        if (next.host !== url.host || next.username || next.password) {
          throw new ThenudeError('bad-response', 'TheNude redirected off its own site; refusing to follow');
        }
        url = next;
        continue;
      }
      break;
    }
    if (!res) throw new ThenudeError('network', 'TheNude could not be reached');
    if (!res.ok) throw new ThenudeError('http', `TheNude answered HTTP ${res.status}`);
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > MAX_PAGE_BYTES) throw new ThenudeError('bad-response', 'The TheNude page is unexpectedly large');
    const html = await res.text();
    if (html.length > MAX_PAGE_BYTES) throw new ThenudeError('bad-response', 'The TheNude page is unexpectedly large');
    return html;
  }

  return {
    async getPerformerByUrl(rawUrl: string): Promise<ThenudeMeta> {
      const ref = parseThenudeUrl(rawUrl);
      if (!ref) throw new ThenudeError('bad-url', 'That is not a TheNude profile URL (expected https://www.thenude.com/<Name>_<id>.htm)');
      // The validated path is fetched from the configured base (the real
      // site in production; THENUDE_BASE exists so tests can use a stub).
      const page = new URL(ref.url);
      const html = await fetchHtml(new URL(page.pathname, new URL(baseUrl)));
      const meta = parseThenudeHtml(html, ref);
      if (!meta) throw new ThenudeError('bad-response', 'No performer name could be read from that TheNude page');
      return meta;
    },
    async getFavourites(rawUrl: string): Promise<ThenudeFavouriteRow[]> {
      const ref = parseThenudeFavouritesUrl(rawUrl);
      if (!ref) throw new ThenudeError('bad-url', 'That is not a shared TheNude favourites URL (expected index.php?page=favourites&action=shared&member_id=<n>)');
      const page = new URL(ref.url);
      const html = await fetchHtml(new URL(`${page.pathname}${page.search}`, new URL(baseUrl)));
      const rows = parseThenudeFavouritesHtml(html);
      if (!rows.length) throw new ThenudeError('bad-response', 'No model rows could be read from that favourites list');
      return rows;
    },
  };
}

export const thenude = createThenudeProvider();
// --- Covers ---------------------------------------------------------------------
// A performer's covers list (the #covers section of the profile page)
// collects the magazine/site covers she appears on. Each downloadable
// cover links to a cover page on thenude.com carrying the full cover
// picture plus exactly 15 numbered gallery previews -- a sample of the
// studio set, never the whole set (the item's "N images" is the studio
// set size). Some items (EROUTIQUE) have no cover page at all, only an
// external "View the set" link and a placeholder thumbnail; those are
// listed as unavailable and are never downloaded.

export interface ThenudeCoverItem {
  /** Numeric cover id from the cover-page URL; null for unavailable items. */
  cover_id: string | null;
  /** Canonical cover-page URL on www.thenude.com; null when unavailable. */
  cover_url: string | null;
  title: string;
  studio: string | null;
  /** The date as stated ("4 July 2026") and as ISO when it parses. */
  date_text: string | null;
  date: string | null;
  /** The studio set size as stated ("87 images"), NOT what TheNude hosts. */
  set_count: number | null;
  alias: string | null;
  photographer: string | null;
  /** List thumbnail URL (a /thumbs/ file), null when the item has none. */
  thumb_url: string | null;
  /** Full cover picture URL: the thumbnail URL without /thumbs/. */
  cover_image_url: string | null;
  downloadable: boolean;
}

export interface ThenudeCoverRef {
  id: string;
  studio: string;
  url: string;
}

const COVER_PATH_RE = /^\/cover\/([a-z0-9][a-z0-9-]*)\/(\d+)\/([a-z0-9][a-z0-9-]*)\/?$/;

/** Strict cover-page URL validation, same style as the profile URLs. */
export function parseThenudeCoverUrl(raw: unknown): ThenudeCoverRef | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (!THENUDE_HOSTS.has(u.hostname.toLowerCase())) return null;
  const m = COVER_PATH_RE.exec(u.pathname);
  if (!m) return null;
  return { id: m[2], studio: m[1], url: `https://www.thenude.com/cover/${m[1]}/${m[2]}/${m[3]}` };
}

/** A /thumbs/ file URL -> the full-size file beside it. */
export function fullSizeUrl(thumbUrl: string): string {
  return thumbUrl.replace('/thumbs/', '/');
}

function dateOfText(text: string | null): { date_text: string | null; date: string | null } {
  if (!text) return { date_text: null, date: null };
  const m = /(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})/i.exec(text);
  if (!m) return { date_text: null, date: null };
  const month = MONTHS[m[2].toLowerCase()];
  const day = Number(m[1]);
  if (!month || day < 1 || day > 31) return { date_text: m[0], date: null };
  return { date_text: m[0], date: `${m[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
}

// TheNude's raw covers HTML leaves some <img> tags unterminated (no closing
// '>' before the surrounding </a>), so after removing complete tags an
// unterminated trailing tag has to be dropped too, or the raw tag text
// survives as if it were page text.
const stripTags = (html: string): string =>
  decodeEntities(html.replace(/<[^>]*>/g, ' ').replace(/<[a-zA-Z!/][^>]*$/, ' ')).replace(/\s+/g, ' ').trim();

/**
 * One page of the covers list -> its items. Downloadable items come from
 * their /cover/<studio>/<id>/<slug> links (thumbnail, title link and the
 * Gallery button all point there); placeholder items (hc_warning_thumb,
 * no cover link) are returned with downloadable=false.
 */
export function parseThenudeCoversHtml(html: string, pageUrl: URL): { items: ThenudeCoverItem[]; total_pages: number } {
  const items: ThenudeCoverItem[] = [];
  if (typeof html !== 'string' || !html) return { items, total_pages: 1 };

  let total = 1;
  for (const m of html.matchAll(/page_nr=(\d+)/g)) total = Math.max(total, Number(m[1]));

  // Group every cover anchor by cover id, keeping page order. On the live
  // pages the thumbnail anchor's only content is an (unterminated) <img>; the
  // real title sits in the anchor's title attribute and in the img's alt
  // attribute ("Eufrat & Hene in Giocare gallery from ERROTICA-ARCHIVES by
  // Erro"), so all three are title candidates, ahead of the anchor text.
  const groups = new Map<string, { ref: ThenudeCoverRef; firstIdx: number; titles: string[] }>();
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(anchorRe)) {
    const href = /href=["']([^"']+)["']/i.exec(m[1]);
    if (!href) continue;
    let abs: URL;
    try {
      abs = new URL(href[1], pageUrl);
    } catch {
      continue;
    }
    const cm = COVER_PATH_RE.exec(abs.pathname);
    if (!cm) continue;
    const id = cm[2];
    let g = groups.get(id);
    if (!g) {
      g = { ref: { id, studio: cm[1], url: `https://www.thenude.com/cover/${cm[1]}/${cm[2]}/${cm[3]}` }, firstIdx: m.index ?? 0, titles: [] };
      groups.set(id, g);
    }
    const titleAttr = /title=["']([^"']*)["']/i.exec(m[1]);
    if (titleAttr) {
      const t = stripTags(titleAttr[1]);
      if (t) g.titles.push(t);
    }
    const altAttr = /alt=["']([^"']*)["']/i.exec(m[2]);
    if (altAttr) {
      const t = stripTags(altAttr[1]);
      if (t) g.titles.push(t);
    }
    const text = stripTags(m[2]);
    if (text) g.titles.push(text);
  }
  const ordered = [...groups.values()].sort((a, b) => a.firstIdx - b.firstIdx);

  ordered.forEach((g, i) => {
    const end = i + 1 < ordered.length ? ordered[i + 1].firstIdx : Math.min(html.length, g.firstIdx + 6000);
    const windowHtml = html.slice(g.firstIdx, end);
    const text = stripTags(windowHtml);
    const title = g.titles.filter((t) => t.length > 10).sort((a, b) => b.length - a.length)[0] || g.titles[0] || 'Cover';
    const imgMatch = /<img[^>]+(?:src|data-src)=["']([^"']+)["']/i.exec(windowHtml);
    let thumbUrl: string | null = null;
    if (imgMatch) {
      try {
        thumbUrl = new URL(imgMatch[1], pageUrl).toString();
      } catch {
        thumbUrl = null;
      }
    }
    const placeholder = !!thumbUrl && thumbUrl.includes('hc_warning_thumb');
    const { date_text, date } = dateOfText(text);
    const countMatch = /(\d[\d,]*)\s+images/i.exec(text);
    const studioMatch = /\bfrom\s+(.+?)(?:\s+by\s+|\s*$)/i.exec(title);
    const byMatch = /\bby\s+(.+?)\.?\s*$/i.exec(title);
    const aliasMatch = /\bas\s+([A-Z][A-Za-z0-9 .'&-]{1,50}?)(?:\s+in\b|\s*$)/.exec(text);
    items.push({
      cover_id: g.ref.id,
      cover_url: g.ref.url,
      title: clean(title, 300) || 'Cover',
      studio: clean(studioMatch ? studioMatch[1] : g.ref.studio.toUpperCase(), 120),
      date_text,
      date,
      set_count: countMatch ? Number(countMatch[1].replace(/,/g, '')) : null,
      alias: aliasMatch ? clean(aliasMatch[1], 120) : null,
      photographer: byMatch ? clean(byMatch[1], 120) : null,
      thumb_url: placeholder ? null : thumbUrl,
      cover_image_url: !placeholder && thumbUrl ? fullSizeUrl(thumbUrl) : null,
      downloadable: !placeholder,
    });
  });

  // Placeholder items: a warning thumbnail with no cover link anywhere.
  for (const m of html.matchAll(/hc_warning_thumb\.png/g)) {
    const idx = m.index ?? 0;
    const before = html.slice(Math.max(0, idx - 1500), idx);
    const anchors = [...before.matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
    const last = anchors[anchors.length - 1];
    let titleText = last ? stripTags(last[2]) : '';
    if (titleText.length <= 10) {
      const ahead = [...html.slice(idx, idx + 1200).matchAll(/<a[^>]+href=["'][^"']+["'][^>]*>([\s\S]*?)<\/a>/gi)];
      const withText = ahead.map((a) => stripTags(a[1])).find((t) => t.length > 10);
      if (withText) titleText = withText;
    }
    const after = stripTags(html.slice(idx, idx + 800));
    const studioMatch = /\b(EROUTIQUE|[A-Z][A-Z0-9-]{2,30})\b/.exec(after);
    items.push({
      cover_id: null,
      cover_url: null,
      title: clean(titleText.length > 10 ? titleText : 'Cover (external set)', 300) || 'Cover (external set)',
      studio: studioMatch ? studioMatch[1] : null,
      date_text: dateOfText(after).date_text,
      date: dateOfText(after).date,
      set_count: null,
      alias: null,
      photographer: null,
      thumb_url: null,
      cover_image_url: null,
      downloadable: false,
    });
  }

  return { items, total_pages: total };
}

export interface ThenudeCoverAlbum {
  cover_id: string;
  cover_url: string;
  /** Full cover picture URL; the first file of the album. */
  cover_image_url: string;
  /** Full-size gallery pictures, in their numbered order (at most 15). */
  gallery_image_urls: string[];
}

/** One cover page -> the cover picture and its numbered gallery pictures. */
export function parseThenudeCoverPageHtml(html: string, coverUrl: string): ThenudeCoverAlbum | null {
  const ref = parseThenudeCoverUrl(coverUrl);
  if (!ref || typeof html !== 'string' || !html) return null;
  let page: URL;
  try {
    page = new URL(coverUrl);
  } catch {
    return null;
  }
  const abs = (raw: string): string | null => {
    try {
      const u = new URL(raw, page);
      if (u.username || u.password) return null;
      return u.toString();
    } catch {
      return null;
    }
  };

  let coverImage: string | null = null;
  const og = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html) || /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i.exec(html);
  if (og) {
    const u = abs(og[1]);
    if (u && /\/admin\/covers\//.test(u) && !u.includes('/thumbs/')) coverImage = u;
  }
  if (!coverImage) {
    for (const m of html.matchAll(/<img[^>]+(?:src|data-src)=["']([^"']+)["']/gi)) {
      const u = abs(m[1]);
      if (u && /\/admin\/covers\//.test(u) && !u.includes('/thumbs/') && !u.includes('hc_warning_thumb')) {
        coverImage = u;
        break;
      }
    }
  }
  if (!coverImage) {
    for (const m of html.matchAll(/<img[^>]+(?:src|data-src)=["']([^"']+)["']/gi)) {
      const u = abs(m[1]);
      if (u && /\/admin\/covers\//.test(u) && u.includes('/thumbs/')) {
        coverImage = fullSizeUrl(u);
        break;
      }
    }
  }
  if (!coverImage) return null;

  // The live cover page does NOT put gallery pictures under a /thumbs/
  // folder. Raw HTML carries each preview as an
  // <a class="gallery-image-link" href=".../admin/galleries/<id>/<n>.jpg?ver=...">
  // whose href IS the full-size file, wrapping an
  // <img class="gallery-thumb" src=".../admin/galleries/<id>/tn_<n>.jpg?ver=...">.
  // (The /thumbs/<n>.jpg shape came from a rendered-page description and
  // never matched raw HTML, so every live album parsed with an empty
  // gallery and downloaded as a 1-picture post.) Accept all three shapes,
  // deriving the full-size URL from either thumbnail form, deduped by
  // picture number.
  const byNum = new Map<number, string>();
  const consider = (raw: string): void => {
    const u = abs(raw);
    if (!u) return;
    const m = /\/admin\/galleries\/(\d+)\/(?:thumbs\/)?(?:tn_)?(\d+)\.jpg/i.exec(u);
    if (!m || m[1] !== ref.id) return;
    const n = Number(m[2]);
    if (!byNum.has(n)) byNum.set(n, u.replace('/thumbs/', '/').replace('/tn_', '/'));
  };
  for (const m of html.matchAll(/(?:src|href)=["']([^"']+)/gi)) consider(m[1]);
  if (!byNum.size) {
    for (const m of html.matchAll(/https?:\/\/[^\s"'<>]+?\.jpg(?:\?[^\s"'<>]*)?/gi)) consider(m[0]);
  }
  const gallery = [...byNum.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, u]) => u)
    .slice(0, 15);

  return { cover_id: ref.id, cover_url: ref.url, cover_image_url: coverImage, gallery_image_urls: gallery };
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface ThenudeCoversProvider {
  getCovers(sourceUrl: string, page: number): Promise<{ items: ThenudeCoverItem[]; page: number; total_pages: number }>;
  getCoverAlbum(coverUrl: string): Promise<ThenudeCoverAlbum>;
  getImage(rawUrl: string): Promise<Buffer>;
}

export function createThenudeCoversProvider({
  fetchImpl = fetch,
  baseUrl = config.thenudeBase,
  timeoutMs = TIMEOUT_MS,
}: { fetchImpl?: typeof fetch; baseUrl?: string; timeoutMs?: number } = {}): ThenudeCoversProvider {
  const base = new URL(baseUrl);

  async function fetchHtml(start: URL): Promise<string> {
    let url = start;
    let res: Response | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      try {
        res = await fetchImpl(url.toString(), {
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          headers: { 'User-Agent': 'Elitogram performer metadata', Accept: 'text/html' },
        });
      } catch (e: any) {
        const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
        throw new ThenudeError('network', timedOut ? 'TheNude did not answer in time' : 'TheNude could not be reached');
      }
      if (res.status === 429) throw new ThenudeError('rate-limited', 'TheNude rate limit reached; wait a while before trying again');
      if (res.status === 401 || res.status === 403) throw new ThenudeError('blocked', 'TheNude refused the request');
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc || hop === MAX_REDIRECTS) throw new ThenudeError('http', `TheNude answered HTTP ${res.status}`);
        const next = new URL(loc, url);
        if (next.host !== url.host || next.username || next.password) {
          throw new ThenudeError('bad-response', 'TheNude redirected off its own site; refusing to follow');
        }
        url = next;
        continue;
      }
      break;
    }
    if (!res) throw new ThenudeError('network', 'TheNude could not be reached');
    if (!res.ok) throw new ThenudeError('http', `TheNude answered HTTP ${res.status}`);
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > MAX_PAGE_BYTES) throw new ThenudeError('bad-response', 'The TheNude page is unexpectedly large');
    const html = await res.text();
    if (html.length > MAX_PAGE_BYTES) throw new ThenudeError('bad-response', 'The TheNude page is unexpectedly large');
    return html;
  }

  /** Images may only come from TheNude's own hosts (or a loopback stub). */
  function imageUrl(raw: string): URL | null {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return null;
    }
    if (u.username || u.password) return null;
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'https:' && (host === 'static.thenude.com' || THENUDE_HOSTS.has(host) || host === base.hostname.toLowerCase())) return u;
    if ((u.protocol === 'http:' || u.protocol === 'https:') && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) return u;
    return null;
  }

  return {
    async getCovers(sourceUrl: string, page: number): Promise<{ items: ThenudeCoverItem[]; page: number; total_pages: number }> {
      const ref = parseThenudeUrl(sourceUrl);
      if (!ref) throw new ThenudeError('bad-url', 'The stored link is not a TheNude profile URL');
      const p = Math.max(1, Math.floor(page) || 1);
      const listUrl = new URL(ref.url);
      if (p > 1) {
        listUrl.search = `?page_nr=${p}&filter_per_page=24&filter_affiliate_code_id=&filter_sort=newest`;
      }
      const html = await fetchHtml(new URL(`${listUrl.pathname}${listUrl.search}`, base));
      const parsed = parseThenudeCoversHtml(html, new URL(ref.url));
      return { items: parsed.items, page: p, total_pages: parsed.total_pages };
    },
    async getCoverAlbum(coverUrl: string): Promise<ThenudeCoverAlbum> {
      const ref = parseThenudeCoverUrl(coverUrl);
      if (!ref) throw new ThenudeError('bad-url', 'That is not a TheNude cover URL');
      const page = new URL(ref.url);
      const html = await fetchHtml(new URL(page.pathname, base));
      const album = parseThenudeCoverPageHtml(html, ref.url);
      if (!album) throw new ThenudeError('bad-response', 'No cover picture could be read from that cover page');
      return album;
    },
    async getImage(rawUrl: string): Promise<Buffer> {
      const u = imageUrl(rawUrl);
      if (!u) throw new ThenudeError('bad-url', 'That image is not on a TheNude host');
      let res: Response;
      try {
        res = await fetchImpl(u.toString(), { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'Elitogram performer metadata' } });
      } catch {
        throw new ThenudeError('network', 'A cover image could not be downloaded');
      }
      if (res.status === 429) throw new ThenudeError('rate-limited', 'TheNude rate limit reached; wait a while before trying again');
      if (!res.ok) throw new ThenudeError('http', `A cover image answered HTTP ${res.status}`);
      if (!/^image\//.test(res.headers.get('content-type') ?? '')) throw new ThenudeError('bad-response', 'A cover file is not an image');
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > MAX_IMAGE_BYTES) throw new ThenudeError('bad-response', 'A cover image is empty or too large');
      return buf;
    },
  };
}

export const thenudeCovers = createThenudeCoversProvider();
