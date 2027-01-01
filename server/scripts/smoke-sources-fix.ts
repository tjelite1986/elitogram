/**
 * Smoke: the sources-fix batch (1 Jan 2027). F1 -- the IAFD classic URL
 * form parses, and a saved page matches across the perfid/uuid forms.
 * F2 -- IAFD pages and pictures are fetched through the curl-cffi
 * impersonating sidecar (stubbed here through DOWNLOADER_PYTHON, the
 * GALLERYDL_BIN pattern: the stub answers fixture HTML, a JPEG, or a
 * 403 refusal, and a refusal falls back to the saved-page flow). F3 --
 * the attach dialog's saved-page drop target and guidance (client-only;
 * checked as source strings, the production build is the real proof).
 * G1/G4 -- EuroPornstar and MetArt Magazine picture sets save through
 * both flows (web import and per-profile download), full size only,
 * one post per set, re-import a no-op. G2/G3/G5 were canaries in this
 * batch (no gallery adapters, for the reasons in the batch report);
 * the completion batch, ordered later the same day, built them --
 * PornTeenGirl as a resolver onto the MetArt network,
 * EuroBabeIndex as a guarded generic TGP importer, and MetArt behind
 * a member session -- so the canaries below now assert the adapters
 * exist, and smoke-completion.ts carries their behaviour.
 * Fixtures are modelled on the real pages (checked against them
 * 1 Jan 2027); route flows run against local stub servers via the
 * WEBSRC_<KEY>_BASE overrides, so nothing leaves the machine.
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-sources-fix.ts
 * Exits non-zero when a check fails.
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'node:http';
import sharp from 'sharp';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

let stubPort = 0;

// --- IAFD fixtures -------------------------------------------------------------------
const IAFD_UUID = '6c63b8fc-48e2-4fd2-92ed-4e59f4acdd91';
const IAFD_ID_URL = `https://www.iafd.com/person.rme/id=${IAFD_UUID}`;
const IAFD_PERFID_URL = 'https://www.iafd.com/person.rme/perfid=lizashay';
const IAFD_CLASSIC_URL = 'https://www.iafd.com/person.rme/perfid=lizashay/gender=f/liza-shay.htm';
const IAFD_REFUSED_URL = 'https://www.iafd.com/person.rme/perfid=refused-one/gender=f/refused-one.htm';

// Modelled on the real Liza Shay page: whatever URL form she is opened
// under, the page canonicalises to the uuid form.
const iafdUuidPage = `<!doctype html><html><head><title>liza shay - iafd.com</title>
<link rel="canonical" href="${IAFD_ID_URL}">
</head><body>
<h1>Liza Shay</h1>
<div id="headshot"><img src="https://www.iafd.com/graphics/headshots/liza_shay.jpg"></div>
</body></html>`;

// An older saved page whose canonical is still the perfid form.
const iafdPerfidPage = `<!doctype html><html><head><title>liza shay - iafd.com</title>
<link rel="canonical" href="${IAFD_PERFID_URL}">
</head><body>
<h1>Liza Shay</h1>
<div id="headshot"><img src="https://www.iafd.com/graphics/headshots/liza_shay.jpg"></div>
</body></html>`;

const iafdOtherPage = `<!doctype html><html><head><title>someone else - iafd.com</title>
<link rel="canonical" href="https://www.iafd.com/person.rme/perfid=someoneelse">
</head><body>
<h1>Someone Else</h1>
<div id="headshot"><img src="https://www.iafd.com/graphics/headshots/someone_else.jpg"></div>
</body></html>`;

const iafdRefusedPage = `<!doctype html><html><head><title>refused one - iafd.com</title>
<link rel="canonical" href="https://www.iafd.com/person.rme/perfid=refused-one">
</head><body>
<h1>Refused One</h1>
<div id="headshot"><img src="https://www.iafd.com/graphics/headshots/refused_one.jpg"></div>
</body></html>`;

// --- EuroPornstar fixtures -------------------------------------------------------------
const EPS_PROFILE_URL = 'https://www.europornstar.com/Liza-Shay/';
const EPS_SET_URL = 'https://www.europornstar.com/AVG/LS-hDAP/';
const EPS_SOLO_URL = 'https://www.europornstar.com/AVG/LS-SOLO/';
const epsProfileHtml = `<!doctype html><html><head><title>Liza Shay Porn Galleries at Europornstar.com</title></head><body>
<div class="parameter-row"><span>Nationality:</span> <strong>American</strong></div>
<img src="t/Liza-Shay1.jpg"><img src="t/Liza-Shay2.jpg">
<div class="block-galleries"><div class="headline"><h2>Galleries</h2></div><div class="list-models">
<a href="/AVG/LS-hDAP/" target="_blank" class="model"> <img src="/AVG/LS-hDAP/thumbs/LS-hDAP3.jpg" width="133" height="200" alt="x"> <span>Hard DAP</span> </a>
<a href="/AVG/LS-SOLO/" target="_blank" class="model"> <img src="/AVG/LS-SOLO/thumbs/LS-SOLO1.jpg" width="133" height="200" alt="y"> <span>Solo Session</span> </a>
<a href="http://galleries.payserve.com/1/24333/62037/index.html" rel="nofollow" target="_blank" class="model"> <img src="ext.jpg" width="133" height="200" alt="z"> <span>External</span> </a>
</div></div></body></html>`;
const epsSetHtml = (set: string, title: string, count: number) => `<!doctype html><html><head><title>${title} at Europornstar.com</title></head><body>
<div class="model-line"><a href="/Liza-Shay/Liza.html">Liza Shay</a></div>
${Array.from({ length: count }, (_, i) => `<a href="pics/${set}${i + 1}.jpg"><img src="thumbs/${set}${i + 1}.jpg" width="133" height="200"></a>`).join('\n')}
<a href="/AVG/Other9/"><img src="/AVG/Other9/thumbs/Other91.jpg" width="133" height="200"></a>
<a href="https://evil.example.com/pics/${set}9.jpg">not hers</a>
</body></html>`;

// --- MetArt Magazine fixtures ------------------------------------------------------------
const MAM_PROFILE_URL = 'https://www.metartmagazine.com/models/abbie-chan/';
const MAM_SET_URL = 'https://www.metartmagazine.com/gallery/asian-chick-in-funny-hat-strips-naked-to-fool-around/';
const MAM_GARDEN_URL = 'https://www.metartmagazine.com/gallery/blonde-model-strips-in-the-garden/';
const mamThumb = (slug: string, img: string, alt: string) => `<div>
                <a href="/gallery/${slug}/" data-id="20105098100831" target="_blank">
                	<img src="${img}" width="300" height="450" alt="${alt}">
                </a>
            </div>`;
const mamProfileHtml = `<!doctype html><html><head><title>Abbie Chan Metart Galleries</title></head><body>
<h1>Abbie Chan</h1>
<div class="thumbs infinite">
${mamThumb('asian-chick-in-funny-hat-strips-naked-to-fool-around', '/thumbs/40/001.jpg', 'Presenting Abbie Chan')}
${mamThumb('blonde-model-strips-in-the-garden', '/thumbs/40/002.jpg', 'Garden Session')}
</div></body></html>`;
const mamSetHtml = (folder: string, title: string, count: number) => `<!doctype html><html><head><title>${title} - ametart.com</title></head><body>
<div class="model"><a href="/models/abbie-chan/">Abbie Chan</a></div>
${Array.from({ length: count }, (_, i) => `<a href="https://www.ametart.com/photos/${folder}/0${i + 1}.jpg"><img src="https://www.ametart.com/thumbs/${folder}/280x_0${i + 1}.jpg"></a>`).join('\n')}
<img src="https://www.ametart.com/photos/1111/2222/01.jpg">
<img src="https://www.ametart.com/thumbs/1111/2222/280x_01.jpg">
</body></html>`;

// A tiny JPEG whose colour follows the path, so every picture is distinct bytes.
const jpegFor = (p: string): Promise<Buffer> => {
  let s = 0;
  for (const ch of p) s = (s * 37 + ch.charCodeAt(0)) % 251;
  return sharp({ create: { width: 8, height: 8, channels: 3, background: { r: s, g: (s * 3) % 251, b: (s * 7) % 251 } } })
    .jpeg()
    .toBuffer();
};

// --- The curl-cffi sidecar, stubbed -------------------------------------------------------
// DOWNLOADER_PYTHON points at a shell script with the sidecar's exact
// contract (header block, then raw body). It refuses any URL naming
// refused-one with a 403, answers a JPEG for picture URLs and the IAFD
// fixture page for everything else.
const sideDir = mkdtempSync(join(tmpdir(), 'srcfix-sidecar-'));
writeFileSync(join(sideDir, 'iafd.html'), iafdUuidPage);
writeFileSync(join(sideDir, 'img.jpg'), await jpegFor('iafd-headshot'));
const stubPy = join(sideDir, 'python-stub');
writeFileSync(
  stubPy,
  [
    '#!/bin/sh',
    'url="$3"',
    'case "$url" in',
    "  *refused-one*) printf 'STATUS 403\\r\\nTYPE text/html\\r\\nURL %s\\r\\n\\r\\n' \"$url\"; printf 'Just a moment...'; exit 0 ;;",
    'esac',
    'case "$url" in',
    `  *.jpg|*.jpeg|*.png|*.webp) printf 'STATUS 200\\r\\nTYPE image/jpeg\\r\\nURL %s\\r\\n\\r\\n' "$url"; cat '${join(sideDir, 'img.jpg')}'; exit 0 ;;`,
    'esac',
    `printf 'STATUS 200\\r\\nTYPE text/html; charset=utf-8\\r\\nURL %s\\r\\n\\r\\n' "$url"; cat '${join(sideDir, 'iafd.html')}'`,
    '',
  ].join('\n'),
);
chmodSync(stubPy, 0o755);
process.env.DOWNLOADER_PYTHON = stubPy;

// --- Stub HTTP server for EuroPornstar / MetArt Magazine ----------------------------------
const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  const p = url.pathname;
  if (p.endsWith('.jpg')) {
    res.setHeader('content-type', 'image/jpeg');
    return void jpegFor(p).then((b) => res.end(b));
  }
  res.setHeader('content-type', 'text/html');
  if (p === '/Liza-Shay/Liza.html' || p === '/Liza-Shay/' || p === '/liza-shay/') return res.end(epsProfileHtml);
  if (p === '/AVG/LS-hDAP/') return res.end(epsSetHtml('LS-hDAP', 'Liza Shay Hard DAP', 3));
  if (p === '/AVG/LS-SOLO/') return res.end(epsSetHtml('LS-SOLO', 'Liza Shay Solo Session', 2));
  if (p === '/models/abbie-chan/') return res.end(mamProfileHtml);
  if (p === '/gallery/asian-chick-in-funny-hat-strips-naked-to-fool-around/') return res.end(mamSetHtml('4000/4630', 'Abbie Chan Nude in Presenting Abbie Chan', 3));
  if (p === '/gallery/blonde-model-strips-in-the-garden/') return res.end(mamSetHtml('4000/9999', 'Abbie Chan Nude in Garden Session', 2));
  res.statusCode = 404;
  res.end('nope');
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
stubPort = (stub.address() as any).port;
process.env.WEBSRC_EUROPORNSTAR_BASE = `http://127.0.0.1:${stubPort}`;
process.env.WEBSRC_METARTMAGAZINE_BASE = `http://127.0.0.1:${stubPort}`;

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { media } = await import('../routes/media.js');
const { setAdultUnlock } = await import('../auth.js');
const { parseSavedPage, parseWebGalleryUrl, parseWebUrl, WEB_SOURCES } = await import('../websources.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};
const throws = (fn: () => unknown): boolean => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

// --- F1: the IAFD URL forms -----------------------------------------------------------------
expect('the uuid form validates', parseWebUrl('iafd', IAFD_ID_URL)?.id === IAFD_UUID);
expect('the bare perfid form validates', parseWebUrl('iafd', IAFD_PERFID_URL)?.id === 'lizashay');
expect('perfid + gender validates', parseWebUrl('iafd', 'https://www.iafd.com/person.rme/perfid=lizashay/gender=f')?.id === 'lizashay');
expect('the classic perfid + gender + name.htm form validates', parseWebUrl('iafd', IAFD_CLASSIC_URL)?.id === 'lizashay');
expect('perfid + name.htm without gender validates', parseWebUrl('iafd', 'https://www.iafd.com/person.rme/perfid=lizashay/liza-shay.htm')?.id === 'lizashay');
expect('a .html tail is not the classic form and is refused', parseWebUrl('iafd', 'https://www.iafd.com/person.rme/perfid=lizashay/gender=f/liza-shay.html') === null);
expect('every form names the same performer the uuid page parses to', WEB_SOURCES.iafd.parse(iafdUuidPage, parseWebUrl('iafd', IAFD_CLASSIC_URL)!)?.name === 'Liza Shay');

// --- F1: saved-page matching across the forms --------------------------------------------------
expect('a saved uuid page matches the uuid URL directly', !throws(() => parseSavedPage('iafd', IAFD_ID_URL, iafdUuidPage)));
expect('a saved perfid page matches the perfid URL directly', !throws(() => parseSavedPage('iafd', IAFD_PERFID_URL, iafdPerfidPage)));
expect('cross-form: the classic perfid link accepts the uuid-canonical saved page', parseSavedPage('iafd', IAFD_CLASSIC_URL, iafdUuidPage)?.name === 'Liza Shay');
expect('a perfid-only page does not prove itself against a pasted uuid (strict the other way)', throws(() => parseSavedPage('iafd', IAFD_ID_URL, iafdPerfidPage)));
expect("another performer's page is refused for the classic link", throws(() => parseSavedPage('iafd', IAFD_CLASSIC_URL, iafdOtherPage)));
expect("another performer's page is refused for the uuid link", throws(() => parseSavedPage('iafd', IAFD_ID_URL, iafdOtherPage)));

// --- F3: the saved-page drop target (client source strings) ---------------------------------------
const personSrc = readFileSync(fileURLToPath(new URL('../../client/src/pages/Person.tsx', import.meta.url)), 'utf8');
expect('the attach dialog accepts a dropped saved page', personSrc.includes('onDrop') && personSrc.includes('previewSavedPage(file)'));
expect('the guidance says how to save the page and to drop it here', personSrc.includes('save the page as .mhtml or a complete page') && personSrc.includes('drop the saved file here'));
expect('the guidance keeps the manual step honest', personSrc.includes('still uploaded by hand'));

// --- G1: EuroPornstar set parsing --------------------------------------------------------------------
expect('a EuroPornstar set URL validates as a set', parseWebGalleryUrl('europornstar', EPS_SET_URL)?.id === 'avg/ls-hdap');
expect('a EuroPornstar profile URL is refused as a set', parseWebGalleryUrl('europornstar', EPS_PROFILE_URL) === null);
expect('a EuroPornstar profile page URL is refused as a set', parseWebGalleryUrl('europornstar', 'https://www.europornstar.com/Liza-Shay/Liza.html') === null);
const epsPage = WEB_SOURCES.europornstar.gallery!.parse(epsSetHtml('LS-hDAP', 'Liza Shay Hard DAP', 3), parseWebGalleryUrl('europornstar', EPS_SET_URL)!);
expect('the EuroPornstar set parses with its title stripped of the site suffix', epsPage?.title === 'Liza Shay Hard DAP');
expect(
  'EuroPornstar: only the set’s own pics/ full sizes, in page order',
  JSON.stringify(epsPage?.image_urls) === JSON.stringify([1, 2, 3].map((n) => `https://www.europornstar.com/AVG/LS-hDAP/pics/LS-hDAP${n}.jpg`)),
);
expect('EuroPornstar: the performer comes from the page’s link back to her profile', epsPage?.performers?.[0]?.id === 'liza-shay' && epsPage?.performers?.[0]?.name === 'Liza Shay');

// --- G4: MetArt Magazine set parsing ---------------------------------------------------------------------
expect('a MetArt Magazine set URL validates as a set', parseWebGalleryUrl('metartmagazine', MAM_SET_URL)?.id === 'asian-chick-in-funny-hat-strips-naked-to-fool-around');
expect('a MetArt Magazine model URL is refused as a set', parseWebGalleryUrl('metartmagazine', MAM_PROFILE_URL) === null);
const mamPage = WEB_SOURCES.metartmagazine.gallery!.parse(mamSetHtml('4000/4630', 'Abbie Chan Nude in Presenting Abbie Chan', 3), parseWebGalleryUrl('metartmagazine', MAM_SET_URL)!);
expect('the MetArt Magazine set parses with its title stripped of the host suffix', mamPage?.title === 'Abbie Chan Nude in Presenting Abbie Chan');
expect(
  'MetArt Magazine: the set is the largest ametart folder group, full size only (no thumbs, no other set)',
  JSON.stringify(mamPage?.image_urls) === JSON.stringify([1, 2, 3].map((n) => `https://www.ametart.com/photos/4000/4630/0${n}.jpg`)),
);
expect('MetArt Magazine: the performer comes from the page’s model link', mamPage?.performers?.[0]?.id === 'abbie-chan' && mamPage?.performers?.[0]?.name === 'Abbie Chan');

// --- G2/G3/G5: built by the completion batch (superseded canaries; behaviour in smoke-completion.ts) ------------
expect('PornTeenGirl has the resolver adapter (its tiles route to the MetArt network)', !!WEB_SOURCES.pornteengirl.gallery);
expect('EuroBabeIndex has the hosted-TGP adapter (guarded generic fetch)', !!WEB_SOURCES.eurobabeindex.gallery);
expect('MetArt has the network-API adapter (member session for full sizes)', !!WEB_SOURCES.metart.gallery);

// --- App under test -------------------------------------------------------------------------------------------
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

const seed = async (handle: string, name: string) => (await call('POST', '/api/creators', { adult: 1, body: { handle, display_name: name, adult: true } })).j.id as number;
const evaId = await seed('eva-test', 'Eva Test');
const miaId = await seed('mia-test', 'Mia Test');
const ninaId = await seed('nina-test', 'Nina Test');
expect('seed creators created', !!evaId && !!miaId && !!ninaId);

// --- Guards ------------------------------------------------------------------------------------------------------
const noPerm = await call('POST', '/api/web-import/preview', { role: 'member', adult: 2, body: { url: EPS_SET_URL } });
expect('web-import preview needs the profiles permission', noPerm.status === 403);
const locked = await call('POST', '/api/web-import/preview', { body: { url: EPS_SET_URL } });
expect('web-import preview needs 18+ unlocked', locked.status === 403);
const badHost = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: 'https://evil.example.com/AVG/LS-hDAP/' } });
expect('a non-whitelisted host is refused', badHost.status === 400);

// --- F2: IAFD through the impersonating sidecar ---------------------------------------------------------------------
const prevIafd = await call('POST', `/api/creators/${evaId}/performer/web/preview`, { adult: 1, body: { source: 'iafd', url: IAFD_CLASSIC_URL } });
expect('preview of the classic IAFD link answers through the sidecar, no file needed', prevIafd.status === 200);
const attachClassic = await call('POST', `/api/creators/${evaId}/performer/web`, { adult: 1, body: { source: 'iafd', url: IAFD_CLASSIC_URL } });
expect('attaching the classic IAFD link succeeds through the sidecar', attachClassic.status === 200);
const evaIafd = metaOf(evaId, 'iafd');
expect('the link is stored under the perfid the editor pasted', evaIafd?.source_id === 'lizashay' && evaIafd?.name === 'Liza Shay');
expect('the headshot was cached through the sidecar too', Array.isArray(JSON.parse(evaIafd?.images || '[]')) && JSON.parse(evaIafd.images).length >= 1);
const attachUuid = await call('POST', `/api/creators/${miaId}/performer/web`, { adult: 1, body: { source: 'iafd', url: IAFD_ID_URL } });
expect('attaching the uuid IAFD link succeeds through the sidecar', attachUuid.status === 200 && metaOf(miaId, 'iafd')?.source_id === IAFD_UUID);
const refused = await call('POST', `/api/creators/${ninaId}/performer/web`, { adult: 1, body: { source: 'iafd', url: IAFD_REFUSED_URL } });
expect('a refused sidecar fetch answers 409 asking for the saved page', refused.status === 409 && /save the page/i.test(String(refused.j?.error || '')));
const refusedSaved = await call('POST', `/api/creators/${ninaId}/performer/web`, { adult: 1, body: { source: 'iafd', url: IAFD_REFUSED_URL, html: iafdRefusedPage } });
expect('the saved page still attaches after a refusal (the fallback is intact)', refusedSaved.status === 200 && metaOf(ninaId, 'iafd')?.source_id === 'refused-one');

// --- G1: EuroPornstar through both flows --------------------------------------------------------------------------------
const EPS_SOLO_KEY = 'europornstar-gallery:avg/ls-solo';
const prevEps = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: EPS_SOLO_URL } });
expect('EuroPornstar preview answers with the performer from the set page', prevEps.status === 200 && prevEps.j.source === 'europornstar' && prevEps.j.page.image_count === 2 && prevEps.j.performers[0]?.id === 'liza-shay');
const confEps = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: EPS_SOLO_URL } });
const liza = creatorByHandle('liza-shay');
expect('confirm creates her profile and registers the EuroPornstar link', confEps.status === 200 && !!liza && confEps.j.creator_created === true && metaOf(liza.id, 'europornstar')?.source_id === 'liza-shay' && confEps.j.link === 'attached');
const epsSoloPost = postByKey(EPS_SOLO_KEY);
expect('the set is one post with its two pictures', !!epsSoloPost && epsSoloPost.creator_id === liza.id && mediaRows(epsSoloPost.id).length === 2);
const againEps = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: EPS_SOLO_URL } });
expect('a re-import is a no-op pointing at the same post', againEps.status === 200 && againEps.j.already === true && againEps.j.post_id === epsSoloPost.id);
const dlEps = await call('POST', `/api/creators/${liza.id}/performer/web/gallery/download`, { adult: 1, body: { source: 'europornstar', url: EPS_SET_URL } });
const epsSetPost = postByKey('europornstar-gallery:avg/ls-hdap');
expect('the per-profile download saves the other listed set onto her profile', dlEps.status === 200 && dlEps.j.already === false && !!epsSetPost && epsSetPost.creator_id === liza.id && mediaRows(epsSetPost.id).length === 3);
const dlEpsAgain = await call('POST', `/api/creators/${liza.id}/performer/web/gallery/download`, { adult: 1, body: { source: 'europornstar', url: EPS_SET_URL } });
expect('the per-profile download of the same set is a no-op', dlEpsAgain.status === 200 && dlEpsAgain.j.already === true && dlEpsAgain.j.post_id === epsSetPost.id);

// --- G4: MetArt Magazine through both flows --------------------------------------------------------------------------------
const MAM_KEY = 'metartmagazine-gallery:asian-chick-in-funny-hat-strips-naked-to-fool-around';
const prevMam = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: MAM_SET_URL } });
expect('MetArt Magazine preview answers with the model from the set page', prevMam.status === 200 && prevMam.j.source === 'metartmagazine' && prevMam.j.page.image_count === 3 && prevMam.j.performers[0]?.id === 'abbie-chan');
const confMam = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: MAM_SET_URL } });
const abbie = creatorByHandle('abbie-chan');
expect('confirm creates her profile and registers the MetArt Magazine link', confMam.status === 200 && !!abbie && confMam.j.creator_created === true && metaOf(abbie.id, 'metartmagazine')?.source_id === 'abbie-chan' && confMam.j.link === 'attached');
const mamPost = postByKey(MAM_KEY);
expect('the set is one post with its three full-size pictures', !!mamPost && mamPost.creator_id === abbie.id && mediaRows(mamPost.id).length === 3 && mediaRows(mamPost.id).every((r) => r.kind === 'image'));
const againMam = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: MAM_SET_URL } });
expect('a re-import is a no-op pointing at the same post', againMam.status === 200 && againMam.j.already === true && againMam.j.post_id === mamPost.id);
const dlMam = await call('POST', `/api/creators/${abbie.id}/performer/web/gallery/download`, { adult: 1, body: { source: 'metartmagazine', url: MAM_GARDEN_URL } });
const mamGardenPost = postByKey('metartmagazine-gallery:blonde-model-strips-in-the-garden');
expect('the per-profile download saves the other listed set onto her profile', dlMam.status === 200 && dlMam.j.already === false && !!mamGardenPost && mamGardenPost.creator_id === abbie.id && mediaRows(mamGardenPost.id).length === 2);
const dlMamAgain = await call('POST', `/api/creators/${abbie.id}/performer/web/gallery/download`, { adult: 1, body: { source: 'metartmagazine', url: MAM_GARDEN_URL } });
expect('the per-profile download of the same set is a no-op', dlMamAgain.status === 200 && dlMamAgain.j.already === true && dlMamAgain.j.post_id === mamGardenPost.id);

console.log(`\n${passed} passed, ${failed} failed`);
srv.close();
stub.close();
process.exit(failed ? 1 : 0);
