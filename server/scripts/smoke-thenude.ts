/**
 * Smoke test for the TheNude performer source package: strict profile
 * URL validation, the labelled-field parser (a fixture modelled on the
 * real Eufrat profile page, including its partial "July 1985" birth
 * date), preview/attach/refresh/change-match/unlink, the duplicate and
 * non-adult refusals, local image caching, and the shared-favourites
 * enrichment (fill empty fields, upgrade a partial date only when month
 * and year agree, conflicts counted and never overwritten, preview
 * writes nothing). TheNude is a local stub server -- THENUDE_BASE points
 * at it and no live thenude.com call is made.
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-thenude.ts
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
fs.mkdirSync(path.join(T, 'media'), { recursive: true });
fs.mkdirSync(path.join(T, 'import'), { recursive: true });

// --- TheNude stub ---------------------------------------------------------------
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==', 'base64');
let stubPort = 0;

// A fixture modelled on the real Eufrat profile page (24 Dec 2026):
// labelled fields, a partial birth date, blank tattoos/piercings,
// quoted per-source biographies and a Model Pages list.
const eufratHtml = () => `<html><head><title>Eufrat nude aka Eufrat A &amp; Jana P from Metart at theNude.com</title>
<meta property="og:image" content="http://127.0.0.1:${stubPort}/img/e1.jpg"></head>
<body>
<div>Home » 'E' Models » Eufrat</div>
<h1>Eufrat</h1>
<p>Ranking: #65 (last month)</p>
<p>Favourite of: 677 members</p>
<p>ICGID: EX-85BR</p>
<p>AKA: Aneta, Ella, Eufrat A, Eufrat Mai, Jana, Jana P, Lenka, Veronica</p>
<p>Born: July 1985</p>
<p>Birthplace: Czech Republic</p>
<p>Ethnicity: Caucasian</p>
<p>Measurements: 35B-25-36 / ~89-64-91</p>
<p>Body Type: Normal</p>
<p>Breasts: Medium (Real)</p>
<p>Height: 175 cm, 5 ft 9 in</p>
<p>Hair Colour: Brown</p>
<p>Tattoos:</p>
<p>Piercings:</p>
<p>First Seen: 2005</p>
<p>Last Seen: 2013</p>
<p>Activities: Glamour, Lez, Oral</p>
<p>Tags: Czech Republic, brown hair, medium natural breasts</p>
<div>THENUDE: "Eufrat began her nude modeling career in 2005. Eufrat has 1433 covers, 991 photosets and 442 videos to her name. She retired in 2013."</div>
<div>METART: "I love the AUDI A8. I did Judo for 6 years and I am a black belt."</div>
<h2>Eufrat Model Pages</h2>
<ul>
<li>METART (Eufrat A &amp; Jana P)</li>
<li>FEMJOY (Eufrat)</li>
<li>X-ART (Eufrat)</li>
</ul>
<img src="http://127.0.0.1:${stubPort}/img/e2.jpg">
<img src="http://127.0.0.1:${stubPort}/templates/beta/images/strap-line-trans.png?ver=1549890977">
<img src="http://127.0.0.1:${stubPort}/img/flags/gb.gif">
<img src="http://127.0.0.1:${stubPort}/img/rta.png">
<img src="http://127.0.0.1:${stubPort}/templates/beta/img/promo.jpg">
<img src="http://127.0.0.1:${stubPort}/img/not-image.jpg">
</body></html>`;

const otherHtml = () => `<html><head><title>Other Model nude at theNude.com</title></head>
<body>
<div>Home » 'O' Models » Other Model</div>
<h1>Other Model</h1>
<p>Born: March 1990</p>
<p>Birthplace: Poland</p>
</body></html>`;

const thirdHtml = () => `<html><head><title>Third Model nude at theNude.com</title></head>
<body>
<div>Home » 'T' Models » Third Model</div>
<h1>Third Model</h1>
<p>Ethnicity: Caucasian</p>
</body></html>`;

const fourthHtml = () => `<html><head><title>Fourth Model nude at theNude.com</title></head>
<body>
<div>Home » 'F' Models » Fourth Model</div>
<h1>Fourth Model</h1>
<p>Born: May 1992</p>
<p>Birthplace: Spain</p>
</body></html>`;

// A shared favourites list fixture: one upgrade case (Eufrat), one
// conflicting row (Other Model), one fill case (Third Model), one
// partial row and one row that matches nothing.
const fifthHtml = () => `<html><head><title>Fifth Model nude at theNude.com</title></head>
<body>
<div>Home » 'F' Models » Fifth Model</div>
<h1>Fifth Model</h1>
<p>Born: June 1993</p>
<p>Birthplace: Italy</p>
</body></html>`;

const favouritesHtml = () => `<html><head><title>Shared favourites</title></head>
<body>
<h1>someone - My favourite models</h1>
<table>
<tr><th>Model Name</th><th>Born</th><th>Birthplace</th><th>Comments</th><th>Updated</th></tr>
<tr><td><a href="/Eufrat_3278.htm">Eufrat</a></td><td>04-07-1985</td><td>Czech Republic</td><td></td><td>2024-01-01</td></tr>
<tr><td>Other Model</td><td>15-06-1991</td><td>Germany</td><td></td><td>2024-01-02</td></tr>
<tr><td>Third Model</td><td>22-03-1988</td><td>France</td><td></td><td>2024-01-03</td></tr>
<tr><td>Partial Model</td><td>??-??-1994</td><td>Spain</td><td></td><td>2024-01-04</td></tr>
<tr><td>Nobody Here</td><td>01-01-2000</td><td>Italy</td><td></td><td>2024-01-05</td></tr>
</table>
</body></html>`;

const JANE = () => ({
  id: 'uuid-jane',
  slug: 'jane-example',
  name: 'Jane Example',
  image: `http://127.0.0.1:${stubPort}/img/e1.jpg`,
  rating: 92,
  aliases: ['J. Example'],
  posters: [{ url: `http://127.0.0.1:${stubPort}/img/e1.jpg`, order: 1 }],
  extras: { gender: 'FEMALE', birthday: '1990-01-01', nationality: 'Swedish', birthplace: 'Stockholm, Sweden', bio: '<p>A synthetic bio.</p>' },
});
const JANET = () => ({ id: 'uuid-janet', name: 'Janet Example', rating: 4.2, extras: {} });
const EUFRAT_TPDB = () => ({ id: 'uuid-eufrat', name: 'Eufrat', rating: 80, aliases: ['Eufrat A'], extras: { gender: 'FEMALE' } });

const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  if (url.pathname === '/img/e1.jpg' || url.pathname === '/img/e2.jpg') {
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    return res.end(JPEG);
  }
  if (url.pathname === '/img/not-image.jpg') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<html>not an image</html>');
  }
  if (url.pathname === '/performers/uuid-jane' || url.pathname === '/performers/uuid-janet' || url.pathname === '/performers/uuid-eufrat') {
    res.writeHead(200, { 'content-type': 'application/json' });
    const row = url.pathname.endsWith('uuid-jane') ? JANE() : url.pathname.endsWith('uuid-janet') ? JANET() : EUFRAT_TPDB();
    return res.end(JSON.stringify({ data: row }));
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  if (url.pathname === '/Eufrat_3278.htm') return res.end(eufratHtml());
  if (url.pathname === '/Other_9999.htm') return res.end(otherHtml());
  if (url.pathname === '/Third_5555.htm') return res.end(thirdHtml());
  if (url.pathname === '/Fourth_7777.htm') return res.end(fourthHtml());
  if (url.pathname === '/Fifth_8888.htm') return res.end(fifthHtml());
  if (url.pathname === '/index.php') return res.end(favouritesHtml());
  res.writeHead(404);
  return res.end('not found');
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
stubPort = (stub.address() as any).port;
process.env.THENUDE_BASE = `http://127.0.0.1:${stubPort}`;
process.env.TPDB_API_BASE = `http://127.0.0.1:${stubPort}`;
process.env.TPDB_API_KEY = 'smoke-fake-key';

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { media } = await import('../routes/media.js');
const { setAdultUnlock } = await import('../auth.js');
const { parseThenudeUrl, parseThenudeFavouritesUrl, parseThenudeHtml, parseThenudeFavouritesHtml } = await import('../thenude.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};

// --- Parser units -----------------------------------------------------------------
const ref = parseThenudeUrl('https://www.thenude.com/Eufrat_3278.htm');
expect('a canonical profile URL validates', !!ref && ref.id === '3278');
expect('http is refused', parseThenudeUrl('http://www.thenude.com/Eufrat_3278.htm') === null);
const refMulti = parseThenudeUrl('https://www.thenude.com/Veronica%20da%20Souza_50.htm');
expect('a multi-word name URL (%20) validates with id 50', !!refMulti && refMulti.id === '50' && refMulti.url === 'https://www.thenude.com/Veronica%20da%20Souza_50.htm');
expect('a multi-word name URL (literal spaces) validates the same', parseThenudeUrl('https://www.thenude.com/Veronica da Souza_50.htm')?.id === '50');
const refBare = parseThenudeUrl('https://www.thenude.com/_8581.htm');
expect('a profile URL without the name part validates', refBare?.id === '8581' && refBare?.url === 'https://www.thenude.com/_8581.htm');
expect('a name-less URL still needs a numeric id', parseThenudeUrl('https://www.thenude.com/_.htm') === null && parseThenudeUrl('https://www.thenude.com/_abc.htm') === null);
expect('a path with extra segments is still refused', parseThenudeUrl('https://www.thenude.com/Veronica%20da%20Souza_50.htm/evil') === null);
expect('another host is refused', parseThenudeUrl('https://evil.example.com/Eufrat_3278.htm') === null);
expect('a non-profile path is refused', parseThenudeUrl('https://www.thenude.com/index.php?page=favourites') === null);
expect('a favourites URL is not a profile URL', parseThenudeUrl('https://www.thenude.com/index.php?page=favourites&action=shared&member_id=28514') === null);
const favRef = parseThenudeFavouritesUrl('https://www.thenude.com/index.php?page=favourites&action=shared&member_id=28514');
expect('a shared favourites URL validates', !!favRef && favRef.member_id === '28514');
expect('a favourites URL without member_id is refused', parseThenudeFavouritesUrl('https://www.thenude.com/index.php?page=favourites&action=shared') === null);

const meta = parseThenudeHtml(eufratHtml(), ref!);
expect('the fixture parses', !!meta);
expect('name is Eufrat', meta?.name === 'Eufrat');
expect('aliases include Jana P and Eufrat A', !!meta && meta.aliases.includes('Jana P') && meta.aliases.includes('Eufrat A'));
expect('a partial birth date stays out of the exact born field', meta?.born === null);
expect('the partial birth date is kept as text', meta?.extras.born_text === 'July 1985');
expect('birthplace is parsed', meta?.birthplace === 'Czech Republic');
expect('ethnicity is parsed', meta?.extras.ethnicity === 'Caucasian');
expect('measurements are parsed', meta?.extras.measurements === '35B-25-36 / ~89-64-91');
expect('height is parsed in cm', meta?.extras.height === '175 cm');
expect('hair is parsed', meta?.extras.hair === 'Brown');
expect('blank tattoos/piercings stay empty', !meta?.extras.tattoos && !meta?.extras.piercings);
expect('first/last seen are parsed', meta?.extras.first_seen === '2005' && meta?.extras.last_seen === '2013');
expect('the THENUDE biography wins over the other bios', !!meta?.bio && meta.bio.includes('began her nude modeling career'));
expect('cover counts land in extras', meta?.extras.covers === '1433' && meta?.extras.photosets === '991' && meta?.extras.videos === '442');
expect('studios come from the Model Pages list', !!meta && meta.studios.includes('METART') && meta.studios.includes('FEMJOY'));
expect('image URLs are collected, poster first', !!meta && meta.image_urls.length >= 2 && meta.image_urls[0].includes('/img/e1.jpg'));
expect('site chrome (template graphics, PNG and GIF) is never collected', !!meta && !meta.image_urls.some((u) => /templates|\.png|\.gif/.test(u)));

const favRows = parseThenudeFavouritesHtml(favouritesHtml());
expect('the favourites fixture parses 5 rows', favRows.length === 5);
expect('an exact row parses to ISO', favRows.find((r) => r.name === 'Eufrat')?.born === '1985-07-04');
const partialRow = favRows.find((r) => r.name === 'Partial Model');
expect('a ??-?? row keeps only the year', partialRow?.born === null && partialRow?.born_year === 1994);

// --- App under test ---------------------------------------------------------------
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
const call = async (method: string, url: string, opts: { role?: string; adult?: number; scope?: string; body?: unknown } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-test-role': opts.role || 'admin' };
  if (opts.adult) headers.cookie = adultCookie(opts.adult);
  if (opts.scope) headers['x-egram-audience'] = opts.scope;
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

const seed = (handle: string, adult: number, display: string, bio: string) =>
  Number(db.prepare('INSERT INTO creators (handle, display_name, bio, avatar_path, adult, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(handle, display, bio, null, adult, Date.now()).lastInsertRowid);
const eufratC = seed('eufrat.a', 1, '', '');
const otherC = seed('other.b', 1, 'Local Name', 'Local bio stays');
const thirdC = seed('third.c', 1, '', '');
const plainC = seed('plain.d', 0, 'Plain', '');
const metaRow = (id: number) => db.prepare('SELECT * FROM creator_performer_meta WHERE creator_id = ?').get(id) as any;
const creatorRow = (id: number) => db.prepare('SELECT * FROM creators WHERE id = ?').get(id) as any;

const EUFRAT_URL = 'https://www.thenude.com/Eufrat_3278.htm';
const OTHER_URL = 'https://www.thenude.com/Other_9999.htm';
const THIRD_URL = 'https://www.thenude.com/Third_5555.htm';
const FOURTH_URL = 'https://www.thenude.com/Fourth_7777.htm';
const FAV_URL = 'https://www.thenude.com/index.php?page=favourites&action=shared&member_id=28514';

// --- Preview / attach ---------------------------------------------------------------
const evilPreview = await call('POST', `/api/creators/${eufratC}/performer/thenude/preview`, { adult: 1, body: { url: 'https://evil.example.com/Eufrat_3278.htm' } });
expect('a preview for another host is refused 400', evilPreview.status === 400);
const plainPreview = await call('POST', `/api/creators/${plainC}/performer/thenude/preview`, { adult: 1, body: { url: EUFRAT_URL } });
expect('a preview for a non-adult profile is refused 400', plainPreview.status === 400);
const preview = await call('POST', `/api/creators/${eufratC}/performer/thenude/preview`, { adult: 1, body: { url: EUFRAT_URL } });
expect('the Eufrat preview answers 200', preview.status === 200);
expect('the preview candidate is Eufrat with the partial date as text', preview.j?.candidate?.name === 'Eufrat' && preview.j?.candidate?.extras?.born_text === 'July 1985' && preview.j?.candidate?.born === null);
expect('the preview wrote nothing', !metaRow(eufratC));

const plainAttach = await call('POST', `/api/creators/${plainC}/performer/thenude`, { adult: 1, body: { url: EUFRAT_URL } });
expect('attaching to a non-adult profile is refused 400', plainAttach.status === 400);
const attach = await call('POST', `/api/creators/${eufratC}/performer/thenude`, { adult: 1, body: { url: EUFRAT_URL } });
expect('attaching Eufrat answers 200', attach.status === 200);
const rowA = metaRow(eufratC);
expect('the row records the thenude source', !!rowA && rowA.source === 'thenude' && rowA.source_id === '3278' && rowA.source_url === EUFRAT_URL && rowA.tpdb_id === 'thenude:3278');
expect('the stored born stays empty for a partial date', rowA?.born === null);
expect('the profile JSON shows the thenude source and URL', attach.j?.performer?.source === 'thenude' && String(attach.j?.performer?.url || '').includes('thenude.com/Eufrat_3278.htm'));
expect('the empty display_name was filled from TheNude', creatorRow(eufratC)?.display_name === 'Eufrat');
const cached = JSON.parse(rowA?.images ?? '[]') as string[];
expect('pictures were cached locally (the HTML one was rejected)', cached.length === 2 && cached.every((p) => p.startsWith('/m/pf/')));

const attachB = await call('POST', `/api/creators/${otherC}/performer/thenude`, { adult: 1, body: { url: OTHER_URL } });
expect('attaching Other Model to the second creator answers 200', attachB.status === 200);
expect("the second creator's own name and bio were not overwritten", creatorRow(otherC)?.display_name === 'Local Name' && creatorRow(otherC)?.bio === 'Local bio stays');
const dup = await call('POST', `/api/creators/${otherC}/performer/thenude`, { adult: 1, body: { url: EUFRAT_URL } });
expect('linking the same TheNude performer to a second creator is refused 409', dup.status === 409);
const attachC = await call('POST', `/api/creators/${thirdC}/performer/thenude`, { adult: 1, body: { url: THIRD_URL } });
expect('attaching Third Model answers 200', attachC.status === 200);

// --- Refresh -------------------------------------------------------------------------
const refreshed = await call('POST', `/api/creators/${eufratC}/performer/refresh`, { adult: 1 });
expect('refreshing a TheNude link answers 200 and keeps the source', refreshed.status === 200 && metaRow(eufratC)?.source === 'thenude' && metaRow(eufratC)?.source_id === '3278');

// --- Favourites enrichment -------------------------------------------------------------
const badFav = await call('POST', '/api/performers/thenude/favourites/preview', { adult: 1, body: { url: 'https://evil.example.com/index.php?page=favourites&action=shared&member_id=28514' } });
expect('a favourites preview for another host is refused 400', badFav.status === 400);
const favPreview = await call('POST', '/api/performers/thenude/favourites/preview', { adult: 1, body: { url: FAV_URL } });
expect("the favourites preview answers 200", favPreview.status === 200);
expect(
  'the preview summary counts rows/matched/filled/upgraded/conflicts/unmatched',
  favPreview.j?.summary?.rows === 5 && favPreview.j?.summary?.matched === 3 && favPreview.j?.summary?.filled === 1 && favPreview.j?.summary?.upgraded === 1 && favPreview.j?.summary?.conflicts === 2 && favPreview.j?.summary?.unmatched === 2,
);
expect('the favourites preview wrote nothing', metaRow(eufratC)?.born === null && metaRow(thirdC)?.born === null);
const favApply = await call('POST', '/api/performers/thenude/favourites/apply', { adult: 1, body: { url: FAV_URL } });
expect('applying the enrichment answers 200', favApply.status === 200);
const rowAfter = metaRow(eufratC);
expect('the partial date was upgraded to the exact date', rowAfter?.born === '1985-07-04');
const extrasAfter = JSON.parse(rowAfter?.extras ?? '{}');
expect('the upgrade lands in extras.birthday and clears born_text', extrasAfter.birthday === '1985-07-04' && !extrasAfter.born_text);
const rowOther = metaRow(otherC);
expect('conflicting values were kept, not overwritten', rowOther?.born === null && rowOther?.birthplace === 'Poland');
const rowThird = metaRow(thirdC);
expect('empty fields were filled from the list', rowThird?.born === '1988-03-22' && rowThird?.birthplace === 'France');
expect('no profile was created from the list', !creatorRow(0) && (db.prepare("SELECT COUNT(*) AS n FROM creators WHERE handle LIKE '%nobody%'").get() as any).n === 0);

// --- Change match / unlink ---------------------------------------------------------------
const change = await call('POST', `/api/creators/${eufratC}/performer/thenude`, { adult: 1, body: { url: FOURTH_URL } });
expect('changing the match on the same creator answers 200', change.status === 200 && metaRow(eufratC)?.source_id === '7777');
const back = await call('POST', `/api/creators/${eufratC}/performer/thenude`, { adult: 1, body: { url: EUFRAT_URL } });
expect('changing the match back answers 200', back.status === 200 && metaRow(eufratC)?.source_id === '3278');
const unlink = await call('DELETE', `/api/creators/${eufratC}/performer`, { adult: 1 });
expect('unlinking answers 200 and removes the row', unlink.status === 200 && !metaRow(eufratC));

// --- Dual links: one performer link PER SOURCE on the same creator -----------------
const metaRowS = (id: number, source: string) => db.prepare('SELECT * FROM creator_performer_meta WHERE creator_id = ? AND source = ?').get(id, source) as any;
const dualA = seed('dual.a', 1, '', '');
const dualB = seed('dual.b', 1, '', '');
const dualC = seed('dual.c', 1, '', '');

// Order 1: TPDB first, then TheNude -- the second attach must not touch the first.
const dTpdb = await call('POST', `/api/creators/${dualA}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
expect('dual: attaching TPDB answers 200', dTpdb.status === 200 && !!metaRowS(dualA, 'tpdb'));
const dTn = await call('POST', `/api/creators/${dualA}/performer/thenude`, { adult: 1, body: { url: EUFRAT_URL } });
expect('dual: attaching TheNude beside TPDB answers 200', dTn.status === 200);
expect('dual: both links persist', !!metaRowS(dualA, 'tpdb') && !!metaRowS(dualA, 'thenude'));
expect('dual: the TPDB row was not overwritten by the TheNude attach', metaRowS(dualA, 'tpdb')?.name === 'Jane Example' && metaRowS(dualA, 'tpdb')?.born === '1990-01-01');
expect('dual: the creator JSON lists both links, TPDB first', Array.isArray(dTn.j?.creator?.performers) && dTn.j.creator.performers.length === 2 && dTn.j.creator.performers[0].source === 'tpdb' && dTn.j.creator.performers[1].source === 'thenude');
const dCovers = await call('GET', `/api/creators/${dualA}/performer/thenude/covers`, { adult: 1 });
expect('dual: covers still key off the TheNude link when TPDB also exists', dCovers.status === 200);

// Per-source 409: the same performer of a source stays exclusive.
const dDupT = await call('POST', `/api/creators/${dualB}/performer`, { adult: 1, body: { tpdbId: 'uuid-jane' } });
expect('dual: the same TPDB performer on another creator is still 409', dDupT.status === 409);
const dDupN = await call('POST', `/api/creators/${dualB}/performer/thenude`, { adult: 1, body: { url: EUFRAT_URL } });
expect('dual: the same TheNude performer on another creator is still 409', dDupN.status === 409);

// Order 2: TheNude first, then TPDB.
const dTn2 = await call('POST', `/api/creators/${dualB}/performer/thenude`, { adult: 1, body: { url: 'https://www.thenude.com/Fifth_8888.htm' } });
expect('dual: attaching TheNude first answers 200', dTn2.status === 200);
const dTpdb2 = await call('POST', `/api/creators/${dualB}/performer`, { adult: 1, body: { tpdbId: 'uuid-janet' } });
expect('dual: attaching TPDB beside TheNude answers 200', dTpdb2.status === 200);
expect('dual: reverse order keeps both links', !!metaRowS(dualB, 'tpdb') && !!metaRowS(dualB, 'thenude') && metaRowS(dualB, 'thenude')?.name === 'Fifth Model');

// Change-match on one source leaves the other source's row alone.
const dChange = await call('POST', `/api/creators/${dualA}/performer/thenude`, { adult: 1, body: { url: FOURTH_URL } });
expect('dual: changing the TheNude match answers 200', dChange.status === 200 && metaRowS(dualA, 'thenude')?.source_id === '7777');
expect('dual: the TPDB row survived the TheNude change-match', metaRowS(dualA, 'tpdb')?.tpdb_id === 'uuid-jane');
const dBack = await call('POST', `/api/creators/${dualA}/performer/thenude`, { adult: 1, body: { url: EUFRAT_URL } });
expect('dual: changing the TheNude match back answers 200', dBack.status === 200 && metaRowS(dualA, 'thenude')?.source_id === '3278');

// Refresh is per source.
const dRefN = await call('POST', `/api/creators/${dualA}/performer/refresh`, { adult: 1, body: { source: 'thenude' } });
expect('dual: refreshing TheNude answers 200 and keeps both links', dRefN.status === 200 && !!metaRowS(dualA, 'tpdb') && !!metaRowS(dualA, 'thenude'));
const dRefT = await call('POST', `/api/creators/${dualA}/performer/refresh`, { adult: 1, body: { source: 'tpdb' } });
expect('dual: refreshing TPDB answers 200 and keeps both links', dRefT.status === 200 && !!metaRowS(dualA, 'tpdb') && !!metaRowS(dualA, 'thenude'));

// Unlink: ambiguous without a source, surgical with one.
const dAmb = await call('DELETE', `/api/creators/${dualA}/performer`, { adult: 1 });
expect('dual: unlinking without a source is refused 400 when both links exist', dAmb.status === 400 && !!metaRowS(dualA, 'tpdb') && !!metaRowS(dualA, 'thenude'));
const dUnN = await call('DELETE', `/api/creators/${dualA}/performer?source=thenude`, { adult: 1 });
expect('dual: unlinking TheNude leaves TPDB fully intact', dUnN.status === 200 && !metaRowS(dualA, 'thenude') && metaRowS(dualA, 'tpdb')?.name === 'Jane Example');
const dUnT = await call('DELETE', `/api/creators/${dualA}/performer?source=tpdb`, { adult: 1 });
expect('dual: unlinking TPDB afterwards removes the last link', dUnT.status === 200 && !metaRowS(dualA, 'tpdb'));

// Enrichment considers both sources' rows of the same performer.
const dCT = await call('POST', `/api/creators/${dualC}/performer`, { adult: 1, body: { tpdbId: 'uuid-eufrat' } });
const dCN = await call('POST', `/api/creators/${dualC}/performer/thenude`, { adult: 1, body: { url: EUFRAT_URL } });
expect('dual: the enrichment stage starts with both links and no exact dates', dCT.status === 200 && dCN.status === 200 && !metaRowS(dualC, 'tpdb')?.born && !metaRowS(dualC, 'thenude')?.born);
const dFav = await call('POST', '/api/performers/thenude/favourites/apply', { adult: 1, body: { url: FAV_URL } });
const dualChanges = (dFav.j?.changes ?? []).filter((x: any) => x.creator_id === dualC);
expect('dual: the favourites enrichment planned a change for each source row', dFav.status === 200 && dualChanges.length === 2);
expect('dual: the TPDB row was filled from the list', metaRowS(dualC, 'tpdb')?.born === '1985-07-04');
expect('dual: the TheNude row was upgraded from the list', metaRowS(dualC, 'thenude')?.born === '1985-07-04');


console.log(`\n${passed} PASS, ${failed} FAIL`);
srv.close();
stub.close();
process.exit(failed ? 1 : 0);
