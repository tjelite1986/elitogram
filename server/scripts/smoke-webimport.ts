/**
 * Smoke: import a picture set from a pasted link (BabesAndStars + IAmXXX).
 * URL validation and the page parsers run on fixtures modelled on the
 * real pages (checked against them 1 Jan 2027); the route flow runs
 * against local stub servers via the WEBSRC_<KEY>_BASE overrides, so
 * nothing leaves the machine. Covers: preview stores nothing, confirm
 * finds-or-creates the profile and registers the source link, the set
 * lands as one keyed post, a re-import is a no-op, IAmXXX performers
 * come from the page's model chips (never the title), a page naming no
 * performer needs a hand-picked profile, name matches are suggestions
 * only, and the guards (host whitelist, malformed URL, non-adult
 * target, permission, 18+ lock).
 * Runs on a throwaway DATA_DIR / MEDIA_ROOT / IMPORT_DIR:
 *   T=$(mktemp -d) && mkdir -p $T/data $T/media $T/import && \
 *   T=$T DATA_DIR=$T/data MEDIA_ROOT=$T/media IMPORT_DIR=$T/import npx tsx server/scripts/smoke-webimport.ts
 * Exits non-zero when a check fails.
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'node:http';
import sharp from 'sharp';

let stubPort = 0;

// --- Fixtures (modelled on the real pages, trimmed to the parsed structure) ---

const basGalleryHtml = (code: string, folder: string, nums: number[]) => `<!doctype html><html><head>
<title>Kristina Fey: Passionate lesbo gal Kristina Fey and her cute friend strip and make outdoors. - BabesAndStars.com</title>
<link rel="canonical" href="https://www.babesandstars.com/k/kristina-fey/${code}/">
<meta property="og:image" content="https://www.babesandstars.com/thumbs/00335/7138258e4e882287e584659cca8022fe.jpg">
</head><body>
${nums.map((n) => `<a href="https://www.babesandstars.com/galleries/33000/${folder}/${String(n).padStart(2, '0')}.jpg"><img src="https://www.babesandstars.com/galleries/33000/${folder}/460x${String(n).padStart(2, '0')}.jpg" data-fallback="https://www.babesandstars.com/galleries/33000/${folder}/t${String(n).padStart(2, '0')}.jpg"></a>`).join('\n')}
<a href="/k/kristina-fey/bfmh/"><img src="https://www.babesandstars.com/galleries/33000/33821/460x07.jpg"></a>
</body></html>`;

const basProfileHtml = `<!doctype html><html><head>
<title>Kristina Fey Porn Pics &amp; XXX Videos - BabesAndStars.com</title>
<meta property="og:image" content="https://www.babesandstars.com/thumbs/00335/7138258e4e882287e584659cca8022fe.jpg">
</head><body>
<h1 id="bas-profile-name">Kristina Fey</h1>
<a href="/k/kristina-fey/jjlr/"><img src="https://www.babesandstars.com/galleries/33000/33654/460x01.jpg" data-fallback="https://www.babesandstars.com/thumbs/00335/7138258e4e882287e584659cca8022fe.jpg" alt="Kristina Fey: Passionate lesbo gal outdoors"></a>
<a href="/k/kristina-fey/bfmh/"><img src="https://www.babesandstars.com/galleries/33000/33821/460x07.jpg" data-fallback="https://www.babesandstars.com/thumbs/00337/82efc74cd6e6edb2dc0b128c08644ee1.jpg" alt="Beaut blonde in a pink top"></a>
</body></html>`;

const IAM_CORY_POST = 'cory-chase-fucked-from-behind-while-eating-out-a-cute-looking-blondie-step-slut';
const IAM_UNNAMED_POST = 'hairy-pussy-brunette-and-her-milfy-mom-fucking-the-same-young-stud';
const IAM_UNNAMED2_POST = 'some-other-scene-without-any-named-performer-at-all';
const photo = (hash: string, a: string, b: string, n: number) => `https://cdn.iamxxx.com/photos/${hash}/${a}/${b}/${String(n).padStart(2, '0')}.jpg`;

const iamCoryHtml = `<!doctype html><html><head>
<title>Cory Chase fucked from behind while eating out a cute-looking blondie step-slut - IamXXX.com</title>
<link rel="canonical" href="https://www.iamxxx.com/${IAM_CORY_POST}/">
</head><body>
<a class="gallery-chip model-chip" href="/lily-rader/"><img class="gallery-chip-avatar" src="https://cdn.iamxxx.com/thumbs/models/1/1833/3388.jpg?v=1" width="22" height="22" alt="" loading="lazy">Lily Rader</a>
<a class="gallery-chip model-chip" href="/cory-chase/"><img class="gallery-chip-avatar" src="https://cdn.iamxxx.com/thumbs/models/3/3436/1961.jpg?v=2" width="22" height="22" alt="" loading="lazy">Cory Chase</a>
<a href="/threesome/">Threesome</a>
${[1, 2, 3].map((n) => `<img src="${photo('15808153a4a726fb84b5a27f0850b38' + n, '39000', '39277', n)}">`).join('\n')}
<img src="https://cdn.iamxxx.com/thumbs/9344090645f0b896266492bbe5b038c3/39000/39277/09_cory-chase.jpg">
</body></html>`;

const iamUnnamedHtml = (post: string, a: string, b: string, nums: number[]) => `<!doctype html><html><head>
<title>Some scene title without a single name in it - IamXXX.com</title>
<link rel="canonical" href="https://www.iamxxx.com/${post}/">
</head><body>
<a href="/threesome/">Threesome</a><a href="/stepmom/">Stepmom</a>
${nums.map((n) => `<img src="${photo('fce48946cbc85c14920f52517c53adb' + n, a, b, n)}">`).join('\n')}
</body></html>`;

const iamProfileHtml = `<!doctype html><html><head>
<title>Cory Chase Porn Pics - IAmXXX.com</title>
</head><body>
<h2 class="model-gallery-heading">Cory Chase Nude Pics</h2>
<div><a href="/${IAM_CORY_POST}/"><img data-src="https://cdn.iamxxx.com/thumbs/9344090645f0b896266492bbe5b038c3/39000/39277/09_cory-chase.jpg" class="lazyload" width="300" height="200" alt="Cory Chase fucked from behind while eating out a cute-looking blondie step-slut">
</a></div>
</body></html>`;

// A tiny JPEG whose colour follows the path, so every picture is distinct bytes.
const jpegFor = (p: string): Promise<Buffer> => {
  let s = 0;
  for (const ch of p) s = (s * 37 + ch.charCodeAt(0)) % 251;
  return sharp({ create: { width: 8, height: 8, channels: 3, background: { r: s, g: (s * 3) % 251, b: (s * 7) % 251 } } })
    .jpeg()
    .toBuffer();
};

const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  const p = url.pathname;
  const img = (buf: Promise<Buffer>) => {
    res.setHeader('content-type', 'image/jpeg');
    void buf.then((b) => res.end(b));
  };
  if (p.startsWith('/galleries/') || p.startsWith('/photos/') || p.startsWith('/thumbs/')) {
    if (p.includes('/33000/99999/')) {
      res.statusCode = 404;
      return res.end('gone');
    }
    return img(jpegFor(p));
  }
  res.setHeader('content-type', 'text/html');
  if (p === '/k/kristina-fey/jjlr/') return res.end(basGalleryHtml('jjlr', '33654', [1, 2, 3]));
  if (p === '/k/kristina-fey/zzzz/') return res.end(basGalleryHtml('zzzz', '99999', [1, 2]));
  if (p === '/k/kristina-fey/') return res.end(basProfileHtml);
  if (p === `/${IAM_CORY_POST}/`) return res.end(iamCoryHtml);
  if (p === `/${IAM_UNNAMED_POST}/`) return res.end(iamUnnamedHtml(IAM_UNNAMED_POST, '14000', '14378', [1, 2]));
  if (p === `/${IAM_UNNAMED2_POST}/`) return res.end(iamUnnamedHtml(IAM_UNNAMED2_POST, '15000', '15378', [1]));
  if (p === '/cory-chase/') return res.end(iamProfileHtml);
  res.statusCode = 404;
  res.end('nope');
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
stubPort = (stub.address() as any).port;
process.env.WEBSRC_BABESANDSTARS_BASE = `http://127.0.0.1:${stubPort}`;
process.env.WEBSRC_IAMXXX_BASE = `http://127.0.0.1:${stubPort}`;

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
expect('a BabesAndStars profile URL validates', parseWebUrl('babesandstars', 'https://www.babesandstars.com/k/kristina-fey/')?.id === 'kristina-fey');
expect('a BabesAndStars gallery URL is refused as a profile', parseWebUrl('babesandstars', 'https://www.babesandstars.com/k/kristina-fey/jjlr/') === null);
expect('a BabesAndStars gallery URL validates as a set', parseWebGalleryUrl('babesandstars', 'https://www.babesandstars.com/k/kristina-fey/jjlr/')?.id === 'kristina-fey--jjlr');
expect('a BabesAndStars profile URL is refused as a set', parseWebGalleryUrl('babesandstars', 'https://www.babesandstars.com/k/kristina-fey/') === null);
expect('an IAmXXX profile URL validates', parseWebUrl('iamxxx', 'https://www.iamxxx.com/cory-chase/')?.id === 'cory-chase');
expect('an IAmXXX category is refused as a profile', parseWebUrl('iamxxx', 'https://www.iamxxx.com/threesome/') === null);
expect('an IAmXXX post URL is refused as a profile', parseWebUrl('iamxxx', `https://www.iamxxx.com/${IAM_CORY_POST}/`) === null);
expect('an IAmXXX post URL validates as a set', parseWebGalleryUrl('iamxxx', `https://www.iamxxx.com/${IAM_CORY_POST}/`)?.id === IAM_CORY_POST);
expect('an IAmXXX profile URL is refused as a set', parseWebGalleryUrl('iamxxx', 'https://www.iamxxx.com/cory-chase/') === null);
expect('another host is refused', parseWebGalleryUrl('babesandstars', 'https://evil.example.com/k/kristina-fey/jjlr/') === null && parseWebUrl('iamxxx', 'https://evil.example.com/cory-chase/') === null);
expect('http is refused', parseWebGalleryUrl('iamxxx', `http://www.iamxxx.com/${IAM_CORY_POST}/`) === null);

// --- Parsers ------------------------------------------------------------------------
const basPage = WEB_SOURCES.babesandstars.gallery!.parse(basGalleryHtml('jjlr', '33654', [1, 2, 3]), parseWebGalleryUrl('babesandstars', 'https://www.babesandstars.com/k/kristina-fey/jjlr/')!);
expect('the BabesAndStars set parses', !!basPage);
expect(
  'BabesAndStars: only the full-size sequence, in order',
  JSON.stringify(basPage?.image_urls) ===
    JSON.stringify([1, 2, 3].map((n) => `https://www.babesandstars.com/galleries/33000/33654/0${n}.jpg`)),
);
expect('BabesAndStars: the performer comes from the title, slug-checked', basPage?.performers?.[0]?.id === 'kristina-fey' && basPage?.performers?.[0]?.name === 'Kristina Fey');
const basMeta = WEB_SOURCES.babesandstars.parse(basProfileHtml, parseWebUrl('babesandstars', 'https://www.babesandstars.com/k/kristina-fey/')!);
expect('the BabesAndStars profile parses: name and its sets', basMeta?.name === 'Kristina Fey' && basMeta.galleries.length === 2 && basMeta.galleries[0].url === 'https://www.babesandstars.com/k/kristina-fey/jjlr/');
const iamPage = WEB_SOURCES.iamxxx.gallery!.parse(iamCoryHtml, parseWebGalleryUrl('iamxxx', `https://www.iamxxx.com/${IAM_CORY_POST}/`)!);
expect('the IAmXXX set parses', !!iamPage);
expect('IAmXXX: the set group only, thumbs excluded', !!iamPage && iamPage.image_urls.length === 3 && iamPage.image_urls.every((u) => u.includes('/photos/')));
expect(
  'IAmXXX: performers come from the model chips, both of them',
  JSON.stringify(iamPage?.performers?.map((p) => p.id)) === JSON.stringify(['lily-rader', 'cory-chase']),
);
const iamAnon = WEB_SOURCES.iamxxx.gallery!.parse(iamUnnamedHtml(IAM_UNNAMED_POST, '14000', '14378', [1, 2]), parseWebGalleryUrl('iamxxx', `https://www.iamxxx.com/${IAM_UNNAMED_POST}/`)!);
expect('IAmXXX: a page without chips names no performer', !!iamAnon && iamAnon.performers?.length === 0 && iamAnon.image_urls.length === 2);
const iamMeta = WEB_SOURCES.iamxxx.parse(iamProfileHtml, parseWebUrl('iamxxx', 'https://www.iamxxx.com/cory-chase/')!);
expect('the IAmXXX profile parses: name and its posts', iamMeta?.name === 'Cory Chase' && iamMeta.galleries.length === 1 && iamMeta.galleries[0].url === `https://www.iamxxx.com/${IAM_CORY_POST}/`);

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
const mediaCount = (postId: number) => (db.prepare('SELECT COUNT(*) AS n FROM media WHERE post_id = ?').get(postId) as any).n;

// Seed: a Cory Chase fan page (a name match, never a silent target) and an
// adult creator to receive a set whose page names nobody.
const fan = await call('POST', '/api/creators', { adult: 1, body: { handle: 'corychase.fan.page', display_name: 'Cory Chase', adult: false } });
const eva = await call('POST', '/api/creators', { adult: 1, body: { handle: 'eva-test', display_name: 'Eva Test', adult: true } });
expect('seed creators created', fan.status === 201 && eva.status === 201);
const fanId = fan.j.id as number;
const evaId = eva.j.id as number;

const BAS_URL = 'https://www.babesandstars.com/k/kristina-fey/jjlr/';
const BAS_KEY = 'babesandstars-gallery:kristina-fey--jjlr';

// --- Guards -----------------------------------------------------------------------------
const noPerm = await call('POST', '/api/web-import/preview', { role: 'member', adult: 2, body: { url: BAS_URL } });
expect('preview needs the profiles permission', noPerm.status === 403);
const locked = await call('POST', '/api/web-import/preview', { body: { url: BAS_URL } });
expect('preview needs 18+ unlocked', locked.status === 403);
const badHost = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: 'https://evil.example.com/k/kristina-fey/jjlr/' } });
expect('a non-whitelisted host is refused', badHost.status === 400);
const malformed = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: 'not a url' } });
expect('a malformed URL is refused', malformed.status === 400);
const profilePasted = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: 'https://www.babesandstars.com/k/kristina-fey/' } });
expect('a profile URL pasted as a set is refused', profilePasted.status === 400);

// --- BabesAndStars: preview, confirm, re-import -----------------------------------------
const prev = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: BAS_URL } });
expect('BabesAndStars preview answers', prev.status === 200 && prev.j.source === 'babesandstars' && prev.j.page.image_count === 3 && prev.j.already_post_id === null);
expect('preview names the performer, unlinked', prev.j.performers.length === 1 && prev.j.performers[0].id === 'kristina-fey' && prev.j.performers[0].linked_creator === null);
expect('preview stores nothing', !creatorByHandle('kristina-fey') && !postByKey(BAS_KEY));

const conf = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: BAS_URL } });
expect('confirm imports the set', conf.status === 200 && conf.j.already === false && conf.j.fetched === 3 && conf.j.failed === 0);
const kristina = creatorByHandle('kristina-fey');
expect('the profile was created from the page, as an 18+ profile', !!kristina && kristina.display_name === 'Kristina Fey' && kristina.adult === 1 && conf.j.creator_created === true);
expect('the BabesAndStars link is registered on her', metaOf(kristina.id, 'babesandstars')?.source_id === 'kristina-fey' && conf.j.link === 'attached');
const basPost = postByKey(BAS_KEY);
expect('the set is one post: source, caption, pictures', !!basPost && basPost.id === conf.j.post_id && basPost.creator_id === kristina.id && basPost.source_url === BAS_URL && basPost.caption.includes('Kristina Fey: Passionate') && mediaCount(basPost.id) === 3);

const again = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: BAS_URL } });
expect('a re-import is a no-op pointing at the same post', again.status === 200 && again.j.already === true && again.j.post_id === basPost.id);
const prevAgain = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: BAS_URL } });
expect('the preview now reports the set as imported', prevAgain.j.already_post_id === basPost.id && prevAgain.j.performers[0].linked_creator?.id === kristina.id);

// The per-profile gallery download sees the same keyed post (the set is
// listed on her stored link): the two flows share one dedupe.
const dl = await call('POST', `/api/creators/${kristina.id}/performer/web/gallery/download`, { adult: 1, body: { source: 'babesandstars', url: BAS_URL } });
expect('the profile gallery download agrees the set is already a post', dl.status === 200 && dl.j.already === true && dl.j.post_id === basPost.id);

// A set whose pictures all refuse: no post is created.
const dead = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: 'https://www.babesandstars.com/k/kristina-fey/zzzz/' } });
expect('a set that downloads nothing creates no post', dead.status === 502 && !postByKey('babesandstars-gallery:kristina-fey--zzzz'));

// --- IAmXXX: two performers, a fan-page suggestion, find-or-create -----------------------
const IAM_URL = `https://www.iamxxx.com/${IAM_CORY_POST}/`;
const prevIam = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: IAM_URL } });
expect('IAmXXX preview answers with both performers', prevIam.status === 200 && prevIam.j.performers.length === 2 && prevIam.j.page.image_count === 3);
const coryPrev = (prevIam.j.performers as any[]).find((p) => p.id === 'cory-chase');
expect('the fan page is a suggestion for Cory Chase, not a match', !!coryPrev && coryPrev.linked_creator === null && coryPrev.suggestions.some((s: any) => s.id === fanId));
const confIam = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: IAM_URL, performer_id: 'cory-chase' } });
expect('confirm lands the set on a new canonical Cory Chase profile', confIam.status === 200 && confIam.j.creator_created === true && confIam.j.creator.handle === 'cory-chase');
const cory = creatorByHandle('cory-chase');
expect('the IAmXXX link is registered on her, the fan page untouched', metaOf(cory.id, 'iamxxx')?.source_id === 'cory-chase' && !metaOf(fanId, 'iamxxx') && postByKey(`iamxxx-gallery:${IAM_CORY_POST}`)?.creator_id === cory.id);
expect('her post holds the three stills', mediaCount(confIam.j.post_id) === 3);

// --- IAmXXX: a page naming nobody ---------------------------------------------------------
const ANON_URL = `https://www.iamxxx.com/${IAM_UNNAMED_POST}/`;
const prevAnon = await call('POST', '/api/web-import/preview', { adult: 1, body: { url: ANON_URL, creator_id: evaId } });
expect('the unnamed page previews with an anchor and no performers', prevAnon.status === 200 && prevAnon.j.performers.length === 0 && prevAnon.j.anchor_creator?.id === evaId);
const noPick = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: ANON_URL } });
expect('confirm without a profile to land on is refused', noPick.status === 400);
const confAnon = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: ANON_URL, creator_id: evaId } });
expect('confirm with a hand-picked profile imports onto her, no link invented', confAnon.status === 200 && confAnon.j.link === 'none' && postByKey(`iamxxx-gallery:${IAM_UNNAMED_POST}`)?.creator_id === evaId && !metaOf(evaId, 'iamxxx'));
const ontoFan = await call('POST', '/api/web-import/confirm', { adult: 1, body: { url: `https://www.iamxxx.com/${IAM_UNNAMED2_POST}/`, creator_id: fanId } });
expect('a set can only be imported onto an 18+ profile', ontoFan.status === 400 && !postByKey(`iamxxx-gallery:${IAM_UNNAMED2_POST}`));

console.log(`\n${passed} passed, ${failed} failed`);
srv.close();
stub.close();
process.exit(failed ? 1 : 0);
