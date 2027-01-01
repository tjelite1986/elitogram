/**
 * Smoke: import a picture set or video from a pasted link, second wave
 * (EroticBeauties, Eporner, AuntMia, PornPics). URL validation and the
 * page parsers run on fixtures modelled on the real pages (checked
 * against them 1 Jan 2027); the route flow runs against local stub
 * servers via the WEBSRC_<KEY>_BASE overrides, so nothing leaves the
 * machine. Covers: EroticBeauties set isolation (only the set's own
 * /full/ folder) and its model link; Eporner video pages (the file is
 * the page's own /dload/ offer under the size cap, cast from the page's
 * JSON-LD actor list and pornstar info items -- a video naming nobody
 * is never guessed from its title) and photo galleries (full size =
 * the thumb URL without its size suffix, other galleries excluded);
 * AuntMia galleries naming their model in the page's model card;
 * PornPics galleries (largest size only, bound to the set id, a
 * collection naming nobody imports by hand-picked profile with no
 * link invented); find-or-create with the source link registered;
 * re-import no-ops; and the guards.
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-webimport2.ts
 * Exits non-zero when a check fails.
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'node:http';
import sharp from 'sharp';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let stubPort = 0;

// --- Fixtures (modelled on the real pages, trimmed to the parsed structure) ---

const EB_SET_URL = 'https://www.eroticbeauties.net/pics/lilly-blue-by-goddess-nudes-407378.html';
const ebSetHtml = `<!doctype html><html><head>
<title>Lilly Blue by Goddess Nudes | Erotic Beauties</title>
<link rel="canonical" href="${EB_SET_URL}">
</head><body>
<a href="https://www.eroticbeauties.net/model/lilly-blue/" title="Lilly Blue">Lilly Blue</a>
<img src="https://cdn.eroticbeauties.net/content/goddessnudes_c0edb1f14709c/full/lilly-blue-goddess-nudes_02.jpg">
<img src="https://cdn.eroticbeauties.net/content/goddessnudes_c0edb1f14709c/full/lilly-blue-goddess-nudes_01.jpg">
<img src="https://cdn.eroticbeauties.net/content/goddessnudes_c0edb1f14709c/full/lilly-blue-goddess-nudes_03.jpg">
<img src="https://cdn.eroticbeauties.net/content/otherstudio_0badf00d/full/other-model-set_01.jpg">
<img src="https://cdn.eroticbeauties.net/auto/goddessnudes_c0edb1f14709c/tn@2x/lilly-blue-goddess-nudes_01.jpg">
</body></html>`;

const ebProfileHtml = `<!doctype html><html><head>
<title>Lilly Blue - Bio, Nudes, Galleries &amp; More | Erotic Beauties</title>
</head><body>
<h1>Lilly Blue</h1>
<img src="https://cdn.eroticbeauties.net/content/goddessnudes_c0edb1f14709c/full/lilly-blue_10.jpg">
<a class="placeholder_svg" href="${EB_SET_URL}" title="Lilly Blue by Goddess Nudes" data-id="407378"><img src="https://cdn.eroticbeauties.net/auto/goddessnudes_c0edb1f14709c/tn@2x/lilly-blue.jpg"></a>
<a class="placeholder_svg" href="https://www.eroticbeauties.net/pics/other-model-by-other-studio-123456.html" title="Other Model by Other Studio" data-id="123456"><img src="https://cdn.eroticbeauties.net/auto/otherstudio_0badf00d/tn@2x/other.jpg"></a>
</body></html>`;

const EP_IARA_URL = 'https://www.eporner.com/video-SpNNrOOT2yB/iara-ferreira-scene/';
const epDload = (id: string, q: string, file: string, mb: string, codec = 'h264') =>
  `<span><a href="/dload/${id}/${q}/${file}"> MP4 (${q}p, ${codec}, ${mb} MB)</a></span>`;
const epIaraHtml = `<!doctype html><html><head>
<title>Iara Ferreira Steals The Show - EPORNER</title>
<link rel="canonical" href="${EP_IARA_URL}">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"VideoObject","name":"Iara Ferreira Steals The Show On Reality TV","contentUrl":"https://gvideo.eporner.com/SpNNrOOT2yB/SpNNrOOT2yB.mp4","thumbnailUrl":"https://static-eu-cdn.eporner.com/thumbs/static4/1/12/126/12674374/11_360.jpg","uploadDate":"2025-01-31T08:00:00Z","duration":"PT0H9M58S"}</script>
</head><body>
<nav><ul><li><a href="/pornstar/nav-star/">Nav Star</a></li></ul></nav>
${epDload('SpNNrOOT2yB', '240', '12674374-240p.mp4', '21.79')}
${epDload('SpNNrOOT2yB', '360', '12674374-360p.mp4', '41.02')}
${epDload('SpNNrOOT2yB', '480', '12674374-480p.mp4', '79.14')}
${epDload('SpNNrOOT2yB', '720', '12674374-720p.mp4', '224.84')}
${epDload('SpNNrOOT2yB', '720', '12674374-720p-av1.mp4', '150.25', 'av1')}
${epDload('SpNNrOOT2yB', '1080', '12674374-1080p.mp4', '368.06')}
</body></html>`;

const EP_LISA_URL = 'https://www.eporner.com/video-Xk9Qm2AbCdE/lisa-ann-and-jordi-scene/';
const epLisaHtml = `<!doctype html><html><head>
<title>Lisa Ann and Jordi scene - EPORNER</title>
<link rel="canonical" href="${EP_LISA_URL}">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"VideoObject","name":"Lisa Ann and Jordi scene","contentUrl":"https://gvideo.eporner.com/Xk9Qm2AbCdE/Xk9Qm2AbCdE.mp4","thumbnailUrl":"https://static-eu-cdn.eporner.com/thumbs/static4/9/99/999/99999999/11_360.jpg","uploadDate":"2026-12-15T10:00:00Z","actor":[{"@type":"Person","name":"Lisa Ann","url":"https://www.eporner.com/pornstar/lisa-ann/"},{"@type":"Person","name":"Jordi El Nino Polla","url":"https://www.eporner.com/pornstar/jordi-el-nino-polla-7yZkQ/"}]}</script>
</head><body>
<ul class="video-info-tags">
<li class="vit-pornstar starw"><a href="/pornstar/lisa-ann/" title="Lisa Ann (Female)">Lisa Ann</a></li>
<li class="vit-pornstar starw"><a href="/pornstar/jordi-el-nino-polla-7yZkQ/" title="Jordi El Nino Polla (Male)">Jordi El Nino Polla</a></li>
</ul>
${epDload('Xk9Qm2AbCdE', '360', '99999999-360p.mp4', '12.50')}
</body></html>`;

const epProfileHtml = (name: string, videoId: string, slug: string, alt: string) => `<!doctype html><html><head>
<title>${name} Porn Star Videos - EPORNER</title>
</head><body>
<h1>${name}</h1>
<div class="mb"><a href="/video-${videoId}/${slug}/"><img src="https://static-eu-cdn.eporner.com/thumbs/static4/1/12/126/12674374/11_360.jpg" alt="${alt}"></a></div>
</body></html>`;

const EP_GAL_URL = 'https://www.eporner.com/gallery/MXCq27utbxG/Brooklyn-like-a-big-dick/';
const epGalThumb = (n: number) => `https://static-eu-cdn.eporner.com/gallery/xG/tb/MXCq27utbxG/43000000${n}-brooklyn-like-a-big-dick_296x1000.jpg`;
const epGalleryHtml = `<!doctype html><html><head>
<title>Brooklyn like a big dick Photo Gallery - EPORNER</title>
</head><body>
<ul class="video-info-tags">
<li class="vit-pornstar starw"><a href="/pornstar/liza-shay/" title="Liza Shay (Female)">Liza Shay</a></li>
</ul>
${[1, 2, 3].map((n) => `<a class="gallery-photo-image" href="/photo/43000000${n}/brooklyn-${n}/"><img src="${epGalThumb(n)}"></a>`).join('\n')}
<a class="gallery-photo-image" href="/photo/440000001/other/"><img src="https://static-eu-cdn.eporner.com/gallery/xG/tb/Ab12Cd34Ef5/440000001-another-gallery_296x1000.jpg"></a>
<img src="https://static-eu-cdn.eporner.com/catimg/blank.gif">
</body></html>`;

const AM_SET_URL = 'https://www.auntmia.com/gallery/white-girl-sallyanne-takes-off-her-clothes-to-reveal-a-shaved-pussy-on-a-kitchen-chair-5338091/';
const amPic = (f: string) => `https://pics.auntmia.com/thumbs/2026-12-20/atkarchives/968042/${f}`;
const amSetHtml = `<!doctype html><html><head>
<title>ATK Archives: White girl SallyAnne takes off her clothes</title>
<link rel="canonical" href="${AM_SET_URL}">
<script type="application/ld+json">{"datePublished":"2026-12-20"}</script>
</head><body>
<h1 title="ATK Archives: White girl SallyAnne takes off her clothes to reveal a shaved pussy on a kitchen chair">ATK Archives: White girl SallyAnne takes off her clothes to reveal a shaved pussy on a kitchen chair</h1>
<div class="gc-model"><div class='gm'><a class='gm-p' href='/models/SallyAnne'><img src='${amPic('ce2_001big.jpg')}'></a><a class='gm-n' href='/models/SallyAnne'>Sallyanne</a></div></div>
${['ce2_001big.jpg', '11f_003big.jpg', '6b8_007big.jpg'].map((f, i) => `<a class='c-link gal-i' href='${amPic(f)}' data-i='${i}'></a>`).join('\n')}
<a class='c-model' href='/models/OtherModel'>Other Model</a>
</body></html>`;

const amProfileHtml = `<!doctype html><html><head>
<link rel="canonical" href="https://www.auntmia.com/models/SallyAnne">
</head><body>
<h1>Sallyanne<span class="h1-sub"> pics and galleries</span></h1>
</body></html>`;

const PP_COLL_URL = 'https://www.pornpics.com/galleries/collection-of-solo-girls-taking-selfies-in-revealing-schoolgirl-clothing-26664769/';
const ppPic = (size: number, set: string, n: number, hash: string) => `https://cdni.pornpics.com/${size}/3/24/${set}/${set}_${String(n).padStart(3, '0')}_${hash}.jpg`;
const ppCollectionHtml = `<!doctype html><html><head>
<title>Collection of solo girls taking selfies in revealing schoolgirl clothing - PornPics.com</title>
</head><body>
${[1, 2, 3].map((n) => `<img src="${ppPic(460, '26664769', n, 'cb71')}"><img src="${ppPic(1280, '26664769', n, 'cb71')}">`).join('\n')}
<img src="${ppPic(1280, '77777777', 1, 'ab12')}">
</body></html>`;

const PP_FOXY_URL = 'https://www.pornpics.com/galleries/foxy-di-solo-gallery-26664800/';
const ppFoxyHtml = `<!doctype html><html><head>
<title>Foxy Di solo gallery - PornPics.com</title>
</head><body>
<div class="gallery-info"><div class="gallery-info__row"><span class="gallery-info__title">Models:</span><div class="gallery-info__content"><a href="/pornstars/foxy-di/" title="Foxy Di Pics"><span>Foxy Di</span></a></div></div></div>
${[1, 2].map((n) => `<img src="https://cdni.pornpics.com/1280/5/31/26664800/26664800_${String(n).padStart(3, '0')}_ab12.jpg">`).join('\n')}
</body></html>`;

const ppProfileHtml = `<!doctype html><html><head>
<title>Foxy Di Porn Pics - PornPics.com</title>
</head><body>
<h1>Foxy Di porn pics</h1>
<a class="rel-link" href="/galleries/foxy-di-solo-gallery-26664800/" title="Foxy Di solo gallery"> <img data-src="https://cdni.pornpics.com/460/5/31/26664800/26664800_001_ab12.jpg"></a>
</body></html>`;

// A tiny JPEG whose colour follows the path, so every picture is distinct bytes.
const jpegFor = (p: string): Promise<Buffer> => {
  let s = 0;
  for (const ch of p) s = (s * 37 + ch.charCodeAt(0)) % 251;
  return sharp({ create: { width: 8, height: 8, channels: 3, background: { r: s, g: (s * 3) % 251, b: (s * 7) % 251 } } })
    .jpeg()
    .toBuffer();
};
// A real, tiny MP4: the import probes every stored video with ffprobe,
// which a hand-made ftyp header does not survive, so a fraction of a
// second of black is encoded once here (ffmpeg is the app's own runtime
// dependency -- it probes and thumbs every video the app stores).
const mp4Dir = mkdtempSync(join(tmpdir(), 'wi2-mp4-'));
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:d=0.2:r=5', '-pix_fmt', 'yuv420p', '-f', 'mp4', join(mp4Dir, 'tiny.mp4')]);
const tinyMp4 = readFileSync(join(mp4Dir, 'tiny.mp4'));

const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  const p = url.pathname;
  const img = (buf: Promise<Buffer>) => {
    res.setHeader('content-type', 'image/jpeg');
    void buf.then((b) => res.end(b));
  };
  if (p.startsWith('/dload/')) {
    res.statusCode = 302;
    res.setHeader('location', `/vidfile/${p.split('/')[2]}.mp4`);
    return res.end();
  }
  if (p.startsWith('/vidfile/')) {
    res.setHeader('content-type', 'video/mp4');
    res.setHeader('content-length', String(tinyMp4.length));
    return res.end(tinyMp4);
  }
  if (p.endsWith('.jpg')) return img(jpegFor(p));
  res.setHeader('content-type', 'text/html');
  if (p === '/pics/lilly-blue-by-goddess-nudes-407378.html') return res.end(ebSetHtml);
  if (p === '/model/lilly-blue/') return res.end(ebProfileHtml);
  if (p === '/video-SpNNrOOT2yB/iara-ferreira-scene/') return res.end(epIaraHtml);
  if (p === '/video-Xk9Qm2AbCdE/lisa-ann-and-jordi-scene/') return res.end(epLisaHtml);
  if (p === '/gallery/MXCq27utbxG/Brooklyn-like-a-big-dick/') return res.end(epGalleryHtml);
  if (p === '/pornstar/lisa-ann/') return res.end(epProfileHtml('Lisa Ann', 'Xk9Qm2AbCdE', 'lisa-ann-and-jordi-scene', 'Lisa Ann and Jordi scene'));
  if (p === '/pornstar/liza-shay/') return res.end(epProfileHtml('Liza Shay', 'MXCq27utbxG', 'brooklyn-like-a-big-dick', 'Brooklyn like a big dick'));
  if (p === '/gallery/white-girl-sallyanne-takes-off-her-clothes-to-reveal-a-shaved-pussy-on-a-kitchen-chair-5338091/') return res.end(amSetHtml);
  if (p === '/models/sallyanne') return res.end(amProfileHtml);
  if (p === '/galleries/collection-of-solo-girls-taking-selfies-in-revealing-schoolgirl-clothing-26664769/') return res.end(ppCollectionHtml);
  if (p === '/galleries/foxy-di-solo-gallery-26664800/') return res.end(ppFoxyHtml);
  if (p === '/pornstars/foxy-di/') return res.end(ppProfileHtml);
  res.statusCode = 404;
  res.end('nope');
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
stubPort = (stub.address() as any).port;
process.env.WEBSRC_EROTICBEAUTIES_BASE = `http://127.0.0.1:${stubPort}`;
process.env.WEBSRC_EPORNER_BASE = `http://127.0.0.1:${stubPort}`;
process.env.WEBSRC_AUNTMIA_BASE = `http://127.0.0.1:${stubPort}`;
process.env.WEBSRC_PORNPICS_BASE = `http://127.0.0.1:${stubPort}`;

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { media } = await import('../routes/media.js');
const { setAdultUnlock } = await import('../auth.js');
const { parseWebUrl, parseWebGalleryUrl, WEB_SOURCES } = await import('../websources.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};

// --- URL validation ---------------------------------------------------------------
expect('an EroticBeauties profile URL validates', parseWebUrl('eroticbeauties', 'https://www.eroticbeauties.net/model/lilly-blue/')?.id === 'lilly-blue');
expect('an EroticBeauties set URL is refused as a profile', parseWebUrl('eroticbeauties', EB_SET_URL) === null);
expect('an EroticBeauties set URL validates as a set, keyed by its number', parseWebGalleryUrl('eroticbeauties', EB_SET_URL)?.id === '407378');
expect('an EroticBeauties profile URL is refused as a set', parseWebGalleryUrl('eroticbeauties', 'https://www.eroticbeauties.net/model/lilly-blue/') === null);
expect('an Eporner profile URL keeps its token suffix', parseWebUrl('eporner', 'https://www.eporner.com/pornstar/adriana-chechik-owwTE/')?.id === 'adriana-chechik-owwTE');
expect('an Eporner video URL validates as a set', parseWebGalleryUrl('eporner', EP_IARA_URL)?.id === 'SpNNrOOT2yB');
expect('an Eporner gallery URL validates as a set', parseWebGalleryUrl('eporner', EP_GAL_URL)?.id === 'MXCq27utbxG');
expect('an Eporner profile URL is refused as a set', parseWebGalleryUrl('eporner', 'https://www.eporner.com/pornstar/lisa-ann/') === null);
expect('an AuntMia gallery URL validates as a set', parseWebGalleryUrl('auntmia', AM_SET_URL)?.id === '5338091');
expect('a PornPics gallery URL validates as a set, keyed by its number', parseWebGalleryUrl('pornpics', PP_COLL_URL)?.id === '26664769');
expect('a PornPics profile URL is refused as a set', parseWebGalleryUrl('pornpics', 'https://www.pornpics.com/pornstars/foxy-di/') === null);
expect('other hosts are refused', parseWebGalleryUrl('eroticbeauties', 'https://evil.example.com/pics/lilly-blue-by-goddess-nudes-407378.html') === null && parseWebGalleryUrl('eporner', 'https://evil.example.com/video-SpNNrOOT2yB/x/') === null);
expect('http is refused', parseWebGalleryUrl('pornpics', PP_COLL_URL.replace('https://', 'http://')) === null);

// --- Parsers ------------------------------------------------------------------------
const ebPage = WEB_SOURCES.eroticbeauties.gallery!.parse(ebSetHtml, parseWebGalleryUrl('eroticbeauties', EB_SET_URL)!);
expect('the EroticBeauties set parses', !!ebPage);
expect(
  "EroticBeauties: only the set's own full-size folder, in number order",
  JSON.stringify(ebPage?.image_urls) ===
    JSON.stringify([1, 2, 3].map((n) => `https://cdn.eroticbeauties.net/content/goddessnudes_c0edb1f14709c/full/lilly-blue-goddess-nudes_0${n}.jpg`)),
);
expect("EroticBeauties: the performer comes from the page's model link", ebPage?.performers?.[0]?.id === 'lilly-blue' && ebPage?.performers?.[0]?.name === 'Lilly Blue');
const ebMeta = WEB_SOURCES.eroticbeauties.parse(ebProfileHtml, parseWebUrl('eroticbeauties', 'https://www.eroticbeauties.net/model/lilly-blue/')!);
expect('the EroticBeauties profile parses: name, picture, her set only', ebMeta?.name === 'Lilly Blue' && (ebMeta.image_url ?? '').includes('/full/') && ebMeta.galleries.length === 1 && ebMeta.galleries[0].url === EB_SET_URL);

const epIara = WEB_SOURCES.eporner.gallery!.parse(epIaraHtml, parseWebGalleryUrl('eporner', EP_IARA_URL)!);
expect('the Eporner video page parses', !!epIara);
expect('Eporner video: the largest h264 at or under the cap is chosen (720p)', epIara?.video?.quality === '720' && epIara?.video?.bytes === 224_840_000 && (epIara?.video?.url ?? '').includes('/dload/SpNNrOOT2yB/720/'));
expect('Eporner video: a page naming nobody yields no performers (never the title)', epIara?.performers?.length === 0 && epIara?.image_urls.length === 0);
const epLisa = WEB_SOURCES.eporner.gallery!.parse(epLisaHtml, parseWebGalleryUrl('eporner', EP_LISA_URL)!);
expect(
  "Eporner video: the cast comes from the page's actor list",
  JSON.stringify(epLisa?.performers?.map((x) => x.id)) === JSON.stringify(['lisa-ann', 'jordi-el-nino-polla-7yZkQ']),
);
const epGal = WEB_SOURCES.eporner.gallery!.parse(epGalleryHtml, parseWebGalleryUrl('eporner', EP_GAL_URL)!);
expect(
  'Eporner gallery: full size is the thumb without its size suffix, other galleries excluded',
  JSON.stringify(epGal?.image_urls) ===
    JSON.stringify([1, 2, 3].map((n) => `https://static-eu-cdn.eporner.com/gallery/xG/tb/MXCq27utbxG/43000000${n}-brooklyn-like-a-big-dick.jpg`)),
);
expect("Eporner gallery: the model comes from the page's pornstar item, not the title", epGal?.performers?.[0]?.id === 'liza-shay');

const amPage = WEB_SOURCES.auntmia.gallery!.parse(amSetHtml, parseWebGalleryUrl('auntmia', AM_SET_URL)!);
expect('the AuntMia set parses with its pictures', !!amPage && amPage.image_urls.length === 3);
expect("AuntMia: the performer comes from the page's model card", amPage?.performers?.[0]?.id === 'sallyanne' && amPage?.performers?.[0]?.name === 'Sallyanne');

const ppColl = WEB_SOURCES.pornpics.gallery!.parse(ppCollectionHtml, parseWebGalleryUrl('pornpics', PP_COLL_URL)!);
expect(
  "PornPics: only the set's own pictures, at the largest size",
  JSON.stringify(ppColl?.image_urls) === JSON.stringify([1, 2, 3].map((n) => ppPic(1280, '26664769', n, 'cb71'))),
);
expect('PornPics: a collection names no performer', ppColl?.performers?.length === 0);
const ppFoxy = WEB_SOURCES.pornpics.gallery!.parse(ppFoxyHtml, parseWebGalleryUrl('pornpics', PP_FOXY_URL)!);
expect('PornPics: a single-model gallery names her from its info block', ppFoxy?.performers?.[0]?.id === 'foxy-di' && ppFoxy?.performers?.[0]?.name === 'Foxy Di' && ppFoxy?.image_urls.length === 2);

// --- App under test -------------------------------------------------------------------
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
const creatorByHandle = (h: string) => db.prepare('SELECT * FROM creators WHERE handle = ?').get(h) as any;
const metaOf = (creatorId: number, source: string) => db.prepare('SELECT * FROM creator_performer_meta WHERE creator_id = ? AND source = ?').get(creatorId, source) as any;
const postByKey = (key: string) => db.prepare('SELECT * FROM posts WHERE source_key = ? AND deleted = 0').get(key) as any;
const mediaRows = (postId: number) => db.prepare('SELECT kind FROM media WHERE post_id = ? ORDER BY position').all(postId) as any[];

const eva = await call('POST', '/api/creators', { adult: 1, body: { handle: 'eva-test', display_name: 'Eva Test', adult: true } });
const fan = await call('POST', '/api/creators', { adult: 1, body: { handle: 'fan-page', display_name: 'Fan Page', adult: false } });
expect('seed creators created', eva.status === 201 && fan.status === 201);
const evaId = eva.j.id as number;
const fanId = fan.j.id as number;

// --- Guards -----------------------------------------------------------------------------
const noPerm = await call('POST', '/api/web-import/preview', { role: 'member', adult: 2, body: { url: EB_SET_URL } });
expect('preview needs the profiles permission', noPerm.status === 403);
const locked = await call('POST', '/api/web-import/preview', { body: { url: EB_SET_URL } });
expect('preview needs 18+ unlocked', locked.status === 403);
const badHost = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: 'https://evil.example.com/pics/lilly-blue-by-goddess-nudes-407378.html' } });
expect('a non-whitelisted host is refused', badHost.status === 400);
const malformed = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: 'not a url' } });
expect('a malformed URL is refused', malformed.status === 400);
const profilePasted = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: 'https://www.eporner.com/pornstar/lisa-ann/' } });
expect('a profile URL pasted as a set is refused', profilePasted.status === 400);

// --- EroticBeauties: preview, confirm, re-import -----------------------------------------
const EB_KEY = 'eroticbeauties-gallery:407378';
const prevEb = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: EB_SET_URL } });
expect('EroticBeauties preview answers', prevEb.status === 200 && prevEb.j.source === 'eroticbeauties' && prevEb.j.page.image_count === 3 && prevEb.j.already_post_id === null);
expect('preview names the performer, unlinked; nothing stored', prevEb.j.performers.length === 1 && prevEb.j.performers[0].id === 'lilly-blue' && prevEb.j.performers[0].linked_creator === null && !creatorByHandle('lilly-blue') && !postByKey(EB_KEY));
const confEb = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: EB_SET_URL } });
expect('confirm imports the set', confEb.status === 200 && confEb.j.already === false && confEb.j.fetched === 3 && confEb.j.failed === 0);
const lilly = creatorByHandle('lilly-blue');
expect('the profile was created from the page, as an 18+ profile', !!lilly && lilly.display_name === 'Lilly Blue' && lilly.adult === 1 && confEb.j.creator_created === true);
expect('the EroticBeauties link is registered on her', metaOf(lilly.id, 'eroticbeauties')?.source_id === 'lilly-blue' && confEb.j.link === 'attached');
const ebPost = postByKey(EB_KEY);
expect('the set is one post with its pictures and the pasted source URL', !!ebPost && ebPost.creator_id === lilly.id && ebPost.source_url === EB_SET_URL && mediaRows(ebPost.id).length === 3);
const againEb = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: EB_SET_URL } });
expect('a re-import is a no-op pointing at the same post', againEb.status === 200 && againEb.j.already === true && againEb.j.post_id === ebPost.id);

// --- AuntMia: wired into the same flow ------------------------------------------------------
const AM_KEY = 'auntmia-gallery:5338091';
const prevAm = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: AM_SET_URL } });
expect('AuntMia preview answers with the model from the card', prevAm.status === 200 && prevAm.j.source === 'auntmia' && prevAm.j.performers[0]?.id === 'sallyanne' && prevAm.j.page.image_count === 3);
const confAm = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: AM_SET_URL } });
const sally = creatorByHandle('sallyanne');
expect('confirm creates her profile and registers the AuntMia link', confAm.status === 200 && !!sally && confAm.j.creator_created === true && metaOf(sally.id, 'auntmia')?.source_id === 'sallyanne' && confAm.j.link === 'attached');
expect('the AuntMia set is one post with its pictures', !!postByKey(AM_KEY) && mediaRows(postByKey(AM_KEY).id).length === 3);

// --- Eporner video naming nobody: hand-picked profile ----------------------------------------
const EP_IARA_KEY = 'eporner-gallery:SpNNrOOT2yB';
const prevIara = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: EP_IARA_URL } });
expect('Eporner video preview answers with the video, no performers', prevIara.status === 200 && prevIara.j.source === 'eporner' && prevIara.j.page.video?.quality === '720' && prevIara.j.page.video?.bytes === 224_840_000 && prevIara.j.performers.length === 0 && prevIara.j.page.image_count === 0);
const noPick = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: EP_IARA_URL } });
expect('confirm without a profile to land on is refused', noPick.status === 400);
const confIara = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: EP_IARA_URL, creator_id: evaId } });
expect('confirm with a hand-picked profile imports the video, no link invented', confIara.status === 200 && confIara.j.link === 'none' && confIara.j.fetched === 1 && confIara.j.total === 1 && !metaOf(evaId, 'eporner'));
const iaraPost = postByKey(EP_IARA_KEY);
expect('the video is one post holding one video file', !!iaraPost && iaraPost.creator_id === evaId && iaraPost.source_url === EP_IARA_URL && mediaRows(iaraPost.id).length === 1 && mediaRows(iaraPost.id)[0].kind === 'video');
const againIara = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: EP_IARA_URL, creator_id: evaId } });
expect('a video re-import is a no-op', againIara.status === 200 && againIara.j.already === true && againIara.j.post_id === iaraPost.id);

// --- Eporner video with a cast: find-or-create --------------------------------------------------
const confLisa = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: EP_LISA_URL, performer_id: 'lisa-ann' } });
const lisa = creatorByHandle('lisa-ann');
expect('confirm lands the video on a new Lisa Ann profile with her Eporner link', confLisa.status === 200 && !!lisa && confLisa.j.creator_created === true && metaOf(lisa.id, 'eporner')?.source_id === 'lisa-ann' && confLisa.j.link === 'attached');
const lisaPost = postByKey('eporner-gallery:Xk9Qm2AbCdE');
expect('her post holds the one video file', !!lisaPost && lisaPost.creator_id === lisa.id && mediaRows(lisaPost.id).length === 1 && mediaRows(lisaPost.id)[0].kind === 'video');

// --- Eporner gallery --------------------------------------------------------------------------------
const confGal = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: EP_GAL_URL } });
const liza = creatorByHandle('liza-shay');
expect('the gallery import creates Liza Shay (named by the page, not its title) with her link', confGal.status === 200 && !!liza && confGal.j.creator_created === true && metaOf(liza.id, 'eporner')?.source_id === 'liza-shay');
const galPost = postByKey('eporner-gallery:MXCq27utbxG');
expect('the gallery is one post with its three pictures', !!galPost && galPost.creator_id === liza.id && mediaRows(galPost.id).length === 3 && mediaRows(galPost.id).every((r) => r.kind === 'image'));

// --- PornPics: a collection by hand, a single-model gallery by name ----------------------------------
const PP_KEY = 'pornpics-gallery:26664769';
const prevPp = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: PP_COLL_URL } });
expect('PornPics collection preview answers with no performers', prevPp.status === 200 && prevPp.j.source === 'pornpics' && prevPp.j.performers.length === 0 && prevPp.j.page.image_count === 3);
const ontoFan = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: PP_COLL_URL, creator_id: fanId } });
expect('a set can only be imported onto an 18+ profile', ontoFan.status === 400 && !postByKey(PP_KEY));
const confPp = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: PP_COLL_URL, creator_id: evaId } });
expect('the collection imports onto the hand-picked profile, no link invented', confPp.status === 200 && confPp.j.link === 'none' && !metaOf(evaId, 'pornpics'));
expect('the collection is one post with its three pictures', !!postByKey(PP_KEY) && postByKey(PP_KEY).creator_id === evaId && mediaRows(postByKey(PP_KEY).id).length === 3);
const confFoxy = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: PP_FOXY_URL } });
const foxy = creatorByHandle('foxy-di');
expect('the single-model gallery creates Foxy Di with her PornPics link', confFoxy.status === 200 && !!foxy && confFoxy.j.creator_created === true && metaOf(foxy.id, 'pornpics')?.source_id === 'foxy-di' && confFoxy.j.link === 'attached');
expect('her gallery is one post with its two pictures', !!postByKey('pornpics-gallery:26664800') && mediaRows(postByKey('pornpics-gallery:26664800').id).length === 2);

console.log(`\n${passed} passed, ${failed} failed`);
srv.close();
stub.close();
process.exit(failed ? 1 : 0);
