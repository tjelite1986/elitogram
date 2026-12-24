/**
 * Smoke test for the TheNude covers package: the covers-list parser
 * (fixtures modelled on the real Eufrat covers list: two downloadable
 * covers and one EROUTIQUE placeholder item), cover-page parsing (main
 * cover picture + 15 numbered gallery pictures -- the gallery fixture
 * mirrors the REAL raw cover-page HTML: an <a class="gallery-image-link">
 * href to the full-size file wrapping an <img class="gallery-thumb">
 * tn_<n>.jpg thumbnail; an earlier fixture invented a /thumbs/<n>.jpg
 * gallery path the live site never sends, which hid the bug where every
 * live album downloaded with only its cover picture), the proxied thumbnail,
 * and downloading an album as ONE keyed post on the creator -- with
 * dedupe on a second download, an honest partial count when some
 * gallery pictures fail, and nothing created when the cover picture
 * itself fails. TheNude is a local stub server (THENUDE_BASE) and every
 * stub image is a distinct valid JPEG generated with sharp, so the
 * post machinery's byte-dedupe behaves as it does for real pictures.
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-thenude-covers.ts
 * Exits non-zero when a check fails.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import sharp from 'sharp';
const T = process.env.T!;
if (!T || path.resolve(process.env.MEDIA_ROOT || '') !== path.join(path.resolve(T), 'media')) throw new Error('Set T and MEDIA_ROOT=$T/media');
if (path.resolve(process.env.DATA_DIR || '') !== path.join(path.resolve(T), 'data')) throw new Error('Set DATA_DIR=$T/data');
if (fs.existsSync(path.join(T, 'data')) && fs.readdirSync(path.join(T, 'data')).length) throw new Error('$T/data must be empty');
fs.mkdirSync(path.join(T, 'media'), { recursive: true });
fs.mkdirSync(path.join(T, 'import'), { recursive: true });

// --- TheNude stub ---------------------------------------------------------------
let stubPort = 0;
const base = () => `http://127.0.0.1:${stubPort}`;
const imageCache = new Map<string, Promise<Buffer>>();
function imageFor(key: string): Promise<Buffer> {
  let p = imageCache.get(key);
  if (!p) {
    let h = 0;
    for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) % 200;
    p = sharp({ create: { width: 3, height: 4, channels: 3, background: { r: 40 + h, g: 60 + (h % 90), b: 90 + (h % 60) } } })
      .jpeg()
      .toBuffer();
    imageCache.set(key, p);
  }
  return p;
}

const COVER_A_PATH = '/cover/atkarchives/1361121/eufrat-mai-in--by-bmbwanton-photography';
const COVER_B_PATH = '/cover/femjoy/2222/eufrat-in--by-marco-p';
const COVER_C_PATH = '/cover/metart/3333/eufrat-in--by-nobody';
const COVER_E_PATH = '/cover/errotica-archives/274213/eufrat-and-hene-in-giocare';

// The Eufrat profile page: the labelled profile fields (attach) plus the
// covers list, page 1: two downloadable covers + one EROUTIQUE item.
const profileHtml = () => `<html><head><title>Eufrat nude aka Eufrat A at theNude.com</title>
<meta property="og:image" content="${base()}/img/e1.jpg"></head>
<body>
<div>Home » 'E' Models » Eufrat</div>
<h1>Eufrat</h1>
<p>AKA: Aneta, Eufrat A, Eufrat Mai, Jana P</p>
<p>Born: July 1985</p>
<p>Birthplace: Czech Republic</p>
<h2 id="covers">Eufrat Covers</h2>
<div class="pagination"><a href="/Eufrat_3278.htm?page_nr=1&filter_per_page=24&filter_sort=newest#covers">1</a> <a href="/Eufrat_3278.htm?page_nr=2&filter_per_page=24&filter_sort=newest#covers">2</a></div>
<div class="cover">
<a href="${COVER_A_PATH}"><img src="${base()}/admin/covers/atkarchives/26-07/thumbs/07-04-4.Eufrat-Mai.jpg"></a>
<a href="${COVER_A_PATH}">Eufrat Mai in gallery from ATKARCHIVES by BMB/Wanton Photography.</a>
<div>4 July 2026</div>
<div>Eufrat as Eufrat Mai in ""</div>
<div>87 images</div>
<a href="${COVER_A_PATH}">Gallery</a>
<div>ATKARCHIVES</div>
</div>
<div class="cover">
<a href="${COVER_B_PATH}"><img src="${base()}/admin/covers/femjoy/25-05/thumbs/cover-b.jpg"></a>
<a href="${COVER_B_PATH}">Eufrat in gallery from FEMJOY by Marco P.</a>
<div>12 May 2025</div>
<div>Eufrat as Eufrat in "Wet Bathtub"</div>
<div>49 images</div>
<a href="${COVER_B_PATH}">Gallery</a>
<div>FEMJOY</div>
</div>
<figure class="figure gall-img gall-img-minimal">
<div class="gall-image-wrapper ">
<a title="Eufrat &amp; Hene in Giocare gallery from ERROTICA-ARCHIVES by Erro" href="${COVER_E_PATH}"  >
<img
class="thumbnail img-responsive "

src="${base()}/admin/covers/errotica-archives/14-11/thumbs/11-29.Eufrat-and-Hene-in-Giocare.jpg "
srcset="${base()}/admin/covers/errotica-archives/14-11/thumbs/11-29.Eufrat-and-Hene-in-Giocare.jpg 130w"
alt="Eufrat &amp; Hene in Giocare gallery from ERROTICA-ARCHIVES by Erro"
</a>
</div>
<figcaption class="figure-caption">
<div>Giocare - <a itemprop="url" href="https://www.thenude.com/covers/errotica-archives/">ERROTICA-ARCHIVES</a></div>
<div class="view-count">11.7k views, 61 images</div>
</figcaption>
</figure>
<div class="cover">
<a href="https://eroutique.example/set/99"><img src="${base()}/admin/covers/hc_warning_thumb.png"></a>
<a href="https://eroutique.example/set/99">Eufrat in gallery from EROUTIQUE</a>
<div>View the set on EROUTIQUE site</div>
</div>
</body></html>`;

const coversPage2Html = () => `<html><head><title>Eufrat Covers page 2</title></head>
<body>
<h2 id="covers">Eufrat Covers</h2>
<div class="pagination"><a href="/Eufrat_3278.htm?page_nr=1&filter_per_page=24&filter_sort=newest#covers">1</a> <a href="/Eufrat_3278.htm?page_nr=2&filter_per_page=24&filter_sort=newest#covers">2</a></div>
<div class="cover">
<a href="${COVER_C_PATH}"><img src="${base()}/admin/covers/metart/26-01/thumbs/missing.jpg"></a>
<a href="${COVER_C_PATH}">Eufrat in gallery from METART by Nobody.</a>
<div>3 January 2026</div>
<div>61 images</div>
<a href="${COVER_C_PATH}">Gallery</a>
<div>METART</div>
</div>
</body></html>`;

const galleryLinks = (coverId: string, count: number) =>
  Array.from(
    { length: count },
    (_, i) =>
      `<a class='gallery-image-link' href='${base()}/admin/galleries/${coverId}/${i + 1}.jpg?ver=111' title="Gallery picture - #${i + 1}">\n<img class="gallery-thumb" src='${base()}/admin/galleries/${coverId}/tn_${i + 1}.jpg?ver=111' width='130' height="195" alt="Gallery picture - #${i + 1}" />\n</a>`,
  ).join('\n');

// A cover page whose gallery strip carries ONLY the tn_<n>.jpg thumbnails
// (no gallery-image-link hrefs): the parser must still derive the
// full-size files from the tn_ names.
const coverPageDHtml = () => `<html><head><title>Eufrat for AZIANI at theNude.com</title>
<meta property="og:image" content="${base()}/admin/covers/aziani/23-09/cover-d.jpg"></head>
<body>
<img src="${base()}/admin/covers/aziani/23-09/cover-d.jpg">
<div>6 images</div>
${Array.from({ length: 6 }, (_, i) => `<img class="gallery-thumb" src='${base()}/admin/galleries/4444/tn_${i + 1}.jpg?ver=111'>`).join('\n')}
</body></html>`;

const coverPageAHtml = () => `<html><head><title>Eufrat Mai for ATKARCHIVES at theNude.com</title>
<meta property="og:image" content="${base()}/admin/covers/atkarchives/26-07/07-04-4.Eufrat-Mai.jpg"></head>
<body>
<img src="${base()}/admin/covers/atkarchives/26-07/07-04-4.Eufrat-Mai.jpg">
<div>87 images</div>
${galleryLinks('1361121', 15)}
</body></html>`;

const coverPageEHtml = () => `<html><head><title>Eufrat &amp; Hene for ERROTICA-ARCHIVES at theNude.com</title>
<meta property="og:image" content="${base()}/admin/covers/errotica-archives/14-11/11-29.Eufrat-and-Hene-in-Giocare.jpg"></head>
<body>
<img src="${base()}/admin/covers/errotica-archives/14-11/11-29.Eufrat-and-Hene-in-Giocare.jpg">
<div>61 images</div>
${galleryLinks('274213', 15)}
</body></html>`;

const coverPageBHtml = () => `<html><head><title>Eufrat for FEMJOY at theNude.com</title>
<meta property="og:image" content="${base()}/admin/covers/femjoy/25-05/cover-b.jpg"></head>
<body>
<img src="${base()}/admin/covers/femjoy/25-05/cover-b.jpg">
<div>49 images</div>
${galleryLinks('2222', 15)}
</body></html>`;

// Cover C's page exists, but its cover picture 404s: the download must
// abort and create nothing.
const coverPageCHtml = () => `<html><head><title>Eufrat for METART at theNude.com</title>
<meta property="og:image" content="${base()}/admin/covers/metart/26-01/missing.jpg"></head>
<body>
<img src="${base()}/admin/covers/metart/26-01/missing.jpg">
${galleryLinks('3333', 15)}
</body></html>`;

const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  const p = url.pathname;
  if (p === '/Eufrat_3278.htm') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(url.searchParams.get('page_nr') === '2' ? coversPage2Html() : profileHtml());
  }
  if (p === COVER_A_PATH) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(coverPageAHtml());
  }
  if (p === COVER_E_PATH) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(coverPageEHtml());
  }
  if (p === COVER_B_PATH) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(coverPageBHtml());
  }
  if (p === COVER_C_PATH) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(coverPageCHtml());
  }
  if (p === '/admin/covers/metart/26-01/missing.jpg') {
    res.writeHead(404);
    return res.end('gone');
  }
  const gallery = /^\/admin\/galleries\/(1361121|2222|3333|274213)\/(\d+)\.jpg$/.exec(p);
  if (gallery) {
    const n = Number(gallery[2]);
    if (gallery[1] === '2222' && n > 13) {
      res.writeHead(404);
      return res.end('gone');
    }
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    return res.end(await imageFor(p));
  }
  if (/^\/admin\/covers\/.+\.jpg$/.test(p) || p === '/img/e1.jpg') {
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    return res.end(await imageFor(p));
  }
  res.writeHead(404);
  return res.end('not found');
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
stubPort = (stub.address() as any).port;
process.env.THENUDE_BASE = `http://127.0.0.1:${stubPort}`;

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { media } = await import('../routes/media.js');
const { setAdultUnlock } = await import('../auth.js');
const { parseThenudeCoverUrl, parseThenudeCoversHtml, parseThenudeCoverPageHtml, fullSizeUrl } = await import('../thenude.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};

// --- Parser units -----------------------------------------------------------------
expect('a canonical cover URL validates', parseThenudeCoverUrl(`https://www.thenude.com${COVER_A_PATH}`)?.id === '1361121');
expect('a cover URL on another host is refused', parseThenudeCoverUrl('https://evil.example.com/cover/atkarchives/1361121/x') === null);
expect('a profile URL is not a cover URL', parseThenudeCoverUrl('https://www.thenude.com/Eufrat_3278.htm') === null);
expect('the full-size URL drops /thumbs/', fullSizeUrl('https://static.thenude.com/admin/covers/x/thumbs/a.jpg') === 'https://static.thenude.com/admin/covers/x/a.jpg');

const list = parseThenudeCoversHtml(profileHtml(), new URL('https://www.thenude.com/Eufrat_3278.htm'));
expect('the covers fixture parses 4 items', list.items.length === 4);
expect('the pagination reports 2 pages', list.total_pages === 2);
const itemA = list.items.find((i) => i.cover_id === '1361121');
expect('cover A title/studio are parsed', !!itemA && itemA.title.includes('ATKARCHIVES') && itemA.studio === 'ATKARCHIVES');
expect('cover A date parses to ISO', itemA?.date === '2026-07-04' && itemA?.date_text === '4 July 2026');
expect('cover A set count is the studio set size', itemA?.set_count === 87);
expect('cover A alias and photographer are parsed', itemA?.alias === 'Eufrat Mai' && itemA?.photographer === 'BMB/Wanton Photography');
expect('cover A full picture URL drops /thumbs/', !!itemA && !!itemA.cover_image_url && !itemA.cover_image_url.includes('/thumbs/') && itemA.cover_image_url.endsWith('07-04-4.Eufrat-Mai.jpg'));
expect('cover A is downloadable', itemA?.downloadable === true);
const itemLive = list.items.find((i) => i.cover_id === '274213');
expect('the live-shaped item takes its title from the anchor title attribute', itemLive?.title === 'Eufrat & Hene in Giocare gallery from ERROTICA-ARCHIVES by Erro');
expect('the live-shaped title is not raw img markup', !!itemLive && !itemLive.title.includes('<img'));
expect('the live-shaped item parses studio and photographer', itemLive?.studio === 'ERROTICA-ARCHIVES' && itemLive?.photographer === 'Erro');
const itemE = list.items.find((i) => i.cover_id === null);
expect('the EROUTIQUE item is listed but not downloadable', !!itemE && itemE.downloadable === false && itemE.cover_url === null);

const album = parseThenudeCoverPageHtml(coverPageAHtml(), `https://www.thenude.com${COVER_A_PATH}`);
expect('the cover page parses', !!album);
expect('the album cover picture is the full cover file', !!album && album.cover_image_url.endsWith('/admin/covers/atkarchives/26-07/07-04-4.Eufrat-Mai.jpg'));
expect('the album has 15 gallery pictures', album?.gallery_image_urls.length === 15);
expect(
  'the gallery pictures are full-size and in numbered order',
  !!album && album.gallery_image_urls[0].endsWith('/admin/galleries/1361121/1.jpg?ver=111') && album.gallery_image_urls[14].endsWith('/admin/galleries/1361121/15.jpg?ver=111') && album.gallery_image_urls.every((u) => !u.includes('/thumbs/')),
);

// Regression for the live bug: the real raw cover page (gallery-image-link
// hrefs + tn_<n>.jpg thumbs, no /thumbs/ anywhere) must yield cover + 15.
expect('the real-shaped cover page yields 16 picture URLs in order', !!album && [album.cover_image_url, ...album.gallery_image_urls].length === 16 && album.gallery_image_urls.every((u, i) => u.endsWith(`/admin/galleries/1361121/${i + 1}.jpg?ver=111`)));
const albumD = parseThenudeCoverPageHtml(coverPageDHtml(), 'https://www.thenude.com/cover/aziani/4444/eufrat-in-x');
expect('tn_-only thumbnails derive their full-size files', !!albumD && albumD.gallery_image_urls.length === 6 && albumD.gallery_image_urls[0].endsWith('/admin/galleries/4444/1.jpg?ver=111') && albumD.gallery_image_urls.every((u) => !u.includes('tn_')));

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
  return { status: res.status, j, text, headers: res.headers };
};

const seed = (handle: string, adult: number) =>
  Number(db.prepare('INSERT INTO creators (handle, display_name, bio, avatar_path, adult, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(handle, '', '', null, adult, Date.now()).lastInsertRowid);
const eufratC = seed('eufrat.a', 1);
const unlinkedC = seed('unlinked.b', 1);
const plainC = seed('plain.c', 0);
const postByKey = (key: string) => db.prepare('SELECT * FROM posts WHERE source_key = ?').get(key) as any;
const mediaOf = (postId: number) => db.prepare('SELECT * FROM media WHERE post_id = ? ORDER BY position').all(postId) as any[];

const EUFRAT_URL = 'https://www.thenude.com/Eufrat_3278.htm';
const attach = await call('POST', `/api/creators/${eufratC}/performer/thenude`, { adult: 1, body: { url: EUFRAT_URL } });
expect('attaching Eufrat answers 200', attach.status === 200);

// --- Covers list --------------------------------------------------------------------
const noLink = await call('GET', `/api/creators/${unlinkedC}/performer/thenude/covers`, { adult: 1 });
expect('covers for an unlinked profile are refused 404', noLink.status === 404);
const plain = await call('GET', `/api/creators/${plainC}/performer/thenude/covers`, { adult: 1 });
expect('covers for a non-adult profile are refused 400', plain.status === 400);
const page1 = await call('GET', `/api/creators/${eufratC}/performer/thenude/covers?page=1`, { adult: 1 });
expect('the covers list answers 200 with 4 items and 2 pages', page1.status === 200 && page1.j?.covers?.length === 4 && page1.j?.total_pages === 2);
const listA = page1.j?.covers?.find((i: any) => i.cover_id === '1361121');
expect('cover A starts not downloaded', !!listA && listA.downloaded === false && listA.post_id === null);
const listE = page1.j?.covers?.find((i: any) => i.cover_id === null);
expect('the EROUTIQUE item is marked not downloadable in the list', !!listE && listE.downloadable === false);
const page2 = await call('GET', `/api/creators/${eufratC}/performer/thenude/covers?page=2`, { adult: 1 });
expect('page 2 of the covers list has the third downloadable cover', page2.status === 200 && page2.j?.covers?.length === 1 && page2.j?.covers?.[0]?.cover_id === '3333');

const thumb = await call('GET', `/api/creators/${eufratC}/performer/thenude/covers/thumb?u=${encodeURIComponent(listA.thumb_url)}`, { adult: 1 });
expect('the thumbnail is proxied as an image', thumb.status === 200 && /^image\//.test(thumb.headers.get('content-type') || ''));
const badThumb = await call('GET', `/api/creators/${eufratC}/performer/thenude/covers/thumb?u=${encodeURIComponent('https://evil.example.com/admin/covers/x/thumbs/a.jpg')}`, { adult: 1 });
expect('a thumbnail on another host is refused', badThumb.status !== 200);

// --- Download album A -----------------------------------------------------------------
const dlBody = (item: any) => ({ coverUrl: item.cover_url, title: item.title, studio: item.studio ?? '', dateText: item.date_text ?? '', date: item.date ?? '' });
const dlA = await call('POST', `/api/creators/${eufratC}/performer/thenude/covers/download`, { adult: 1, body: dlBody(listA) });
expect("downloading cover A answers 200", dlA.status === 200);
expect('cover A fetched all 16 pictures', dlA.j?.fetched === 16 && dlA.j?.total === 16 && dlA.j?.already === false);
const postA = postByKey('thenude-cover:1361121');
expect('one keyed post was created for cover A', !!postA && postA.id === dlA.j?.post_id && postA.creator_id === eufratC);
expect('the post is adult with the cover page as source', !!postA && postA.adult === 1 && postA.source_url === `https://www.thenude.com${COVER_A_PATH}`);
expect('the caption carries title, studio and date', !!postA && postA.caption.includes('ATKARCHIVES') && postA.caption.includes('4 July 2026'));
expect('the post date is the cover date', !!postA && postA.created_at === Date.parse('2026-07-04T12:00:00Z'));
const mediaA = postA ? mediaOf(postA.id) : [];
expect('the post holds 16 media in order', mediaA.length === 16 && mediaA.every((m, i) => m.position === i));

const dlA2 = await call('POST', `/api/creators/${eufratC}/performer/thenude/covers/download`, { adult: 1, body: dlBody(listA) });
expect('downloading cover A again reports already downloaded', dlA2.status === 200 && dlA2.j?.already === true && dlA2.j?.post_id === postA?.id);
expect('still exactly one post exists for cover A', (db.prepare('SELECT COUNT(*) AS n FROM posts WHERE source_key = ?').get('thenude-cover:1361121') as any).n === 1);
const page1b = await call('GET', `/api/creators/${eufratC}/performer/thenude/covers?page=1`, { adult: 1 });
const listA2 = page1b.j?.covers?.find((i: any) => i.cover_id === '1361121');
expect('the list now marks cover A downloaded with its post', !!listA2 && listA2.downloaded === true && listA2.post_id === postA?.id);

// --- Repair: a cover-only post (the live bug's shape) is completed ------------
{
  // Simulate a post created while the parser missed the gallery: strip
  // cover A's post back to its cover picture, then download again.
  const post = postByKey('thenude-cover:1361121');
  db.prepare('DELETE FROM media WHERE post_id = ? AND position > 0').run(post.id);
  expect('the stripped post holds only the cover picture', mediaOf(post.id).length === 1);
  const dlR = await call('POST', `/api/creators/${eufratC}/performer/thenude/covers/download`, { adult: 1, body: dlBody(listA) });
  expect('downloading again repairs instead of answering already', dlR.status === 200 && dlR.j?.repaired === true && dlR.j?.already === false);
  expect('the repair reports the completed count', dlR.j?.fetched === 16 && dlR.j?.total === 16 && dlR.j?.added === 15);
  const mediaR = mediaOf(post.id);
  expect('the repaired post holds 16 media in order', mediaR.length === 16 && mediaR.every((m, i) => m.position === i));
  const dlR2 = await call('POST', `/api/creators/${eufratC}/performer/thenude/covers/download`, { adult: 1, body: dlBody(listA) });
  expect('a completed post answers already downloaded again', dlR2.status === 200 && dlR2.j?.already === true);
  expect('the repair created no second post', (db.prepare('SELECT COUNT(*) AS n FROM posts WHERE source_key = ?').get('thenude-cover:1361121') as any).n === 1);
}

// --- The live-shaped cover: caption is the real title, and a corrupted ------
// --- caption on an existing post is repaired by downloading again -----------
const listLive = list.items.find((i) => i.cover_id === '274213');
const dlLive = await call('POST', `/api/creators/${eufratC}/performer/thenude/covers/download`, { adult: 1, body: dlBody(listLive) });
expect('downloading the live-shaped cover answers 200', dlLive.status === 200 && dlLive.j?.already === false);
const postE = postByKey('thenude-cover:274213');
expect('the live-shaped post caption is the real title, not markup', !!postE && postE.caption.startsWith('Eufrat & Hene in Giocare gallery from ERROTICA-ARCHIVES by Erro'));
{
  db.prepare('UPDATE posts SET caption = ? WHERE id = ?').run('<img class="thumbnail img-responsive " src="https://static.thenude.com/admin/covers/x.jpg "', postE.id);
  const dlFix = await call('POST', `/api/creators/${eufratC}/performer/thenude/covers/download`, { adult: 1, body: dlBody(listLive) });
  expect('downloading again repairs a markup caption', dlFix.status === 200 && dlFix.j?.caption_fixed === true);
  const fixed = postByKey('thenude-cover:274213');
  expect('the repaired caption is the real title again', !!fixed && fixed.caption.startsWith('Eufrat & Hene in Giocare'));
  const dlFix2 = await call('POST', `/api/creators/${eufratC}/performer/thenude/covers/download`, { adult: 1, body: dlBody(listLive) });
  expect('a correct caption is left alone', dlFix2.status === 200 && dlFix2.j?.caption_fixed === false);
}

// --- Download album B: partial gallery failure -----------------------------------------
const listB = page1.j?.covers?.find((i: any) => i.cover_id === '2222');
const dlB = await call('POST', `/api/creators/${eufratC}/performer/thenude/covers/download`, { adult: 1, body: dlBody(listB) });
expect('downloading cover B answers 200 with an honest partial count', dlB.status === 200 && dlB.j?.fetched === 14 && dlB.j?.total === 16 && dlB.j?.gallery_failed === 2);
const postB = postByKey('thenude-cover:2222');
expect('cover B post holds the 14 pictures that arrived', !!postB && mediaOf(postB.id).length === 14);

// --- Download album C: the cover picture itself fails -----------------------------------
const listC = page2.j?.covers?.[0];
const dlC = await call('POST', `/api/creators/${eufratC}/performer/thenude/covers/download`, { adult: 1, body: dlBody(listC) });
expect('a failed cover picture aborts the download', dlC.status === 502);
expect('nothing was created for the failed cover', !postByKey('thenude-cover:3333'));

// --- An external (EROUTIQUE) URL is not a cover download ---------------------------------
const dlE = await call('POST', `/api/creators/${eufratC}/performer/thenude/covers/download`, { adult: 1, body: { coverUrl: 'https://eroutique.example/set/99' } });
expect('an external set URL is refused 400', dlE.status === 400);

console.log(`\n${passed} PASS, ${failed} FAIL`);
srv.close();
stub.close();
process.exit(failed ? 1 : 0);
