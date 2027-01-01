/**
 * Smoke: TMDB via the official API. The adapter scraped themoviedb.org
 * pages, which the site rate-refuses after a few requests; with a
 * credential in the environment (TMDB_API_KEY, a v3 key, or
 * TMDB_ACCESS_TOKEN, a v4 read token -- the token wins) it now reads
 * TMDB's official API first and falls back to the page, then a saved
 * page, only when the API cannot answer. The fixtures are real-shaped:
 * the person JSON is modelled on the API's answer for person 3668180
 * (the id Thomas pasted) with invented values, the page fixture on the
 * real person page's structure. Both the API and the site are local
 * stubs (TMDB_API_BASE and WEBSRC_TMDB_BASE), the only credentials are
 * this suite's fake ones, and the profile picture is served by a fetch
 * stand-in for image.tmdb.org, so nothing leaves the machine and no real
 * key is ever used. Covers: no credential -> the page flow, untouched;
 * key vs token auth on the wire; one API request per fetch; the full
 * meta mapping incl. the locally cached picture; an API failure falling
 * back to the page; a nonexistent id answering exactly what the page
 * flow answers; a saved page still winning over the API.
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-tmdb-api.ts
 * Exits non-zero when a check fails.
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'node:http';
import sharp from 'sharp';

// --- Fixtures -------------------------------------------------------------------
// The API's person answer for 3668180, shape-faithful, values invented.
// append_to_response=combined_credits,external_ids rides along, as the
// adapter asks for it.
const apiPerson = {
  id: 3668180,
  name: 'Api Example',
  birthday: '1990-05-17',
  deathday: null,
  place_of_birth: 'Prague, Czech Republic',
  gender: 1,
  known_for_department: 'Acting',
  biography: 'Api Example is a fictional performer used by the smoke suite.',
  profile_path: '/apiExamplePortrait.jpg',
  also_known_as: ['Api X', 'Api Example', 'Api X'],
  popularity: 12.3,
  external_ids: {
    imdb_id: 'nm1234567',
    wikidata_id: 'Q123456',
    instagram_id: 'api.example',
    twitter_id: 'apiexample',
    facebook_id: null,
  },
  combined_credits: {
    cast: [
      { id: 11, media_type: 'movie', title: 'First Film', release_date: '2015-03-01', character: 'Lead', popularity: 50.5, poster_path: '/firstFilm.jpg' },
      { id: 12, media_type: 'movie', title: 'Second Film', release_date: '2018-07-09', character: 'Ana', popularity: 30.1, poster_path: '/secondFilm.jpg' },
      { id: 13, media_type: 'tv', name: 'Some Series', first_air_date: '2020-01-15', character: 'Guest', popularity: 20.0, poster_path: null },
      { id: 14, media_type: 'movie', title: 'Obscure Short', release_date: '2011-01-01', character: 'Extra', popularity: 1.2, poster_path: null },
    ],
    crew: [],
  },
};

// The same profile as the website serves it: different values on purpose,
// so a test can always tell which path answered.
const scrapeHtml = (id: string) => `<!DOCTYPE html><html lang="en"><head><title>Scrape Example — The Movie Database (TMDB)</title>
    <link rel="canonical" href="https://www.themoviedb.org/person/${id}-scrape-example">
      <meta property="og:title" content="Scrape Example"></head><body>
        <section id="original_header" class="images inner">
            <div class="image_content profile">
                      <img class="profile w-full" src="https://media.themoviedb.org/t/p/w300_and_h450_face/scrapePortrait.jpg" alt="Scrape Example">
            </div>
        </section>
  <h3><bdi>Personal Info</bdi></h3>
  <section class="facts">
    <p><strong><bdi>Known For</bdi></strong> Acting</p>
    <p><strong><bdi>Known Credits</bdi></strong> 3</p>
    <p><strong><bdi>Gender</bdi></strong> Female</p>
    <p class="full">
      <strong><bdi>Birthday</bdi></strong>
        February  3, 1985 (41 years old)
    </p>
    <p class="full"><strong><bdi>Place of Birth</bdi></strong> Scrapeland</p>
  </section>
          <section>
            <div class="title" dir="auto">
              <h2 class="title"><a href="/person/${id}-scrape-example">Scrape Example</a></h2>
            </div>
          </section>
        <section class="full_wrapper biography">
          <h3 dir="auto">Biography</h3>
          <div dir="auto" class="biography false">
              <p>We don't have a biography for Scrape Example.</p>
          </div>
        </section>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Person","name":"Scrape Example","url":"https://www.themoviedb.org/person/${id}-scrape-example","birthDate":"1985-02-03","gender":"Female","image":"https://image.tmdb.org/t/p/w500/scrapePortrait.jpg","sameAs":["https://www.imdb.com/name/nm7654321","https://www.wikidata.org/wiki/Q654321"]}</script>
</body></html>`;

// --- Stub: the API and the website behind one local server ----------------------
interface ApiRequest {
  id: string;
  auth: string | null;
  apiKey: string | null;
  append: string | null;
}
const apiRequests: ApiRequest[] = [];
const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const api = /^\/3\/person\/(\d+)$/.exec(url.pathname);
  if (api) {
    apiRequests.push({ id: api[1], auth: req.headers.authorization ?? null, apiKey: url.searchParams.get('api_key'), append: url.searchParams.get('append_to_response') });
    res.setHeader('content-type', 'application/json');
    if (api[1] === '3668180') return res.end(JSON.stringify(apiPerson));
    if (api[1] === '500500') {
      res.statusCode = 500;
      return res.end(JSON.stringify({ status_message: 'Internal error: something went wrong.' }));
    }
    res.statusCode = 404;
    return res.end(JSON.stringify({ success: false, status_code: 34, status_message: 'The resource you requested could not be found.' }));
  }
  const page = /^\/person\/(\d+)/.exec(url.pathname);
  if (page) {
    if (page[1] === '404404') {
      res.statusCode = 404;
      return res.end('nope');
    }
    return res.end(scrapeHtml(page[1]));
  }
  res.statusCode = 404;
  res.end('nope');
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
const stubPort = (stub.address() as any).port;
process.env.TMDB_API_BASE = `http://127.0.0.1:${stubPort}`;
process.env.WEBSRC_TMDB_BASE = `http://127.0.0.1:${stubPort}`;
delete process.env.TMDB_API_KEY;
delete process.env.TMDB_ACCESS_TOKEN;

// The profile picture lives on image.tmdb.org; a fetch stand-in serves a
// real JPEG for exactly that URL and delegates everything else (the app
// under test and the stubs are all loopback).
const JPEG = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 200, g: 40, b: 40 } } }).jpeg().toBuffer();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const u = String(typeof input === 'string' ? input : input.url);
  if (u === 'https://image.tmdb.org/t/p/original/apiExamplePortrait.jpg') return new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  return realFetch(input, init);
}) as typeof fetch;

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { media } = await import('../routes/media.js');
const { setAdultUnlock } = await import('../auth.js');
const { getWebPerformer, parseSavedPage, tmdbApiConfigured } = await import('../websources.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};

// --- App under test -----------------------------------------------------------------
const USERS: Record<string, any> = {
  admin: { id: 1, username: 'admin', display_name: 'Admin', role: 'admin', permissions: [], has_pin: false },
  member: { id: 2, username: 'member', display_name: 'Member', role: 'member', permissions: [], has_pin: false },
};
const app = express();
app.use(cookieParser());
app.use(express.json());
app.use((req, _res, next) => {
  (req as any).user = USERS[String(req.headers['x-test-role'] || 'admin')];
  next();
});
app.use('/api', creators);
app.use('/m', media);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(err?.status || 500).json({ error: err?.message || 'error' });
});
const srv = app.listen(0);
const port = (srv.address() as any).port;
const adultCookie = (userId: number): string => {
  let captured = '';
  setAdultUnlock({ cookie: (name: string, value: string) => (captured = `${name}=${value}`) } as any, userId);
  return captured;
};
const call = async (method: string, url: string, opts: { role?: string; adult?: number; body?: unknown } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-test-role': opts.role || 'admin' };
  if (opts.adult) headers.cookie = adultCookie(opts.adult);
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {
    j = null;
  }
  return { status: res.status, j, text };
};
const seed = (handle: string, adult: number, display: string) =>
  Number(db.prepare('INSERT INTO creators (handle, display_name, bio, avatar_path, adult, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(handle, display, '', null, adult, Date.now()).lastInsertRowid);
const rowsOf = (id: number) => db.prepare('SELECT * FROM creator_performer_meta WHERE creator_id = ?').all(id) as any[];

const TMDB_URL = 'https://www.themoviedb.org/person/3668180';
const previewC = seed('preview.tmdb', 1, '');
const apiC = seed('api.tmdb', 1, '');
const savedC = seed('saved.tmdb', 1, '');

// --- No credential: the page flow, untouched -----------------------------------------
expect('no credential is configured at the start', tmdbApiConfigured() === false);
const plainMeta = await getWebPerformer('tmdb', TMDB_URL);
expect('without a credential the page answers, as before', plainMeta.name === 'Scrape Example' && plainMeta.born === '1985-02-03' && plainMeta.extras.credits === '3');
expect('without a credential the API is never called', apiRequests.length === 0);
const plainPreview = await call('POST', `/api/creators/${previewC}/performer/web/preview`, { adult: 1, body: { source: 'tmdb', url: TMDB_URL } });
expect('the no-credential preview is the page candidate', plainPreview.status === 200 && plainPreview.j?.candidate?.name === 'Scrape Example');
expect('the preview wrote nothing', rowsOf(previewC).length === 0);

// --- With a v3 key: the API answers ---------------------------------------------------
process.env.TMDB_API_KEY = 'test-tmdb-key';
expect('a key configures the API path', tmdbApiConfigured() === true);
const before = apiRequests.length;
const apiMeta = await getWebPerformer('tmdb', TMDB_URL);
expect('one API request per fetch', apiRequests.length === before + 1);
const wire = apiRequests[apiRequests.length - 1];
expect('the key travels as the api_key query parameter, with no Bearer header', wire.apiKey === 'test-tmdb-key' && wire.auth === null);
expect('credits and external ids ride along via append_to_response', wire.append === 'combined_credits,external_ids');
expect('API name, birthday, birthplace and gender map onto the page fields', apiMeta.name === 'Api Example' && apiMeta.born === '1990-05-17' && apiMeta.birthplace === 'Prague, Czech Republic' && apiMeta.gender === 'Female');
expect('API aliases drop the name itself and duplicates', JSON.stringify(apiMeta.aliases) === JSON.stringify(['Api X']));
expect('API bio and known-for department land where the page puts them', apiMeta.bio === 'Api Example is a fictional performer used by the smoke suite.' && apiMeta.extras.professions === 'Acting');
expect('the picture is the original on the image CDN', apiMeta.image_url === 'https://image.tmdb.org/t/p/original/apiExamplePortrait.jpg' && JSON.stringify(apiMeta.image_urls) === JSON.stringify([apiMeta.image_url]));
expect(
  'the external ids become site links',
  JSON.stringify(apiMeta.sites) ===
    JSON.stringify([
      { name: 'IMDb', url: 'https://www.imdb.com/name/nm1234567/' },
      { name: 'Wikidata', url: 'https://www.wikidata.org/wiki/Q123456' },
      { name: 'Instagram', url: 'https://www.instagram.com/api.example' },
      { name: 'Twitter', url: 'https://twitter.com/apiexample' },
    ]),
);
expect('the credits count lands in extras and counts, as the page stores it', apiMeta.extras.credits === '4' && apiMeta.counts.movies === 4 && apiMeta.counts.scenes === null);
expect('the best-known titles land in extras, best first', apiMeta.extras.known_for_titles === 'First Film (2015), Second Film (2018), Some Series (2020), Obscure Short (2011)');

const apiPreview = await call('POST', `/api/creators/${previewC}/performer/web/preview`, { adult: 1, body: { source: 'tmdb', url: TMDB_URL } });
expect('the preview candidate is the API one', apiPreview.status === 200 && apiPreview.j?.candidate?.name === 'Api Example' && apiPreview.j?.candidate?.extras?.credits === '4' && apiPreview.j?.candidate?.image_url === 'https://image.tmdb.org/t/p/original/apiExamplePortrait.jpg');

// --- A v4 token beats the key ----------------------------------------------------------
process.env.TMDB_ACCESS_TOKEN = 'test-tmdb-token';
const beforeToken = apiRequests.length;
await getWebPerformer('tmdb', TMDB_URL);
const tokenWire = apiRequests[apiRequests.length - 1];
expect('with both set, the token travels as a Bearer header and the key is not sent', apiRequests.length === beforeToken + 1 && tokenWire.auth === 'Bearer test-tmdb-token' && tokenWire.apiKey === null);
delete process.env.TMDB_ACCESS_TOKEN;

// --- Attach stores the API meta and caches the picture locally -------------------------
const beforeAttach = apiRequests.length;
const attach = await call('POST', `/api/creators/${apiC}/performer/web`, { adult: 1, body: { source: 'tmdb', url: TMDB_URL } });
expect('attach via the API answers 200 with one API request', attach.status === 200 && apiRequests.length === beforeAttach + 1);
const apiRow = rowsOf(apiC).find((r) => r.source === 'tmdb');
expect('the stored row is the API performer', !!apiRow && apiRow.source_id === '3668180' && apiRow.name === 'Api Example' && apiRow.born === '1990-05-17');
const apiImages: string[] = apiRow ? JSON.parse(apiRow.images) : [];
expect('the profile picture is cached locally, never the CDN URL', apiImages.length === 1 && /^\/m\/pf\/p\d+_\d+_\d+\.jpg$/.test(apiImages[0]));
const imgRes = await fetch(`http://127.0.0.1:${port}${apiImages[0]}`, { headers: { cookie: adultCookie(1) } });
expect('the cached picture serves 200 image/jpeg for an unlocked session', imgRes.status === 200 && (imgRes.headers.get('content-type') || '').includes('image/jpeg'));

// --- Refresh re-reads the API, once -----------------------------------------------------
const beforeRefresh = apiRequests.length;
const refresh = await call('POST', `/api/creators/${apiC}/performer/refresh`, { adult: 1, body: { source: 'tmdb' } });
expect('refresh answers 200 with one more API request', refresh.status === 200 && apiRequests.length === beforeRefresh + 1);

// --- An API failure falls back to the page ------------------------------------------------
const fallbackMeta = await getWebPerformer('tmdb', 'https://www.themoviedb.org/person/500500');
expect('an API 500 falls back to the page for the same profile', fallbackMeta.name === 'Scrape Example' && apiRequests.some((r) => r.id === '500500'));

// --- A nonexistent id answers exactly what the page flow answers ---------------------------
const goneApi = await call('POST', `/api/creators/${previewC}/performer/web/preview`, { adult: 1, body: { source: 'tmdb', url: 'https://www.themoviedb.org/person/404404' } });
expect('a nonexistent id with a key answers the page flow\u2019s not-found', goneApi.status === 502 && String(goneApi.j?.error || '').includes('TMDB answered HTTP 404'));
delete process.env.TMDB_API_KEY;
const gonePlain = await call('POST', `/api/creators/${previewC}/performer/web/preview`, { adult: 1, body: { source: 'tmdb', url: 'https://www.themoviedb.org/person/404404' } });
expect('the same id without a key answers identically', gonePlain.status === goneApi.status && gonePlain.j?.error === goneApi.j?.error);

// --- A saved page still wins over the API ---------------------------------------------------
process.env.TMDB_API_KEY = 'test-tmdb-key';
const beforeSaved = apiRequests.length;
const savedAttach = await call('POST', `/api/creators/${savedC}/performer/web`, { adult: 1, body: { source: 'tmdb', url: 'https://www.themoviedb.org/person/777777', html: scrapeHtml('777777') } });
const savedRow = rowsOf(savedC).find((r) => r.source === 'tmdb');
expect('a saved page attaches as itself even with a credential set', savedAttach.status === 200 && savedRow?.name === 'Scrape Example');
expect('the saved page never touched the API', apiRequests.length === beforeSaved);
expect('parseSavedPage is unchanged by the API path', parseSavedPage('tmdb', TMDB_URL, scrapeHtml('3668180')).name === 'Scrape Example');
delete process.env.TMDB_API_KEY;

srv.close();
stub.close();
console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
