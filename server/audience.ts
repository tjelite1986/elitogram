import type { NextFunction, Request, Response } from 'express';

/**
 * Audience scopes (Grabbit 3.0 phase 2).
 *
 * A caller may narrow what a request can see by sending `X-Egram-Audience`:
 *   general  only posts classified general by hand (the post itself, or its
 *            creator), never 18+
 *   unknown  only posts nobody has classified yet, never 18+
 * Without the header the app behaves as before. A scope can only narrow: a
 * scoped request never sees 18+ material, whatever its unlock cookie says, so
 * the header is safe to accept from anyone. Grabbit's gateway sends it on
 * every request it forwards.
 *
 * The effective audience of a post: 18+ when the post or its creator carries
 * the adult flag; general when the post or its creator was classified general;
 * otherwise unknown. Unknown is never treated as general.
 *
 * A post may also be held for review (`posts.audience = 'review'`): an upload
 * nobody has classified, placed under a creator classified general by someone
 * who may not classify. It stays unknown (Review lane only) whatever its
 * creator says, until a moderator classifies the post itself.
 *
 * Class S+ (`creators.audience = 'splus'`) is a creator classification of its
 * own: neither unclassified, nor general, nor 18+. It needs no unlock, but a
 * viewer may hide it (users.hide_splus, see auth.ts). A scoped request never
 * sees an S+ creator or any of its posts: S+ is in neither scope.
 */
export type Scope = 'general' | 'unknown';
export const AUDIENCE_VALUES = ['general', 'unknown'] as const;

export function scopeOf(req: Request): Scope | null {
  const v = String(req.get('x-egram-audience') ?? '').trim().toLowerCase();
  if (!v) return null;
  // Anything else still narrows: an unknown value sees nothing rather than everything.
  return v === 'general' || v === 'unknown' ? v : 'general';
}

export const isScoped = (req: Request): boolean => scopeOf(req) !== null;

/** SQL condition on posts `p` LEFT JOINed with creators `c`. */
export function scopeSql(scope: Scope | null): string {
  if (scope === 'general') return "(COALESCE(c.audience, 'unknown') <> 'splus' AND (p.audience = 'general' OR (p.audience <> 'review' AND COALESCE(c.audience, 'unknown') = 'general')))";
  if (scope === 'unknown') return "(COALESCE(c.audience, 'unknown') <> 'splus' AND p.audience <> 'general' AND (p.audience = 'review' OR COALESCE(c.audience, 'unknown') <> 'general'))";
  return '1=1';
}

/**
 * SQL condition: may the creator row aliased `alias` be shown in this scope?
 * General: the creator was classified general, or owns at least one post
 * classified general (such a profile shows only those posts). Unknown: the
 * creator itself is not classified general. 18+ is filtered separately.
 */
export function creatorScopeSql(scope: Scope | null, alias = 'c'): string {
  if (scope === 'general') {
    return `(${alias}.audience <> 'splus' AND (${alias}.audience = 'general' OR EXISTS (SELECT 1 FROM posts px WHERE px.creator_id = ${alias}.id AND px.deleted = 0 AND px.adult = 0 AND px.audience = 'general')))`;
  }
  if (scope === 'unknown') return `(${alias}.audience NOT IN ('general', 'splus'))`;
  return '1=1';
}

/**
 * Values a classify request may set. 'adult' sets the 18+ flag; nothing ever
 * clears it here. 'splus' exists for creators only (see CREATOR_CLASSIFY_VALUES).
 */
export const CLASSIFY_VALUES = ['general', 'unknown', 'adult'] as const;
export type ClassifyValue = (typeof CLASSIFY_VALUES)[number];

export function parseClassify(v: unknown): ClassifyValue | null {
  return typeof v === 'string' && (CLASSIFY_VALUES as readonly string[]).includes(v) ? (v as ClassifyValue) : null;
}

/** What a creator may be classified as: a post's values plus class S+. */
export const CREATOR_CLASSIFY_VALUES = ['general', 'unknown', 'splus', 'adult'] as const;
export type CreatorClassifyValue = (typeof CREATOR_CLASSIFY_VALUES)[number];

export function parseCreatorClassify(v: unknown): CreatorClassifyValue | null {
  return typeof v === 'string' && (CREATOR_CLASSIFY_VALUES as readonly string[]).includes(v) ? (v as CreatorClassifyValue) : null;
}

export type Audience = 'adult' | 'splus' | 'general' | 'unknown';

/** The classification a creator row is shown with. */
export function creatorAudience(row: { adult?: unknown; audience?: unknown }): Audience {
  if (row.adult) return 'adult';
  return row.audience === 'splus' ? 'splus' : row.audience === 'general' ? 'general' : 'unknown';
}

export function effectiveAudience(row: { adult?: unknown; audience?: unknown; c_adult?: unknown; c_audience?: unknown }): Audience {
  if (row.adult || row.c_adult) return 'adult';
  // An S+ creator's posts are S+ whatever the post itself says.
  if (row.c_audience === 'splus') return 'splus';
  if (row.audience === 'review') return 'unknown';
  if (row.audience === 'general' || row.c_audience === 'general') return 'general';
  return 'unknown';
}

/**
 * Is the post classified general once its creator's class S+ is set aside?
 * S+ covers a general post without unclassifying it: the guards that keep
 * unreviewed material out of a general post ask this, so nothing slips into
 * one while its creator is S+ and shows as general when the class is lifted.
 */
export function classifiedGeneral(row: { adult?: unknown; audience?: unknown; c_adult?: unknown; c_audience?: unknown }): boolean {
  return effectiveAudience({ ...row, c_audience: row.c_audience === 'splus' ? 'unknown' : row.c_audience }) === 'general';
}

export function scopeAllows(scope: Scope | null, audience: Audience): boolean {
  if (!scope) return true;
  if (audience === 'adult' || audience === 'splus') return false;
  return audience === scope;
}

/**
 * Moderation surfaces (duplicates, cleaning, deleted profiles, jobs) need full
 * visibility to be useful, so a scoped request is refused there rather than
 * given a partial and possibly leaky view.
 */
export function refuseScoped(req: Request, res: Response, next: NextFunction): void {
  if (isScoped(req)) {
    res.status(403).json({ error: 'Not available in a scoped request' });
    return;
  }
  next();
}
