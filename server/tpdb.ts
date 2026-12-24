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
  ) {
    super(message);
    this.name = 'TpdbError';
  }
}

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
  if (Array.isArray(v)) {
    const parts = v.map((x) => clean(typeof x === 'string' ? x : (x as any)?.name, 120)).filter(Boolean) as string[];
    return parts.length ? parts.join(', ').slice(0, max) : null;
  }
  if (typeof v === 'boolean') return v ? 'Yes' : null;
  return clean(typeof v === 'number' ? String(v) : v, max);
};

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
}

/** One performer row (search or detail shape) -> the stored metadata, or null. */
export function normalisePerformer(row: any): PerformerMeta | null {
  if (!row || typeof row !== 'object') return null;
  const extra = extrasOf(row);
  const tpdb_id = row.id === undefined || row.id === null ? null : String(row.id).slice(0, 100);
  const name = clean(row.name, 200);
  if (!tpdb_id || !name) return null;
  return {
    tpdb_id,
    slug: clean(row.slug, 200),
    name,
    image_url:
      httpsUrl(row.image || row.poster || row.photo) ||
      httpsUrl(Array.isArray(row.posters) && row.posters[0] && (row.posters[0].url || row.posters[0])),
    bio: cleanText(pick(row, extra, ['bio', 'description', 'about', 'biography'])),
    rating: ratingOf(pick(row, extra, ['rating', 'score', 'average_rating'])),
    born: dateOf(pick(row, extra, ['birthday', 'birth_date', 'date_of_birth', 'born'])),
    nationality: asText(pick(row, extra, ['nationality', 'country', 'citizenship']), 100),
    gender: prettyEnum(pick(row, extra, ['gender', 'sex'])),
    birthplace: asText(pick(row, extra, ['birthplace', 'birth_place', 'place_of_birth', 'born_in']), 200),
    aliases: namesOf(row.aliases || extra.aliases || row.aka || extra.aka),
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
}

export function createTpdbProvider({
  fetchImpl = fetch,
  baseUrl = config.tpdbApiBase,
  timeoutMs = TIMEOUT_MS,
}: { fetchImpl?: typeof fetch; baseUrl?: string; timeoutMs?: number } = {}): TpdbProvider {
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
    if (res.status === 429) throw new TpdbError('rate-limited', 'TPDB rate limit reached; wait a while before searching again');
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
