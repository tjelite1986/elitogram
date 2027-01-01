/**
 * Smoke: the completion batch (1 Jan 2027) -- P6 Accounts/link
 * suggestions, G2 PornTeenGirl resolver, G3 EuroBabeIndex hosted-TGP
 * sets, G5 MetArt member-session plumbing, Pornhub albums + videos.
 * F4 (headless-browser fetch for Babepedia/Indexxx) is a canary only:
 * the arm64 spike never cleared the sites' Cloudflare challenge
 * (headless, hardened headless, and headed under Xvfb all stayed on
 * "Just a moment..."), so those sources deliberately keep NO browser
 * loader and the saved-page flow remains their answer.
 *
 * Fixtures are modelled on the real pages/APIs (checked against them
 * 1 Jan 2027); route flows run against local stub servers via the
 * WEBSRC_<KEY>_BASE overrides, so nothing leaves the machine. The
 * MetArt session path is exercised with session-SHAPED fixtures (the
 * API answers a member session with full-size paths); no real session
 * exists in tests, exactly as none exists in the code -- the cookie
 * would come from METART_SESSION_COOKIE, unset here.
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-completion.ts
 * Exits non-zero when a check fails.
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'node:http';
import sharp from 'sharp';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let stubPort = 0;

const jpegFor = (p: string): Promise<Buffer> => {
  let s = 0;
  for (const ch of p) s = (s * 37 + ch.charCodeAt(0)) % 251;
  return sharp({ create: { width: 8, height: 8, channels: 3, background: { r: s, g: (s * 3) % 251, b: (s * 7) % 251 } } })
    .jpeg()
    .toBuffer();
};

// A real, tiny MP4 for the yt-dlp stub to "download" (the import probes
// every stored video with ffprobe; see smoke-webimport2).
const mp4Dir = mkdtempSync(join(tmpdir(), 'completion-mp4-'));
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:d=0.2:r=5', '-pix_fmt', 'yuv420p', '-f', 'mp4', join(mp4Dir, 'tiny.mp4')]);
const tinyMp4Path = join(mp4Dir, 'tiny.mp4');

// The yt-dlp stub: copies the tiny MP4 to the -o target, or writes an
// over-cap sparse file when the page URL names "toobig".
const ytdlpStub = join(mp4Dir, 'yt-dlp-stub');
writeFileSync(
  ytdlpStub,
  [
    '#!/bin/sh',
    'out=""; prev=""; url=""',
    'for a in "$@"; do if [ "$prev" = "-o" ]; then out="$a"; fi; prev="$a"; url="$a"; done',
    'case "$url" in',
    '  *toobig*) truncate -s 314572801 "$out" ;;',
    `  *) cp '${tinyMp4Path}' "$out" ;;`,
    'esac',
    'exit 0',
    '',
  ].join('\n'),
);
chmodSync(ytdlpStub, 0o755);
process.env.YTDLP_BIN = ytdlpStub;
delete process.env.METART_SESSION_COOKIE;

// --- MetArt fixtures ---------------------------------------------------------------------
const MA_SITE = 'e6b595104e3411df98790800200c9a66';
const MA_HEX_A = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1';
const MA_HEX_B = 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2';
const maModelJson = JSON.stringify({
  name: 'Test Model',
  path: '/model/test-model',
  biography: 'Fixture model.',
  country: { name: 'Latvia', isoCode3: 'LVA' },
  gender: 'female',
  headshotImagePath: '/media/headshots/test-model.jpg',
  siteUUID: MA_SITE,
  galleriesCount: 1,
  moviesCount: 0,
  latestGalleries: [{ name: 'Test Set', path: '/model/test-model/gallery/20240102/TEST_SET', type: 'GALLERY', publishedAt: '2024-01-02', siteUUID: MA_SITE, thumbnailCoverPath: null }],
});
const maApiGallery = (name: string, date: string, media: unknown[], hasPermissions = false): string =>
  JSON.stringify({
    name,
    path: `/model/test-model/gallery/${date}/${name}`,
    publishedAt: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T00:00:00.000Z`,
    type: 'gallery',
    hasPermissions,
    downloadsDisabled: false,
    siteUUID: MA_SITE,
    UUID: 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3',
    models: [{ name: 'Test Model', path: '/model/test-model' }],
    photos: { media, total: (media as unknown[]).length, megapixels: 24 },
    files: { sizes: { zips: [] } },
  });
// What the public API serves: photo entries with ids and resolutions only.
const maNoSession = (name: string, date: string) =>
  maApiGallery(name, date, [
    { UUID: MA_HEX_A, siteUUID: MA_SITE, galleryUUID: 'd4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4', resolution: '3744x5616', displayOrder: 1 },
    { UUID: MA_HEX_B, siteUUID: MA_SITE, galleryUUID: 'd4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4', resolution: '3744x5616', displayOrder: 2 },
  ]);
// What a member session's answer carries: a full-size path per photo.
const maSession = (name: string, date: string) =>
  maApiGallery(name, date, [
    { path: `https://cdn.metartnetwork.com/${MA_SITE}/media/14265703/${MA_HEX_A}.jpg`, displayOrder: 1 },
    { path: `https://cdn.metartnetwork.com/${MA_SITE}/media/14265703/${MA_HEX_B}.jpg`, displayOrder: 2 },
  ]);
// hasPermissions with ids only: the canonical member media URL is built
// from the three ids (the gallery id segment is numeric in the real CDN
// paths; a real session is still needed to confirm the field shapes).
const maPerm = (name: string, date: string) =>
  maApiGallery(
    name,
    date,
    [
      { UUID: MA_HEX_A, siteUUID: MA_SITE, galleryUUID: '14265703', displayOrder: 1 },
      { UUID: MA_HEX_B, siteUUID: MA_SITE, galleryUUID: '14265703', displayOrder: 2 },
    ],
    true,
  );

// --- PornTeenGirl fixture ------------------------------------------------------------------
const PTG_URL = 'https://pornteengirl.com/model/test-model.html';
const PTG_TRACK_SESSION = 'https://access.metart.com/track/MjE0OC5NQS4xLjIuNS4wLjA/model/test-model/gallery/20240103/SESSION_SET';
const PTG_TRACK_PLAIN = 'https://access.metart.com/track/MjE0OC5NQS4xLjIuNS4wLjA/model/test-model/gallery/20240105/PLAIN_SET';
const PTG_ANALVIDS = 'https://www.analvids.com/watch/123456789/test-model-scene?aff=zzz';
const ptgTile = (href: string, thumb: string, date: string, site: string) => `<li> <a href="${href}" target="_blank" class="screenshot guest"
 rel="${thumb}" loading="lazy"> <img src="${thumb}" alt="${site} scene"> </a>
<div class="badges"><div> <span>${date}</span> <span>${site}</span> </div></div> </li>`;
const ptgHtml = `<!doctype html><html><head><title>Test Model from Latvia on PornTeenGirl.com</title></head><body>
<div id="global"><section> <header>Details of Test Model</header> <div class="model-detail">
<div class="model-detail-img guest"> <img src="/images/models/full/201108/02410.jpg" alt="Test Model"> <span>Copyrighted by karupspc</span> </div>
<div class="model-detail-info">
<span style="color:#506173;"><plop style="color:#000;">Origin: </plop>Latvia <img src="/images/countries/Latvia.gif" alt="From Latvia"></span>
<span style="color:#506173;"><plop style="color:#000;">Debut year: </plop>2015</span>
<span style="color:#506173;"><plop style="color:#000;">Alias:</plop></span>
<div uk-dropdown>
 ,Testy </div>
</div>
<div class="model-detail-meter meter-BG"><span>SOLO</span></div>
</div></section>
<section> <header>Test Model scene list</header> <ul id="scenesContainer">
${ptgTile(PTG_TRACK_SESSION, '/images/scenes/full_thumbs/202401/11111.jpg', '2024-01-03', 'metart')}
${ptgTile(PTG_TRACK_PLAIN, '/images/scenes/full_thumbs/202401/22222.jpg', '2024-01-05', 'metart')}
${ptgTile(PTG_ANALVIDS, '/images/scenes/full_thumbs/202401/33333.jpg', '2024-01-07', 'analvids')}
</ul></section></div></body></html>`;

// --- EuroBabeIndex + TGP fixtures ------------------------------------------------------------
const EBI_URL = 'https://www.eurobabeindex.com/sbandoindex/testmodel.html';
const TGP_URL = 'https://tgp.example.com/galleries/77/test-set/';
const ebiHtml = `<!doctype html><html><head><title>Eurobabeindex - Test Model</title></head><body>
<div id="threecolumns"><div id="baberight"><div id="babeimg">
<img src="/sbandoindex/girls/testmodel_p2.jpg" name="babeimg"></div>
<div id="babegal"> <h1>GALLERIES</h1>
<div class="tgpthumb"><a href="http://tgp.example.com/galleries/77/test-set/?affid=9" target="_blank"><img src="/tgp/shadows/gal20001.jpg"></a><br/><a href="http://tgp.example.com/galleries/77/test-set/?affid=9">testsite</a></div>
</div></div>
<div id="babeinfo"> <div class="babeheader"> <span class="babeid">
<a href="/modules/search.py?what=Search%20Country&text=lv"><img src="/sbandoindex/tools/lv.gif" border="0" alt="Latvia" title="Latvia"></a>
2015
</span> <span class="babename">TEST MODEL</span> </div>
<h2>ALSO KNOWN AS</h2>
<ul><li> Testy </li></ul>
<h2>INFO</h2>
<table></table>
</div></div></body></html>`;
const tgpImg = (size: number, n: number) => `<a href="https://cdn.example.com/galleries/77/test-set/${size}/00${n}.jpg"><img src="https://cdn.example.com/galleries/77/test-set/${size}/00${n}.jpg" alt="Photo #${n} of Test Model posing in Test Set"></a>`;
const tgpHtml = `<!doctype html><html><head><title>Test Model in Test Set Nude Pics | TestSite</title>
<meta name="description" content="Discover Test Model's seductive Test Set series from TestSite. 3 premium photos."></head><body>
${tgpImg(2000, 1)}
${tgpImg(2000, 2)}
${tgpImg(2000, 3)}
${tgpImg(1200, 1)}
${tgpImg(1200, 2)}
<img src="https://cdn.example.com/galleries/99/other-set/2000/001.jpg" alt="Photo #1 of Someone Else posing in Other Set">
</body></html>`;

// --- Pornhub fixtures ---------------------------------------------------------------------------
const PH_URL = 'https://www.pornhub.com/pornstar/test-star';
const PH_ALBUM_URL = 'https://www.pornhub.com/album/12345678';
const PH_ALBUM2_URL = 'https://www.pornhub.com/album/87654321';
const PH_VIDEO_URL = 'https://www.pornhub.com/view_video.php?viewkey=testkey123';
const PH_TOOBIG_URL = 'https://www.pornhub.com/view_video.php?viewkey=toobig999';
const phProfileHtml = `<!DOCTYPE html><html><head><title>Test Star Porn Videos - Verified Pornstar Profile &#124; Pornhub</title>
    <link rel="canonical" href="https://www.pornhub.com/pornstar/test-star" /></head><body>
	<div class="withCover" itemscope itemtype="http://schema.org/Person">
				<div id="avatarPicture">
						<img id="getAvatar" src="https://ei.phncdn.com/pics/test-star-avatar.jpg" class="jcrop-preview" alt="Test Star"/>
			</div>
				<h1 itemprop="name">
						Test Star						</h1>
                        <section class="aboutMeSection sectionDimensions">
                                                            <div class="title">About Test Star</div>
                                <div>
                                    Fixture star.                                </div>
                                                    </section>
</div></body></html>`;
const phPhotosHtml = `<!DOCTYPE html><html><head><title>Test Star Photos</title></head><body>
<ul class="photosAlbumsListing"><li class="photoAlbumListContainer" id="albumphoto12345678"> <div class="photoAlbumListBlock js_lazy_bkg" data-bkg="https://ei.phncdn.com/pics/albums/cover12345678.jpg" title="Test Album"> <a href="/album/12345678"><div class="title-album">Test Album</div></a></div></li></ul>
</body></html>`;
const phAlbumHtml = (albumId: string, title: string, photoIds: string[]) => `<!DOCTYPE html><html><head><title>${title} - Test Star's Albums | Pornhub</title></head><body>
<ul>${photoIds.map((pid) => `<li class="photoAlbumListContainer" id="photo_${albumId}_${pid}"><a href="/photo/${pid}"><div class="photoAlbumListBlock" data-bkg="https://ei.phncdn.com/pics/albums/thumb${pid}.jpg"></div></a></li>`).join('\n')}</ul>
</body></html>`;
const phPhotoHtml = (pid: string) => `<!DOCTYPE html><html><head><title>Photo ${pid}</title></head><body>
<div id="photoImageSection" class="centerImage"><img src="https://ei.phncdn.com/pics/photo-${pid}.jpg"></div>
</body></html>`;
const phVideoHtml = (title: string) => `<!DOCTYPE html><html><head><title>${title} | Pornhub</title>
<meta property="og:title" content="${title}">
<meta property="og:image" content="https://ei.phncdn.com/pics/video-poster.jpg">
</head><body>
<div class="videoUploaderBlock usernameWrap"> <a href="/pornstar/test-star" title="TEST STAR">Test Star</a></div>
</body></html>`;

// --- Stub server ----------------------------------------------------------------------------------
const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  const p = url.pathname;
  if (p.endsWith('.jpg')) {
    res.setHeader('content-type', 'image/jpeg');
    return void jpegFor(p).then((b) => res.end(b));
  }
  if (p === '/api/model') {
    res.setHeader('content-type', 'application/json');
    return res.end(maModelJson);
  }
  if (p === '/api/gallery') {
    res.setHeader('content-type', 'application/json');
    const name = url.searchParams.get('name') || '';
    const date = (url.searchParams.get('date') || '').replaceAll('-', '');
    if (name === 'SESSION_SET') return res.end(maSession(name, date));
    if (name === 'PERM_SET') return res.end(maPerm(name, date));
    return res.end(maNoSession(name, date));
  }
  res.setHeader('content-type', 'text/html');
  if (p === '/model/test-model.html') return res.end(ptgHtml);
  if (p === '/sbandoindex/testmodel.html') return res.end(ebiHtml);
  if (p === '/galleries/77/test-set/') return res.end(tgpHtml);
  if (p === '/pornstar/test-star') return res.end(phProfileHtml);
  if (p === '/pornstar/test-star/photos') return res.end(phPhotosHtml);
  if (p === '/album/12345678') return res.end(phAlbumHtml('12345678', 'Test Album', ['55500001', '55500002']));
  if (p === '/album/87654321') return res.end(phAlbumHtml('87654321', 'Second Album', ['55500009']));
  if (p === '/photo/55500001' || p === '/photo/55500002' || p === '/photo/55500009') return res.end(phPhotoHtml(p.split('/')[2]));
  if (p === '/view_video.php') return res.end(phVideoHtml(url.searchParams.get('viewkey') === 'toobig999' ? 'Too Big Video' : 'Test Star Test Video'));
  res.statusCode = 404;
  res.end('nope');
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
stubPort = (stub.address() as any).port;
process.env.WEBSRC_METART_BASE = `http://127.0.0.1:${stubPort}`;
process.env.WEBSRC_PORNTEENGIRL_BASE = `http://127.0.0.1:${stubPort}`;
process.env.WEBSRC_EUROBABEINDEX_BASE = `http://127.0.0.1:${stubPort}`;
process.env.WEBSRC_PORNHUB_BASE = `http://127.0.0.1:${stubPort}`;

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { media } = await import('../routes/media.js');
const { setAdultUnlock } = await import('../auth.js');
const { config } = await import('../config.js');
const { acceptsSavedPage, getWebGallery, parseWebGalleryUrl, WEB_SOURCES } = await import('../websources.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};
const rejects = async (fn: () => Promise<unknown>): Promise<boolean> => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};

// --- Unit: G5 MetArt gallery URLs + the no-session state --------------------------------------
expect('a MetArt gallery URL validates as a set', parseWebGalleryUrl('metart', 'https://www.metart.com/model/test-model/gallery/20240102/TEST_SET')?.id === 'test-model/20240102/TEST_SET');
expect('a MetArt gallery URL on another host is refused', parseWebGalleryUrl('metart', 'https://evil.example.com/model/test-model/gallery/20240102/TEST_SET') === null);
expect('no MetArt session is configured in the test environment', config.metartSessionCookie === '');
const maNoSessionPage = await getWebGallery('metart', 'https://www.metart.com/model/test-model/gallery/20240102/TEST_SET').catch((e: any) => e);
expect('without a session the answer is the plain needs-session refusal, never thumbnails', maNoSessionPage instanceof Error && /member session/i.test(maNoSessionPage.message) && /METART_SESSION_COOKIE/.test(maNoSessionPage.message));
const maSessionPage = await getWebGallery('metart', 'https://www.metart.com/model/test-model/gallery/20240103/SESSION_SET');
expect('a session-shaped answer parses to its full-size paths', JSON.stringify(maSessionPage.image_urls) === JSON.stringify([`https://cdn.metartnetwork.com/${MA_SITE}/media/14265703/${MA_HEX_A}.jpg`, `https://cdn.metartnetwork.com/${MA_SITE}/media/14265703/${MA_HEX_B}.jpg`]) && maSessionPage.performers?.[0]?.id === 'test-model');
const maPermPage = await getWebGallery('metart', 'https://www.metart.com/model/test-model/gallery/20240104/PERM_SET');
expect('a hasPermissions answer builds the canonical member media URLs from the ids', JSON.stringify(maPermPage.image_urls) === JSON.stringify([`https://cdn.metartnetwork.com/${MA_SITE}/media/14265703/${MA_HEX_A}.jpg`, `https://cdn.metartnetwork.com/${MA_SITE}/media/14265703/${MA_HEX_B}.jpg`]));

// --- Unit: G2 PornTeenGirl resolver --------------------------------------------------------------
expect('a MetArt track tile resolves to the network gallery it names', parseWebGalleryUrl('pornteengirl', PTG_TRACK_SESSION)?.id === 'ma:metart:test-model:20240103:SESSION_SET');
expect('a MetArtX track tile resolves with its own site', parseWebGalleryUrl('pornteengirl', 'https://access.metartx.com/track/CODE/model/test-model/gallery/20240103/SESSION_SET')?.id === 'ma:metartx:test-model:20240103:SESSION_SET');
expect('an AnalVids tile resolves as an AnalVids watch page', parseWebGalleryUrl('pornteengirl', PTG_ANALVIDS)?.id === 'av:123456789');
expect('an old FHG tile is not routable and is refused', parseWebGalleryUrl('pornteengirl', 'http://fhg.met-art.com/2015-06-04/ADESTRA/?PA=1') === null);
const ptgResolved = await getWebGallery('pornteengirl', PTG_TRACK_SESSION);
expect('the resolver loads a MetArt-network tile through the gallery API', ptgResolved.image_urls.length === 2 && ptgResolved.performers?.[0]?.id === 'test-model');
expect('an AnalVids tile answers plainly that it cannot be saved', await rejects(() => getWebGallery('pornteengirl', PTG_ANALVIDS)));

// --- Unit: G3 EuroBabeIndex TGP parsing --------------------------------------------------------------
expect('a hosted TGP gallery URL validates, affiliate query dropped', parseWebGalleryUrl('eurobabeindex', 'http://tgp.example.com/galleries/77/test-set/?affid=9')?.id === 'tgp.example.com/77/test-set' && parseWebGalleryUrl('eurobabeindex', 'http://tgp.example.com/galleries/77/test-set/?affid=9')?.url === TGP_URL);
expect('TGP: userinfo, a port, ftp and a non-gallery path are refused', parseWebGalleryUrl('eurobabeindex', 'https://user@tgp.example.com/galleries/77/test-set/') === null && parseWebGalleryUrl('eurobabeindex', 'https://tgp.example.com:8443/galleries/77/test-set/') === null && parseWebGalleryUrl('eurobabeindex', 'ftp://tgp.example.com/galleries/77/test-set/') === null && parseWebGalleryUrl('eurobabeindex', 'https://tgp.example.com/model/test/') === null);
const tgpPage = WEB_SOURCES.eurobabeindex.gallery!.parse(tgpHtml, parseWebGalleryUrl('eurobabeindex', TGP_URL)!);
expect('TGP: the title comes off the page, site suffix stripped', tgpPage?.title === 'Test Model in Test Set Nude Pics');
expect('TGP: the largest size group wins, off-folder pictures excluded', JSON.stringify(tgpPage?.image_urls) === JSON.stringify([1, 2, 3].map((n) => `https://cdn.example.com/galleries/77/test-set/2000/00${n}.jpg`)));
expect('TGP: the performer comes from the photo alt text, in EuroBabeIndex slug style', tgpPage?.performers?.[0]?.id === 'testmodel' && tgpPage?.performers?.[0]?.name === 'Test Model');

// --- Unit: G3 guards (no base override: the guarded fetch itself) --------------------------------------
const savedEbiBase = process.env.WEBSRC_EUROBABEINDEX_BASE;
delete process.env.WEBSRC_EUROBABEINDEX_BASE;
expect('the guarded fetch refuses a loopback hostname', await rejects(() => getWebGallery('eurobabeindex', 'https://localhost/galleries/77/test-set/')));
expect('the guarded fetch refuses a loopback IP', await rejects(() => getWebGallery('eurobabeindex', 'https://127.0.0.1/galleries/77/test-set/')));
expect('the guarded fetch refuses a private LAN IP', await rejects(() => getWebGallery('eurobabeindex', 'https://192.168.0.143/galleries/77/test-set/')));
process.env.WEBSRC_EUROBABEINDEX_BASE = savedEbiBase;

// --- Unit: Pornhub albums + videos ----------------------------------------------------------------------
expect('a Pornhub album URL validates as a set', parseWebGalleryUrl('pornhub', PH_ALBUM_URL)?.id === 'album-12345678');
expect('a Pornhub video URL validates as a set', parseWebGalleryUrl('pornhub', PH_VIDEO_URL)?.id === 'video-testkey123');
expect('a Pornhub profile URL is refused as a set', parseWebGalleryUrl('pornhub', PH_URL) === null);
const phVideoPage = WEB_SOURCES.pornhub.gallery!.parse(phVideoHtml('Test Star Test Video'), parseWebGalleryUrl('pornhub', PH_VIDEO_URL)!);
expect('a Pornhub video page parses with title, poster and its uploader', phVideoPage?.title === 'Test Star Test Video' && phVideoPage?.video?.poster === 'https://ei.phncdn.com/pics/video-poster.jpg' && phVideoPage?.performers?.[0]?.id === 'test-star');
const phAlbumPage = await getWebGallery('pornhub', PH_ALBUM_URL);
expect('a Pornhub album loads its photos main views', JSON.stringify(phAlbumPage.image_urls) === JSON.stringify(['https://ei.phncdn.com/pics/photo-55500001.jpg', 'https://ei.phncdn.com/pics/photo-55500002.jpg']) && phAlbumPage.title === 'Test Album' && phAlbumPage.performers?.length === 0);

// --- Unit: F4 canaries (spike failed; saved-page stays the flow) ------------------------------------------
expect('F4: Babepedia keeps no browser loader (the spike never cleared the challenge)', !WEB_SOURCES.babepedia.load);
expect('F4: Indexxx keeps no browser loader', !WEB_SOURCES.indexxx.load);
expect('F4: both still take the saved-page flow', acceptsSavedPage('babepedia') && acceptsSavedPage('indexxx'));

// --- App under test -----------------------------------------------------------------------------------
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
    /* not json */
  }
  return { status: res.status, j };
};
const metaOf = (creatorId: number, source: string) => db.prepare('SELECT * FROM creator_performer_meta WHERE creator_id = ? AND source = ?').get(creatorId, source) as any;
const metaCount = (creatorId: number) => (db.prepare('SELECT COUNT(*) AS n FROM creator_performer_meta WHERE creator_id = ?').get(creatorId) as any).n as number;
const postByKey = (key: string) => db.prepare('SELECT * FROM posts WHERE source_key = ? AND deleted = 0').get(key) as any;
const mediaRows = (postId: number) => db.prepare('SELECT kind FROM media WHERE post_id = ? ORDER BY position').all(postId) as any[];
const seed = async (handle: string, name: string) => (await call('POST', '/api/creators', { adult: 1, body: { handle, display_name: name, adult: true } })).j.id as number;

// --- P6: link suggestions --------------------------------------------------------------------------------
const aId = await seed('anna-test', 'Anna Test');
const bId = await seed('britta-test', 'Britta Test');
const cId = (await call('POST', '/api/creators', { adult: 1, body: { handle: 'cilla-test', display_name: 'Cilla Test', adult: false } })).j.id as number;
expect('seed creators created', !!aId && !!bId && !!cId);
const insertMeta = (creatorId: number, source: string, sourceId: string, extras: unknown) =>
  db
    .prepare('INSERT INTO creator_performer_meta (creator_id, source, tpdb_id, source_id, source_url, name, extras, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, 1)')
    .run(creatorId, source, `${source}:${sourceId}`, sourceId, 'Fixture Name', JSON.stringify(extras));
insertMeta(aId, 'iafd', 'annatest', {
  sites: [
    { name: 'MetArt', url: 'https://www.metart.com/model/test-model' },
    { name: 'Indexxx', url: 'https://www.indexxx.com/m/test-model-1' },
    { name: 'PornTeenGirl', url: 'https://pornteengirl.com/model/taken-model.html' },
    { name: 'IAFD again', url: 'https://www.iafd.com/person.rme/perfid=someoneelse' },
    { name: 'Not a source', url: 'https://example.com/model/test-model' },
  ],
});
insertMeta(bId, 'pornteengirl', 'taken-model', {});
insertMeta(cId, 'iafd', 'cillatest', { sites: [{ name: 'MetArt', url: 'https://www.metart.com/model/test-model' }] });
db.prepare('UPDATE creators SET links = ? WHERE id = ?').run(JSON.stringify([{ label: 'Pornhub', url: 'https://www.pornhub.com/pornstar/test-star' }]), aId);
const beforeA = metaCount(aId);
const sugg = await call('GET', `/api/creators/${aId}/link-suggestions`, { adult: 1 });
const suggKeys = (sugg.j?.suggestions ?? []).map((s: any) => `${s.source}:${s.source_id}`).sort();
expect('suggestions come from her linked source’s sites and her own links', sugg.status === 200 && JSON.stringify(suggKeys) === JSON.stringify(['indexxx:test-model-1', 'metart:test-model', 'pornhub:test-star']));
expect('a suggestion names where it was found', (sugg.j?.suggestions ?? []).find((s: any) => s.source === 'metart')?.via === 'Listed by IAFD' && (sugg.j?.suggestions ?? []).find((s: any) => s.source === 'pornhub')?.via === 'Listed on this profile');
expect('a performer already linked to another profile is never suggested', !(sugg.j?.suggestions ?? []).some((s: any) => s.source === 'pornteengirl'));
expect('fetching suggestions attaches nothing', metaCount(aId) === beforeA);
const suggMember = await call('GET', `/api/creators/${aId}/link-suggestions`, { role: 'member', adult: 2 });
expect('suggestions need the profiles permission', suggMember.status === 403);
const suggLocked = await call('GET', `/api/creators/${aId}/link-suggestions`, {});
expect('an 18+ profile’s suggestions stay hidden while locked', suggLocked.status === 404);
const suggGeneral = await call('GET', `/api/creators/${cId}/link-suggestions`, { adult: 1 });
expect('suggestions are an 18+ surface only', suggGeneral.status === 400);

// --- G5 routes: MetArt sets ----------------------------------------------------------------------------------
const ginaId = await seed('gina-test', 'Gina Test');
const maAttach = await call('POST', `/api/creators/${ginaId}/performer/web`, { adult: 1, body: { source: 'metart', url: 'https://www.metart.com/model/test-model' } });
expect('attaching the MetArt profile succeeds', maAttach.status === 200 && metaOf(ginaId, 'metart')?.source_id === 'test-model');
const ginaView = await call('GET', '/api/creators/gina-test', { adult: 1 });
const ginaMa = (ginaView.j?.performers ?? []).find((p: any) => p.source === 'metart');
expect('her listed MetArt set is offered as downloadable', ginaMa?.galleries?.length === 1 && ginaMa.galleries[0].downloadable === true);
const maDl = await call('POST', `/api/creators/${ginaId}/performer/web/gallery/download`, { adult: 1, body: { source: 'metart', url: 'https://www.metart.com/model/test-model/gallery/20240102/TEST_SET' } });
expect('without a member session the download answers the needs-session state', maDl.status === 502 && /member session/i.test(String(maDl.j?.error || '')) && /METART_SESSION_COOKIE/.test(String(maDl.j?.error || '')));
const maPrev = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: 'https://www.metart.com/model/test-model/gallery/20240102/TEST_SET' } });
expect('web-import preview without a session answers the same state', maPrev.status === 502 && /member session/i.test(String(maPrev.j?.error || '')));
const maSessPrev = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: 'https://www.metart.com/model/test-model/gallery/20240103/SESSION_SET' } });
expect('a session-shaped set previews with its full sizes', maSessPrev.status === 200 && maSessPrev.j.source === 'metart' && maSessPrev.j.page.image_count === 2 && maSessPrev.j.performers[0]?.id === 'test-model');
const maSessConf = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: 'https://www.metart.com/model/test-model/gallery/20240103/SESSION_SET' } });
const maSessPost = postByKey('metart-gallery:test-model/20240103/SESSION_SET');
expect('confirm saves the session set as one post on the profile already linked to her', maSessConf.status === 200 && !!maSessPost && maSessPost.creator_id === ginaId && mediaRows(maSessPost.id).length === 2);
const maPermPrev = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: 'https://www.metart.com/model/test-model/gallery/20240104/PERM_SET' } });
expect('a hasPermissions set previews from the canonical member URLs', maPermPrev.status === 200 && maPermPrev.j.page.image_count === 2);

// --- G2 routes: the PornTeenGirl resolver in both flows ------------------------------------------------------
const ptgAttach = await call('POST', `/api/creators/${ginaId}/performer/web`, { adult: 1, body: { source: 'pornteengirl', url: PTG_URL } });
expect('attaching the PornTeenGirl profile succeeds', ptgAttach.status === 200 && metaOf(ginaId, 'pornteengirl')?.source_id === 'test-model');
const ginaView2 = await call('GET', '/api/creators/gina-test', { adult: 1 });
const ginaPtg = (ginaView2.j?.performers ?? []).find((p: any) => p.source === 'pornteengirl');
expect('all three of her tiles are offered, each routed by its target', ginaPtg?.galleries?.length === 3 && ginaPtg.galleries.every((g: any) => g.downloadable === true));
const ptgDlSession = await call('POST', `/api/creators/${ginaId}/performer/web/gallery/download`, { adult: 1, body: { source: 'pornteengirl', url: PTG_TRACK_SESSION } });
const ptgPost = postByKey('pornteengirl-gallery:ma:metart:test-model:20240103:SESSION_SET');
expect('a MetArt tile saves through the MetArt machinery onto her profile', ptgDlSession.status === 200 && !!ptgPost && ptgPost.creator_id === ginaId && mediaRows(ptgPost.id).length === 2);
const ptgDlPlain = await call('POST', `/api/creators/${ginaId}/performer/web/gallery/download`, { adult: 1, body: { source: 'pornteengirl', url: PTG_TRACK_PLAIN } });
expect('a MetArt tile without a session answers the needs-session state', ptgDlPlain.status === 502 && /member session/i.test(String(ptgDlPlain.j?.error || '')));
const ptgDlAv = await call('POST', `/api/creators/${ginaId}/performer/web/gallery/download`, { adult: 1, body: { source: 'pornteengirl', url: PTG_ANALVIDS } });
expect('an AnalVids tile answers plainly that the set cannot be saved', ptgDlAv.status === 502 && /cannot be saved/i.test(String(ptgDlAv.j?.error || '')));
const ptgPrev = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: PTG_TRACK_SESSION } });
expect('pasting a track link previews as a PornTeenGirl set', ptgPrev.status === 200 && ptgPrev.j.source === 'pornteengirl' && ptgPrev.j.page.image_count === 2);
const ptgPrevAv = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: PTG_ANALVIDS } });
expect('pasting an AnalVids watch link answers the same plain refusal', ptgPrevAv.status === 502 && /cannot be saved/i.test(String(ptgPrevAv.j?.error || '')));

// --- G3 routes: EuroBabeIndex hosted-TGP sets ---------------------------------------------------------------------
const ebiAttach = await call('POST', `/api/creators/${ginaId}/performer/web`, { adult: 1, body: { source: 'eurobabeindex', url: EBI_URL } });
expect('attaching the EuroBabeIndex profile succeeds', ebiAttach.status === 200 && metaOf(ginaId, 'eurobabeindex')?.source_id === 'testmodel');
const tgpPrev = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: TGP_URL } });
expect('pasting the hosted TGP link previews as a EuroBabeIndex set', tgpPrev.status === 200 && tgpPrev.j.source === 'eurobabeindex' && tgpPrev.j.page.image_count === 3 && tgpPrev.j.performers[0]?.id === 'testmodel');
const tgpConf = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: TGP_URL } });
const tgpPost = postByKey('eurobabeindex-gallery:tgp.example.com/77/test-set');
expect('confirm saves the TGP set at full size on the profile already linked to her', tgpConf.status === 200 && !!tgpPost && tgpPost.creator_id === ginaId && mediaRows(tgpPost.id).length === 3);
const tgpDl = await call('POST', `/api/creators/${ginaId}/performer/web/gallery/download`, { adult: 1, body: { source: 'eurobabeindex', url: TGP_URL } });
expect('the per-profile download of the same TGP set is offered from her EuroBabeIndex list', tgpDl.status === 200);

// --- Pornhub routes: albums + videos ----------------------------------------------------------------------------------
const phAttach = await call('POST', `/api/creators/${ginaId}/performer/web`, { adult: 1, body: { source: 'pornhub', url: PH_URL } });
expect('attaching the Pornhub profile succeeds', phAttach.status === 200 && metaOf(ginaId, 'pornhub')?.source_id === 'test-star');
const ginaView3 = await call('GET', '/api/creators/gina-test', { adult: 1 });
const ginaPh = (ginaView3.j?.performers ?? []).find((p: any) => p.source === 'pornhub');
expect('her own album is listed from her photos page, downloadable', ginaPh?.galleries?.length === 1 && ginaPh.galleries[0].url === PH_ALBUM_URL && ginaPh.galleries[0].downloadable === true);
const phDl = await call('POST', `/api/creators/${ginaId}/performer/web/gallery/download`, { adult: 1, body: { source: 'pornhub', url: PH_ALBUM_URL } });
const phAlbumPost = postByKey('pornhub-gallery:album-12345678');
expect('the album saves as one post with its main-view pictures', phDl.status === 200 && !!phAlbumPost && phAlbumPost.creator_id === ginaId && mediaRows(phAlbumPost.id).length === 2);
const phVidPrev = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: PH_VIDEO_URL } });
expect('a Pornhub video page previews as a video with its uploader', phVidPrev.status === 200 && phVidPrev.j.source === 'pornhub' && !!phVidPrev.j.page.video && phVidPrev.j.performers[0]?.id === 'test-star');
const phVidConf = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: PH_VIDEO_URL } });
const phVidPost = postByKey('pornhub-gallery:video-testkey123');
expect('confirm downloads the video through yt-dlp onto the profile already linked to her', phVidConf.status === 200 && !!phVidPost && phVidPost.creator_id === ginaId && mediaRows(phVidPost.id).length === 1 && mediaRows(phVidPost.id)[0].kind === 'video');
const phVidAgain = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: PH_VIDEO_URL } });
expect('re-importing the video is a no-op', phVidAgain.status === 200 && phVidAgain.j.already === true && phVidAgain.j.post_id === phVidPost.id);
const phBigPrev = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: PH_TOOBIG_URL } });
const phBigConf = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: PH_TOOBIG_URL } });
expect('a video over the size cap is refused at confirm and stores no post', phBigPrev.status === 200 && phBigConf.status >= 500 && !postByKey('pornhub-gallery:video-toobig999'));
const phAlb2Prev = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: PH_ALBUM2_URL } });
expect('an album previews with no performer (the editor picks the profile)', phAlb2Prev.status === 200 && phAlb2Prev.j.page.image_count === 1 && (phAlb2Prev.j.performers ?? []).length === 0);
const phAlb2NoPick = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: PH_ALBUM2_URL } });
expect('confirming an album without a picked profile is refused', phAlb2NoPick.status === 400);
const phAlb2Conf = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: PH_ALBUM2_URL, creator_id: ginaId } });
const phAlb2Post = postByKey('pornhub-gallery:album-87654321');
expect('confirming with the picked profile saves the album there', phAlb2Conf.status === 200 && !!phAlb2Post && phAlb2Post.creator_id === ginaId && mediaRows(phAlb2Post.id).length === 1);

console.log(`\n${passed} passed, ${failed} failed`);
srv.close();
stub.close();
process.exit(failed ? 1 : 0);
