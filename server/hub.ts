import { config } from './config.js';
import { db } from './db/index.js';

/**
 * Metadata Hub reader: the shared metadata service on this Pi (persons,
 * per-source facts, works and credits keyed by external IDs, TPDB UUID
 * first). Elitogram is its first reader, behind the HUB_READS flag.
 *
 * Read-only by construction: this module only ever GETs from the hub API,
 * and no write path in this app calls it. A creator is resolved through
 * its local ThePornDB link (creator_performer_meta, source 'tpdb'): the
 * bare TPDB UUID there is the hub's lookup key.
 *
 * Fallback is the design, not an error path: hub reads off, no TPDB link,
 * a hub timeout or any hub failure all answer null, and the caller serves
 * exactly the local rows it serves today. When the hub does answer, its
 * facts overlay the local meta rows field by field — a field the hub does
 * not carry for a source keeps its local value. Two fields never come
 * from the hub: the per-source gallery (`images`), because hub assets are
 * not attributed per source and carry storage paths rather than the
 * served /m/pf/... paths the client renders, and the filmography poster
 * paths, which are this app's own cached files. Both stay local.
 */

export interface HubFact {
  field: string;
  value: unknown;
  source_ref: string | null;
  fetched_at: string | null;
}

export interface HubExternalId {
  source: string;
  id_type: string;
  external_id: string;
  external_url: string | null;
}

export interface HubCredit {
  release_date?: string | null;
  filmography?: {
    uuid: string | null;
    cast: string[] | null;
    tags: string[] | null;
    meta?: { poster?: string; image?: string; studio?: string; names?: string[]; tags?: string[] } | null;
  };
  work_id: string;
  role: string | null;
  ord: number | null;
  title: string | null;
  kind: string | null;
  date: string | null;
  duration_s: number | null;
  studio: string | null;
}

export interface HubPerson {
  person: { id: string; display_name: string | null };
  external_ids: HubExternalId[];
  facts: Record<string, HubFact[]>;
  credits: HubCredit[];
  assets: unknown[];
}

interface HubWorkDetail {
  work: { id: string };
  external_ids: HubExternalId[];
  cast: { display_name: string }[];
  tags: { label: string }[];
}

/** One filmography row in the exact shape creator_performer_works rows
 * (and workJson in routes/creators.ts) carry. */
export interface HubWorkRow {
  work_id: string;
  type: string;
  title: string;
  date: string | null;
  site_name: string | null;
  url: string | null;
  poster_path: string | null;
  image_path: string | null;
  poster_url: string | null;
  image_url: string | null;
  duration: number | null;
  rating: number | null;
  performers: string;
  tags: string;
  fetched_at: number;
}

const CACHE_TTL_MS = 60_000;
const personCache = new Map<number, { uuid: string; person: HubPerson; at: number }>();
const worksCache = new Map<string, { rows: HubWorkRow[]; at: number }>();
const lastFallbackLog = new Map<number, number>();

function tpdbUuidOf(creatorId: number): string | null {
  const row = db.prepare("SELECT tpdb_id FROM creator_performer_meta WHERE creator_id = ? AND source = 'tpdb'").get(creatorId) as
    { tpdb_id: string } | undefined;
  return row?.tpdb_id ?? null;
}

function logFallback(creatorId: number, why: string): void {
  const t = Date.now();
  if (t - (lastFallbackLog.get(creatorId) ?? 0) < 30_000) return;
  lastFallbackLog.set(creatorId, t);
  console.warn(`[hub] reads falling back to local data for creator ${creatorId}: ${why}`);
}

async function fetchJson(path: string, signal = AbortSignal.timeout(config.hubTimeoutMs)): Promise<unknown> {
  const res = await fetch(`${config.hubApiBase}${path}`, {
    signal,
    headers: { accept: 'application/json', 'x-elitogram-filmography': '1' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * The hub person linked to a creator, or null when hub reads are off, the
 * creator has no TPDB link, or the hub did not answer in time — null
 * always means "use the local tables", and the reason is logged (at most
 * once per creator per 30 s). Successful answers are cached for a
 * minute, so a profile view never waits on the hub twice in a row.
 */
export async function hubPersonForCreator(creatorId: number): Promise<HubPerson | null> {
  if (!config.hubReads) return null;
  const uuid = tpdbUuidOf(creatorId);
  if (!uuid) return null;
  const hit = personCache.get(creatorId);
  if (hit && hit.uuid === uuid && Date.now() - hit.at < CACHE_TTL_MS) return hit.person;
  try {
    const person = (await fetchJson(`/api/persons/by-external/tpdb/${encodeURIComponent(uuid)}`)) as HubPerson;
    if (
      !person ||
      typeof person !== 'object' ||
      !person.person?.id ||
      !Array.isArray(person.credits) ||
      !Array.isArray(person.external_ids) ||
      !person.facts ||
      typeof person.facts !== 'object'
    ) {
      throw new Error('unexpected response shape');
    }
    if (tpdbUuidOf(creatorId) !== uuid) return null;
    personCache.set(creatorId, { uuid, person, at: Date.now() });
    return person;
  } catch (e) {
    logFallback(creatorId, (e as Error).message);
    return null;
  }
}

// The performer sources this app renders, in the profile's display order
// (mirrors SOURCE_ORDER in routes/creators.ts). Hub fact sources outside
// this list (adflix-legacy, manual, ...) are not elitogram sources and
// never become performer blocks.
const META_SOURCES = ['tpdb', 'iafd', 'boobpedia', 'thenude', 'afdb', 'europornstar', 'pornteengirl', 'eurobabeindex', 'babepedia', 'pornpics', 'metart', 'metartmagazine', 'instagram', 'tiktok'];
const SOURCE_RANK = new Map(META_SOURCES.map((s, i) => [s, i]));
// Facts that land on meta columns (or are rebuilt below) instead of being
// copied into the extras bag verbatim.
const COLUMN_FACTS = new Set(['name', 'image_url', 'bio', 'nationality', 'gender', 'birthplace', 'aliases', 'rating', 'sites', 'studios', 'counts']);

function parseJsonObject(json: unknown): Record<string, unknown> {
  try {
    const v = JSON.parse(String(json ?? '{}'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function blankRow(creatorId: number, source: string): Record<string, unknown> {
  return {
    creator_id: creatorId,
    source,
    tpdb_id: '',
    slug: null,
    name: '',
    image_url: null,
    bio: null,
    rating: null,
    born: null,
    nationality: null,
    gender: null,
    birthplace: null,
    aliases: '[]',
    extras: '{}',
    images: '[]',
    fetched_at: null,
    updated_at: 0,
    source_id: null,
    source_url: null,
  };
}

/** One creator_performer_meta-shaped row: the local row overlaid with the
 * hub's facts for that source, field by field. */
function mergeMetaRow(
  creatorId: number,
  source: string,
  local: Record<string, unknown> | undefined,
  facts: HubFact[],
  extIds: HubExternalId[],
): Record<string, unknown> {
  const row: Record<string, unknown> = local ? { ...local } : blankRow(creatorId, source);
  const byField = new Map<string, unknown>();
  let fetchedMs = 0;
  for (const f of facts) {
    byField.set(f.field, f.value);
    const t = f.fetched_at ? Date.parse(f.fetched_at) : NaN;
    if (Number.isFinite(t) && t > fetchedMs) fetchedMs = t;
  }
  const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  // Columns the hub carries win; anything absent keeps the local value.
  const name = str(byField.get('name'));
  if (name) row.name = name;
  const imageUrl = str(byField.get('image_url'));
  if (imageUrl) row.image_url = imageUrl;
  const bio = str(byField.get('bio'));
  if (bio !== null) row.bio = bio;
  const born = str(byField.get('birthday'));
  if (born) row.born = born;
  const nationality = str(byField.get('nationality'));
  if (nationality) row.nationality = nationality;
  const gender = str(byField.get('gender'));
  if (gender) row.gender = gender;
  const birthplace = str(byField.get('birthplace'));
  if (birthplace) row.birthplace = birthplace;
  const aliases = byField.get('aliases');
  if (Array.isArray(aliases)) row.aliases = JSON.stringify(aliases.filter((x): x is string => typeof x === 'string'));
  const rating = byField.get('rating');
  if (typeof rating === 'number' && Number.isFinite(rating)) row.rating = rating;
  // Extras: hub facts overlay the local bag field by field. Sites,
  // studios and counts live in the bag too and are rebuilt from their
  // facts; the TPDB row also mirrors its birthday there, as the local
  // TPDB rows do.
  const extras = parseJsonObject(row.extras);
  for (const [field, value] of byField) {
    if (COLUMN_FACTS.has(field)) continue;
    if (field === 'birthday') {
      if (source === 'tpdb' && str(value)) extras.birthday = value;
      continue;
    }
    if (typeof value === 'string' && value) extras[field] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) extras[field] = String(value);
  }
  const sites = byField.get('sites');
  if (Array.isArray(sites)) {
    extras.sites = sites
      .filter(
        (s): s is { name: string; url: string } =>
          !!s && typeof s === 'object' && typeof (s as { name?: unknown }).name === 'string' && typeof (s as { url?: unknown }).url === 'string',
      )
      .map((s) => ({ name: s.name, url: s.url }));
  }
  const studios = byField.get('studios');
  if (Array.isArray(studios)) extras.studios = studios.filter((x): x is string => typeof x === 'string');
  const counts = byField.get('counts');
  if (counts && typeof counts === 'object' && !Array.isArray(counts)) extras.counts = counts;
  row.extras = JSON.stringify(extras);
  // Identity fields come from the hub's external IDs for this source.
  const localId = extIds.find((e) => e.source === source && e.id_type === 'local');
  if (localId) {
    row.source_id = localId.external_id;
    if (localId.external_url) row.source_url = localId.external_url;
  }
  if (source === 'tpdb') {
    const uuid = extIds.find((e) => e.source === 'tpdb' && e.id_type === 'uuid');
    if (uuid) row.tpdb_id = uuid.external_id;
    const slug = extIds.find((e) => e.source === 'tpdb' && e.id_type === 'slug');
    if (slug) row.slug = slug.external_id;
  } else if (row.source_id) {
    row.tpdb_id = `${source}:${row.source_id}`;
  }
  if (fetchedMs) {
    row.fetched_at = fetchedMs;
    row.updated_at = fetchedMs;
  }
  // `images` is deliberately not overlaid: it stays the local row's
  // locally cached gallery (see the module comment).
  return row;
}

/**
 * The performer's meta rows for a profile response, hub-first: one row
 * per source the local tables or the hub know, in profile display order.
 * The rows carry the creator_performer_meta shape, so the existing
 * performerJson mapping renders them unchanged.
 */
export function hubMetaRows(person: HubPerson, localRows: Record<string, unknown>[]): Record<string, unknown>[] {
  const bySource = new Map<string, Record<string, unknown>>();
  for (const r of localRows) if (typeof r.source === 'string') bySource.set(r.source, r);
  const sources = new Set<string>([...bySource.keys(), ...Object.keys(person.facts).filter((s) => SOURCE_RANK.has(s))]);
  return [...sources]
    .sort((a, b) => (SOURCE_RANK.get(a) ?? 99) - (SOURCE_RANK.get(b) ?? 99))
    .map((source) =>
      mergeMetaRow(
        Number(bySource.get(source)?.creator_id ?? localRows[0]?.creator_id ?? 0),
        source,
        bySource.get(source),
        person.facts[source] ?? [],
        person.external_ids,
      ),
    );
}

// One shared pool per server process, with a single deadline per catalogue.
// Concurrent overview and filmography requests share the same pending result.
const parallel = 6;
let active = 0;
const waiting = new Set<() => void>();
const inFlight = new Map<string, Promise<HubWorkRow[] | null>>();

async function slot(signal: AbortSignal): Promise<boolean> {
  while (active >= parallel && !signal.aborted) {
    await new Promise<void>((resolve) => {
      const wake = () => {
        waiting.delete(wake);
        signal.removeEventListener('abort', wake);
        resolve();
      };
      waiting.add(wake);
      signal.addEventListener('abort', wake, { once: true });
    });
  }
  if (signal.aborted) return false;
  active++;
  return true;
}

function packedImage(url?: string) {
  return typeof url === 'string' && /^https:\/\/cdn\.theporndb\.net\/[a-zA-Z0-9./_%~-]{1,2048}$/.test(url) ? url : null;
}

async function loadCredits(person: HubPerson): Promise<HubWorkRow[] | null> {
  const credits = [
    ...new Map(
      person.credits.filter((c) => typeof c?.work_id === 'string' && c.work_id && (c.kind === 'movie' || c.kind === 'scene')).map((c) => [c.work_id, c]),
    ).values(),
  ];
  if (!credits.length) return null;
  const signal = AbortSignal.timeout(config.hubTimeoutMs);
  const rows: HubWorkRow[] = [];
  let cursor = 0,
    successes = 0;
  async function worker() {
    while (cursor < credits.length && (await slot(signal))) {
      try {
        const c = credits[cursor++];
        if (!c || signal.aborted) return;
        let id = c.work_id,
          cast: string[] = [],
          tags: string[] = [];
        const pack = c.filmography;
        const meta = pack?.meta;
        if (pack) {
          id = pack.uuid || id;
          cast = [...new Set([...(pack.cast ?? []), ...(meta?.names ?? [])])];
          tags = [...new Set([...(pack.tags ?? []), ...(meta?.tags ?? [])])];
          successes++;
        } else try {
          const detail = (await fetchJson('/api/works/' + encodeURIComponent(id), signal)) as HubWorkDetail;
          if (detail.work?.id !== id) continue;
          const external = detail.external_ids?.find((e) => e.source === 'tpdb' && e.id_type === 'uuid')?.external_id;
          if (typeof external === 'string' && external) id = external;
          cast = (detail.cast ?? []).map((x) => x.display_name).filter((x) => typeof x === 'string' && !!x);
          tags = (detail.tags ?? []).map((x) => x.label).filter((x) => typeof x === 'string' && !!x);
          successes++;
        } catch {
          // A single missing detail should not hide a credit summary.
        }
        rows.push({
          work_id: id,
          type: c.kind!,
          title: typeof c.title === 'string' ? c.title : '',
          date: c.release_date ?? (typeof c.date === 'string' ? c.date.slice(0, 10) : null),
          site_name: c.studio || meta?.studio || null,
          duration: c.duration_s ?? null,
          url: null,
          poster_path: null,
          image_path: null,
          poster_url: packedImage(meta?.poster),
          image_url: packedImage(meta?.image),
          rating: null,
          performers: JSON.stringify(cast),
          tags: JSON.stringify(tags),
          fetched_at: Date.now(),
        });
      } finally {
        active--;
        waiting.values().next().value?.();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, credits.length) }, worker));
  // Do not publish a truncated catalogue or cache transient failures.
  if (!successes || signal.aborted) return null;
  if (successes === credits.length) {
    if (worksCache.size >= 64) worksCache.delete(worksCache.keys().next().value!);
    worksCache.set(person.person.id, { rows, at: Date.now() });
  }
  return rows;
}

export async function hubWorkRows(person: HubPerson): Promise<HubWorkRow[] | null> {
  if (!person.credits.length) return null;
  const key = person.person.id;
  const hit = worksCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.rows;
  const current = inFlight.get(key);
  if (current) return current;
  const job = loadCredits(person)
    .catch(() => null)
    .finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

// Never cache local rows with a hub person. Ownership, posters and links
// are specific to this creator and may change between requests.
export function mergeWorks(local: HubWorkRow[], hub: HubWorkRow[]): HubWorkRow[] {
  const key = (w: HubWorkRow) => w.type + ':' + w.work_id;
  const rows = new Map(local.map((w) => [key(w), w]));
  for (const w of hub) {
    const own = rows.get(key(w));
    rows.set(
      key(w),
      own
        ? {
            ...own,
            title: w.title || own.title,
            date: w.date ?? own.date,
            site_name: w.site_name || own.site_name,
            duration: w.duration ?? own.duration,
            poster_url: own.poster_url || w.poster_url,
            image_url: own.image_url || w.image_url,
            performers: own.performers === '[]' ? w.performers : own.performers,
            tags: w.tags === '[]' ? own.tags : w.tags,
          }
        : w,
    );
  }
  return [...rows.values()];
}
