/**
 * Smoke test for the Explore controls package (P3): the pure client module
 * client/src/exploreQuery.ts composes the filter state (search text,
 * hashtag chip, kind and orient facets) into page URLs and API queries,
 * and the existing /api/explore + /api/explore-feed endpoints answer those
 * exact queries with correctly filtered results. Runs on a throwaway
 * DATA_DIR and MEDIA_ROOT, never on a real library:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media npx tsx server/scripts/smoke-explore-controls.ts
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
fs.mkdirSync(path.join(T, 'media'), { recursive: true });

const { db } = await import('../db/index.js');
const { posts } = await import('../routes/posts.js');
const { indexPost, setPostHashtags } = await import('../library.js');
// The query module lives in client/src, outside the server program's
// rootDir, so a typed import cannot name it from here; it is loaded by a
// computed specifier (tsx resolves it at runtime) and described
// structurally. The module itself is typechecked under the client program.
interface ExploreFilters {
  q: string;
  tag: string;
  kind: '' | 'image' | 'video';
  orient: '' | 'portrait' | 'landscape' | 'square';
}
interface QueryModule {
  parseExploreFilters: (params: URLSearchParams) => ExploreFilters;
  exploreParams: (f: ExploreFilters) => URLSearchParams;
  explorePageQuery: (f: ExploreFilters) => string;
  exploreApiQuery: (f: ExploreFilters) => string;
  exploreFilterKey: (f: ExploreFilters) => string;
  normaliseTag: (raw: string) => string;
}
const querySpec = '../../client/src/exploreQuery' + '.js';
const { parseExploreFilters, exploreParams, explorePageQuery, exploreApiQuery, exploreFilterKey, normaliseTag } = (await import(querySpec)) as QueryModule;

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// --- (1) The pure composition module ------------------------------------------
const empty: ExploreFilters = { q: '', tag: '', kind: '', orient: '' };
expect('empty filters produce no API query and no page query', exploreApiQuery(empty) === '' && explorePageQuery(empty) === '');
expect(
  'a hashtag chip rides in the API search text as a #tag term',
  exploreApiQuery({ ...empty, tag: 'beach' }) === '?q=%23beach',
);
expect(
  'search text, chip, kind and orient compose into one API query',
  exploreApiQuery({ q: 'zebra', tag: 'beach', kind: 'video', orient: 'portrait' }) === '?q=zebra+%23beach&kind=video&orient=portrait',
);
expect('kind and orient pass through without a search text', exploreApiQuery({ ...empty, kind: 'image', orient: 'square' }) === '?kind=image&orient=square');
const roundTrip: ExploreFilters = { q: 'zebra', tag: 'beach', kind: 'video', orient: 'portrait' };
expect('page query round-trips through the parser unchanged', eq(parseExploreFilters(exploreParams(roundTrip)), roundTrip));
expect(
  'the parser drops unknown facet values and normalises the tag',
  eq(parseExploreFilters(new URLSearchParams('kind=bogus&orient=wide&tag=%23Beach')), { q: '', tag: 'beach', kind: '', orient: '' }),
);
expect('tag normalisation strips hashes and case', normaliseTag(' ##Beach ') === 'beach');
expect(
  'the snapshot filter key separates facet-only differences',
  exploreFilterKey({ ...empty, orient: 'portrait' }) !== exploreFilterKey(empty) && exploreFilterKey(roundTrip) === exploreFilterKey({ ...roundTrip }),
);

// --- Fixtures -------------------------------------------------------------------
const NOW = 1_700_000_000_000;
let seq = 0;
const mkPost = (creatorId: number, createdAt: number, caption: string, media: { kind: 'image' | 'video'; w: number; h: number }) => {
  const r = db
    .prepare('INSERT INTO posts (creator_id, caption, created_at, imported_at, source_url, source_key, adult, audience) VALUES (?, ?, ?, ?, NULL, NULL, 0, ?)')
    .run(creatorId, caption, createdAt, NOW, 'unknown');
  const pid = Number(r.lastInsertRowid);
  seq++;
  db.prepare('INSERT INTO media (post_id, position, kind, mime, path, size, width, height, sha256, created_at) VALUES (?, 0, ?, ?, ?, 1, ?, ?, ?, ?)').run(
    pid,
    media.kind,
    media.kind === 'video' ? 'video/mp4' : 'image/png',
    `c${creatorId}/m${seq}.bin`,
    media.w,
    media.h,
    `sha-${seq}`,
    NOW,
  );
  setPostHashtags(pid, caption);
  indexPost(pid);
  return pid;
};
const dana = Number(db.prepare('INSERT INTO creators (handle, created_at) VALUES (?, ?)').run('dana', NOW).lastInsertRowid);
const at = (i: number) => NOW - (i + 1) * 10_000;
const imgPortrait = mkPost(dana, at(0), 'alpha', { kind: 'image', w: 800, h: 1200 });
const imgLandscape = mkPost(dana, at(1), 'beta', { kind: 'image', w: 1200, h: 800 });
const imgSquare = mkPost(dana, at(2), 'gamma', { kind: 'image', w: 1000, h: 1000 });
const vidPortrait = mkPost(dana, at(3), 'delta', { kind: 'video', w: 720, h: 1280 });
const vidLandscape = mkPost(dana, at(4), 'epsilon', { kind: 'video', w: 1280, h: 720 });
const imgPortraitBeach = mkPost(dana, at(5), 'zeta #beach', { kind: 'image', w: 800, h: 1200 });
const vidPortraitBeach = mkPost(dana, at(6), 'eta #beach', { kind: 'video', w: 720, h: 1280 });
const zebraBeach = mkPost(dana, at(7), 'purple zebra #beach', { kind: 'image', w: 1200, h: 800 });

// --- Users + app ------------------------------------------------------------------
db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, permissions, created_at) VALUES (1, 'admin', 'Admin', 'x', 'admin', '[]', ?)").run(NOW);
const app = express();
app.use(express.json());
app.use(cookieParser());
app.use((req, _res, next) => {
  (req as any).user = { id: 1, username: 'admin', display_name: 'Admin', role: 'admin', permissions: [], has_pin: false };
  next();
});
app.use('/api', posts);
const srv = app.listen(0);
const port = (srv.address() as any).port;
const call = async (p: string) => {
  const res = await fetch(`http://127.0.0.1:${port}${p}`);
  const j: any = await res.json().catch(() => ({}));
  return Object.assign(j, { status: res.status });
};
const ids = (j: any) => (j.items as any[]).map((p) => p.id);
/** Exactly the request the Explore grid makes for a filter set. */
const explore = (f: ExploreFilters) => call(`/api/explore${exploreApiQuery(f)}`);
/** Exactly the request the Explore feed view makes for a filter set. */
const feed = (f: ExploreFilters) => call(`/api/explore-feed${exploreApiQuery(f)}`);

// --- (2) Facets through the endpoints the client calls ------------------------------
expect('unfiltered explore returns all 8 posts newest first', eq(ids(await explore(empty)), [imgPortrait, imgLandscape, imgSquare, vidPortrait, vidLandscape, imgPortraitBeach, vidPortraitBeach, zebraBeach]));
expect('kind=image returns only posts without video', eq(ids(await explore({ ...empty, kind: 'image' })), [imgPortrait, imgLandscape, imgSquare, imgPortraitBeach, zebraBeach]));
expect('kind=video returns only video posts', eq(ids(await explore({ ...empty, kind: 'video' })), [vidPortrait, vidLandscape, vidPortraitBeach]));
expect('orient=portrait returns portrait-first-media posts', eq(ids(await explore({ ...empty, orient: 'portrait' })), [imgPortrait, vidPortrait, imgPortraitBeach, vidPortraitBeach]));
expect('orient=landscape returns landscape posts', eq(ids(await explore({ ...empty, orient: 'landscape' })), [imgLandscape, vidLandscape, zebraBeach]));
expect('orient=square returns the square post only', eq(ids(await explore({ ...empty, orient: 'square' })), [imgSquare]));
expect('kind and orient compose (portrait photos)', eq(ids(await explore({ ...empty, kind: 'image', orient: 'portrait' })), [imgPortrait, imgPortraitBeach]));

// --- (3) The hashtag chip -------------------------------------------------------------
expect('a chip alone returns exactly the tagged posts', eq(ids(await explore({ ...empty, tag: 'beach' })), [imgPortraitBeach, vidPortraitBeach, zebraBeach]));
expect('chip and search text compose (zebra at the beach)', eq(ids(await explore({ ...empty, q: 'zebra', tag: 'beach' })), [zebraBeach]));
expect('chip, kind and orient compose (portrait beach video)', eq(ids(await explore({ ...empty, tag: 'beach', kind: 'video', orient: 'portrait' })), [vidPortraitBeach]));
const tagList = await call('/api/hashtags');
expect('the chip source counts the tagged posts', eq(tagList.items, [{ tag: 'beach', n: 3 }]));

// --- (4) The feed view carries the same filters -----------------------------------------
const combined: ExploreFilters = { q: '', tag: 'beach', kind: 'video', orient: 'portrait' };
expect('feed and grid agree under the combined filter set', eq(ids(await feed(combined)), ids(await explore(combined))));
const anchored = await call(`/api/explore-feed${exploreApiQuery(combined)}&anchor=${vidPortraitBeach}`);
expect('the combined feed anchors on the one matching post', eq(ids(anchored), [vidPortraitBeach]));
expect('a post outside the filter set cannot be anchored under it', (await call(`/api/explore-feed${exploreApiQuery(combined)}&anchor=${imgPortrait}`)).status === 404);

srv.close();
console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
