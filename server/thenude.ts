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
 * and a /<Name>_<numericId>.htm path only. Anything else is refused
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
  const m = /^\/([A-Za-z0-9][A-Za-z0-9.'-]*)_(\d+)\.htm$/.exec(u.pathname);
  if (!m) return null;
  return { id: m[2], url: `https://www.thenude.com/${m[1]}_${m[2]}.htm` };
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

function imageUrlsOf(html: string, pageUrl: URL): string[] {
  const out: string[] = [];
  const push = (raw: string | null | undefined) => {
    if (!raw) return;
    const url = imageUrlOf(raw.trim(), pageUrl);
    if (!url || out.includes(url)) return;
    if (/\.(jpe?g|png|webp|gif|avif)(\?|#|$)/i.test(url) === false && !url.includes('/img/')) return;
    if (/(logo|icon|sprite|blank|pixel|spacer|banner|button)/i.test(url)) return;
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
