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
const personCache = new Map<number, { person: HubPerson; at: number }>();
const worksCache = new Map<string, { rows: HubWorkRow[]; at: number }>();
const lastFallbackLog = new Map<number, number>();

function tpdbUuidOf(creatorId: number): string | null {
  const row = db.prepare("SELECT tpdb_id FROM creator_performer_meta WHERE creator_id = ? AND source = 'tpdb'").get(creatorId) as
    | { tpdb_id: string }
    | undefined;
  return row?.tpdb_id ?? null;
}

function logFallback(creatorId: number, why: string): void {
  const t = Date.now();
  if (t - (lastFallbackLog.get(creatorId) ?? 0) < 30_000) return;
  lastFallbackLog.set(creatorId, t);
  console.warn(`[hub] reads falling back to local data for creator ${creatorId}: ${why}`);
}

// The read token goes to the configured hub only: a redirect is an error,
// so the header cannot travel to another host. A value that is not one
// printable word is never sent.
const headersWith = (token: string): Record<string, string> =>
  /^[\x21-\x7e]{1,300}$/.test(token) ? { accept: 'application/json', authorization: `Bearer ${token}` } : { accept: 'application/json' };
const hubHeaders = headersWith(config.hubApiToken);
// General lookups travel with the general client's token and never with
// the 18+ one; the hub answers each client for its own audience only.
type HubAudience = 'adult' | 'general';
const hubHeadersGeneral = headersWith(config.hubApiTokenGeneral);
const hasGeneralClient = /^[\x21-\x7e]{1,300}$/.test(config.hubApiTokenGeneral);

async function fetchJson(path: string, audience: HubAudience = 'adult'): Promise<unknown> {
  const res = await fetch(`${config.hubApiBase}${path}`, {
    signal: AbortSignal.timeout(config.hubTimeoutMs),
    redirect: 'error',
    headers: audience === 'general' ? hubHeadersGeneral : hubHeaders,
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
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.person;
  try {
    const person = (await fetchJson(`/api/persons/by-external/tpdb/${encodeURIComponent(uuid)}`)) as HubPerson;
    if (!person || typeof person !== 'object' || !person.person || typeof person.facts !== 'object') {
      throw new Error('unexpected response shape');
    }
    personCache.set(creatorId, { person, at: Date.now() });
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
const META_SOURCES = ['tpdb', 'iafd', 'boobpedia', 'thenude', 'afdb', 'europornstar', 'pornteengirl', 'eurobabeindex', 'babepedia', 'indexxx', 'pornpics', 'metart', 'metartmagazine', 'auntmia', 'tmdb', 'pornhub', 'instagram', 'tiktok'];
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
      .filter((s): s is { name: string; url: string } => !!s && typeof s === 'object' && typeof (s as { name?: unknown }).name === 'string' && typeof (s as { url?: unknown }).url === 'string')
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

/**
 * The hub person's filmography as creator_performer_works-shaped rows, or
 * null when the hub holds no credits for the person (the caller then
 * serves the local rows). Cast and tags come from each work's hub detail;
 * a work whose detail does not answer keeps its credit-summary fields.
 * Posters stay null: the hub's assets are not this app's served paths.
 * If every detail fetch fails the whole answer is null — a hub that
 * cannot answer its own work endpoints is treated as down.
 */
export async function hubWorkRows(person: HubPerson): Promise<HubWorkRow[] | null> {
  if (!person.credits.length) return null;
  const hit = worksCache.get(person.person.id);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.rows;
  let detailFailures = 0;
  const rows = await Promise.all(
    person.credits.map(async (c): Promise<HubWorkRow> => {
      let cast: string[] = [];
      let tags: string[] = [];
      let tpdbWorkId: string | null = null;
      try {
        const w = (await fetchJson(`/api/works/${encodeURIComponent(c.work_id)}`)) as HubWorkDetail;
        cast = (w.cast ?? []).map((x) => x.display_name).filter((x): x is string => typeof x === 'string' && x !== '');
        tags = (w.tags ?? []).map((x) => x.label).filter((x): x is string => typeof x === 'string' && x !== '');
        tpdbWorkId = w.external_ids?.find((e) => e.source === 'tpdb' && e.id_type === 'uuid')?.external_id ?? null;
      } catch {
        detailFailures++;
      }
      return {
        work_id: tpdbWorkId ?? c.work_id,
        type: c.kind ?? 'scene',
        title: c.title ?? '',
        date: c.date ? c.date.slice(0, 10) : null,
        site_name: c.studio,
        url: null,
        poster_path: null,
        image_path: null,
        poster_url: null,
        image_url: null,
        duration: c.duration_s,
        rating: null,
        performers: JSON.stringify(cast),
        tags: JSON.stringify(tags),
        fetched_at: Date.now(),
      };
    }),
  );
  if (detailFailures === person.credits.length) return null;
  worksCache.set(person.person.id, { rows, at: Date.now() });
  return rows;
}

// --- Unified Identity (hub 1.2) ---------------------------------------------------

const IDENTITY_TTL_MS = 5 * 60_000;
// A failed load is remembered briefly, so a hub that is down or has no
// identity routes is not asked again (and waited on) by every profile view.
const IDENTITY_RETRY_MS = 30_000;
const RESOLVE_MAX_KEYS = 300;
const RESOLVE_MAX_URL = 6000;
const RESOLVE_PARALLEL = 4;
const RESOLVE_PATH = '/api/v1/identities/resolve';

/** Creator id -> the other creator ids of the same hub identity. */
type IdentityGroups = Map<number, number[]>;
let identityCache: { groups: IdentityGroups | null; at: number } | null = null;
let identityLoading: Promise<IdentityGroups | null> | null = null;

/** Test only: forget the cached grouping, so the next call asks the hub. */
export function resetHubIdentityCache(): void {
  identityCache = null;
  identityLoading = null;
}

const accountHandle = (v: unknown): string => (typeof v === 'string' ? v.trim().replace(/^@/, '').toLowerCase() : '');

/**
 * Every resolve key of every live, classified creator of one audience, with
 * the creator it belongs to. The 18+ flag decides; without it the stored
 * audience does; a creator that is neither is not asked for at all. An id
 * from an adult source travels only with an 18+ creator.
 */
function identityKeys(audience: HubAudience): { key: string; creatorId: number }[] {
  const out: { key: string; creatorId: number }[] = [];
  const rows = db
    .prepare(
      `SELECT c.id, c.ig_handle, c.tiktok_handle, m.tpdb_id FROM creators c
       LEFT JOIN creator_performer_meta m ON m.creator_id = c.id AND m.source = 'tpdb'
       WHERE c.deleted = 0 AND ${audience === 'adult' ? 'c.adult = 1' : "c.adult = 0 AND c.audience = 'general'"} ORDER BY c.id`,
    )
    .all() as { id: number; ig_handle: string | null; tiktok_handle: string | null; tpdb_id: string | null }[];
  for (const r of rows) {
    // The hub keys an Elitogram creator as "creator:<id>" (source elitogram), since the 1.0 performer import.
    out.push({ key: `elitogram:creator:${r.id}`, creatorId: r.id });
    if (r.tpdb_id && audience === 'adult') out.push({ key: `tpdb:${r.tpdb_id}`, creatorId: r.id });
    const ig = accountHandle(r.ig_handle);
    if (ig) out.push({ key: `instagram:${ig}`, creatorId: r.id });
    const tt = accountHandle(r.tiktok_handle);
    if (tt) out.push({ key: `tiktok:${tt}`, creatorId: r.id });
  }
  return out;
}

/** Request paths that each carry at most 300 keys and stay under the URL cap. */
function resolvePaths(keys: string[]): string[] {
  const room = RESOLVE_MAX_URL - config.hubApiBase.length - RESOLVE_PATH.length;
  const paths: string[] = [];
  let query = '';
  let count = 0;
  for (const key of keys) {
    const part = `key=${encodeURIComponent(key)}`;
    if (count > 0 && (count >= RESOLVE_MAX_KEYS || query.length + 1 + part.length + 1 >= room)) {
      paths.push(`${RESOLVE_PATH}?${query}`);
      query = '';
      count = 0;
    }
    query = query ? `${query}&${part}` : part;
    count++;
  }
  if (count > 0) paths.push(`${RESOLVE_PATH}?${query}`);
  return paths;
}

// Each audience is asked for with its own client, so the hub tells each
// client about its own audience only. The answers meet here, in the app
// that holds both: a person with an 18+ and a general profile comes back
// with one identity id from both, and the caller's own profile checks
// decide who may see which sibling.
async function loadIdentityGroups(): Promise<IdentityGroups> {
  const keys: { key: string; creatorId: number }[] = [];
  const resolved = new Map<string, string>();
  for (const audience of ['adult', 'general'] as const) {
    if (audience === 'general' && !hasGeneralClient) continue;
    const mine = identityKeys(audience);
    // A key is only ever read from the answer of its creator's own audience.
    for (const [key, id] of await resolveAudience(audience, mine)) resolved.set(`${audience}|${key}`, id);
    for (const k of mine) keys.push({ key: `${audience}|${k.key}`, creatorId: k.creatorId });
  }
  return groupByIdentity(keys, resolved);
}

async function resolveAudience(audience: HubAudience, keys: { key: string; creatorId: number }[]): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  if (!keys.length) return resolved;
  const paths = resolvePaths([...new Set(keys.map((k) => k.key))]);
  for (let i = 0; i < paths.length; i += RESOLVE_PARALLEL) {
    const answers = await Promise.all(paths.slice(i, i + RESOLVE_PARALLEL).map((p) => fetchJson(p, audience)));
    for (const answer of answers) {
      const identities = (answer as { identities?: unknown } | null)?.identities;
      if (!identities || typeof identities !== 'object' || Array.isArray(identities)) throw new Error('unexpected response shape');
      for (const [key, hit] of Object.entries(identities as Record<string, unknown>)) {
        if (hit === null) continue;
        const id = (hit as { identity_id?: unknown })?.identity_id;
        if ((typeof id !== 'string' || id === '') && !(typeof id === 'number' && Number.isFinite(id))) throw new Error('unexpected response shape');
        resolved.set(key, String(id));
      }
    }
  }
  return resolved;
}

function groupByIdentity(keys: { key: string; creatorId: number }[], resolved: Map<string, string>): IdentityGroups {
  // One identity per creator; a creator whose keys name two different
  // identities is ambiguous and stays on its own.
  const identityOf = new Map<number, string | null>();
  for (const { key, creatorId } of keys) {
    const identity = resolved.get(key);
    if (identity === undefined) continue;
    const seen = identityOf.get(creatorId);
    if (seen === undefined) identityOf.set(creatorId, identity);
    else if (seen !== identity) identityOf.set(creatorId, null);
  }
  const members = new Map<string, number[]>();
  for (const [creatorId, identity] of identityOf) {
    if (identity === null) continue;
    const list = members.get(identity);
    if (list) list.push(creatorId);
    else members.set(identity, [creatorId]);
  }
  const groups: IdentityGroups = new Map();
  for (const ids of members.values()) {
    if (ids.length < 2) continue;
    for (const id of ids) groups.set(id, ids.filter((x) => x !== id));
  }
  return groups;
}

/**
 * The other local creators the hub holds as the same person as this one
 * (keys that resolve to one identity id); an empty list when there is
 * none. Null when identity reads are off or the hub did not answer
 * (timeout, 404 on a hub without identity-v1, unexpected shape): the
 * caller then shows every profile on its own, as today. The grouping of
 * all creators is loaded in one pass and cached for five minutes, so a
 * link made or undone on the hub shows here within that time. The ids
 * are not access-checked: the caller applies its own profile checks.
 */
export async function hubIdentitySiblings(creatorId: number): Promise<number[] | null> {
  if (!config.hubIdentity) return null;
  const fresh = identityCache && Date.now() - identityCache.at < (identityCache.groups ? IDENTITY_TTL_MS : IDENTITY_RETRY_MS);
  if (!fresh) {
    identityLoading ??= loadIdentityGroups()
      .then(
        (groups): IdentityGroups | null => groups,
        (e): null => {
          logFallback(creatorId, `identity: ${(e as Error).message}`);
          return null;
        },
      )
      .then((groups) => {
        identityCache = { groups, at: Date.now() };
        identityLoading = null;
        return groups;
      });
    await identityLoading;
  }
  const groups = identityCache?.groups;
  return groups ? (groups.get(creatorId) ?? []) : null;
}
