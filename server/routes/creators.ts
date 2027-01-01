import { Router, type Request } from 'express';
import { db, now } from '../db/index.js';
import { adultUnlocked, can, requirePerm, splusFilter, splusHidden } from '../auth.js';
import { ah, HttpError, intParam, str } from '../http.js';
import { creatorAudience, creatorScopeSql, parseCreatorClassify, refuseScoped, scopeOf, scopeSql } from '../audience.js';
import { parseCursor, cursorSql, nextCursor, gridTiles, mentionOriginVisibleSql, mentionTargetSql, POST_FROM, visible, orientSql } from '../views.js';
import { parseUpload } from '../media/upload.js';
import { APP_DIRS, isReservedName, mediaAbs, mediaRel, placeFile, sha256File, sniffBuffer, sniffFile, validateHandle } from '../media/files.js';
import { addMediaToPost, createCreator, createPost, creatorIdentityRev, findCreatorByHandle, findCreatorByName, indexPost, MediaRejected, moveMediaToAuthor, reindexCreator, returnMediaHome, withMoveLock } from '../library.js';
import { notify } from '../notify.js';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { tpdb, tpdbPerformerUrl, TpdbError, type PerformerMeta } from '../tpdb.js';
import { thenude, thenudeCovers, parseThenudeUrl, parseThenudeCoverUrl, parseThenudeFavouritesUrl, ThenudeError, type ThenudeMeta, type ThenudeFavouriteRow } from '../thenude.js';
import { tpdbStatus } from './tpdb.js';
import { squareAvatar } from '../jobs/maintenance.js';
import { cachePerformerImages, fetchPerformerImage, onPerformerImgHost, removePerformerImageFiles, performerImageFile } from '../media/performerImages.js';
import { startWorkImageCaching, removeWorkImageFiles, uniqueImageStamp } from '../media/workImages.js';
import { acceptsSavedPage, savedPageOnly, takesSavedImages, downloadWebGalleryVideo, getWebGallery, getWebGalleryImage, getWebPerformer, hasGalleryDownload, impersonatedFetch, isWebSource, MAX_GALLERIES, parseSavedPage, parseWebGalleryUrl, parseWebUrl, WEB_SOURCES, WebSourceError, type WebGallery, type WebGalleryPage, type WebMeta } from '../websources.js';
import { hubIdentitySiblings, hubMetaRows, hubPersonForCreator, hubWorkRows } from '../hub.js';
import { config } from '../config.js';

export const creators = Router();

// General scope only: a creator nobody classified general opens as a limited
// profile when a post the scope shows mentions it, and it has no 18+ post.
// Shared by the profile routes and creator-identities, so the Grabbit
// gateway's 18+ check can resolve every creator a limited profile or a mention
// link names.
function limitedReachable(req: Request, creatorId: number): boolean {
  if (scopeOf(req) !== 'general') return false;
  return !!db
    .prepare(`SELECT 1 FROM creators c WHERE c.id = ? AND ${mentionTargetSql(req)} AND EXISTS (SELECT 1 FROM post_mentions pm JOIN posts p ON p.id = pm.post_id LEFT JOIN creators c ON c.id = p.creator_id LEFT JOIN users u ON u.id = p.user_id WHERE pm.creator_id = ? AND ${visible(req)})`)
    .get(creatorId, creatorId);
}

/**
 * Could this caller open the creator's profile in its scope, as a full or a
 * limited profile (loadCreator with allowLimited)? Asked by a post move bound
 * by Grabbit's gateway, at its first read and in its commit, because limited
 * reachability rests on mentions, which the identity sequence does not cover.
 */
export function profileReachable(req: Request, id: number): boolean {
  const c = db.prepare('SELECT id, adult FROM creators WHERE id = ? AND deleted = 0').get(id) as { id: number; adult: number } | undefined;
  if (!c) return false;
  if (c.adult && !adultUnlocked(req)) return false;
  const scope = scopeOf(req);
  if (scope && !db.prepare(`SELECT 1 FROM creators c WHERE c.id = ? AND ${creatorScopeSql(scope)}`).get(c.id) && !limitedReachable(req, c.id)) return false;
  if (scope && !db.prepare(`SELECT 1 FROM creators c WHERE c.id = ? AND ${mentionOriginVisibleSql(req)}`).get(c.id)) return false;
  return true;
}

// allowLimited: only the read routes (profile, posts, mentioned) accept a limited
// profile; every write (edit, pictures, follow, merge, delete) refuses it with 404.
function loadCreator(req: Request, handle: string, { allowLimited = false } = {}): any {
  const c = db.prepare('SELECT * FROM creators WHERE handle = ? AND deleted = 0').get(handle.toLowerCase()) as any;
  if (!c) throw new HttpError(404, 'Profile not found');
  if (c.adult && !adultUnlocked(req)) throw new HttpError(404, 'Profile not found');
  // A viewer who hides class S+ does not reach such a profile by its link either.
  if (c.audience === 'splus' && !c.adult && splusHidden(req)) throw new HttpError(404, 'Profile not found');
  const scope = scopeOf(req);
  if (scope && !db.prepare(`SELECT 1 FROM creators c WHERE c.id = ? AND ${creatorScopeSql(scope)}`).get(c.id)) {
    // The limited profile names the handle and nothing else the creator owns
    // (no bio, links, aliases or picture), and lists only posts of the scope.
    if (!(allowLimited && limitedReachable(req, c.id))) throw new HttpError(404, 'Profile not found');
    c.limited = true;
  }
  // A creator made for an @name, with no post of its own, exists in a scope
  // only through a post of that scope that mentions it.
  if (scope && !db.prepare(`SELECT 1 FROM creators c WHERE c.id = ? AND ${mentionOriginVisibleSql(req)}`).get(c.id)) throw new HttpError(404, 'Profile not found');
  return c;
}

/**
 * Unified Identity (HUB_IDENTITY): the other local profiles the hub holds as
 * the same person as this one, limited to those this request may open as a
 * full profile. Each goes through loadCreator, so the 18+ lock and the scope
 * hide a sibling exactly as they hide its own profile page. A limited profile
 * names nothing else, so it lists no siblings. Read-time only: nothing local
 * is linked, moved or stored.
 */
async function linkedCreators(req: Request, c: any): Promise<any[]> {
  if (!config.hubIdentity || c.limited) return [];
  const ids = await hubIdentitySiblings(c.id);
  if (!ids || ids.length === 0) return [];
  const out: any[] = [];
  for (const id of ids) {
    const row = db.prepare('SELECT handle FROM creators WHERE id = ? AND deleted = 0').get(id) as { handle: string } | undefined;
    if (!row) continue;
    try {
      out.push(loadCreator(req, row.handle));
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
    }
  }
  return out.sort((x, y) => String(x.handle).localeCompare(String(y.handle)));
}

function parseStringArray(json: unknown): string[] {
  try {
    const a = JSON.parse(String(json ?? '[]'));
    return Array.isArray(a) ? a.filter((x: unknown): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** The stored ThePornDB performer link of a creator, as the client shows it. */
function performerJson(m: any): Record<string, unknown> {
  let rawExtras: any = {};
  try {
    const e = JSON.parse(m.extras || '{}');
    if (e && typeof e === 'object' && !Array.isArray(e)) rawExtras = e;
  } catch {
    rawExtras = {};
  }
  const extras: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawExtras)) if (typeof v === 'string' && v) extras[k] = v;
  const sites = (Array.isArray(rawExtras.sites) ? rawExtras.sites : [])
    .filter((s: any) => s && typeof s.name === 'string' && typeof s.url === 'string')
    .map((s: any) => ({ name: s.name, url: s.url }));
  const countsRaw = rawExtras.counts && typeof rawExtras.counts === 'object' ? rawExtras.counts : {};
  return {
    tpdb_id: m.tpdb_id,
    source: m.source === 'tpdb' || m.source === 'thenude' || isWebSource(m.source) ? m.source : 'tpdb',
    source_id: m.source_id ?? null,
    source_url: m.source_url ?? null,
    slug: m.slug,
    name: m.name,
    image_url: m.image_url,
    bio: m.bio,
    rating: m.rating,
    born: m.born,
    nationality: m.nationality,
    gender: m.gender,
    birthplace: m.birthplace,
    aliases: parseStringArray(m.aliases),
    url: m.source !== 'tpdb' && m.source_url ? m.source_url : tpdbPerformerUrl(m as PerformerMeta),
    updated_at: m.updated_at,
    extras,
    sites,
    studios: Array.isArray(rawExtras.studios) ? rawExtras.studios.filter((x: unknown): x is string => typeof x === 'string') : [],
    counts: {
      scenes: Number.isInteger(countsRaw.scenes) ? countsRaw.scenes : null,
      movies: Number.isInteger(countsRaw.movies) ? countsRaw.movies : null,
    },
    // Picture sets the source page lists: title, the set's page there, a
    // remote thumbnail (shown through /api/performers/img, never hotlinked).
    galleries: (Array.isArray(rawExtras.galleries) ? rawExtras.galleries : [])
      .filter((g: any) => g && typeof g.title === 'string' && typeof g.url === 'string' && /^https?:\/\//.test(g.url))
      .slice(0, MAX_GALLERIES)
      .map((g: any) => {
        // A set this source lets the app download: whether it already is a post here.
        const set = hasGalleryDownload(m.source) ? parseWebGalleryUrl(m.source, g.url) : null;
        return {
          title: g.title,
          url: g.url,
          thumb: typeof g.thumb === 'string' && g.thumb.startsWith('https://') ? g.thumb : null,
          ...(set ? { downloadable: true, post_id: galleryPostOf(m.source, set.id)?.id ?? null } : {}),
        };
      }),
    // Whether a refresh of this source needs a page saved in the browser.
    saved_page: savedPageOnly(m.source),
    // Locally cached gallery (served paths, poster first) -- never a hotlink.
    images: parseStringArray(m.images),
    fetched_at: m.fetched_at ?? null,
  };
}

const SOURCE_ORDER = "CASE source WHEN 'tpdb' THEN 0 WHEN 'iafd' THEN 1 WHEN 'boobpedia' THEN 2 WHEN 'thenude' THEN 3 WHEN 'afdb' THEN 4 WHEN 'europornstar' THEN 5 WHEN 'pornteengirl' THEN 6 WHEN 'eurobabeindex' THEN 7 WHEN 'babepedia' THEN 8 WHEN 'indexxx' THEN 9 WHEN 'metart' THEN 10 WHEN 'metartmagazine' THEN 11 WHEN 'pornpics' THEN 12 WHEN 'auntmia' THEN 13 WHEN 'tmdb' THEN 14 WHEN 'pornhub' THEN 15 WHEN 'instagram' THEN 16 WHEN 'tiktok' THEN 17 WHEN 'babesandstars' THEN 19 WHEN 'iamxxx' THEN 20 WHEN 'eroticbeauties' THEN 22 WHEN 'eporner' THEN 23 ELSE 24 END";

export function performerOf(creatorId: number): Record<string, unknown> | null {
  const m = db
    .prepare(`SELECT * FROM creator_performer_meta WHERE creator_id = ? ORDER BY ${SOURCE_ORDER}`)
    .get(creatorId) as any;
  return m ? performerJson(m) : null;
}

/** Every performer link of a creator (one per source), TPDB first. */
export function performersOf(creatorId: number): Record<string, unknown>[] {
  const rows = db
    .prepare(`SELECT * FROM creator_performer_meta WHERE creator_id = ? ORDER BY ${SOURCE_ORDER}`)
    .all(creatorId) as any[];
  return rows.map(performerJson);
}

/** One source's performer link of a creator, or null. */
export function performerOfSource(creatorId: number, source: string): Record<string, unknown> | null {
  const m = db.prepare('SELECT * FROM creator_performer_meta WHERE creator_id = ? AND source = ?').get(creatorId, source) as any;
  return m ? performerJson(m) : null;
}

function creatorJson(req: Request, c: any) {
  const counts = db
    .prepare(`SELECT COUNT(*) AS posts FROM posts p LEFT JOIN creators c ON c.id = p.creator_id WHERE p.creator_id = ? AND ${visible(req)}`)
    .get(c.id) as any;
  // The count states what /creators/:handle/mentioned lists, so the two can
  // never disagree: posts of other authors only, never the creator's own.
  const mentioned = db
    .prepare(`SELECT COUNT(*) FROM post_mentions pm ${POST_FROM.replace('FROM posts p', 'JOIN posts p ON p.id = pm.post_id')} WHERE pm.creator_id = ? AND (p.creator_id IS NULL OR p.creator_id <> ?) AND ${visible(req)}`)
    .pluck()
    .get(c.id, c.id) as number;
  if (c.limited) {
    return {
      id: c.id,
      handle: c.handle,
      // A creator made for an @name may carry that name as written, and nothing else.
      display_name: c.origin === 'mention' ? c.display_name : '',
      bio: '',
      links: [],
      aliases: [],
      avatar: `/m/ca/${c.id}`,
      banner: `/m/cb/${c.id}`,
      has_avatar: false,
      has_banner: false,
      adult: false,
      // The lane it is shown in; the creator itself stays unclassified.
      audience: 'general',
      limited: true,
      post_count: counts.posts,
      mentioned_count: mentioned,
      follower_count: db.prepare('SELECT COUNT(*) FROM follows WHERE creator_id = ?').pluck().get(c.id),
      following: !!db.prepare('SELECT 1 FROM follows WHERE creator_id = ? AND user_id = ?').get(c.id, req.user!.id),
      ig_handle: null,
      instagram: null,
      tiktok_handle: null,
      ig_autopoll: false,
      tiktok_autopoll: false,
      can_manage: false,
      identity_rev: creatorIdentityRev(c.id),
    };
  }
  const aliases = db.prepare('SELECT alias FROM creator_aliases WHERE creator_id = ? ORDER BY alias').pluck().all(c.id);
  const followers = db.prepare('SELECT COUNT(*) FROM follows WHERE creator_id = ?').pluck().get(c.id);
  const following = !!db.prepare('SELECT 1 FROM follows WHERE creator_id = ? AND user_id = ?').get(c.id, req.user!.id);
  let links: unknown[] = [];
  try {
    links = JSON.parse(c.links);
  } catch {
    links = [];
  }
  const full = can(req.user, 'profiles');
  return {
    id: c.id,
    handle: c.handle,
    display_name: c.display_name,
    bio: c.bio,
    links,
    aliases,
    avatar: `/m/ca/${c.id}`,
    banner: `/m/cb/${c.id}`,
    has_avatar: !!c.avatar_path,
    has_banner: !!c.banner_path,
    adult: !!c.adult,
    audience: creatorAudience(c),
    post_count: counts.posts,
    mentioned_count: mentioned,
    origin: c.origin ?? null,
    follower_count: followers,
    following,
    ig_handle: c.ig_handle,
    // The Instagram account to open for this profile; never told to a scoped caller.
    instagram: scopeOf(req)
      ? null
      : instagramAccount(
          c.ig_handle,
          c.handle,
          !!db.prepare(`SELECT 1 FROM posts p LEFT JOIN creators c ON c.id = p.creator_id WHERE p.creator_id = ? AND ${visible(req)} AND ${INSTAGRAM_POST_SQL} LIMIT 1`).get(c.id),
        ),
    tiktok_handle: c.tiktok_handle,
    ig_autopoll: !!c.ig_autopoll,
    tiktok_autopoll: !!c.tiktok_autopoll,
    last_sync_at: full ? c.last_sync_at : undefined,
    last_sync_result: full ? c.last_sync_result : undefined,
    can_manage: full,
    identity_rev: creatorIdentityRev(c.id),
    // Performer metadata is 18+ data about an 18+ profile; a profile that is
    // not flagged adult never exposes a (possibly stale) link row.
    performer: c.adult ? performerOf(c.id) : null,
    performers: c.adult ? performersOf(c.id) : [],
  };
}

/** SQL condition on posts `p`: the post was downloaded from Instagram. */
const INSTAGRAM_POST_SQL = "(p.source_key LIKE 'ig:%' OR p.source_url LIKE 'https://www.instagram.com/%' OR p.source_url LIKE 'https://instagram.com/%')";
const INSTAGRAM_NAME = /^[a-z0-9._]{1,30}$/i;

/**
 * The Instagram account a profile stands for: its sync handle when one is
 * set, else its own handle when it holds posts downloaded from Instagram
 * (the importer names a new profile after the account). Null when unknown.
 */
function instagramAccount(igHandle: string | null, handle: string, hasInstagramPosts: boolean): string | null {
  const name = igHandle || (hasInstagramPosts ? handle : '');
  return name && INSTAGRAM_NAME.test(name) ? name : null;
}

creators.get('/creators', (req, res) => {
  const q = str(req.query.q, 80).trim().toLowerCase();
  // LIKE wildcards are escaped, not removed: handles are full of underscores.
  const like = `%${q.replace(/[%_\\]/g, (m) => '\\' + m)}%`;
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const limit = 60;
  const adult = `${adultUnlocked(req) ? '' : 'AND c.adult = 0'} AND ${splusFilter(req)}`;
  const adultPost = adultUnlocked(req) ? '' : 'AND p.adult = 0';
  // nopic=1: only profiles without a profile picture of their own.
  // haspic=1: only profiles that have one. nopic wins when both are sent.
  const noPicture =
    req.query.nopic === '1' ? "AND (c.avatar_path IS NULL OR c.avatar_path = '')" : req.query.haspic === '1' ? "AND c.avatar_path IS NOT NULL AND c.avatar_path <> ''" : '';
  const scope = scopeOf(req);
  // Scoped counts include only posts the scope can see (the derived table joins its own creators row).
  const scopePost = scope ? `AND ${scopeSql(scope)}` : '';
  // A creator made for an @name owns nothing to browse or classify until it
  // has posts of its own; it is listed only when searched for.
  const mentionOnly = q ? '' : "AND NOT (c.origin = 'mention' AND NOT EXISTS (SELECT 1 FROM posts po WHERE po.creator_id = c.id))";
  const filter = q
    ? "AND (c.handle LIKE ? ESCAPE '\\' OR c.display_name LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM creator_aliases a WHERE a.creator_id = c.id AND a.alias LIKE ? ESCAPE '\\'))"
    : '';
  const args = q ? [like, like, like] : [];
  // A post this viewer can see that was downloaded from Instagram.
  const igPost = `EXISTS (SELECT 1 FROM posts p WHERE p.creator_id = c.id AND p.deleted = 0 ${adultPost} ${scopePost} AND ${INSTAGRAM_POST_SQL})`;
  // src=instagram: only profiles with at least one such post.
  const fromInstagram = req.query.src === 'instagram' ? `AND ${igPost}` : '';
  const rows = db
    .prepare(
      `SELECT c.id, c.handle, c.display_name, c.adult, c.audience, c.ig_handle, ${igPost} AS ig_posts, COALESCE(pc.n, 0) AS post_count, pc.latest
       FROM creators c
       LEFT JOIN (SELECT p.creator_id, COUNT(*) AS n, MAX(p.created_at) AS latest FROM posts p LEFT JOIN creators c ON c.id = p.creator_id
                  WHERE p.deleted = 0 ${adultPost} ${scopePost} GROUP BY p.creator_id) pc ON pc.creator_id = c.id
       WHERE c.deleted = 0 ${adult} AND ${creatorScopeSql(scope)} AND ${mentionOriginVisibleSql(req)} ${filter} ${mentionOnly} ${noPicture} ${fromInstagram}
       ORDER BY (COALESCE(pc.n, 0) > 0) DESC, pc.latest DESC, c.handle
       LIMIT ${limit} OFFSET ${offset}`,
    )
    .all(...args) as any[];
  // samples=1 adds up to three recent tiles per creator (the review lane classifies from them).
  const samples = req.query.samples === '1';
  const sampleStmt = samples
    ? db.prepare(`SELECT p.id, p.created_at ${POST_FROM} WHERE p.creator_id = ? AND ${visible(req)} ORDER BY p.created_at DESC, p.id DESC LIMIT 3`)
    : null;
  res.json({
    items: rows.map((r) => ({
      id: r.id,
      handle: r.handle,
      display_name: r.display_name,
      adult: !!r.adult,
      audience: creatorAudience(r),
      post_count: r.post_count,
      avatar: `/m/ca/${r.id}`,
      // The Instagram account to open for this profile; never told to a scoped caller.
      ...(scope ? {} : { instagram: instagramAccount(r.ig_handle, r.handle, !!r.ig_posts) }),
      ...(sampleStmt ? { samples: gridTiles(sampleStmt.all(r.id) as any[]) } : {}),
    })),
    next: rows.length === limit ? offset + limit : null,
  });
});

/**
 * Classifies creators in bulk: { handles: string[], audience: general|unknown|splus|adult }.
 * 'adult' sets the 18+ flag. An 18+ creator is never downgraded here; it is
 * reported as skipped (as "not found" to a scoped caller, which may not know it exists).
 */
/**
 * Other names a creator is known by: aliases, the Instagram and TikTok sync
 * handles, and accounts named by its profile links on known sites. Grabbit's
 * gateway uses them to match a creator against its own 18+ profiles under any
 * identity, not only the Elitogram handle. Lower-case, without '@'.
 */
const LINK_SITES: [RegExp, RegExp][] = [
  [/^(www\.)?instagram\.com$/, /^\/([a-z0-9._]{1,30})\/?$/],
  [/^(www\.|m\.)?tiktok\.com$/, /^\/@([a-z0-9._]{1,30})\/?$/],
  [/^(www\.|mobile\.)?(x|twitter)\.com$/, /^\/([a-z0-9_]{1,15})\/?$/],
  [/^(www\.)?onlyfans\.com$/, /^\/([a-z0-9._-]{1,50})\/?$/],
  [/^(www\.)?fansly\.com$/, /^\/([a-z0-9._-]{1,50})(\/posts)?\/?$/],
  [/^(www\.|old\.)?reddit\.com$/, /^\/(?:u|user)\/([a-z0-9_-]{1,30})\/?$/],
  [/^(www\.|m\.)?youtube\.com$/, /^\/@([a-z0-9._-]{1,100})\/?$/],
];
function linkHandles(raw: string | null): string[] {
  let list: unknown[] = [];
  try {
    list = JSON.parse(raw || '[]');
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const l of Array.isArray(list) ? list : []) {
    let u: URL;
    try {
      u = new URL(String((l as any)?.url ?? ''));
    } catch {
      continue;
    }
    const host = u.hostname.toLowerCase();
    for (const [h, p] of LINK_SITES) {
      const m = h.test(host) ? p.exec(u.pathname.toLowerCase()) : null;
      if (m) out.push(m[1]);
    }
  }
  return out;
}

creators.get('/creator-identities', (req, res) => {
  // `h` names creators, `a` names accounts. The two namespaces are separate (a
  // creator and an account may share a handle), so each is answered on its own
  // and a caller never reads one as the other.
  const list = (v: unknown) =>
    ([] as unknown[])
      .concat(v ?? [])
      .map((x) => String(x).trim().toLowerCase())
      .filter((x) => /^[a-z0-9._~-]{1,100}$/.test(x))
      .slice(0, 100);
  const handles = list(req.query.h);
  const usernames = list(req.query.a);
  const scope = scopeOf(req);
  // Only creators the caller could see: an identity list is still a fact about a
  // profile. In a scope that is the creator's own profile, or any post by the
  // creator the scope can see (a post held in review under a creator classified
  // general shows in the unknown scope while its creator does not). A deleted
  // post counts only for those who may see it (its uploader, its account
  // author, or a moderator), as with its media.
  const moderator = req.user!.role === 'admin' || can(req.user!, 'profiles');
  const deletedOk = moderator ? '1=1' : '(p.uploader_id = @me OR p.user_id = @me)';
  const inScope = scope
    ? `AND c.adult = 0 AND ${mentionOriginVisibleSql(req)} AND (${creatorScopeSql(scope)} OR EXISTS (SELECT 1 FROM posts p WHERE p.creator_id = c.id AND p.adult = 0 AND (p.deleted = 0 OR ${deletedOk}) AND ${scopeSql(scope)}))`
    : adultUnlocked(req)
      ? ''
      : 'AND c.adult = 0';
  const one = db.prepare(`SELECT c.id, c.handle, c.ig_handle, c.tiktok_handle, c.links FROM creators c WHERE c.handle = @h AND c.deleted = 0 ${inScope}`);
  const account = db.prepare('SELECT 1 FROM users WHERE username = ?');
  const aliases = db.prepare('SELECT alias FROM creator_aliases WHERE creator_id = ?').pluck();
  const items: Record<string, string[]> = {};
  // A creator outside the scope that opens there as a limited profile (general
  // only) is answered too, because the limited profile and the mention links
  // name it. The limited profile hides the creator's other names, so this
  // answer may list only the one name the limited profile shows itself (the
  // @name as written, for a creator made from a mention: `_bs.tv` for
  // `u-bs.tv`). A creator with any other name gets no answer, which the
  // gateway's 18+ check treats as 18+ (closed).
  const outside = db.prepare('SELECT c.id, c.handle, c.ig_handle, c.tiktok_handle, c.links, c.origin, c.display_name FROM creators c WHERE c.handle = ? AND c.deleted = 0 AND c.adult = 0');
  const namesOf = (c: any): string[] => {
    const names = new Set<string>();
    for (const n of [...(aliases.all(c.id) as string[]), c.ig_handle, c.tiktok_handle, ...linkHandles(c.links)]) {
      const v = String(n ?? '').trim().replace(/^@/, '').toLowerCase();
      if (v && v !== c.handle) names.add(v.slice(0, 100));
    }
    return [...names];
  };
  // Which answer a creator gets is decided by the profile the caller can open,
  // before the ordinary branch: in the general scope a creator not classified
  // general opens at most as a limited profile, so it gets the limited name
  // projection even when an owned post (a deleted one included) makes it
  // eligible. Eligibility and the names returned are separate questions.
  const generalProfile = db.prepare(`SELECT 1 FROM creators c WHERE c.id = ? AND ${creatorScopeSql('general')}`);
  const limitedNames = (m: any): string[] | null => {
    const shown = m.origin === 'mention' ? String(m.display_name ?? '').trim().replace(/^@/, '').toLowerCase() : '';
    const names = namesOf(m);
    return names.every((n) => n === shown) ? names : null;
  };
  for (const h of [...new Set(handles)]) {
    const c = one.get({ h, me: req.user!.id }) as any;
    if (scope === 'general') {
      const m = outside.get(h) as any;
      if (!m) continue;
      if (generalProfile.get(m.id)) {
        if (c) items[c.handle] = namesOf(c);
        continue;
      }
      // Limited at most: eligible through the ordinary branch or as a limited
      // profile, answered with the limited projection either way.
      if (!c && !limitedReachable(req, m.id)) continue;
      const names = limitedNames(m);
      if (names) items[m.handle] = names;
      continue;
    }
    if (c) items[c.handle] = namesOf(c);
  }
  // Accounts have no other names; listed when they exist, whatever creator
  // shares the name.
  const accounts = [...new Set(usernames)].filter((u) => account.get(u));
  // The identity binding of every creator answered, read in the same step as
  // its names: Grabbit's gateway requires it to equal the profile's binding.
  const revs: Record<string, string> = {};
  const live = db.prepare('SELECT id FROM creators WHERE handle = ? AND deleted = 0').pluck();
  for (const h of Object.keys(items)) {
    const id = live.get(h) as number | undefined;
    const rev = id ? creatorIdentityRev(id) : null;
    if (rev) revs[h] = rev;
  }
  res.set('Cache-Control', 'private, no-store').json({ items, accounts, revs });
});

creators.post('/creators-classify', requirePerm('profiles'), (req, res) => {
  const audience = parseCreatorClassify(req.body?.audience);
  if (!audience) throw new HttpError(400, 'audience must be general, unknown, splus or adult');
  const raw = Array.isArray(req.body?.handles) ? (req.body.handles as unknown[]) : [];
  const handles = [...new Set(raw.map((h) => str(h, 80).trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
  if (handles.length === 0 || handles.length > 500) throw new HttpError(400, 'Send 1 to 500 handles');
  const scoped = !!scopeOf(req);
  const updated: string[] = [];
  const skipped: { handle: string; reason: string }[] = [];
  // In a scope, a creator made for an @name that the scope shows no post of
  // does not exist there (mentionOriginVisibleSql): naming it, by handle or by
  // an alias, answers "not found" like an unused name and changes nothing.
  const visibleHere = db.prepare(`SELECT 1 FROM creators c WHERE c.id = ? AND ${mentionOriginVisibleSql(req)}`);
  db.transaction(() => {
    for (const h of handles) {
      const hit = findCreatorByName(h);
      const found = hit ? (db.prepare('SELECT id, handle, adult, audience FROM creators WHERE id = ? AND deleted = 0').get(hit.id) as any) : undefined;
      const c = found && (!scoped || visibleHere.get(found.id)) ? found : undefined;
      if (!c || (c.adult && scoped)) {
        skipped.push({ handle: h, reason: 'not found' });
        continue;
      }
      if (audience === 'adult') {
        db.prepare('UPDATE creators SET adult = 1 WHERE id = ?').run(c.id);
      } else if (c.adult) {
        skipped.push({ handle: h, reason: '18+ profiles are not downgraded' });
        continue;
      } else {
        db.prepare('UPDATE creators SET audience = ? WHERE id = ?').run(audience, c.id);
      }
      updated.push(c.handle);
    }
  })();
  // The search index holds text only, so a new audience needs no reindex.
  res.json({ audience, updated, skipped });
});

creators.post('/creators', refuseScoped, requirePerm('profiles'), (req, res) => {
  const handle = str(req.body?.handle, 80).trim().toLowerCase().replace(/^@/, '');
  try {
    const id = createCreator(handle, { displayName: str(req.body?.display_name, 120), adult: !!req.body?.adult });
    res.status(201).json({ id, handle });
  } catch (err) {
    if (err instanceof MediaRejected) throw new HttpError(400, err.message);
    throw err;
  }
});

creators.get(
  '/creators/:handle',
  ah(async (req, res) => {
    const c = loadCreator(req, req.params.handle, { allowLimited: true });
    const json = creatorJson(req, c) as any;
    // Metadata Hub reads (HUB_READS): the performer block is rebuilt from
    // the hub person, merged over the local meta rows, and rendered by the
    // same performerJson mapping. Off, unlinked or hub-down, the response
    // stays exactly the local one creatorJson produced.
    if (c.adult && !c.limited && Array.isArray(json.performers)) {
      const person = await hubPersonForCreator(c.id);
      if (person) {
        const localRows = db
          .prepare(`SELECT * FROM creator_performer_meta WHERE creator_id = ? ORDER BY ${SOURCE_ORDER}`)
          .all(c.id) as Record<string, unknown>[];
        const merged = hubMetaRows(person, localRows).map(performerJson);
        json.performers = merged;
        json.performer = merged[0] ?? null;
      }
    }
    // Unified Identity: with the flag off the field is absent and the
    // response is exactly the one above.
    if (config.hubIdentity) {
      json.linked = (await linkedCreators(req, c)).map((s) => ({ handle: s.handle, display_name: s.display_name, adult: !!s.adult }));
    }
    res.json(json);
  }),
);

creators.get('/creators/:handle/posts', ah(async (req, res) => {
  const c = loadCreator(req, req.params.handle, { allowLimited: true });
  // ?combined=1 (Unified Identity) lists the posts of this profile and of the
  // linked profiles this request may open; every post still passes visible().
  const group: any[] = req.query.combined === '1' && config.hubIdentity ? [c, ...(await linkedCreators(req, c))] : [c];
  const ids = group.map((g) => g.id as number);
  const marks = ids.map(() => '?').join(',');
  const cur = cursorSql(parseCursor(req.query.cursor));
  const limit = 36;
  // ?stacked=1 keeps only posts with more than one item, so the stacks of
  // a large profile can be found without scrolling past every single post.
  let only = req.query.stacked === '1' ? 'AND (SELECT COUNT(*) FROM media m WHERE m.post_id = p.id) > 1' : '';
  // ?kind=image|video keeps the posts that hold at least one item of that
  // kind (the Photos and Videos tabs); a mixed stack is listed under both.
  // ?kind=scene|movie keeps the posts matched to a work of that kind, and
  // a matched post is listed there only, not among the photos and videos.
  const kind = typeof req.query.kind === 'string' && ['image', 'video', 'scene', 'movie'].includes(req.query.kind) ? req.query.kind : null;
  // A match is 18+ data of an 18+ profile: without 18+ unlocked, or on a
  // profile that is not 18+ (any longer), it is as if nothing were matched.
  // It also counts only while the post is still this profile's.
  const matches = group.some((g) => !!g.adult) && adultUnlocked(req);
  const matched = 'EXISTS (SELECT 1 FROM post_works w WHERE w.post_id = p.id AND w.creator_id = p.creator_id';
  if (kind === 'image' || kind === 'video') {
    only += ` AND EXISTS (SELECT 1 FROM media m WHERE m.post_id = p.id AND m.kind = '${kind}')`;
    if (matches) only += ` AND NOT ${matched})`;
  } else if (kind) {
    only += matches ? ` AND ${matched} AND w.kind = '${kind}')` : ' AND 0';
  }
  // ?orient=portrait|landscape|square applies the shared orientation facet
  // (facetSql's orient half), from the first media item of each post.
  // ?mentions=1 adds the posts of other authors whose caption names one of
  // these profiles with an @, so a picture is found on every profile it
  // mentions. Photos and Videos only: a matched work belongs to its owner.
  // The rows are the ones /mentioned lists, and each still passes visible().
  const withMentions = req.query.mentions === '1' && kind !== 'scene' && kind !== 'movie';
  const from = withMentions
    ? `p.id IN (SELECT id FROM posts WHERE creator_id IN (${marks}) UNION SELECT post_id FROM post_mentions WHERE creator_id IN (${marks}))`
    : `p.creator_id IN (${marks})`;
  const rows = db
    .prepare(`SELECT p.id, p.created_at ${POST_FROM} WHERE ${from} AND ${visible(req)} ${only} AND ${orientSql(req.query)} AND ${cur.sql} ORDER BY p.created_at DESC, p.id DESC LIMIT ${limit}`)
    .all(...ids, ...(withMentions ? ids : []), ...cur.args) as any[];
  const items = gridTiles(rows);
  // An owned scene or movie is shown as its work, not as a bare file: the
  // tile carries the matched title, year, studio and the work's picture
  // (the wide still for a scene, the poster for a movie).
  if (matches && (kind === 'scene' || kind === 'movie') && items.length) {
    const works = db
      .prepare(
        `SELECT pw.post_id, pw.work_id, pw.kind, pw.title, w.date, w.site_name, w.poster_path, w.image_path, w.poster_url, w.image_url
         FROM post_works pw LEFT JOIN creator_performer_works w ON w.creator_id = pw.creator_id AND w.source = pw.source AND w.work_id = pw.work_id
         WHERE pw.creator_id IN (${marks}) AND pw.post_id IN (${items.map(() => '?').join(',')})`,
      )
      .all(...ids, ...items.map((t: any) => t.id)) as any[];
    const byPost = new Map(works.map((w) => [w.post_id, w]));
    for (const t of items as any[]) {
      const w = byPost.get(t.id);
      if (!w) continue;
      const wide = w.image_path ?? w.image_url ?? null;
      const tall = w.poster_path ?? w.poster_url ?? null;
      t.work = { work_id: w.work_id, kind: w.kind, title: w.title, year: typeof w.date === 'string' ? w.date.slice(0, 4) : null, site: w.site_name ?? null, cover: w.kind === 'movie' ? (tall ?? wide) : (wide ?? tall) };
    }
  }
  res.json({ items, next: nextCursor(rows, limit) });
}));

// Posts of other authors whose caption mentions this creator (Grabbit 3.0.3).
// Same files, same posts: only the post_mentions row ties them here.
creators.get('/creators/:handle/mentioned', (req, res) => {
  const c = loadCreator(req, req.params.handle, { allowLimited: true });
  const cur = cursorSql(parseCursor(req.query.cursor));
  const limit = 36;
  // The Media tab's filters apply to the mentioned posts too, under the same
  // rules as the creator's own list: ?kind=image|video keeps the posts that
  // hold at least one item of that kind, ?stacked=1 keeps only the posts
  // with more than one item, and ?orient=… is the shared orientation facet.
  const kind = req.query.kind === 'image' || req.query.kind === 'video' ? req.query.kind : null;
  let only = kind ? ` AND EXISTS (SELECT 1 FROM media m WHERE m.post_id = p.id AND m.kind = '${kind}')` : '';
  if (req.query.stacked === '1') only += ' AND (SELECT COUNT(*) FROM media m WHERE m.post_id = p.id) > 1';
  const rows = db
    .prepare(
      `SELECT p.id, p.created_at FROM post_mentions pm ${POST_FROM.replace('FROM posts p', 'JOIN posts p ON p.id = pm.post_id')}
       WHERE pm.creator_id = ? AND (p.creator_id IS NULL OR p.creator_id <> ?) AND ${visible(req)}${only} AND ${orientSql(req.query)} AND ${cur.sql}
       ORDER BY p.created_at DESC, p.id DESC LIMIT ${limit}`,
    )
    .all(c.id, c.id, ...cur.args) as any[];
  res.json({ items: gridTiles(rows), next: nextCursor(rows, limit) });
});

function cleanLinks(v: unknown): { label: string; url: string }[] {
  if (!Array.isArray(v)) return [];
  return v
    .slice(0, 10)
    .map((l: any) => ({ label: str(l?.label, 60).trim(), url: str(l?.url, 500).trim() }))
    .filter((l) => /^https?:\/\//i.test(l.url));
}

creators.patch('/creators/:handle', (req, res) => {
  const c = loadCreator(req, req.params.handle);
  const b = req.body ?? {};
  const manage = can(req.user, 'profiles');
  const sets: string[] = [];
  const args: unknown[] = [];
  const set = (col: string, v: unknown) => {
    sets.push(`${col} = ?`);
    args.push(v);
  };
  if (typeof b.display_name === 'string') set('display_name', str(b.display_name, 120));
  if (typeof b.bio === 'string') set('bio', str(b.bio, 2000));
  if (b.links !== undefined) set('links', JSON.stringify(cleanLinks(b.links)));
  const handleField = (v: unknown) => {
    const h = str(v, 80).trim().replace(/^@/, '').toLowerCase();
    if (h && !/^[a-z0-9._-]{1,60}$/.test(h)) throw new HttpError(400, `Invalid source handle "${h}"`);
    return h || null;
  };
  if (manage) {
    if (b.ig_handle !== undefined) set('ig_handle', handleField(b.ig_handle));
    if (b.tiktok_handle !== undefined) set('tiktok_handle', handleField(b.tiktok_handle));
    if (typeof b.ig_autopoll === 'boolean') set('ig_autopoll', b.ig_autopoll ? 1 : 0);
    if (typeof b.tiktok_autopoll === 'boolean') set('tiktok_autopoll', b.tiktok_autopoll ? 1 : 0);
    if (typeof b.adult === 'boolean') set('adult', b.adult ? 1 : 0);
    if (b.audience !== undefined) {
      const a = parseCreatorClassify(b.audience);
      if (!a || a === 'adult') throw new HttpError(400, 'audience must be general, unknown or splus; use adult for 18+');
      set('audience', a);
    }
  } else if (['ig_handle', 'tiktok_handle', 'ig_autopoll', 'tiktok_autopoll', 'adult', 'audience'].some((k) => b[k] !== undefined)) {
    throw new HttpError(403, 'Changing sync sources, the audience or the 18+ flag needs the profiles permission');
  }
  db.transaction(() => {
    if (sets.length) db.prepare(`UPDATE creators SET ${sets.join(', ')} WHERE id = ?`).run(...args, c.id);
    if (Array.isArray(b.aliases)) {
      const aliases = [...new Set((b.aliases as unknown[]).map((a) => str(a, 60).trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
      for (const a of aliases) {
        if (a === c.handle) continue;
        if (!/^[a-z0-9._-]{1,60}$/.test(a)) throw new HttpError(400, `Invalid alias "${a}"`);
        const other = db.prepare('SELECT id FROM creators WHERE handle = ? AND id != ?').get(a, c.id);
        const taken = db.prepare('SELECT creator_id FROM creator_aliases WHERE alias = ? AND creator_id != ?').get(a, c.id);
        if (other || taken) throw new HttpError(400, `"${a}" already belongs to another profile`);
      }
      db.prepare('DELETE FROM creator_aliases WHERE creator_id = ?').run(c.id);
      const ins = db.prepare('INSERT INTO creator_aliases (alias, creator_id) VALUES (?, ?)');
      for (const a of aliases) if (a !== c.handle) ins.run(a, c.id);
    }
  })();
  reindexCreator(c.id);
  // The edit may have moved the creator out of the caller's scope (e.g. marked
  // 18+): then only acknowledge, like a post edit does, without the profile.
  const scope = scopeOf(req);
  const after = db.prepare(`SELECT * FROM creators c WHERE c.id = ? AND (${scope ? `c.adult = 0 AND ${creatorScopeSql(scope)}` : '1=1'})`).get(c.id);
  if (!after) {
    res.json({ handle: c.handle, out_of_scope: true });
    return;
  }
  res.json(creatorJson(req, after));
});

async function storeImage(req: Request, dir: string, prefix: string): Promise<string> {
  const up = await parseUpload(req);
  try {
    const f = up.files[0];
    if (!f) throw new HttpError(400, 'No file');
    const s = await sniffFile(f.abs);
    if (!s || s.kind !== 'image') throw new HttpError(400, 'Not an image');
    const dest = await placeFile(f.abs, dir, `${prefix}_${Date.now()}`, s.ext);
    return mediaRel(dest);
  } finally {
    await up.cleanup();
  }
}

for (const kind of ['avatar', 'banner'] as const) {
  creators.post(
    `/creators/:handle/${kind}`,
    ah(async (req, res) => {
      const c = loadCreator(req, req.params.handle);
      const rel = await storeImage(req, kind === 'avatar' ? APP_DIRS.avatars : APP_DIRS.banners, `c${c.id}`);
      // The previous picture is kept on disk; the cleaning job may remove it once nothing references it.
      // A picture a moderator chose counts as a known source for scoped requests;
      // anyone else's upload is of unknown source and shows only unscoped.
      const chosen = req.user!.role === 'admin' || can(req.user!, 'profiles');
      db.prepare(`UPDATE creators SET ${kind}_path = ?, ${kind}_source = ? WHERE id = ?`).run(rel, chosen ? 'chosen' : null, c.id);
      res.json({ ok: true, url: `/m/${kind === 'avatar' ? 'ca' : 'cb'}/${c.id}?v=${Date.now()}` });
    }),
  );
}

creators.delete('/creators/:handle', refuseScoped, requirePerm('profiles'), (req, res) => {
  const handle = req.params.handle.toLowerCase();
  if (isReservedName(handle) || validateHandle(handle)) throw new HttpError(400, `"${handle}" is a reserved name and cannot be deleted`);
  const c = loadCreator(req, handle);
  // Soft delete only: rows get a flag, files stay where they are.
  db.transaction(() => {
    db.prepare('UPDATE creators SET deleted = 1, ig_autopoll = 0, tiktok_autopoll = 0 WHERE id = ?').run(c.id);
    db.prepare('UPDATE posts SET deleted = 1, deleted_at = ? WHERE creator_id = ? AND deleted = 0').run(now(), c.id);
  })();
  reindexCreator(c.id);
  res.json({ ok: true });
});

creators.post('/creators/:handle/restore', refuseScoped, requirePerm('profiles'), (req, res) => {
  const c = db.prepare('SELECT id, deleted FROM creators WHERE handle = ?').get(req.params.handle.toLowerCase()) as any;
  if (!c) throw new HttpError(404, 'Profile not found');
  db.transaction(() => {
    db.prepare('UPDATE creators SET deleted = 0 WHERE id = ?').run(c.id);
    db.prepare('UPDATE posts SET deleted = 0, deleted_at = NULL WHERE creator_id = ? AND deleted = 1').run(c.id);
  })();
  reindexCreator(c.id);
  res.json({ ok: true });
});

creators.post('/creators/:handle/follow', (req, res) => {
  const c = loadCreator(req, req.params.handle);
  db.prepare('INSERT OR IGNORE INTO follows (user_id, creator_id, created_at) VALUES (?, ?, ?)').run(req.user!.id, c.id, now());
  res.json({ following: true });
});

creators.delete('/creators/:handle/follow', (req, res) => {
  const c = loadCreator(req, req.params.handle);
  db.prepare('DELETE FROM follows WHERE user_id = ? AND creator_id = ?').run(req.user!.id, c.id);
  res.json({ following: false });
});

/** Merges "from" into "into": posts, files, aliases, follows and sync handles move over. */
creators.post(
  '/creators-merge',
  // A merge moves every post of the source, including ones a scoped caller
  // cannot see, and its answer counts them; it is a moderation action.
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const from = loadCreator(req, str(req.body?.from, 80));
    const into = loadCreator(req, str(req.body?.into, 80));
    if (from.id === into.id) throw new HttpError(400, 'Pick two different profiles');
    let postIds: number[] = [];
    // No post edit moves files while the merge does (withMoveLock).
    await withMoveLock(async () => {
      // Another merge may have finished while this one waited: both profiles must still exist.
      for (const c of [from, into]) {
        const now_ = db.prepare('SELECT handle, deleted FROM creators WHERE id = ?').get(c.id) as { handle: string; deleted: number } | undefined;
        if (!now_ || now_.deleted || now_.handle !== c.handle) throw new HttpError(409, `${c.handle} changed meanwhile; reload and try again`);
      }
      postIds = db.prepare('SELECT id FROM posts WHERE creator_id = ?').pluck().all(from.id) as number[];
      const moved: number[] = [];
      try {
        await moveMediaToAuthor(postIds, { creatorId: into.id }, moved);
        db.transaction(() => {
          // A profile may have been deleted while the files moved (deletes do not
          // take the move lock): then nothing is written.
          for (const c of [from, into]) {
            const now_ = db.prepare('SELECT handle, deleted FROM creators WHERE id = ?').get(c.id) as { handle: string; deleted: number } | undefined;
            if (!now_ || now_.deleted || now_.handle !== c.handle) throw new HttpError(409, `${c.handle} changed meanwhile; reload and try again`);
          }
          // The source is read again here: it may have been classified (18+ or
          // general) while the files were moving, and the merged profile must carry
          // its current classification, not the snapshot taken before the move.
          const cur = db.prepare('SELECT * FROM creators WHERE id = ?').get(from.id) as any;
          if (cur) Object.assign(from, cur);
          db.prepare('UPDATE posts SET creator_id = ? WHERE creator_id = ?').run(into.id, from.id);
          db.prepare('UPDATE creator_aliases SET creator_id = ? WHERE creator_id = ?').run(into.id, from.id);
          db.prepare('INSERT OR IGNORE INTO creator_aliases (alias, creator_id) VALUES (?, ?)').run(from.handle, into.id);
          db.prepare('INSERT OR IGNORE INTO follows (user_id, creator_id, created_at) SELECT user_id, ?, created_at FROM follows WHERE creator_id = ?').run(into.id, from.id);
          db.prepare('DELETE FROM follows WHERE creator_id = ?').run(from.id);
          // Mentions follow the merge; a post of the merged profile no longer mentions its own creator.
          db.prepare('INSERT OR IGNORE INTO post_mentions (post_id, creator_id, name) SELECT post_id, ?, name FROM post_mentions WHERE creator_id = ?').run(into.id, from.id);
          db.prepare('DELETE FROM post_mentions WHERE creator_id = ?').run(from.id);
          db.prepare('DELETE FROM post_mentions WHERE creator_id = ? AND post_id IN (SELECT id FROM posts WHERE creator_id = ?)').run(into.id, into.id);
          db.prepare(
            `UPDATE creators SET
               ig_handle = COALESCE(ig_handle, ?), tiktok_handle = COALESCE(tiktok_handle, ?),
               avatar_source = CASE WHEN avatar_path IS NULL THEN ? ELSE avatar_source END, banner_source = CASE WHEN banner_path IS NULL THEN ? ELSE banner_source END,
               avatar_path = COALESCE(avatar_path, ?), banner_path = COALESCE(banner_path, ?),
               bio = CASE WHEN bio = '' THEN ? ELSE bio END, adult = MAX(adult, ?),
               audience = CASE WHEN audience = 'splus' OR ? = 'splus' THEN 'splus' WHEN audience = 'general' OR ? = 'general' THEN 'general' ELSE audience END
             WHERE id = ?`,
          ).run(from.ig_handle, from.tiktok_handle, from.avatar_source, from.banner_source, from.avatar_path, from.banner_path, from.bio, from.adult, from.audience, from.audience, into.id);
          // The emptied profile keeps its row (soft-deleted), but its handle is freed to live on as an alias.
          db.prepare("UPDATE creators SET deleted = 1, ig_autopoll = 0, tiktok_autopoll = 0, handle = handle || '~merged' || id WHERE id = ?").run(from.id);
        })();
      } catch (err) {
        // The merge wrote nothing: the files go back to their posts' authors.
        await returnMediaHome(moved);
        throw err;
      }
    });
    reindexCreator(into.id);
    for (const uid of db.prepare('SELECT user_id FROM follows WHERE creator_id = ?').pluck().all(into.id) as number[]) {
      notify({ userId: uid, kind: 'system', creatorId: into.id, text: `${from.handle} was merged into ${into.handle}`, url: `/u/${into.handle}` });
    }
    res.json({ ok: true, moved: postIds.length, into: into.handle });
  }),
);

creators.get('/creators-deleted', refuseScoped, requirePerm('profiles'), (_req, res) => {
  res.json({ items: db.prepare("SELECT id, handle, display_name FROM creators WHERE deleted = 1 AND handle NOT LIKE '%~merged%' ORDER BY handle").all() });
});


// --- ThePornDB performer links ------------------------------------------------
// Ported from Grabbit's Adflix pattern: server-side search, a candidate the
// editor picks by hand, an explicit confirm, then the metadata is stored
// locally and local data wins. Attaching fills only empty creator fields
// (the importer's applyProfile precedent) and never overwrites them.

function loadCreatorById(req: Request, id: number): any {
  const c = db.prepare('SELECT * FROM creators WHERE id = ? AND deleted = 0').get(id) as any;
  if (!c) throw new HttpError(404, 'Profile not found');
  // An 18+ profile is invisible until unlocked, here as everywhere.
  if (c.adult && !adultUnlocked(req)) throw new HttpError(404, 'Profile not found');
  return c;
}

const EXTRAS_MAX_JSON = 32_768;

/** The extras column value for a fetched detail, size-bounded. */
function extrasJsonOf(meta: PerformerMeta & { galleries?: WebGallery[] }): string {
  const extras: Record<string, unknown> = { ...meta.extras, sites: meta.sites, studios: meta.studios, counts: meta.counts };
  const galleries = (meta.galleries ?? []).slice(0, MAX_GALLERIES);
  if (galleries.length) extras.galleries = galleries;
  let json = JSON.stringify(extras);
  // Bound the column: galleries go first, then studios, then sites; the fields stay.
  while (json.length > EXTRAS_MAX_JSON && galleries.length) {
    galleries.pop();
    if (!galleries.length) delete extras.galleries;
    json = JSON.stringify(extras);
  }
  while (json.length > EXTRAS_MAX_JSON && (extras.studios as string[]).length) {
    (extras.studios as string[]).pop();
    json = JSON.stringify(extras);
  }
  while (json.length > EXTRAS_MAX_JSON && (extras.sites as unknown[]).length) {
    (extras.sites as unknown[]).pop();
    json = JSON.stringify(extras);
  }
  return json;
}

/**
 * What storePerformerMeta persists: a TPDB detail, or a TheNude parse
 * normalised onto the same shape. A TheNude row's legacy tpdb_id column
 * carries 'thenude:<id>' so its UNIQUE constraint keeps guarding
 * duplicate links; source/source_id/source_url carry the real origin.
 */
interface StoredPerformer extends PerformerMeta {
  source: string;
  source_id: string;
  source_url: string | null;
  galleries?: WebGallery[];
  /** Pictures handed over with a saved page, by URL; used instead of a download. */
  image_bytes?: Map<string, Buffer>;
}
const tpdbStored = (meta: PerformerMeta): StoredPerformer => ({ ...meta, source: 'tpdb', source_id: meta.tpdb_id, source_url: null });
const webStored = (source: string, meta: WebMeta): StoredPerformer => ({
  tpdb_id: `${source}:${meta.source_id}`,
  slug: null,
  name: meta.name,
  image_url: meta.image_url,
  bio: meta.bio,
  rating: null,
  born: meta.born,
  nationality: meta.nationality,
  gender: meta.gender,
  birthplace: meta.birthplace,
  aliases: meta.aliases,
  extras: meta.extras,
  sites: meta.sites,
  studios: meta.studios,
  counts: meta.counts,
  image_urls: meta.image_urls,
  galleries: meta.galleries,
  source,
  source_id: meta.source_id,
  source_url: meta.source_url,
});
const thenudeStored = (meta: ThenudeMeta): StoredPerformer => ({
  tpdb_id: `thenude:${meta.source_id}`,
  slug: null,
  name: meta.name,
  image_url: meta.image_url,
  bio: meta.bio,
  rating: null,
  born: meta.born,
  nationality: null,
  gender: null,
  birthplace: meta.birthplace,
  aliases: meta.aliases,
  extras: meta.extras,
  sites: meta.sites,
  studios: meta.studios,
  counts: meta.counts,
  image_urls: meta.image_urls,
  source: 'thenude',
  source_id: meta.source_id,
  source_url: meta.source_url,
});

/** 409 when a performer (either source) is already linked to another creator. */
function refusePerformerTaken(creatorId: number, source: string, sourceId: string, legacyKey: string): void {
  const taken = db
    .prepare('SELECT creator_id FROM creator_performer_meta WHERE tpdb_id = ? OR (source = ? AND source_id = ?)')
    .get(legacyKey, source, sourceId) as { creator_id: number } | undefined;
  if (taken && taken.creator_id !== creatorId) {
    const other = db.prepare('SELECT handle FROM creators WHERE id = ?').pluck().get(taken.creator_id) as string | undefined;
    throw new HttpError(409, `That performer is already linked to ${other ? `@${other}` : 'another profile'}`);
  }
}

/** HTTP status for a TheNude failure; messages never carry request data. */
function thenudeStatus(e: ThenudeError): number {
  if (e.code === 'bad-url') return 400;
  if (e.code === 'rate-limited') return 429;
  return 502;
}

/** HTTP status for a web-source failure; same codes as TheNude's. */
function webStatus(e: WebSourceError): number {
  if (e.code === 'bad-url') return 400;
  if (e.code === 'rate-limited') return 429;
  return 502;
}

/**
 * Stores a fetched performer detail on a creator: the link row is replaced
 * (attach, change-match and refresh all land here), the gallery is cached
 * locally first so the stored paths are the ones that actually arrived, and
 * the creator's own fields are only ever filled while empty.
 */
const storingPerformer = new Map<number, Promise<unknown>>();

/** What makes a stored link "this performer": the TPDB id, or the source's own id. */
interface LinkIdentity {
  tpdb_id: string | null;
  source_id?: string | null;
}

function sameLink(source: string, a: LinkIdentity, b: LinkIdentity): boolean {
  return source === 'tpdb' ? a.tpdb_id === b.tpdb_id : (a.source_id ?? null) === (b.source_id ?? null);
}

/**
 * One store per creator at a time. Two that overlapped (a double refresh,
 * a refresh during a change-match) would each replace the gallery the
 * other had not stored yet, and the loser's downloaded files would stay on
 * disk with no row listing them.
 */
function storePerformerMeta(c: any, meta: StoredPerformer, basedOn?: LinkIdentity): Promise<void> {
  const before = storingPerformer.get(c.id) ?? Promise.resolve();
  const mine = before.then(
    () => storePerformerMetaNow(c, meta, basedOn),
    () => storePerformerMetaNow(c, meta, basedOn),
  );
  storingPerformer.set(c.id, mine);
  const done = () => {
    if (storingPerformer.get(c.id) === mine) storingPerformer.delete(c.id);
  };
  mine.then(done, done);
  return mine;
}

async function storePerformerMetaNow(c: any, meta: StoredPerformer, basedOn?: LinkIdentity): Promise<void> {
  const fetchedAt = now();
  // The stamp names the files; unique, so two sources stored in the same
  // millisecond never write the same names.
  // IAFD's browser check reads the TLS fingerprint, so its pictures
  // are fetched through the impersonating sidecar like its pages.
  const imageFetch = meta.source === 'iafd' ? impersonatedFetch : fetch;
  const images = await cachePerformerImages(c.id, meta.image_urls, uniqueImageStamp(), imageFetch, meta.image_bytes);
  let replaced: string[] = [];
  let staleWorks: { poster_path: string | null; image_path: string | null }[] = [];
  const store = db.transaction(() => {
    // Read here, after the download: this is the row the insert replaces.
    const previous = db.prepare('SELECT images, tpdb_id, source_id FROM creator_performer_meta WHERE creator_id = ? AND source = ?').get(c.id, meta.source) as any;
    // A refresh re-fetches the link it read before a slow network call. If
    // that link was changed or removed meanwhile, storing the answer would
    // put the old performer back and drop the new one's filmography.
    if (basedOn && (!previous || !sameLink(meta.source, previous, basedOn))) {
      throw new HttpError(409, 'The linked performer changed while it was being refreshed; refresh it again');
    }
    replaced = previous ? parseStringArray(previous.images) : [];
    // A link that now points at a different performer (change-match) takes
    // nothing of the old one along: its stored filmography goes with it.
    const samePerformer = !previous || sameLink(meta.source, previous, meta);
    if (!samePerformer) {
      staleWorks = db.prepare('SELECT poster_path, image_path FROM creator_performer_works WHERE creator_id = ? AND source = ?').all(c.id, meta.source) as typeof staleWorks;
      db.prepare('DELETE FROM creator_performer_works WHERE creator_id = ? AND source = ?').run(c.id, meta.source);
    }
    db.prepare(
      `INSERT INTO creator_performer_meta (creator_id, tpdb_id, slug, name, image_url, bio, rating, born, nationality, gender, birthplace, aliases, extras, images, fetched_at, updated_at, source, source_id, source_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(creator_id, source) DO UPDATE SET tpdb_id = excluded.tpdb_id, slug = excluded.slug, name = excluded.name,
         image_url = excluded.image_url, bio = excluded.bio, rating = excluded.rating, born = excluded.born,
         nationality = excluded.nationality, gender = excluded.gender, birthplace = excluded.birthplace,
         aliases = excluded.aliases, extras = excluded.extras, images = excluded.images,
         fetched_at = excluded.fetched_at, updated_at = excluded.updated_at,
         source = excluded.source, source_id = excluded.source_id, source_url = excluded.source_url`,
    ).run(
      c.id,
      meta.tpdb_id,
      meta.slug,
      meta.name,
      meta.image_url,
      meta.bio,
      meta.rating,
      meta.born,
      meta.nationality,
      meta.gender,
      meta.birthplace,
      JSON.stringify(meta.aliases),
      extrasJsonOf(meta),
      JSON.stringify(images),
      fetchedAt,
      fetchedAt,
      meta.source,
      meta.source_id,
      meta.source_url,
    );
    // Fill empty fields only; a name or bio the profile already carries is
    // local data and wins over TPDB, as with an imported profile sidecar.
    if (!c.display_name || c.display_name === c.handle) db.prepare('UPDATE creators SET display_name = ? WHERE id = ?').run(meta.name.slice(0, 120), c.id);
    if (!c.bio && meta.bio) db.prepare('UPDATE creators SET bio = ? WHERE id = ?').run(meta.bio.slice(0, 2000), c.id);
  });
  try {
    store();
  } catch (err) {
    // Nothing was stored, so nothing lists the pictures just downloaded.
    await removePerformerImageFiles(images);
    throw err;
  }
  void removeWorkImageFiles(staleWorks.flatMap((r) => [r.poster_path, r.image_path]));
  // A missing picture is filled from the performer image through the same
  // squareAvatar pipeline the importer uses. Best effort: a picture TPDB
  // or the network will not give never fails the link itself.
  if (!c.avatar_path && meta.image_url) {
    const tmp = mediaAbs(`${APP_DIRS.tmp}/performer-${c.id}-${Date.now()}`);
    try {
      const buf = await fetchPerformerImage(meta.image_url, { timeoutMs: 30_000, fetchImpl: imageFetch });
      if (!buf) throw new Error('performer picture: not downloaded');
      await fsp.writeFile(tmp, buf);
      const rel = await squareAvatar(tmp, `c${c.id}`);
      db.prepare("UPDATE creators SET avatar_path = ?, avatar_source = 'profile' WHERE id = ? AND avatar_path IS NULL").run(rel, c.id);
    } catch {
      /* the cached gallery still shows in the performer section */
    } finally {
      await fsp.rm(tmp, { force: true });
    }
  }
  // Files the new gallery replaced are retired; unlisted files stop serving.
  await removePerformerImageFiles(replaced.filter((p) => !images.includes(p)));
  // Every picture the source brought also lands in the profile's library.
  await librarySaveSourcePictures(c, meta, images, fetchedAt);
  reindexCreator(c.id);
}

/** The name a source's library posts carry: its label on the Källor tab. */
function sourceLabelOf(source: string): string {
  if (source === 'tpdb') return 'ThePornDB';
  if (source === 'thenude') return 'TheNude';
  return isWebSource(source) ? WEB_SOURCES[source].label : source;
}

/**
 * Saves the pictures a performer store just cached into the creator's
 * library: those her library does not already hold become ONE post under
 * the source's label, through the same createPost pipeline a downloaded
 * picture set uses (same attribution shape, same audience handling).
 * Novelty is per picture, by bytes: a media row of one of her own posts
 * with the same sha256, or a purged dedupe delete, keeps a picture out --
 * so a refresh that brings nothing new creates nothing, and one that
 * adds three pictures posts exactly those three. The cache files stay
 * where they are; createPost is handed copies. Best effort: the link is
 * already stored, so a failure here is logged, never thrown.
 */
async function librarySaveSourcePictures(c: any, meta: StoredPerformer, images: string[], fetchedAt: number): Promise<void> {
  if (!images.length) return;
  try {
    const known = db.prepare('SELECT 1 FROM media m JOIN posts p ON p.id = m.post_id WHERE p.creator_id = ? AND m.sha256 = ? LIMIT 1');
    const purged = db.prepare("SELECT 1 FROM dedupe_deletes WHERE sha256 = ? AND state = 'purged' AND kind = 'post' LIMIT 1");
    const seen = new Set<string>();
    const fresh: { abs: string; ext: string }[] = [];
    for (const served of images) {
      const file = performerImageFile(served);
      if (!file) continue;
      const abs = mediaAbs(path.join(APP_DIRS.performers, file));
      const sha = await sha256File(abs).catch(() => null);
      if (!sha || seen.has(sha)) continue;
      seen.add(sha);
      if (known.get(c.id, sha) || purged.get(sha)) continue;
      fresh.push({ abs, ext: path.extname(file) });
    }
    if (!fresh.length) return;
    const dir = mediaAbs(`${APP_DIRS.tmp}/srclib-${c.id}-${meta.source}-${Date.now()}`);
    try {
      await fsp.mkdir(dir, { recursive: true });
      const files: { abs: string; name: string }[] = [];
      for (let i = 0; i < fresh.length; i++) {
        const name = `picture-${String(i + 1).padStart(2, '0')}${fresh[i].ext}`;
        const staged = path.join(dir, name);
        await fsp.copyFile(fresh[i].abs, staged);
        files.push({ abs: staged, name });
      }
      await createPost({
        author: { creatorId: c.id },
        // posts.uploader_id references users: a store has no caller row to
        // name (the refresh may be a job's), so it stores null, as the
        // gallery download does for API clients.
        uploaderId: null,
        caption: sourceLabelOf(meta.source),
        sourceUrl: meta.source === 'tpdb' ? tpdbPerformerUrl(meta) : meta.source_url,
        sourceKey: `${meta.source}-performer-pictures:${meta.source_id}:${fetchedAt}`,
        adult: true,
        audience: 'unknown',
        files,
      });
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch (err) {
    console.error(`Source pictures for creator ${c.id} (${meta.source}) could not be saved to the library: ${(err as Error).message}`);
  }
}

creators.post(
  '/creators/:id/performer',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    if (!c.adult) throw new HttpError(400, 'Performer metadata can only be attached to an 18+ profile');
    const tpdbId = str(req.body?.tpdbId, 100).trim();
    if (!tpdbId) throw new HttpError(400, 'Send the tpdbId of the performer to link');
    const refuseTaken = (metaId: string) => refusePerformerTaken(c.id, 'tpdb', metaId, metaId);
    refuseTaken(tpdbId);
    let meta: PerformerMeta | null;
    try {
      meta = await tpdb.getPerformer(tpdbId);
    } catch (e) {
      if (e instanceof TpdbError) throw new HttpError(tpdbStatus(e), e.message);
      throw e;
    }
    if (!meta) throw new HttpError(404, 'That performer was not found on ThePornDB');
    // TPDB answers the record it holds for the id; the stored id is its own.
    refuseTaken(meta.tpdb_id);
    // Attaching to a creator that already holds a link replaces it
    // (change-match); refuseTaken above still guards every other creator.
    await storePerformerMeta(c, tpdbStored(meta));
    const fresh = db.prepare('SELECT * FROM creators WHERE id = ?').get(c.id) as any;
    res.json({ ok: true, performer: performerOf(c.id), creator: creatorJson(req, fresh) });
  }),
);

// --- TheNude performer links --------------------------------------------------
// Second source for performers TPDB does not carry: the editor pastes a
// TheNude profile URL, the server fetches and parses the page and answers
// a preview; only the explicit attach stores anything. The same guards
// apply as for TPDB: 18+ profiles only, one creator per performer.

creators.post(
  '/creators/:id/performer/thenude/preview',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    if (!c.adult) throw new HttpError(400, 'Performer metadata can only be attached to an 18+ profile');
    const url = str(req.body?.url, 2048).trim();
    if (!parseThenudeUrl(url)) throw new HttpError(400, 'Paste a TheNude profile URL, e.g. https://www.thenude.com/Eufrat_3278.htm');
    let meta: ThenudeMeta;
    try {
      meta = await thenude.getPerformerByUrl(url);
    } catch (e) {
      if (e instanceof ThenudeError) throw new HttpError(thenudeStatus(e), e.message);
      throw e;
    }
    res.json({
      candidate: {
        source: 'thenude',
        source_id: meta.source_id,
        source_url: meta.source_url,
        name: meta.name,
        image_url: meta.image_url,
        bio: meta.bio,
        born: meta.born,
        birthplace: meta.birthplace,
        aliases: meta.aliases,
        extras: meta.extras,
        studios: meta.studios,
        image_urls: meta.image_urls,
      },
    });
  }),
);

creators.post(
  '/creators/:id/performer/thenude',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    if (!c.adult) throw new HttpError(400, 'Performer metadata can only be attached to an 18+ profile');
    const url = str(req.body?.url, 2048).trim();
    const ref = parseThenudeUrl(url);
    if (!ref) throw new HttpError(400, 'Paste a TheNude profile URL, e.g. https://www.thenude.com/Eufrat_3278.htm');
    refusePerformerTaken(c.id, 'thenude', ref.id, `thenude:${ref.id}`);
    let meta: ThenudeMeta;
    try {
      meta = await thenude.getPerformerByUrl(url);
    } catch (e) {
      if (e instanceof ThenudeError) throw new HttpError(thenudeStatus(e), e.message);
      throw e;
    }
    refusePerformerTaken(c.id, 'thenude', meta.source_id, `thenude:${meta.source_id}`);
    // Attaching over an existing link replaces it (change-match), as TPDB.
    await storePerformerMeta(c, thenudeStored(meta));
    const fresh = db.prepare('SELECT * FROM creators WHERE id = ?').get(c.id) as any;
    res.json({ ok: true, performer: performerOf(c.id), creator: creatorJson(req, fresh) });
  }),
);

// --- Web performer sources (IAFD, Boobpedia, AFDB, EuroPornstar, Babepedia, TikTok) ---

/**
 * One web source profile: fetched from the source, or -- when the request
 * carries `html` -- parsed from the page the editor saved in their own
 * browser (only for a source that refuses server requests).
 */
async function loadWebMeta(source: string, url: string, html: unknown): Promise<WebMeta> {
  try {
    if (typeof html === 'string' && html) return parseSavedPage(source, url, html);
    return await getWebPerformer(source, url);
  } catch (e) {
    if (e instanceof WebSourceError) {
      // 409 tells the client this source wants a saved page, not a retry.
      if (e.code === 'blocked' && acceptsSavedPage(source)) throw new HttpError(409, e.message);
      throw new HttpError(webStatus(e), e.message);
    }
    throw e;
  }
}

/**
 * The pictures a request carries next to a saved page (`images`: a list of
 * { url, data } with base64 data), for a source whose pictures the server
 * cannot fetch. Undefined for every other source and for a fetched page,
 * so those keep downloading.
 */
function savedImagesOf(source: string, body: any): Map<string, Buffer> | undefined {
  if (!takesSavedImages(source) || typeof body?.html !== 'string' || !body.html) return undefined;
  const out = new Map<string, Buffer>();
  for (const it of Array.isArray(body.images) ? body.images.slice(0, 40) : []) {
    if (typeof it?.url !== 'string' || it.url.length > 600 || typeof it?.data !== 'string' || !/^[A-Za-z0-9+/]{1,800000}={0,2}$/.test(it.data)) continue;
    out.set(it.url, Buffer.from(it.data, 'base64'));
  }
  return out;
}

// The TheNude flow generalised: the editor picks a source and pastes a
// profile URL, the server fetches and parses the page and answers a
// preview; only the explicit attach stores anything. One stored row per
// source per creator, so sources never overwrite each other's values.

creators.post(
  '/creators/:id/performer/web/preview',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    if (!c.adult) throw new HttpError(400, 'Performer metadata can only be attached to an 18+ profile');
    const source = str(req.body?.source, 20).trim();
    if (!isWebSource(source)) throw new HttpError(400, 'Unknown performer source');
    const url = str(req.body?.url, 2048).trim();
    if (!parseWebUrl(source, url)) throw new HttpError(400, `Paste a ${WEB_SOURCES[source].label} profile URL`);
    const meta = await loadWebMeta(source, url, req.body?.html);
    res.json({
      candidate: {
        source,
        source_id: meta.source_id,
        source_url: meta.source_url,
        name: meta.name,
        image_url: meta.image_url,
        bio: meta.bio,
        born: meta.born,
        birthplace: meta.birthplace,
        aliases: meta.aliases,
        extras: meta.extras,
        studios: meta.studios,
        image_urls: meta.image_urls,
        galleries: meta.galleries.length,
        sites: meta.sites.length,
      },
    });
  }),
);

creators.post(
  '/creators/:id/performer/web',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    if (!c.adult) throw new HttpError(400, 'Performer metadata can only be attached to an 18+ profile');
    const source = str(req.body?.source, 20).trim();
    if (!isWebSource(source)) throw new HttpError(400, 'Unknown performer source');
    const url = str(req.body?.url, 2048).trim();
    const ref = parseWebUrl(source, url);
    if (!ref) throw new HttpError(400, `Paste a ${WEB_SOURCES[source].label} profile URL`);
    refusePerformerTaken(c.id, source, ref.id, `${source}:${ref.id}`);
    const meta = await loadWebMeta(source, url, req.body?.html);
    refusePerformerTaken(c.id, source, meta.source_id, `${source}:${meta.source_id}`);
    // Attaching over an existing link of the same source replaces it
    // (change-match); other sources' links are untouched.
    await storePerformerMeta(c, { ...webStored(source, meta), image_bytes: savedImagesOf(source, req.body) });
    const fresh = db.prepare('SELECT * FROM creators WHERE id = ?').get(c.id) as any;
    res.json({ ok: true, performer: performerOf(c.id), creator: creatorJson(req, fresh) });
  }),
);

// --- Link suggestions (P6: the Accounts surface) ----------------------------------
// Suggestions are computed from data elitogram already holds, and only
// from exact identities: a URL one of this creator's own linked sources
// lists in its sites (her other profiles, as those sources report them),
// or a source profile URL in the profile's own free-form links. A URL
// counts only when it parses as that source's profile URL and the
// performer it names is not linked to any other profile -- identity is
// the source's own id, never a name match, so a suggestion can never
// point at someone else's profile. Nothing is linked here: the client
// shows each suggestion with a Link button that runs the ordinary
// preview/attach flow, and only the editor's confirm stores anything.

/** Which paste-a-link source a stored site URL belongs to, if any (the client dialog's map, server-side). */
const SUGGESTION_HOSTS: Record<string, string> = {
  'iafd.com': 'iafd',
  'boobpedia.com': 'boobpedia',
  'adultfilmdatabase.com': 'afdb',
  'europornstar.com': 'europornstar',
  'pornteengirl.com': 'pornteengirl',
  'eurobabeindex.com': 'eurobabeindex',
  'thenude.com': 'thenude',
  'babepedia.com': 'babepedia',
  'indexxx.com': 'indexxx',
  'metart.com': 'metart',
  'metartmagazine.com': 'metartmagazine',
  'pornpics.com': 'pornpics',
  'auntmia.com': 'auntmia',
  'babesandstars.com': 'babesandstars',
  'iamxxx.com': 'iamxxx',
  'eroticbeauties.net': 'eroticbeauties',
  'eporner.com': 'eporner',
  'themoviedb.org': 'tmdb',
  'pornhub.com': 'pornhub',
};

interface LinkSuggestion {
  source: string;
  label: string;
  source_id: string;
  name: string;
  url: string;
  via: string;
}

creators.get(
  '/creators/:id/link-suggestions',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    if (!c.adult) throw new HttpError(400, 'Performer sources can only be suggested for an 18+ profile');
    const mine = db.prepare('SELECT * FROM creator_performer_meta WHERE creator_id = ?').all(c.id) as any[];
    const linkedSources = new Set(mine.map((m) => m.source));
    const taken = new Map<string, number>();
    for (const row of db.prepare('SELECT source, source_id, creator_id FROM creator_performer_meta WHERE source_id IS NOT NULL').all() as any[]) {
      taken.set(`${row.source}:${row.source_id}`, row.creator_id);
    }
    const out: LinkSuggestion[] = [];
    const seen = new Set<string>();
    const consider = (rawUrl: unknown, name: string, via: string): void => {
      if (typeof rawUrl !== 'string' || !rawUrl) return;
      let host = '';
      try {
        host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
      } catch {
        return;
      }
      const source = SUGGESTION_HOSTS[host];
      if (!source || linkedSources.has(source)) return;
      const ref = source === 'thenude' ? parseThenudeUrl(rawUrl) : parseWebUrl(source, rawUrl);
      if (!ref) return;
      const key = `${source}:${ref.id}`;
      if (seen.has(key)) return;
      const owner = taken.get(key);
      if (owner !== undefined && owner !== c.id) return; // already another profile's link: it can never be this one's
      seen.add(key);
      out.push({ source, label: source === 'thenude' ? 'TheNude' : WEB_SOURCES[source].label, source_id: ref.id, name, url: ref.url, via });
    };
    for (const m of mine) {
      let extras: any = {};
      try {
        extras = JSON.parse(m.extras || '{}');
      } catch {
        extras = {};
      }
      const via = `Listed by ${m.source === 'tpdb' ? 'ThePornDB' : m.source === 'thenude' ? 'TheNude' : (WEB_SOURCES[m.source]?.label ?? m.source)}`;
      for (const s of Array.isArray(extras?.sites) ? extras.sites : []) {
        if (s && typeof s.url === 'string') consider(s.url, typeof s.name === 'string' && s.name ? s.name : '', via);
      }
    }
    let ownLinks: unknown = [];
    try {
      ownLinks = JSON.parse(c.links || '[]');
    } catch {
      ownLinks = [];
    }
    for (const l of Array.isArray(ownLinks) ? ownLinks : []) {
      const url = typeof l === 'string' ? l : (l as any)?.url;
      const label = typeof l === 'object' && l ? String((l as any).label ?? '') : '';
      if (typeof url === 'string') consider(url, label, 'Listed on this profile');
    }
    out.sort((a, b) => a.label.localeCompare(b.label));
    res.json({ suggestions: out });
  }),
);

// --- Picture sets of a linked web source -----------------------------------------
// A set the linked profile page lists, downloaded as ONE keyed post on the
// creator: its pictures at full size, in the page's order. The key
// (<source>-gallery:<set id>) makes a second download of the same set a
// no-op that points at the existing post. Only a set stored on the
// creator's own link of that source can be downloaded, so the route never
// fetches a page the profile does not list.

function galleryPostKey(source: string, setId: string): string {
  return `${source}-gallery:${setId}`;
}

function galleryPostOf(source: string, setId: string): { id: number } | undefined {
  return db.prepare('SELECT id FROM posts WHERE source_key = ? AND deleted = 0').get(galleryPostKey(source, setId)) as { id: number } | undefined;
}

// One set is a bounded job: at most MAX_GALLERY_IMAGES pictures (the page
// parser's cap), this many bytes in all, and this long. Pictures go to
// disk as they arrive, so the set is never held in memory.
const GALLERY_SET_MAX_BYTES = 200 * 1024 * 1024;
const GALLERY_SET_DEADLINE_MS = 4 * 60_000;
/** Sets being downloaded right now, by post key: a second request waits for nothing and is refused. */
const gallerySetsInFlight = new Set<string>();

/**
 * Downloads a set's pictures into a staging folder, in the page's order.
 * A picture that will not download, is not an image, or falls outside the
 * byte budget or the deadline counts as failed, never fatal: the caller
 * decides what a partial (or empty) staging means for its post. A page
 * carrying a video instead (an Eporner video page) stages that one file
 * after the pictures, under its own size cap; a download whose bytes are
 * not a video counts as failed the same way.
 */
async function stageGalleryPictures(source: string, page: WebGalleryPage, dir: string): Promise<{ files: { abs: string; name: string }[]; failed: number }> {
  const deadline = Date.now() + GALLERY_SET_DEADLINE_MS;
  const files = [] as { abs: string; name: string }[];
  let bytes = 0;
  let failed = 0;
  for (const url of page.image_urls) {
    // Out of time or over the byte budget: the rest of the set counts as not fetched.
    if (Date.now() > deadline || bytes >= GALLERY_SET_MAX_BYTES) {
      failed++;
      continue;
    }
    const buf = await getWebGalleryImage(source, url);
    const sniff = buf ? sniffBuffer(buf) : null;
    if (!buf || !sniff || sniff.kind !== 'image' || bytes + buf.length > GALLERY_SET_MAX_BYTES) {
      failed++;
      continue;
    }
    bytes += buf.length;
    const name = `picture-${String(files.length + 1).padStart(2, '0')}${sniff.ext}`;
    const abs = `${dir}/${name}`;
    await fsp.writeFile(abs, buf);
    files.push({ abs, name });
  }
  if (page.video) {
    const abs = `${dir}/video.mp4`;
    const got = await downloadWebGalleryVideo(source, page, abs);
    const head = got ? await fsp.readFile(abs).then((b) => b.subarray(0, 64)).catch(() => null) : null;
    const sniff = head ? sniffBuffer(head) : null;
    if (got && sniff?.kind === 'video') {
      files.push({ abs, name: `video${sniff.ext}` });
    } else {
      failed++;
      if (got) await fsp.unlink(abs).catch(() => undefined);
    }
  }
  return { files, failed };
}

creators.post(
  '/creators/:id/performer/web/gallery/download',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    if (!c.adult) throw new HttpError(400, 'Picture sets are only available on an 18+ profile');
    const source = str(req.body?.source, 20).trim();
    if (!isWebSource(source) || !hasGalleryDownload(source)) throw new HttpError(400, 'This source has no downloadable picture sets');
    const label = WEB_SOURCES[source].label;
    const ref = parseWebGalleryUrl(source, str(req.body?.url, 2048).trim());
    if (!ref) throw new HttpError(400, `That is not a ${label} picture set`);
    const link = db.prepare('SELECT extras FROM creator_performer_meta WHERE creator_id = ? AND source = ?').get(c.id, source) as { extras: string | null } | undefined;
    if (!link) throw new HttpError(404, `This profile is not linked to ${label}`);
    let listed: unknown = [];
    try {
      listed = JSON.parse(link.extras || '{}')?.galleries;
    } catch {
      /* an unreadable extras bag lists no sets */
    }
    const stored = (Array.isArray(listed) ? listed : []).find((g: any) => g && typeof g.url === 'string' && parseWebGalleryUrl(source, g.url)?.id === ref.id) as { title?: unknown } | undefined;
    if (!stored) throw new HttpError(400, `That picture set is not listed on the linked ${label} profile`);
    const existing = galleryPostOf(source, ref.id);
    if (existing) {
      res.json({ ok: true, already: true, post_id: existing.id });
      return;
    }
    const key = galleryPostKey(source, ref.id);
    if (gallerySetsInFlight.has(key)) throw new HttpError(409, 'That picture set is already being downloaded');
    gallerySetsInFlight.add(key);
    const dir = mediaAbs(`${APP_DIRS.tmp}/webgallery-${c.id}-${source}-${ref.id}-${Date.now()}`);
    try {
      let page: Awaited<ReturnType<typeof getWebGallery>>;
      try {
        page = await getWebGallery(source, ref.url);
      } catch (e) {
        if (e instanceof WebSourceError) throw new HttpError(webStatus(e), e.message);
        throw e;
      }
      await fsp.mkdir(dir, { recursive: true });
      const { files, failed } = await stageGalleryPictures(source, page, dir);
      if (!files.length) throw new HttpError(502, 'None of the pictures could be downloaded; nothing was created');
      const caption = [page.title, [label, page.date].filter(Boolean).join(' \u00b7 ')].join('\n').slice(0, 5000);
      const createdAt = page.date ? Date.parse(`${page.date}T12:00:00Z`) : NaN;
      const result = await createPost({
        author: { creatorId: c.id },
        // posts.uploader_id references users: a caller without a user
        // row (API clients) stores null instead of failing the insert.
        uploaderId: (req as any).user?.id && db.prepare('SELECT 1 FROM users WHERE id = ?').get((req as any).user.id) ? (req as any).user.id : null,
        caption,
        createdAt: Number.isFinite(createdAt) ? createdAt : undefined,
        sourceUrl: page.url,
        sourceKey: key,
        adult: true,
        audience: 'unknown',
        files,
      });
      if (!result.postId) {
        throw new HttpError(502, `The downloaded pictures could not be stored (${result.rejected.map((r) => r.reason).join('; ') || 'rejected'}); nothing was created`);
      }
      res.json({ ok: true, already: false, post_id: result.postId, fetched: files.length, total: page.image_urls.length + (page.video ? 1 : 0), failed, added: result.added });
    } finally {
      gallerySetsInFlight.delete(key);
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }),
);

// --- Import a picture set from a pasted link -------------------------------------
// The gallery download above starts from a profile that is already linked.
// This flow starts from the set's own page (a BabesAndStars or IAmXXX set,
// an EroticBeauties or PornPics gallery, an AuntMia gallery, an Eporner
// photo gallery or an Eporner video): a preview parses the page and names
// its performers, and only the confirm saves anything -- it finds the
// performer's profile by their link on that source, or creates the
// profile from the page's own slug and name, registers the link, and
// downloads the set as one keyed post (the same source key as the gallery
// download, so the two flows can never store a set twice). A page that
// names no performer is never guessed at: the editor picks the profile
// it belongs to, by hand.

const WEB_IMPORT_SOURCES = ['babesandstars', 'iamxxx', 'eroticbeauties', 'eporner', 'auntmia', 'pornpics', 'europornstar', 'metartmagazine', 'eurobabeindex', 'metart', 'pornteengirl', 'pornhub'];
const WEB_IMPORT_HINT = 'Paste a picture set or video page from BabesAndStars, IAmXXX, EroticBeauties, Eporner, AuntMia, PornPics, EuroPornstar, MetArt Magazine, EuroBabeIndex, MetArt, PornTeenGirl or Pornhub';

function detectWebImport(rawUrl: string): { source: string; ref: { id: string; url: string } } | null {
  for (const source of WEB_IMPORT_SOURCES) {
    const ref = parseWebGalleryUrl(source, rawUrl);
    if (ref) return { source, ref };
  }
  return null;
}

const creatorBrief = (c: any): { id: number; handle: string; display_name: string; adult: boolean } => ({
  id: c.id,
  handle: c.handle,
  display_name: c.display_name,
  adult: !!c.adult,
});

/** The live creator a source's performer is linked to, when anyone is. */
function linkedCreatorOf(source: string, sourceId: string): any | null {
  const row = db.prepare('SELECT creator_id FROM creator_performer_meta WHERE source = ? AND source_id = ?').get(source, sourceId) as { creator_id: number } | undefined;
  if (!row) return null;
  return (db.prepare('SELECT * FROM creators WHERE id = ? AND deleted = 0').get(row.creator_id) as any) ?? null;
}

/**
 * Profiles a performer's name matches exactly (display name, or the
 * performer's slug as a handle). Shown in the preview as suggestions
 * only: the import never lands on one unless the editor picks it.
 */
function nameSuggestions(name: string, slug: string, excludeId?: number): { id: number; handle: string; display_name: string; adult: boolean }[] {
  const rows = db
    .prepare('SELECT * FROM creators WHERE deleted = 0 AND (lower(display_name) = lower(?) OR handle = ?) ORDER BY adult DESC, id LIMIT 5')
    .all(name, slug) as any[];
  return rows.filter((c) => c.id !== excludeId).map(creatorBrief);
}

async function fetchImportPage(source: string, url: string): Promise<WebGalleryPage> {
  try {
    return await getWebGallery(source, url);
  } catch (e) {
    if (e instanceof WebSourceError) throw new HttpError(webStatus(e), e.message);
    throw e;
  }
}

creators.post(
  '/web-import/preview',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    if (!adultUnlocked(req)) throw new HttpError(403, 'Performer sources are 18+ data: unlock 18+ to use them');
    const det = detectWebImport(str(req.body?.url, 2048).trim());
    if (!det) throw new HttpError(400, WEB_IMPORT_HINT);
    const page = await fetchImportPage(det.source, det.ref.url);
    const existing = galleryPostOf(det.source, det.ref.id);
    const performers = (page.performers ?? []).map((p) => {
      const linked = linkedCreatorOf(det.source, p.id);
      return { id: p.id, name: p.name, linked_creator: linked ? creatorBrief(linked) : null, suggestions: nameSuggestions(p.name, p.id, linked?.id) };
    });
    // Started from a profile, the import is anchored to it; the anchor is
    // read through the same checks as every other profile write.
    let anchor: ReturnType<typeof creatorBrief> | null = null;
    const anchorId = Number(req.body?.creator_id);
    if (Number.isInteger(anchorId) && anchorId > 0) anchor = creatorBrief(loadCreatorById(req, anchorId));
    res.json({
      source: det.source,
      label: WEB_SOURCES[det.source].label,
      page: {
        url: page.url,
        title: page.title,
        image_count: page.image_urls.length,
        images: page.image_urls.length ? page.image_urls.slice(0, 6) : page.video?.poster ? [page.video.poster] : [],
        video: page.video ? { quality: page.video.quality, bytes: page.video.bytes, poster: page.video.poster } : null,
      },
      performers,
      anchor_creator: anchor,
      already_post_id: existing?.id ?? null,
    });
  }),
);

creators.post(
  '/web-import/confirm',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    if (!adultUnlocked(req)) throw new HttpError(403, 'Performer sources are 18+ data: unlock 18+ to use them');
    const det = detectWebImport(str(req.body?.url, 2048).trim());
    if (!det) throw new HttpError(400, WEB_IMPORT_HINT);
    const { source, ref } = det;
    const label = WEB_SOURCES[source].label;
    const existing = galleryPostOf(source, ref.id);
    if (existing) {
      res.json({ ok: true, already: true, post_id: existing.id });
      return;
    }
    const key = galleryPostKey(source, ref.id);
    if (gallerySetsInFlight.has(key)) throw new HttpError(409, 'That picture set is already being downloaded');
    gallerySetsInFlight.add(key);
    try {
      // The page is fetched again: nothing the preview claimed is trusted.
      const page = await fetchImportPage(source, ref.url);
      const done = galleryPostOf(source, ref.id);
      if (done) {
        res.json({ ok: true, already: true, post_id: done.id });
        return;
      }
      const performers = page.performers ?? [];
      const chosenId = str(req.body?.performer_id, 120).trim();
      const chosen = performers.find((p) => p.id === chosenId) ?? performers[0] ?? null;

      // Find the profile: the anchor the editor started from, else the
      // profile this performer is already linked to, else a new profile
      // made from the page's own slug and name.
      let c: any = null;
      let created = false;
      const anchorId = Number(req.body?.creator_id);
      if (Number.isInteger(anchorId) && anchorId > 0) {
        c = loadCreatorById(req, anchorId);
        if (!c.adult) throw new HttpError(400, 'Picture sets can only be imported onto an 18+ profile');
      } else if (chosen) {
        c = linkedCreatorOf(source, chosen.id);
        if (!c) {
          try {
            const id = createCreator(chosen.id, { displayName: chosen.name, adult: true });
            created = true;
            c = db.prepare('SELECT * FROM creators WHERE id = ?').get(id) as any;
          } catch (e) {
            // The slug is already a profile's handle (or was, and is
            // restored by createCreator): that profile is the slug's own.
            const byHandle = e instanceof MediaRejected ? findCreatorByHandle(chosen.id) : undefined;
            if (!byHandle) throw e instanceof MediaRejected ? new HttpError(400, e.message) : e;
            c = db.prepare('SELECT * FROM creators WHERE id = ?').get(byHandle.id) as any;
          }
        }
      }
      if (!c) throw new HttpError(400, 'This page names no performer: pick the profile the set belongs to first');

      // Register the source link, when the set's performer is known and
      // the profile is not already linked to a different one. A link that
      // cannot be fetched is reported, not fatal: the pictures still land.
      let link: 'attached' | 'existing' | 'none' | 'failed' = 'none';
      if (chosen) {
        const mine = db.prepare('SELECT source_id FROM creator_performer_meta WHERE creator_id = ? AND source = ?').get(c.id, source) as { source_id: string } | undefined;
        if (mine && mine.source_id !== chosen.id) throw new HttpError(409, `This profile is already linked to another ${label} performer`);
        if (mine) link = 'existing';
        else {
          try {
            refusePerformerTaken(c.id, source, chosen.id, `${source}:${chosen.id}`);
            // Every import source builds its profile URL from the id.
            const profileUrl = WEB_SOURCES[source].profileUrl!(chosen.id);
            const meta = await getWebPerformer(source, profileUrl);
            refusePerformerTaken(c.id, source, meta.source_id, `${source}:${meta.source_id}`);
            await storePerformerMeta(c, webStored(source, meta));
            link = 'attached';
          } catch (e) {
            if (e instanceof HttpError) throw e;
            link = 'failed';
          }
        }
      }

      const dir = mediaAbs(`${APP_DIRS.tmp}/webgallery-${c.id}-${source}-${ref.id}-${Date.now()}`);
      try {
        await fsp.mkdir(dir, { recursive: true });
        const { files, failed } = await stageGalleryPictures(source, page, dir);
        if (!files.length) throw new HttpError(502, 'None of the pictures could be downloaded; nothing was created');
        const caption = [page.title, label].join('\n').slice(0, 5000);
        const result = await createPost({
          author: { creatorId: c.id },
          uploaderId: (req as any).user?.id && db.prepare('SELECT 1 FROM users WHERE id = ?').get((req as any).user.id) ? (req as any).user.id : null,
          caption,
          sourceUrl: page.url,
          sourceKey: key,
          adult: true,
          audience: 'unknown',
          files,
        });
        if (!result.postId) {
          throw new HttpError(502, `The downloaded pictures could not be stored (${result.rejected.map((r) => r.reason).join('; ') || 'rejected'}); nothing was created`);
        }
        res.json({ ok: true, already: false, post_id: result.postId, creator: creatorBrief(c), creator_created: created, link, fetched: files.length, total: page.image_urls.length + (page.video ? 1 : 0), failed, added: result.added });
      } finally {
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    } finally {
      gallerySetsInFlight.delete(key);
    }
  }),
);

// --- TheNude favourites enrichment ----------------------------------------------
// A shared TheNude favourites list carries exact birth dates for many
// models whose profile page states only a month and year. Enrichment
// ONLY touches performer links that already exist: it matches list rows
// to stored links by name or alias (normalised, exact), fills fields
// that are empty, and upgrades a partial (month+year) birth date to the
// list's exact date only when month and year agree. A disagreement is a
// conflict: the stored value wins and the field is counted, not changed.
// The preview computes the same plan and writes nothing.

const foldName = (v: unknown): string =>
  String(v || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]+/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

interface EnrichChange {
  creator_id: number;
  source: string;
  name: string;
  actions: string[];
  born?: string;
  birthplace?: string;
  upgrade?: boolean;
}

function enrichmentPlan(rows: ThenudeFavouriteRow[]): { summary: Record<string, number>; changes: EnrichChange[] } {
  const links = db.prepare('SELECT * FROM creator_performer_meta').all() as any[];
  const byName = new Map<string, any[]>();
  const addName = (key: string, m: any) => {
    const list = byName.get(key) ?? [];
    if (!list.includes(m)) list.push(m);
    byName.set(key, list);
  };
  for (const m of links) {
    addName(foldName(m.name), m);
    for (const a of parseStringArray(m.aliases)) addName(foldName(a), m);
  }
  const used = new Set<string>();
  const changes = new Map<string, EnrichChange>();
  const changeFor = (m: any): EnrichChange => {
    const key = `${m.creator_id}:${m.source}`;
    let ch = changes.get(key);
    if (!ch) {
      ch = { creator_id: m.creator_id, source: m.source, name: m.name, actions: [] };
      changes.set(key, ch);
    }
    return ch;
  };
  let matched = 0;
  let conflicts = 0;
  let unmatched = 0;
  for (const row of rows) {
    const candidates = byName.get(foldName(row.name)) ?? [];
    // One list row enriches every still-unused link it matches -- a
    // creator with both a TPDB and a TheNude link for the same
    // performer gets both rows considered, each on its own values.
    const targets = candidates.filter((x) => !used.has(`${x.creator_id}:${x.source}`));
    if (!targets.length) {
      unmatched++;
      continue;
    }
    matched++;
    for (const m of targets) {
      used.add(`${m.creator_id}:${m.source}`);
    let extras: Record<string, unknown> = {};
    try {
      const e = JSON.parse(m.extras || '{}');
      if (e && typeof e === 'object' && !Array.isArray(e)) extras = e;
    } catch {
      extras = {};
    }
    const ch = changeFor(m);
    // Birth date: fill, upgrade a partial, or count a conflict.
    if (row.born) {
      const [fy, fm] = [Number(row.born.slice(0, 4)), Number(row.born.slice(5, 7))];
      if (m.born) {
        if (m.born !== row.born) {
          conflicts++;
          ch.actions.push(`born conflict: stored ${m.born}, list says ${row.born} -- kept stored`);
        }
      } else if (typeof extras.born_text === 'string' && extras.born_text) {
        const pm = /^([A-Za-z]+)\s+(\d{4})$/.exec(extras.born_text.trim());
        const monthNum = pm ? ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'].indexOf(pm[1].toLowerCase()) + 1 : 0;
        if (monthNum && (monthNum !== fm || Number(pm?.[2]) !== fy)) {
          conflicts++;
          ch.actions.push(`born conflict: stored partial ${extras.born_text}, list says ${row.born} -- kept stored`);
        } else if (monthNum) {
          ch.born = row.born;
          ch.upgrade = true;
          ch.actions.push(`born upgraded: ${extras.born_text} -> ${row.born}`);
        } else {
          ch.born = row.born;
          ch.actions.push(`born filled: ${row.born}`);
        }
      } else {
        ch.born = row.born;
        ch.actions.push(`born filled: ${row.born}`);
      }
    } else if (row.born_year && !m.born && !(typeof extras.born_text === 'string' && extras.born_text)) {
      ch.actions.push(`born year noted: ${row.born_year}`);
      (ch as any).bornYear = row.born_year;
    }
    // Birthplace: fill when empty, conflict when different.
    if (row.birthplace) {
      if (!m.birthplace) {
        ch.birthplace = row.birthplace;
        ch.actions.push(`birthplace filled: ${row.birthplace}`);
      } else if (foldName(m.birthplace) !== foldName(row.birthplace)) {
        conflicts++;
        ch.actions.push(`birthplace conflict: stored ${m.birthplace}, list says ${row.birthplace} -- kept stored`);
      }
    }
    if (!ch.actions.length) changes.delete(`${m.creator_id}:${m.source}`);
    }
  }
  const list = [...changes.values()];
  return {
    summary: {
      rows: rows.length,
      matched,
      filled: list.filter((c) => c.actions.some((a) => a.includes(' filled'))).length,
      upgraded: list.filter((c) => c.upgrade).length,
      conflicts,
      unmatched,
    },
    changes: list,
  };
}

function applyEnrichment(changes: EnrichChange[]): void {
  db.transaction(() => {
    for (const ch of changes) {
      const m = db.prepare('SELECT * FROM creator_performer_meta WHERE creator_id = ? AND source = ?').get(ch.creator_id, ch.source) as any;
      if (!m) continue;
      let extras: Record<string, unknown> = {};
      try {
        const e = JSON.parse(m.extras || '{}');
        if (e && typeof e === 'object' && !Array.isArray(e)) extras = e;
      } catch {
        extras = {};
      }
      const bornYear = (ch as any).bornYear as number | undefined;
      if (bornYear && !ch.born) extras.born_text = String(bornYear);
      if (ch.born) {
        extras.birthday = ch.born;
        if (ch.upgrade) delete extras.born_text;
      }
      if (ch.birthplace) extras.birthplace = ch.birthplace;
      const extrasJson = JSON.stringify(extras);
      if (extrasJson.length <= EXTRAS_MAX_JSON) {
        db.prepare('UPDATE creator_performer_meta SET born = COALESCE(?, born), birthplace = COALESCE(?, birthplace), extras = ?, updated_at = ? WHERE creator_id = ? AND source = ?').run(
          ch.born ?? null,
          ch.birthplace ?? null,
          extrasJson,
          now(),
          ch.creator_id,
          ch.source,
        );
      }
    }
  })();
}

async function loadFavourites(req: Request): Promise<ThenudeFavouriteRow[]> {
  if (!adultUnlocked(req)) throw new HttpError(403, 'Performer metadata is 18+ data: unlock 18+ to use TheNude enrichment');
  const url = str((req as any).body?.url, 2048).trim();
  if (!parseThenudeFavouritesUrl(url)) {
    throw new HttpError(400, 'Paste a shared TheNude favourites URL (index.php?page=favourites&action=shared&member_id=<n>)');
  }
  try {
    return await thenude.getFavourites(url);
  } catch (e) {
    if (e instanceof ThenudeError) throw new HttpError(thenudeStatus(e), e.message);
    throw e;
  }
}

// --- Performer candidate image proxy -------------------------------------------
// The app never hotlinks (CSP img-src 'self'), so the pictures in the
// performer dialog -- search results and link previews from every source
// -- are served through this proxy instead. Only https image URLs on a
// performer source's own hosts are fetched, the bytes are sniffed as an
// image before they are served, and the route needs the profiles
// permission with 18+ unlocked, like every other performer read.

function previewImgUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  return onPerformerImgHost(u.hostname) ? u : null;
}

creators.get(
  '/performers/img',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    if (!adultUnlocked(req)) throw new HttpError(403, 'Performer metadata is 18+ data: unlock 18+ to view it');
    const start = previewImgUrl(String(req.query.u || ''));
    if (!start) throw new HttpError(400, 'That is not a performer source image URL');
    let url = start;
    let buf: Buffer | null = null;
    for (let hop = 0; hop <= 3 && !buf; hop++) {
      let r: Response;
      try {
        r = await fetch(url.toString(), {
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
          headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36', Accept: 'image/*' },
        });
      } catch {
        throw new HttpError(502, 'Could not fetch that image');
      }
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location');
        if (!loc || hop === 3) throw new HttpError(502, 'That image redirected too often');
        const next = previewImgUrl(new URL(loc, url).toString());
        if (!next) throw new HttpError(400, 'That image redirected off the performer sources');
        url = next;
        continue;
      }
      if (!r.ok) throw new HttpError(502, `The image host answered HTTP ${r.status}`);
      const ab = await r.arrayBuffer();
      if (ab.byteLength > 10 * 1024 * 1024) throw new HttpError(502, 'That image is unexpectedly large');
      buf = Buffer.from(ab);
    }
    if (!buf) throw new HttpError(502, 'Could not fetch that image');
    const sniff = sniffBuffer(buf);
    if (!sniff || sniff.kind !== 'image') throw new HttpError(502, 'That URL is not an image');
    res.set('content-type', sniff.mime);
    res.set('cache-control', 'private, max-age=86400');
    res.send(buf);
  }),
);

creators.post(
  '/performers/thenude/favourites/preview',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const rows = await loadFavourites(req);
    const plan = enrichmentPlan(rows);
    res.json({ summary: plan.summary, changes: plan.changes.map((c) => ({ creator_id: c.creator_id, source: c.source, name: c.name, actions: c.actions })) });
  }),
);

creators.post(
  '/performers/thenude/favourites/apply',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const rows = await loadFavourites(req);
    const plan = enrichmentPlan(rows);
    applyEnrichment(plan.changes);
    res.json({ ok: true, summary: plan.summary, changes: plan.changes.map((c) => ({ creator_id: c.creator_id, source: c.source, name: c.name, actions: c.actions })) });
  }),
);

// --- TheNude covers -------------------------------------------------------------
// A TheNude-linked profile's covers list, and downloading one cover as an
// album post: the full cover picture plus its (at most 15) gallery
// pictures, in that order, as ONE keyed post on the creator. The key
// (thenude-cover:<cover-id>) makes a second download of the same cover a
// no-op that points at the existing post, and keeps the post out of the
// daily unstack sweep, which only splits unkeyed posts. List thumbnails
// are proxied through the server because the CSP never loads
// static.thenude.com in the browser. Items without a cover page
// (EROUTIQUE-style external sets) are listed as unavailable.

const coverPostKey = (coverId: string): string => `thenude-cover:${coverId}`;

function thenudeLinkOf(creatorId: number): { source_url: string } {
  const link = db.prepare("SELECT source, source_url FROM creator_performer_meta WHERE creator_id = ? AND source = 'thenude'").get(creatorId) as
    | { source: string; source_url: string | null }
    | undefined;
  if (!link || link.source !== 'thenude' || !link.source_url) throw new HttpError(404, 'This profile is not linked to a TheNude performer');
  return { source_url: link.source_url };
}

function coverPostOf(coverId: string): { id: number } | undefined {
  return db.prepare('SELECT id FROM posts WHERE source_key = ? AND deleted = 0').get(coverPostKey(coverId)) as { id: number } | undefined;
}

creators.get(
  '/creators/:id/performer/thenude/covers',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    if (!c.adult) throw new HttpError(400, 'Covers are only available on an 18+ profile');
    const link = thenudeLinkOf(c.id);
    const page = Math.max(1, Number(req.query.page) || 1);
    let data: Awaited<ReturnType<typeof thenudeCovers.getCovers>>;
    try {
      data = await thenudeCovers.getCovers(link.source_url, page);
    } catch (e) {
      if (e instanceof ThenudeError) throw new HttpError(thenudeStatus(e), e.message);
      throw e;
    }
    res.json({
      page: data.page,
      total_pages: data.total_pages,
      covers: data.items.map((item) => {
        const existing = item.cover_id ? coverPostOf(item.cover_id) : undefined;
        return { ...item, downloaded: !!existing, post_id: existing?.id ?? null };
      }),
    });
  }),
);

creators.get(
  '/creators/:id/performer/thenude/covers/thumb',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    if (!c.adult) throw new HttpError(400, 'Covers are only available on an 18+ profile');
    thenudeLinkOf(c.id);
    const raw = String(req.query.u || '');
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new HttpError(400, 'Bad thumbnail URL');
    }
    if (!u.pathname.includes('/admin/covers/') || !u.pathname.includes('/thumbs/')) throw new HttpError(400, 'That is not a cover thumbnail');
    let buf: Buffer;
    try {
      buf = await thenudeCovers.getImage(raw);
    } catch (e) {
      if (e instanceof ThenudeError) throw new HttpError(thenudeStatus(e), e.message);
      throw e;
    }
    const sniff = sniffBuffer(buf);
    if (!sniff || sniff.kind !== 'image') throw new HttpError(502, 'That thumbnail is not an image');
    res.set('content-type', sniff.mime);
    res.set('cache-control', 'private, max-age=86400');
    res.send(buf);
  }),
);

creators.post(
  '/creators/:id/performer/thenude/covers/download',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    if (!c.adult) throw new HttpError(400, 'Covers are only available on an 18+ profile');
    thenudeLinkOf(c.id);
    const ref = parseThenudeCoverUrl(str(req.body?.coverUrl, 2048).trim());
    if (!ref) throw new HttpError(400, 'That is not a TheNude cover URL');
    const existing = coverPostOf(ref.id);
    // Caption repair rides along with the existing-post path: posts created
    // while the covers-list parser missed the real title carry a raw <img>
    // tag or a generic 'Cover'/'Gallery' as their caption. The list item the
    // client just loaded carries the parsed title, so a re-download rebuilds
    // the caption from it (same formula as creation) when it differs.
    let captionFixed = false;
    if (existing) {
      const capTitle = str(req.body?.title, 300).trim();
      const capStudio = str(req.body?.studio, 120).trim();
      const capDate = str(req.body?.dateText, 60).trim();
      if (capTitle && !capTitle.startsWith('<')) {
        const rebuilt = [capTitle, [capStudio, capDate].filter(Boolean).join(' \u00b7 ')].filter(Boolean).join('\n').slice(0, 5000);
        const cur = db.prepare('SELECT caption FROM posts WHERE id = ?').get(existing.id) as { caption: string } | undefined;
        if (cur && cur.caption !== rebuilt) {
          db.prepare('UPDATE posts SET caption = ? WHERE id = ?').run(rebuilt, existing.id);
          indexPost(existing.id);
          captionFixed = true;
        }
      }
    }
    if (existing) {
      // Repair path: posts downloaded while the cover-page parser missed
      // the gallery pictures hold only the cover picture. Re-read the
      // album and append, in gallery order, the pictures the post does
      // not already hold (matched by sha256, so a complete post is a
      // plain already-downloaded answer and nothing is duplicated). An
      // album that cannot be fetched right now also keeps that answer.
      let albumNow: Awaited<ReturnType<typeof thenudeCovers.getCoverAlbum>> | null = null;
      try {
        albumNow = await thenudeCovers.getCoverAlbum(ref.url);
      } catch {
        albumNow = null;
      }
      const haveRows = db.prepare('SELECT sha256 FROM media WHERE post_id = ?').all(existing.id) as { sha256: string }[];
      const total = albumNow ? 1 + albumNow.gallery_image_urls.length : 0;
      if (!albumNow || haveRows.length >= total) {
        res.json({ ok: true, already: true, post_id: existing.id, fetched: 0, total, caption_fixed: captionFixed });
        return;
      }
      const have = new Set(haveRows.map((r) => r.sha256));
      const missing: { buf: Buffer; ext: string; n: number }[] = [];
      let galleryFailed = 0;
      for (let i = 0; i < albumNow.gallery_image_urls.length; i++) {
        try {
          const buf = await thenudeCovers.getImage(albumNow.gallery_image_urls[i]);
          const sniff = sniffBuffer(buf);
          if (!sniff || sniff.kind !== 'image') {
            galleryFailed++;
            continue;
          }
          const sha = createHash('sha256').update(buf).digest('hex');
          if (!have.has(sha)) missing.push({ buf, ext: sniff.ext, n: i + 1 });
        } catch (e) {
          if (e instanceof ThenudeError && e.code === 'rate-limited') throw new HttpError(thenudeStatus(e), e.message);
          galleryFailed++;
        }
      }
      if (!missing.length) {
        res.json({ ok: true, already: true, post_id: existing.id, fetched: haveRows.length, total, caption_fixed: captionFixed });
        return;
      }
      const dir = mediaAbs(`${APP_DIRS.tmp}/tncover-repair-${c.id}-${ref.id}-${Date.now()}`);
      await fsp.mkdir(dir, { recursive: true });
      try {
        const files = [] as { abs: string; name: string }[];
        for (const m of missing) {
          const name = `gallery-${m.n}${m.ext}`;
          const abs = `${dir}/${name}`;
          await fsp.writeFile(abs, m.buf);
          files.push({ abs, name });
        }
        const result = await addMediaToPost(existing.id, files);
        res.json({
          ok: true,
          already: false,
          repaired: true,
          caption_fixed: captionFixed,
          post_id: existing.id,
          fetched: haveRows.length + result.added,
          total,
          gallery_failed: galleryFailed,
          added: result.added,
        });
      } finally {
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
      return;
    }
    let album: Awaited<ReturnType<typeof thenudeCovers.getCoverAlbum>>;
    try {
      album = await thenudeCovers.getCoverAlbum(ref.url);
    } catch (e) {
      if (e instanceof ThenudeError) throw new HttpError(thenudeStatus(e), e.message);
      throw e;
    }
    // The cover picture is the album: if it fails, nothing is created.
    let coverBuf: Buffer;
    try {
      coverBuf = await thenudeCovers.getImage(album.cover_image_url);
    } catch (e) {
      if (e instanceof ThenudeError) throw new HttpError(502, 'The cover picture could not be downloaded; nothing was created');
      throw e;
    }
    const coverSniff = sniffBuffer(coverBuf);
    if (!coverSniff || coverSniff.kind !== 'image') throw new HttpError(502, 'The cover picture is not an image; nothing was created');
    const buffers: { buf: Buffer; ext: string }[] = [{ buf: coverBuf, ext: coverSniff.ext }];
    let galleryFailed = 0;
    for (const url of album.gallery_image_urls) {
      try {
        const buf = await thenudeCovers.getImage(url);
        const sniff = sniffBuffer(buf);
        if (!sniff || sniff.kind !== 'image') {
          galleryFailed++;
          continue;
        }
        buffers.push({ buf, ext: sniff.ext });
      } catch (e) {
        if (e instanceof ThenudeError && e.code === 'rate-limited') throw new HttpError(thenudeStatus(e), e.message);
        galleryFailed++;
      }
    }
    const title = str(req.body?.title, 300).trim();
    const studio = str(req.body?.studio, 120).trim();
    const dateText = str(req.body?.dateText, 60).trim();
    const dateIso = str(req.body?.date, 10).trim();
    const caption = [title || 'TheNude cover', [studio, dateText].filter(Boolean).join(' · ')].filter(Boolean).join('\n').slice(0, 5000);
    const createdAt = /^\d{4}-\d{2}-\d{2}$/.test(dateIso) ? Date.parse(`${dateIso}T12:00:00Z`) : NaN;
    const dir = mediaAbs(`${APP_DIRS.tmp}/tncover-${c.id}-${ref.id}-${Date.now()}`);
    await fsp.mkdir(dir, { recursive: true });
    try {
      const files = [] as { abs: string; name: string }[];
      for (let i = 0; i < buffers.length; i++) {
        const name = i === 0 ? `cover${buffers[i].ext}` : `gallery-${i}${buffers[i].ext}`;
        const abs = `${dir}/${name}`;
        await fsp.writeFile(abs, buffers[i].buf);
        files.push({ abs, name });
      }
      const result = await createPost({
        author: { creatorId: c.id },
        // posts.uploader_id references users: a caller without a user
        // row (API clients) stores null instead of failing the insert.
        uploaderId: (req as any).user?.id && db.prepare('SELECT 1 FROM users WHERE id = ?').get((req as any).user.id) ? (req as any).user.id : null,
        caption,
        createdAt: Number.isFinite(createdAt) ? createdAt : undefined,
        sourceUrl: ref.url,
        sourceKey: coverPostKey(ref.id),
        adult: true,
        audience: 'unknown',
        files,
      });
      if (!result.postId) {
        throw new HttpError(502, `The downloaded pictures could not be stored (${result.rejected.map((r) => r.reason).join('; ') || 'rejected'}); nothing was created`);
      }
      res.json({
        ok: true,
        already: false,
        post_id: result.postId,
        fetched: buffers.length,
        total: 1 + album.gallery_image_urls.length,
        gallery_failed: galleryFailed,
        added: result.added,
      });
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }),
);

// --- Performer filmography (ThePornDB scenes & movies) ---------------------------
// Stored per creator at fetch time; listing reads only the local rows, so
// a profile view never calls the API. Posters are remote TPDB CDN URLs
// and reach the browser through the candidate image proxy, like every
// other remote performer picture in this app.

interface WorkRow {
  poster_path: string | null;
  image_path: string | null;
  work_id: string;
  type: string;
  title: string;
  date: string | null;
  site_name: string | null;
  url: string | null;
  poster_url: string | null;
  image_url: string | null;
  duration: number | null;
  rating: number | null;
  performers: string;
  tags: string;
  fetched_at: number;
}

const workJson = (r: WorkRow) => ({
  work_id: r.work_id,
  type: r.type,
  title: r.title,
  date: r.date,
  site_name: r.site_name,
  url: r.url,
  poster_url: r.poster_path ?? r.poster_url,
  image_url: r.image_path ?? r.image_url,
  duration: r.duration,
  rating: r.rating,
  performers: parseStringArray(r.performers),
  tags: parseStringArray(r.tags),
});

/**
 * The profile's posts that are matched to a work, by `<kind>:<work_id>`
 * (the lowest post id when several posts are the same work). Matches are
 * 18+ data of an 18+ profile: empty without 18+ unlocked.
 */
function ownedWorkPosts(req: Request, c: any): Map<string, number> {
  if (!c.adult || !adultUnlocked(req)) return new Map();
  const rows = db
    .prepare(
      `SELECT w.work_id, w.kind, MIN(p.id) AS post
       ${POST_FROM} JOIN post_works w ON w.post_id = p.id AND w.creator_id = p.creator_id
       WHERE p.creator_id = ? AND w.source = 'tpdb' AND ${visible(req)}
       GROUP BY w.work_id, w.kind`,
    )
    .all(c.id) as { work_id: string; kind: string; post: number }[];
  return new Map(rows.map((m) => [`${m.kind}:${m.work_id}`, m.post]));
}

function tpdbLinkRow(creatorId: number): { tpdb_id: string } | undefined {
  return db.prepare("SELECT tpdb_id FROM creator_performer_meta WHERE creator_id = ? AND source = 'tpdb'").get(creatorId) as any;
}

/**
 * Where a filmography fetch that stopped early (rate limit, time budget)
 * goes on. Kept in memory only: after a restart the next fetch simply
 * starts from the first page again.
 */
const worksResume = new Map<number, { tpdbId: string; cursor: import('../tpdb.js').WorksCursor; fetchedAt: number; at: number }>();
const WORKS_RESUME_TTL_MS = 30 * 60_000;
function latestWorksStamp(creatorId: number): number | null {
  return (db.prepare("SELECT MAX(fetched_at) AS f FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb'").get(creatorId) as any).f as number | null;
}

creators.post(
  '/creators/:id/performer/tpdb/works/fetch',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    if (!c.adult) throw new HttpError(400, 'Performer metadata is only available on an 18+ profile');
    const link = tpdbLinkRow(c.id);
    if (!link) throw new HttpError(404, 'No ThePornDB performer is linked to this profile');
    // A fetch that stopped early left its place behind: continue from it,
    // but only while the rows it stored are still the newest ones of this
    // link (an unlink, a relink or a later fetch makes the place stale).
    const resumable = worksResume.get(c.id);
    const resume = resumable && resumable.tpdbId === link.tpdb_id && Date.now() - resumable.at < WORKS_RESUME_TTL_MS && latestWorksStamp(c.id) === resumable.fetchedAt ? resumable.cursor : null;
    if (resumable && !resume) worksResume.delete(c.id);
    let result: import('../tpdb.js').PerformerWorksResult;
    try {
      result = await tpdb.getPerformerWorks(link.tpdb_id, resume);
    } catch (e) {
      if (e instanceof TpdbError) throw new HttpError(tpdbStatus(e), e.message);
      throw e;
    }
    // Only a walk that read every page from the first one knows the whole
    // list and may replace it. A partial or continued walk holds a slice:
    // it is merged in, and the rows it did not reach stay.
    const merge = !!result.partial || !!resume;
    // The stamp is the identity of this replacement for the picture cache
    // (row selection, guarded updates, queue): never the same twice, also
    // for two fetches that commit in the same millisecond.
    const fetchedAt = uniqueImageStamp();
    let replacedPaths: { poster_path: string | null; image_path: string | null }[] = [];
    db.transaction(() => {
      // The walk above took a while: the link may have been changed to a
      // different performer or removed meanwhile, and these would then be
      // somebody else's works.
      if (tpdbLinkRow(c.id)?.tpdb_id !== link.tpdb_id) throw new HttpError(409, 'The linked performer changed while the filmography was being fetched; fetch it again');
      if (merge) {
        const old = db.prepare("SELECT poster_url, image_url, poster_path, image_path FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb' AND work_id = ?");
        // A cached picture is kept while its row still points at the same
        // remote picture; otherwise the file is dropped and cached anew.
        const upsert = db.prepare(
          `INSERT INTO creator_performer_works (creator_id, source, work_id, type, title, date, site_name, url, poster_url, image_url, duration, rating, performers, tags, fetched_at, poster_path, image_path)
           VALUES (?, 'tpdb', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (creator_id, source, work_id) DO UPDATE SET
             type = excluded.type, title = excluded.title, date = excluded.date, site_name = excluded.site_name, url = excluded.url,
             poster_url = excluded.poster_url, image_url = excluded.image_url, duration = excluded.duration, rating = excluded.rating,
             performers = excluded.performers, tags = excluded.tags, fetched_at = excluded.fetched_at,
             poster_path = excluded.poster_path, image_path = excluded.image_path`,
        );
        for (const w of result.works) {
          const was = old.get(c.id, w.work_id) as { poster_url: string | null; image_url: string | null; poster_path: string | null; image_path: string | null } | undefined;
          const posterPath = was && was.poster_url === w.poster_url ? was.poster_path : null;
          const imagePath = was && was.image_url === w.image_url ? was.image_path : null;
          if (was) replacedPaths.push({ poster_path: posterPath ? null : was.poster_path, image_path: imagePath ? null : was.image_path });
          upsert.run(c.id, w.work_id, w.type, w.title, w.date, w.site_name, w.url, w.poster_url, w.image_url, w.duration, w.rating, JSON.stringify(w.performers), JSON.stringify(w.tags), fetchedAt, posterPath, imagePath);
        }
        // One stamp for the whole list: the picture cache works on the
        // rows of a single stamp, so the kept rows join this fetch.
        db.prepare("UPDATE creator_performer_works SET fetched_at = ? WHERE creator_id = ? AND source = 'tpdb'").run(fetchedAt, c.id);
        // Two rows can share one cached file (the same remote picture):
        // only a file no row lists any more is removed.
        const listed = new Set<string>();
        for (const r of db.prepare('SELECT poster_path, image_path FROM creator_performer_works WHERE creator_id = ?').all(c.id) as typeof replacedPaths) {
          if (r.poster_path) listed.add(r.poster_path);
          if (r.image_path) listed.add(r.image_path);
        }
        replacedPaths = replacedPaths.map((r) => ({ poster_path: r.poster_path && !listed.has(r.poster_path) ? r.poster_path : null, image_path: r.image_path && !listed.has(r.image_path) ? r.image_path : null }));
        return;
      }
      replacedPaths = db
        .prepare("SELECT poster_path, image_path FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb'")
        .all(c.id) as typeof replacedPaths;
      db.prepare("DELETE FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb'").run(c.id);
      const ins = db.prepare(
        `INSERT INTO creator_performer_works (creator_id, source, work_id, type, title, date, site_name, url, poster_url, image_url, duration, rating, performers, tags, fetched_at)
         VALUES (?, 'tpdb', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const w of result.works) {
        ins.run(c.id, w.work_id, w.type, w.title, w.date, w.site_name, w.url, w.poster_url, w.image_url, w.duration, w.rating, JSON.stringify(w.performers), JSON.stringify(w.tags), fetchedAt);
      }
    })();
    if (result.partial) worksResume.set(c.id, { tpdbId: link.tpdb_id, cursor: result.partial, fetchedAt, at: Date.now() });
    else worksResume.delete(c.id);
    void removeWorkImageFiles(replacedPaths.flatMap((r) => [r.poster_path, r.image_path]));
    // Pictures cache locally in the background; the list serves each
    // work through the image proxy until its own copy has landed.
    startWorkImageCaching(c.id, fetchedAt);
    const stored = db
      .prepare("SELECT type, COUNT(*) AS n FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb' GROUP BY type")
      .all(c.id) as { type: string; n: number }[];
    res.json({ ok: true, fetched: result.works.length, scenes: stored.find((x) => x.type === 'scene')?.n ?? 0, movies: stored.find((x) => x.type === 'movie')?.n ?? 0, fetched_at: fetchedAt, partial: !!result.partial });
  }),
);

creators.get(
  '/creators/:id/performer/tpdb/works',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    // Metadata Hub reads (HUB_READS): a linked performer whose hub person
    // carries credits serves its filmography from the hub; no hub credits
    // (the common case today) or any hub failure keeps the local rows.
    const hubPerson = await hubPersonForCreator(c.id);
    const hubWorks = hubPerson ? await hubWorkRows(hubPerson) : null;
    if (req.query.overview === '1') {
      if (!c.adult || !adultUnlocked(req) || !tpdbLinkRow(c.id)) throw new HttpError(404, 'Profile not found');
      const matches = db.prepare(`SELECT w.work_id, w.kind, MIN(p.id) AS post
        ${POST_FROM} JOIN post_works w ON w.post_id = p.id AND w.creator_id = p.creator_id
        WHERE p.creator_id = ? AND w.source = 'tpdb' AND ${visible(req)}
        GROUP BY w.work_id, w.kind`).all(c.id) as {work_id:string; kind:string; post:number}[];
      const local = new Map(matches.map(m => [m.kind + ':' + m.work_id, m.post]));
      const works = hubWorks
        ? [...hubWorks].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || a.work_id.localeCompare(b.work_id))
        : (db.prepare(`SELECT work_id,type,title,date,performers,poster_path,image_path,poster_url,image_url
        FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb' ORDER BY date DESC, work_id`).all(c.id) as WorkRow[]);
      res.set('Cache-Control', 'private, no-store').json({catalog: works.map(w => ({
        title:w.title, type:w.type, year:w.date?.slice(0,4), cast:parseStringArray(w.performers),
        cover:w.poster_path || w.image_path || w.poster_url || w.image_url, post:local.get(w.type + ':' + w.work_id)
      }))});
      return;
    }
    const page = Math.max(1, intParam(req.query.page ? String(req.query.page) : '1'));
    const perPage = Math.min(120, Math.max(1, Number(req.query.per_page) || 60));
    const type = req.query.type === 'movie' ? 'movie' : 'scene';
    const q = str(req.query.q ? String(req.query.q) : '', 120).trim();
    // Each listed work says whether the library holds it: `post` is the
    // matched post, or null.
    const owned = ownedWorkPosts(req, c);
    const listed = (w: WorkRow) => ({ ...workJson(w), post: owned.get(`${type}:${w.work_id}`) ?? null });
    if (hubWorks) {
      // The hub list is small enough to page in memory; ordering mirrors
      // the local query (newest first, undated last, then title).
      const needle = q.toLowerCase();
      const filtered = hubWorks
        .filter((w) => w.type === type && (!needle || w.title.toLowerCase().includes(needle)))
        .sort((a, b) => {
          if (a.date === null && b.date === null) return a.title.localeCompare(b.title);
          if (a.date === null) return 1;
          if (b.date === null) return -1;
          return b.date.localeCompare(a.date) || a.title.localeCompare(b.title);
        });
      const hubCountOf = (t: string) => hubWorks.filter((w) => w.type === t).length;
      const fetchedAt = hubWorks.reduce((m, w) => Math.max(m, w.fetched_at), 0);
      res.json({
        works: filtered.slice((page - 1) * perPage, page * perPage).map(listed),
        total: filtered.length,
        scenes: hubCountOf('scene'),
        movies: hubCountOf('movie'),
        page,
        per_page: perPage,
        fetched_at: fetchedAt,
      });
      return;
    }
    const counts = db
      .prepare("SELECT type, COUNT(*) AS n FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb' GROUP BY type")
      .all(c.id) as { type: string; n: number }[];
    const countOf = (t: string) => counts.find((x) => x.type === t)?.n ?? 0;
    const like = q ? `%${q.replace(/[%_]/g, '')}%` : null;
    const total = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb' AND type = ?${like ? ' AND title LIKE ?' : ''}`)
        .get(...(like ? [c.id, type, like] : [c.id, type])) as any
    ).n as number;
    const rows = db
      .prepare(`SELECT * FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb' AND type = ?${like ? ' AND title LIKE ?' : ''} ORDER BY (date IS NULL), date DESC, title LIMIT ? OFFSET ?`)
      .all(...(like ? [c.id, type, like, perPage, (page - 1) * perPage] : [c.id, type, perPage, (page - 1) * perPage])) as WorkRow[];
    const fetchedAt = (db.prepare("SELECT MAX(fetched_at) AS f FROM creator_performer_works WHERE creator_id = ? AND source = 'tpdb'").get(c.id) as any).f as number | null;
    res.json({ works: rows.map(listed), total, scenes: countOf('scene'), movies: countOf('movie'), page, per_page: perPage, fetched_at: fetchedAt });
  }),
);

creators.post(
  '/creators/:id/performer/avatar',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    const source = str(req.body?.source, 20).trim();
    if (source !== 'tpdb' && source !== 'thenude' && !isWebSource(source)) throw new HttpError(400, 'Unknown performer source');
    const image = str(req.body?.image, 2100).trim();
    const row = db.prepare('SELECT images, image_url FROM creator_performer_meta WHERE creator_id = ? AND source = ?').get(c.id, source) as
      | { images: string; image_url: string | null }
      | undefined;
    if (!row) throw new HttpError(404, 'No performer from that source is linked to this profile');
    // The picture must be one the source actually reported for this
    // profile: a locally cached gallery path, or the source's own
    // profile picture URL. Anything else is refused -- this endpoint
    // never fetches an arbitrary URL into the avatar slot.
    const localFile = performerImageFile(image);
    let srcAbs: string | null = null;
    let tmp: string | null = null;
    if (localFile && parseStringArray(row.images).includes(image)) {
      srcAbs = mediaAbs(path.join(APP_DIRS.performers, localFile));
    } else if (row.image_url && image === row.image_url) {
      tmp = mediaAbs(`${APP_DIRS.tmp}/performer-avatar-${c.id}-${Date.now()}`);
      try {
        const buf = await fetchPerformerImage(image, { timeoutMs: 30_000 });
        if (!buf) throw new HttpError(502, 'That picture could not be downloaded');
        const sniffed = sniffBuffer(buf);
        if (!sniffed || sniffed.kind !== 'image') throw new HttpError(502, 'That URL did not answer with a picture');
        await fsp.mkdir(mediaAbs(APP_DIRS.tmp), { recursive: true });
        await fsp.writeFile(tmp, buf);
        srcAbs = tmp;
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(502, 'That picture could not be downloaded');
      }
    }
    if (!srcAbs) throw new HttpError(400, 'That picture is not part of the linked performer gallery');
    try {
      const rel = await squareAvatar(srcAbs, `c${c.id}`);
      // A manual pick replaces the current picture on purpose -- unlike
      // the attach-time fill, which only ever fills an empty slot.
      db.prepare("UPDATE creators SET avatar_path = ?, avatar_source = 'profile' WHERE id = ?").run(rel, c.id);
    } finally {
      if (tmp) await fsp.rm(tmp, { force: true }).catch(() => undefined);
    }
    reindexCreator(c.id);
    const fresh = db.prepare('SELECT * FROM creators WHERE id = ?').get(c.id) as any;
    res.json({ ok: true, creator: creatorJson(req, fresh) });
  }),
);

creators.post(
  '/creators/:id/performer/refresh',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    const c = loadCreatorById(req, intParam(req.params.id));
    const wanted = str(req.body?.source, 20).trim();
    if (wanted && wanted !== 'tpdb' && wanted !== 'thenude' && !isWebSource(wanted)) throw new HttpError(400, 'Unknown performer source');
    const rows = db.prepare('SELECT source, source_id, source_url, tpdb_id FROM creator_performer_meta WHERE creator_id = ?').all(c.id) as {
      source: string;
      source_id: string | null;
      source_url: string | null;
      tpdb_id: string;
    }[];
    if (!rows.length) throw new HttpError(404, 'No performer is linked to this profile');
    const link = wanted ? rows.find((r) => r.source === wanted) : rows.length === 1 ? rows[0] : (rows.find((r) => r.source === 'tpdb') ?? rows[0]);
    if (!link) throw new HttpError(404, `No ${wanted} performer is linked to this profile`);
    if (isWebSource(link.source)) {
      // Web-source refresh re-fetches the stored profile URL, as TheNude's.
      if (!link.source_url) throw new HttpError(404, 'The stored link has no source URL to refresh from');
      const wmeta = await loadWebMeta(link.source, link.source_url, req.body?.html);
      await storePerformerMeta(c, { ...webStored(link.source, wmeta), image_bytes: savedImagesOf(link.source, req.body) }, link);
      const freshW = db.prepare('SELECT * FROM creators WHERE id = ?').get(c.id) as any;
      res.json({ ok: true, performer: performerOf(c.id), creator: creatorJson(req, freshW) });
      return;
    }
    if (link.source === 'thenude') {
      // TheNude refresh re-fetches the stored profile URL and re-parses it.
      if (!link.source_url) throw new HttpError(404, 'The stored TheNude link has no source URL to refresh from');
      let nmeta: ThenudeMeta;
      try {
        nmeta = await thenude.getPerformerByUrl(link.source_url);
      } catch (e) {
        if (e instanceof ThenudeError) throw new HttpError(thenudeStatus(e), e.message);
        throw e;
      }
      await storePerformerMeta(c, thenudeStored(nmeta), link);
      const freshN = db.prepare('SELECT * FROM creators WHERE id = ?').get(c.id) as any;
      res.json({ ok: true, performer: performerOf(c.id), creator: creatorJson(req, freshN) });
      return;
    }
    let meta: PerformerMeta | null;
    try {
      meta = await tpdb.getPerformer(link.tpdb_id);
    } catch (e) {
      if (e instanceof TpdbError) throw new HttpError(tpdbStatus(e), e.message);
      throw e;
    }
    if (!meta) throw new HttpError(404, 'That performer was not found on ThePornDB');
    // Refresh replaces the stored detail and re-caches the gallery; the
    // creator's own fields are never overwritten (fill-empty still applies).
    await storePerformerMeta(c, tpdbStored(meta), link);
    const fresh = db.prepare('SELECT * FROM creators WHERE id = ?').get(c.id) as any;
    res.json({ ok: true, performer: performerOf(c.id), creator: creatorJson(req, fresh) });
  }),
);

creators.delete('/creators/:id/performer', refuseScoped, requirePerm('profiles'), (req, res) => {
  const c = loadCreatorById(req, intParam(req.params.id));
  // Only the named link row goes; fields the attach filled stay as local
  // data, and the other source's link is untouched. Without a source, a
  // profile carrying both links is ambiguous and refused.
  const source = str(req.query.source, 20).trim() || str((req as any).body?.source, 20).trim();
  if (source && source !== 'tpdb' && source !== 'thenude' && !isWebSource(source)) throw new HttpError(400, 'Unknown performer source');
  // Unlink stays idempotent, as it was for single links: removing a
  // link that is not there is a successful no-op.
  if (source) {
    db.prepare('DELETE FROM creator_performer_meta WHERE creator_id = ? AND source = ?').run(c.id, source);
  } else {
    const rows = db.prepare('SELECT source FROM creator_performer_meta WHERE creator_id = ?').all(c.id) as { source: string }[];
    if (rows.length > 1) throw new HttpError(400, 'This profile has more than one performer link; specify which source to unlink');
    db.prepare('DELETE FROM creator_performer_meta WHERE creator_id = ?').run(c.id);
  }
  const orphanPaths = db
    .prepare('SELECT poster_path, image_path FROM creator_performer_works WHERE creator_id = ? AND source NOT IN (SELECT source FROM creator_performer_meta WHERE creator_id = ?)')
    .all(c.id, c.id) as { poster_path: string | null; image_path: string | null }[];
  db.prepare('DELETE FROM creator_performer_works WHERE creator_id = ? AND source NOT IN (SELECT source FROM creator_performer_meta WHERE creator_id = ?)').run(c.id, c.id);
  void removeWorkImageFiles(orphanPaths.flatMap((r) => [r.poster_path, r.image_path]));
  res.json({ ok: true, performers: performersOf(c.id) });
});
