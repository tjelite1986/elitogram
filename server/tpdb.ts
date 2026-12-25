import { config } from './config.js';

/**
 * ThePornDB (theporndb.net) performer metadata, ported from Grabbit's
 * Adflix provider pattern into this app's conventions.
 *
 * The API key comes from the environment only: TPDB_API_KEY, read at call
 * time, sent as a Bearer token to the API base (config.tpdbApiBase), and
 * never logged, stored, returned or put in an error message. Unset, the
 * provider is honestly "not configured" and no request is made.
 *
 * Shape (public API docs; defensive parsing throughout, because the live
 * API is only exercised once the owner inserts a key): GET
 * /performers?q=<name> searches performers, GET /performers/<id> answers
 * one. Answers are a Laravel-style envelope, { data: [...] } (a detail
 * answer may carry a single object in `data`). A performer row carries
 * id, name, image and an `extras` bag (gender, birthday, nationality,
 * ...). Every field is treated as optional and untrusted: strings are
 * capped, image URLs must be https, ids are stringified.
 *
 * A 429 or an auth failure stops everything; nothing is retried in a loop.
 */

const TIMEOUT_MS = 15_000;
const PER_PAGE = 25; // the API rejects a larger page on some resources
const MAX_CANDIDATES = 20;

export class TpdbError extends Error {
  constructor(
    public code: 'not-configured' | 'rate-limited' | 'auth' | 'http' | 'network' | 'bad-response',
    message: string,
    /** How long TPDB asked us to wait (a 429 with Retry-After), in ms. */
    public retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'TpdbError';
  }
}

/** Retry-After as milliseconds: delta-seconds or an HTTP date; null when absent or unreadable. */
function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const h = header.trim();
  if (/^\d+$/.test(h)) return Number(h) * 1000;
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/**
 * Where a filmography walk stopped: the list it was on and the next page
 * it had not read yet. Handing it back to getPerformerWorks continues
 * from there instead of from the first page.
 */
export interface WorksCursor {
  phase: 'scenes' | 'movies';
  page: number;
}

export interface PerformerWorksResult {
  works: PerformerWork[];
  scenes: number;
  movies: number;
  /** Set when the walk stopped early (rate limit or time budget): the place to continue from. */
  partial?: WorksCursor;
}

// One filmography fetch is one HTTP request from the browser, and it has
// to answer before the proxies in front of the app give up on it.
const WORKS_BUDGET_MS = 75_000;
const WORKS_PAGE_DELAY_MS = 1_000;
// Waits before retrying a page that answered 429 without a Retry-After.
const WORKS_RETRY_WAITS_MS = [3_000, 8_000, 15_000];
const WORKS_RETRY_MIN_MS = 500;
const WORKS_RETRY_MAX_MS = 30_000;
const WORKS_MAX_PAGES = 40;

const apiKey = (): string | null => {
  const key = String(process.env.TPDB_API_KEY || '').trim();
  return key || null;
};
export const tpdbConfigured = (): boolean => apiKey() !== null;

const clean = (v: unknown, max = 300): string | null => {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return s ? s.slice(0, max) : null;
};
// Bios may carry markup; only plain text is stored or shown.
const cleanText = (v: unknown, max = 4000): string | null => {
  const s = typeof v === 'string' ? v.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
  return s ? s.slice(0, max) : null;
};
const httpsUrl = (v: unknown): string | null => {
  if (typeof v !== 'string' || v.length > 2048) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && u.hostname && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};
const dateOf = (v: unknown): string | null => (/^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10) : null);
// A 0-5 rating (TPDB reports e.g. 4.6, or a 0-100 score on some rows:
// >5 up to 100 is read as a percentage of five stars). Anything else is
// unknown, never invented.
const ratingOf = (v: unknown): number | null => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n <= 5) return Math.round(n * 10) / 10;
  if (n <= 100) return Math.round((n / 20) * 10) / 10;
  return null;
};
const namesOf = (list: unknown): string[] => {
  const out: string[] = [];
  for (const row of Array.isArray(list) ? list : []) {
    const name = clean(typeof row === 'string' ? row : (row as any)?.name, 200);
    if (name && !out.includes(name)) out.push(name);
    if (out.length >= 30) break;
  }
  return out;
};
// Enum-ish values (FEMALE, CAUCASIAN) read as words.
const prettyEnum = (v: unknown): string | null => {
  const t = clean(v, 80);
  if (!t) return null;
  return /^[A-Z][A-Z_ ]+$/.test(t) ? t.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : t;
};

const extrasOf = (row: any): Record<string, unknown> => {
  const e = row && (row.extras || row.extra);
  return e && typeof e === 'object' ? e : {};
};
/** First usable value among the named keys, top level then `extras`. */
function pick(row: any, extra: Record<string, unknown>, keys: string[]): unknown {
  for (const src of [row, extra]) {
    for (const k of keys) {
      const v = src && src[k];
      if (v !== undefined && v !== null && v !== '') return v;
    }
  }
  return null;
}
const asText = (v: unknown, max = 300): string | null => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return clean((v as any).name, max);
  if (Array.isArray(v)) {
    const parts = v.map((x) => clean(typeof x === 'string' ? x : (x as any)?.name, 120)).filter(Boolean) as string[];
    return parts.length ? parts.join(', ').slice(0, max) : null;
  }
  if (typeof v === 'boolean') return v ? 'Yes' : null;
  return clean(typeof v === 'number' ? String(v) : v, max);
};

// A reported boolean is data either way: false reads "No", never silence
// (Grabbit's yesNo). Anything else falls back to plain text.
const yesNo = (v: unknown): string | null => (v === true ? 'Yes' : v === false ? 'No' : asText(v, 40));

// Gallery/poster URLs: https, as with every remote image here -- plus http
// on a loopback host, which can only be a local stub provider (the tests
// point TPDB_API_BASE at one). A public http URL is still dropped.
const imageUrlOf = (v: unknown): string | null => {
  const u = httpsUrl(v);
  if (u) return u;
  if (typeof v !== 'string' || v.length > 2048) return null;
  try {
    const p = new URL(v);
    return p.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(p.hostname) && !p.username && !p.password ? p.toString() : null;
  } catch {
    return null;
  }
};

export const MAX_PERFORMER_IMAGES = 24;
const MAX_SITES = 40;
const MAX_STUDIOS = 60;

/**
 * Every picture TPDB reports for the performer, poster first: the main
 * image, then the posters/gallery lists in their reported order, then the
 * per-site pictures. Remote URLs only -- the caller caches them locally
 * before anything is shown. Mirrors Grabbit's imageUrlsOf.
 */
function imageUrlsOf(row: any, extra: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    const url = imageUrlOf(typeof v === 'string' ? v : v && ((v as any).url || (v as any).src || (v as any).image || (v as any).poster || (v as any).full || (v as any).large || (v as any).medium));
    if (url && !out.includes(url)) out.push(url);
  };
  const pushList = (list: unknown) => {
    const rows = (Array.isArray(list) ? [...list] : []).sort((a, b) => (Number((a as any)?.order) || 0) - (Number((b as any)?.order) || 0));
    for (const v of rows) push(v);
  };
  for (const src of [row, extra]) {
    if (!src || typeof src !== 'object') continue;
    push((src as any).image);
    push((src as any).poster);
    push((src as any).photo);
    push((src as any).avatar);
    for (const k of ['posters', 'images', 'gallery', 'photos', 'pictures']) pushList((src as any)[k]);
  }
  for (const sp of Array.isArray(row?.site_performers) ? row.site_performers : []) {
    if (!sp || typeof sp !== 'object') continue;
    push(sp.image);
    push(sp.poster);
    pushList(sp.posters);
    pushList(sp.images);
  }
  return out.slice(0, MAX_PERFORMER_IMAGES);
}

/**
 * External sites: extras.links is an object { label: url } on the live API
 * (an empty array when the performer has none); older shapes carry sites /
 * links arrays. Only http/https URLs survive, the count is bounded.
 * Mirrors Grabbit's sitesOf.
 */
function sitesOf(row: any, extra: Record<string, unknown>): { name: string; url: string }[] {
  const out: { name: string; url: string }[] = [];
  const push = (name: unknown, url: unknown) => {
    if (out.length >= MAX_SITES) return;
    const u = httpsUrl(url) || imageUrlOf(url);
    if (u && !out.some((x) => x.url === u)) out.push({ name: clean(name, 120) || new URL(u).hostname, url: u });
  };
  for (const src of [extra, row]) {
    const links = src && (src as any).links;
    if (links && typeof links === 'object' && !Array.isArray(links)) {
      for (const [name, url] of Object.entries(links)) push(name, url);
    }
  }
  const listed = pick(row, extra, ['sites', 'urls', 'socials', 'external_links', 'websites']);
  for (const item of Array.isArray(listed) ? listed : []) {
    if (typeof item === 'string') push(null, item);
    else if (item) push((item as any).name || (item as any).label || (item as any).site, (item as any).url || (item as any).href || (item as any).link);
  }
  const linksArr = (Array.isArray(extra.links) && extra.links) || (Array.isArray(row?.links) && row.links) || [];
  for (const item of linksArr as any[]) {
    if (typeof item === 'string') push(null, item);
    else if (item) push(item.name || item.label, item.url || item.href);
  }
  return out;
}

/** Studio names: the sites the performer is credited on (site_performers). */
function studiosOf(row: any): string[] {
  const out: string[] = [];
  for (const sp of Array.isArray(row?.site_performers) ? row.site_performers : []) {
    const name = clean(sp?.site?.name || sp?.site_name, 120);
    if (name && !out.includes(name)) out.push(name);
    if (out.length >= MAX_STUDIOS) break;
  }
  return out;
}

const countOf = (row: any, extra: Record<string, unknown>, keys: string[]): number | null => {
  const v = pick(row, extra, keys);
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

/**
 * The Info & sites fields of a detail row, keyed as the client labels them.
 * Only fields TPDB actually reported are present; every value is a bounded
 * string. Mirrors the field picks of Grabbit's performerDetail.
 */
function detailExtrasOf(row: any, extra: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const set = (key: string, v: string | null) => {
    if (v) out[key] = v;
  };
  set('gender', prettyEnum(pick(row, extra, ['gender', 'sex'])));
  set('birthday', dateOf(pick(row, extra, ['birthday', 'birth_date', 'date_of_birth', 'born'])));
  set('astrology', asText(pick(row, extra, ['astrology', 'zodiac', 'star_sign']), 60));
  set('birthplace', asText(pick(row, extra, ['birthplace', 'birth_place', 'place_of_birth', 'born_in']), 200));
  set('ethnicity', prettyEnum(pick(row, extra, ['ethnicity', 'race'])));
  set('nationality', asText(pick(row, extra, ['nationality', 'country', 'citizenship']), 100));
  set('cupsize', asText(pick(row, extra, ['cupsize', 'cup_size', 'cupSize', 'cup']), 40));
  set('hair', prettyEnum(pick(row, extra, ['hair', 'hair_colour', 'hair_color'])));
  set('eye', prettyEnum(pick(row, extra, ['eye', 'eye_colour', 'eye_color', 'eyes'])));
  const heightRaw = pick(row, extra, ['height', 'height_cm']);
  set('height', typeof heightRaw === 'number' && heightRaw > 0 ? `${Math.round(heightRaw)} cm` : asText(heightRaw, 60));
  const weightRaw = pick(row, extra, ['weight', 'weight_kg']);
  set('weight', typeof weightRaw === 'number' && weightRaw > 0 ? `${Math.round(weightRaw)} kg` : asText(weightRaw, 60));
  const bust = asText(pick(row, extra, ['bust']), 40);
  const waist = asText(pick(row, extra, ['waist']), 40);
  const hips = asText(pick(row, extra, ['hips', 'hip']), 40);
  set('measurements', asText(pick(row, extra, ['measurements', 'measurement', 'figure'])) || (bust && waist && hips ? `${bust}-${waist}-${hips}` : null));
  set('tattoos', asText(pick(row, extra, ['tattoos', 'tattoo'])));
  set('piercings', asText(pick(row, extra, ['piercings', 'piercing'])));
  set('fake_boobs', yesNo(pick(row, extra, ['fake_boobs', 'fakeBoobs', 'implants'])));
  set('same_sex_only', yesNo(pick(row, extra, ['same_sex_only', 'sameSexOnly'])));
  return out;
}

export interface PerformerMeta {
  tpdb_id: string;
  slug: string | null;
  name: string;
  image_url: string | null;
  bio: string | null;
  rating: number | null;
  born: string | null;
  nationality: string | null;
  gender: string | null;
  birthplace: string | null;
  aliases: string[];
  /** The full detail extras (Info & sites fields), only reported values. */
  extras: Record<string, string>;
  /** External sites from extras.links, name -> url, bounded. */
  sites: { name: string; url: string }[];
  /** Studio (site) names the performer is credited on. */
  studios: string[];
  /** Scene/movie totals, when the payload itself carries them. */
  counts: { scenes: number | null; movies: number | null };
  /** Remote gallery URLs, poster first, bounded; cached locally on attach. */
  image_urls: string[];
}

/** One performer row (search or detail shape) -> the stored metadata, or null. */
export function normalisePerformer(row: any): PerformerMeta | null {
  if (!row || typeof row !== 'object') return null;
  const extra = extrasOf(row);
  const tpdb_id = row.id === undefined || row.id === null ? null : String(row.id).slice(0, 100);
  const name = clean(row.name, 200);
  if (!tpdb_id || !name) return null;
  const extras = detailExtrasOf(row, extra);
  return {
    tpdb_id,
    slug: clean(row.slug, 200),
    name,
    image_url:
      httpsUrl(row.image || row.poster || row.photo) ||
      httpsUrl(Array.isArray(row.posters) && row.posters[0] && (row.posters[0].url || row.posters[0])),
    bio: cleanText(pick(row, extra, ['bio', 'description', 'about', 'biography'])),
    rating: ratingOf(pick(row, extra, ['rating', 'score', 'average_rating'])),
    born: extras.birthday ?? dateOf(pick(row, extra, ['birthday', 'birth_date', 'date_of_birth', 'born'])),
    nationality: extras.nationality ?? asText(pick(row, extra, ['nationality', 'country', 'citizenship']), 100),
    gender: extras.gender ?? prettyEnum(pick(row, extra, ['gender', 'sex'])),
    birthplace: extras.birthplace ?? asText(pick(row, extra, ['birthplace', 'birth_place', 'place_of_birth', 'born_in']), 200),
    aliases: namesOf(row.aliases || extra.aliases || row.aka || extra.aka),
    extras,
    sites: sitesOf(row, extra),
    studios: studiosOf(row),
    counts: {
      scenes: countOf(row, extra, ['scenes_count', 'scene_count', 'total_scenes']),
      movies: countOf(row, extra, ['movies_count', 'movie_count', 'total_movies']),
    },
    image_urls: imageUrlsOf(row, extra),
  };
}

export interface PerformerWork {
  work_id: string;
  type: 'scene' | 'movie';
  title: string;
  date: string | null;
  site_name: string | null;
  url: string | null;
  poster_url: string | null;
  duration: number | null;
  rating: number | null;
  performers: string[];
  tags: string[];
  /** Wide backdrop (scene cards); the poster stays the portrait cover. */
  image_url: string | null;
}

const nameListOf = (v: any, cap: number): string[] => {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const n = clean(typeof item === 'string' ? item : item && (item.name ?? item.title), 120);
    if (n && !out.includes(n)) out.push(n);
    if (out.length >= cap) break;
  }
  return out;
};

/** One scene/movie row from /performers/<id>/scenes -> a stored work, or null. */
export function normaliseWork(row: any, kind: 'scene' | 'movie'): PerformerWork | null {
  if (!row || typeof row !== 'object') return null;
  const work_id = row.id === undefined || row.id === null ? null : String(row.id).slice(0, 100);
  const title = clean(row.title, 300);
  if (!work_id || !title) return null;
  // The endpoint is the authority on the kind (the per-item type field
  // is capitalised and unreliable across routes: /performers/<id>/movies
  // answers the scene list). A row whose own type plainly contradicts
  // the endpoint is dropped, as in Grabbit's provider.
  const ownType = typeof row.type === 'string' ? row.type.toLowerCase() : '';
  if ((kind === 'movie' && ownType === 'scene') || (kind === 'scene' && ownType === 'movie')) return null;
  const dateRaw = typeof row.date === 'string' ? row.date.slice(0, 10) : '';
  const poster =
    httpsUrl(row.poster) ||
    httpsUrl(row.posters && typeof row.posters === 'object' ? row.posters.full : null) ||
    httpsUrl(row.poster_image) ||
    httpsUrl(Array.isArray(row.posters) && row.posters[0] ? row.posters[0].url || row.posters[0] : null);
  return {
    work_id,
    type: kind,
    title,
    date: /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? dateRaw : null,
    site_name: clean(row.site && typeof row.site === 'object' ? row.site.name : row.site, 120),
    url: httpsUrl(row.url),
    poster_url: poster,
    duration: typeof row.duration === 'number' && row.duration > 0 ? Math.round(row.duration) : null,
    rating: typeof row.rating === 'number' && row.rating > 0 ? row.rating : null,
    performers: nameListOf(row.performers, 12),
    tags: nameListOf(row.tags, 20),
    // The backdrop on TPDB's own CDN wins: the studio CDN link in
    // `image` refuses server-side fetches (403) for many sites, which
    // left those scene cards pictureless, while cdn.theporndb.net
    // answers. The studio link stays as the fallback.
    image_url:
      httpsUrl(row.background && typeof row.background === 'object' ? row.background.full : row.background) ||
      httpsUrl(row.image) ||
      poster,
  };
}

/** The public ThePornDB page for a linked performer. */
export const tpdbPerformerUrl = (m: { tpdb_id: string; slug: string | null }): string =>
  `https://theporndb.net/performers/${encodeURIComponent(m.slug || m.tpdb_id)}`;

// How well a candidate answers the query: full (same folded text), close
// (one contains the other), partial (shares a word), none. Ranking only;
// nothing is ever auto-applied — a person confirms the pick.
const fold = (v: unknown): string =>
  String(v || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]+/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
function matchOf(candidateText: unknown, query: string): 'full' | 'close' | 'partial' | 'none' {
  const a = fold(candidateText);
  const b = fold(query);
  if (!a || !b) return 'none';
  if (a === b) return 'full';
  if (a.includes(b) || b.includes(a)) return 'close';
  const words = new Set(a.split(' '));
  return b.split(' ').some((w) => w.length > 2 && words.has(w)) ? 'partial' : 'none';
}
const MATCH_RANK = { full: 0, close: 1, partial: 2, none: 3 } as const;

export interface TpdbProvider {
  searchPerformers(query: string): Promise<PerformerMeta[]>;
  getPerformer(id: string): Promise<PerformerMeta | null>;
  getPerformerWorks(id: string, resume?: WorksCursor | null): Promise<PerformerWorksResult>;
}

export function createTpdbProvider({
  fetchImpl = fetch,
  baseUrl = config.tpdbApiBase,
  timeoutMs = TIMEOUT_MS,
  worksBudgetMs = WORKS_BUDGET_MS,
  worksPageDelayMs = WORKS_PAGE_DELAY_MS,
  worksRetryWaitsMs = WORKS_RETRY_WAITS_MS,
}: { fetchImpl?: typeof fetch; baseUrl?: string; timeoutMs?: number; worksBudgetMs?: number; worksPageDelayMs?: number; worksRetryWaitsMs?: number[] } = {}): TpdbProvider {
  async function getRaw(pathname: string, params: Record<string, string> = {}): Promise<any> {
    const key = apiKey();
    if (!key) throw new TpdbError('not-configured', 'TPDB is not configured: set TPDB_API_KEY in the server environment');
    const url = new URL(pathname, baseUrl);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    let res: Response;
    try {
      res = await fetchImpl(url.toString(), {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': 'Elitogram performer metadata' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e: any) {
      // The message never carries the request (or its header) with it.
      const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new TpdbError('network', timedOut ? 'TPDB did not answer in time' : 'TPDB could not be reached');
    }
    if (res.status === 429) throw new TpdbError('rate-limited', 'TPDB rate limit reached; wait a while before trying again', retryAfterMs(res.headers.get('retry-after')));
    if (res.status === 401 || res.status === 403) throw new TpdbError('auth', 'TPDB refused the configured API key (check TPDB_API_KEY)');
    if (!res.ok) throw new TpdbError('http', `TPDB answered HTTP ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new TpdbError('bad-response', 'TPDB sent an unreadable answer');
    }
  }

  return {
    async searchPerformers(query: string): Promise<PerformerMeta[]> {
      const q = clean(query, 200);
      if (!q) return [];
      const body = await getRaw('/performers', { q, per_page: String(PER_PAGE) });
      const rows = Array.isArray(body) ? body : body && body.data;
      if (!Array.isArray(rows)) throw new TpdbError('bad-response', 'TPDB sent an unexpected answer shape');
      const candidates = rows.map(normalisePerformer).filter(Boolean) as PerformerMeta[];
      // Match against the name and each alias separately, best mark wins:
      // joining them would demote an exact name to 'close'.
      return candidates
        .map((c) => {
          const marks = [c.name, ...c.aliases].map((t) => matchOf(t, q));
          const match = marks.sort((a, b) => MATCH_RANK[a] - MATCH_RANK[b])[0];
          return { c, rank: MATCH_RANK[match] };
        })
        .sort((a, b) => a.rank - b.rank)
        .slice(0, MAX_CANDIDATES)
        .map((x) => x.c);
    },
    async getPerformerWorks(id: string, resume: WorksCursor | null = null): Promise<PerformerWorksResult> {
      const pid = clean(id === undefined || id === null ? null : String(id), 100);
      if (!pid) throw new TpdbError('bad-response', 'No TPDB performer id to fetch');
      // Scenes and movies are separate lists on TPDB, as in Grabbit:
      // scenes from /performers/<uuid>/scenes, movies from /movies
      // filtered by the performer's NUMERIC id (the /performers/<uuid>/
      // movies route misleadingly answers the scene list). Pages are
      // walked in order and each walk is capped, so a huge filmography
      // costs a bounded number of calls.
      //
      // The walk is paced, and a 429 is waited out (Retry-After when TPDB
      // sends one) and the same page asked again. When the waiting would
      // outlast the time budget, or TPDB keeps refusing, the walk stops
      // and hands back what it has together with the place it stopped at,
      // so nothing already read is thrown away and the next fetch can
      // continue from there.
      const deadline = Date.now() + worksBudgetMs;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      /** The walk cannot go on within this fetch; the last 429 is kept for the caller. */
      class Stopped extends Error {
        constructor(public cause429: TpdbError | null) {
          super('stopped');
        }
      }
      let calls = 0;
      const paced = async (path: string, params: Record<string, string> = {}): Promise<any> => {
        if (calls++ > 0) {
          if (Date.now() + worksPageDelayMs >= deadline) throw new Stopped(null);
          await sleep(worksPageDelayMs);
        }
        for (let attempt = 0; ; attempt++) {
          try {
            return await getRaw(path, params);
          } catch (e) {
            if (!(e instanceof TpdbError) || e.code !== 'rate-limited') throw e;
            if (attempt >= worksRetryWaitsMs.length) throw new Stopped(e);
            const wait = Math.min(WORKS_RETRY_MAX_MS, Math.max(WORKS_RETRY_MIN_MS, e.retryAfterMs ?? worksRetryWaitsMs[attempt]));
            if (Date.now() + wait >= deadline) throw new Stopped(e);
            await sleep(wait);
          }
        }
      };
      const works: PerformerWork[] = [];
      const seen = new Set<string>();
      const totals = { scene: 0, movie: 0 };
      // The page about to be read; where a stopped walk continues.
      let at: WorksCursor = resume && resume.page >= 1 && resume.page <= WORKS_MAX_PAGES ? { phase: resume.phase === 'movies' ? 'movies' : 'scenes', page: Math.floor(resume.page) } : { phase: 'scenes', page: 1 };
      const walk = async (path: string, kind: 'scene' | 'movie', params: Record<string, string> = {}): Promise<void> => {
        let count = 0;
        for (; at.page <= WORKS_MAX_PAGES; at = { phase: at.phase, page: at.page + 1 }) {
          const body = await paced(path, { ...params, per_page: String(PER_PAGE), page: String(at.page) });
          const rows = Array.isArray(body) ? body : body && body.data;
          if (!Array.isArray(rows)) throw new TpdbError('bad-response', 'TPDB sent an unexpected answer shape');
          for (const row of rows) {
            const w = normaliseWork(row, kind);
            // One id is one stored row, whichever list reported it first.
            if (w && !seen.has(w.work_id)) {
              seen.add(w.work_id);
              works.push(w);
              count++;
            }
          }
          const meta = body && typeof body === 'object' ? body.meta : null;
          totals[kind] = meta && typeof meta.total === 'number' ? meta.total : count;
          const lastPage = meta && typeof meta.last_page === 'number' ? meta.last_page : at.page;
          if (at.page >= lastPage || rows.length === 0) break;
        }
      };
      try {
        if (at.phase === 'scenes') {
          await walk(`/performers/${encodeURIComponent(pid)}/scenes`, 'scene');
          at = { phase: 'movies', page: 1 };
        }
        const detail = await paced(`/performers/${encodeURIComponent(pid)}`);
        const drow = Array.isArray(detail) ? detail[0] : detail && Array.isArray(detail.data) ? detail.data[0] : detail && detail.data && typeof detail.data === 'object' ? detail.data : detail;
        const numericId = drow && typeof drow._id === 'number' && drow._id > 0 ? drow._id : null;
        if (numericId !== null) await walk('/movies', 'movie', { performer_id: String(numericId) });
      } catch (e) {
        if (!(e instanceof Stopped)) throw e;
        // Nothing read at all: this is a plain failure, not a partial list.
        if (!works.length) throw e.cause429 ?? new TpdbError('network', 'TPDB did not answer in time');
        return { works, scenes: totals.scene, movies: totals.movie, partial: at };
      }
      return { works, scenes: totals.scene, movies: totals.movie };
    },
    async getPerformer(id: string): Promise<PerformerMeta | null> {
      const pid = clean(id === undefined || id === null ? null : String(id), 100);
      if (!pid) throw new TpdbError('bad-response', 'No TPDB performer id to fetch');
      const body = await getRaw(`/performers/${encodeURIComponent(pid)}`);
      const row = Array.isArray(body) ? body[0] : body && Array.isArray(body.data) ? body.data[0] : body && body.data && typeof body.data === 'object' ? body.data : body;
      return normalisePerformer(row);
    },
  };
}

export const tpdb = createTpdbProvider();
