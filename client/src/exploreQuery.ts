/**
 * Explore filter state: the search text plus the facet filters the Explore
 * grid and its feed view share — media kind, orientation and one hashtag.
 *
 * The module is pure (URLSearchParams in, strings out), which keeps the
 * composition rules testable outside the browser, like exploreSnapshot.
 * Filters live in the page URL (`?q=&tag=&kind=&orient=`) so a filtered
 * grid is linkable and Back restores it; the API query is derived from the
 * same state, so the grid and the feed view can never drift apart.
 */

export type ExploreKind = '' | 'image' | 'video';
export type ExploreOrient = '' | 'portrait' | 'landscape' | 'square';

export interface ExploreFilters {
  q: string;
  tag: string;
  kind: ExploreKind;
  orient: ExploreOrient;
}

export const EXPLORE_KINDS: readonly ExploreKind[] = ['', 'image', 'video'];
export const EXPLORE_ORIENTS: readonly ExploreOrient[] = ['', 'portrait', 'landscape', 'square'];

/** Tags are stored lowercase, without a leading '#'. */
export function normaliseTag(raw: string): string {
  return raw.trim().replace(/^#+/, '').toLowerCase();
}

/** Reads the filter set out of page-URL parameters; unknown facet values are dropped. */
export function parseExploreFilters(params: URLSearchParams): ExploreFilters {
  const kind = params.get('kind') ?? '';
  const orient = params.get('orient') ?? '';
  return {
    q: (params.get('q') ?? '').trim(),
    tag: normaliseTag(params.get('tag') ?? ''),
    kind: EXPLORE_KINDS.includes(kind as ExploreKind) ? (kind as ExploreKind) : '',
    orient: EXPLORE_ORIENTS.includes(orient as ExploreOrient) ? (orient as ExploreOrient) : '',
  };
}

/** The page-URL parameters for a filter set (grid URL, feed link, Back target). */
export function exploreParams(f: ExploreFilters): URLSearchParams {
  const p = new URLSearchParams();
  if (f.q) p.set('q', f.q);
  if (f.tag) p.set('tag', f.tag);
  if (f.kind) p.set('kind', f.kind);
  if (f.orient) p.set('orient', f.orient);
  return p;
}

export function explorePageQuery(f: ExploreFilters): string {
  const s = exploreParams(f).toString();
  return s ? `?${s}` : '';
}

/**
 * The API query for /api/explore and /api/explore-feed. The endpoints take
 * the facets as kind/orient parameters; a hashtag has no parameter of its
 * own, so it rides in the search text as a '#tag' term — the search index
 * covers tags, and the term ANDs with any search text, so every active
 * filter applies at once.
 */
export function exploreApiQuery(f: ExploreFilters): string {
  const p = new URLSearchParams();
  const text = [f.q, f.tag ? `#${f.tag}` : ''].filter(Boolean).join(' ');
  if (text) p.set('q', text);
  if (f.kind) p.set('kind', f.kind);
  if (f.orient) p.set('orient', f.orient);
  const s = p.toString();
  return s ? `?${s}` : '';
}

/**
 * Snapshot key for the Explore grid: a snapshot is only valid for the exact
 * filter set it was loaded under, not just for its search text.
 */
export function exploreFilterKey(f: ExploreFilters): string {
  return JSON.stringify([f.q, f.tag, f.kind, f.orient]);
}
