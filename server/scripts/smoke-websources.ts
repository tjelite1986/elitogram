/**
 * Smoke: web performer sources batch 1 (IAFD, Boobpedia, AFDB,
 * EuroPornstar). URL validation and the labelled-field parsers run on
 * fixtures modelled on the real Veronica da Souza pages (24 Dec 2026);
 * the route flow runs against local stub servers via the
 * WEBSRC_<KEY>_BASE overrides, so nothing leaves the machine. Covers:
 * preview stores nothing, attach stores one row per source with its own
 * values, sources coexist in priority order, a performer already linked
 * to another creator is refused 409, refresh refetches only its own
 * source, unlink removes only its own row, non-adult profiles refuse.
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'node:http';

let stubPort = 0;

// --- Fixtures (modelled on the real pages, trimmed to the parsed structure) ---

const iafdHtml = () => `<!doctype html><html><head><title>veronica da souza - iafd.com</title></head><body>
<h1>Veronica Da Souza</h1>
<div id="headshot"><img src="https://www.iafd.com/graphics/headshots/veronika_cz_03_f_veronicadasouza_twisty.jpg"></div>
<div class="row"><p>AKA</p></div>
<div><p>Dani</p><p>Denisa</p><p>Denisa K.</p></div>
<div><p>Birthday</p></div><div><p>July 15, 1978</p><p>(48 years old)</p></div>
<div><p>Birthplace</p></div><div><p>Czech Republic</p></div>
<div><p>Gender</p></div><div><p>Woman</p></div>
<div><p>Years Active</p></div><div><p>2001-2015</p></div>
<div><p>Ethnicity</p></div><div><p>Caucasian</p></div>
<div><p>Nationality</p></div><div><p>Czech</p></div>
<div><p>Hair Colors</p></div><div><p>Black/Brown/Blond</p></div>
<div><p>Eye Color</p></div><div><p>Blue</p></div>
<div><p>Height</p></div><div><p>5 feet, 6 inches (168 cm)</p></div>
<div><p>Weight</p></div><div><p>129 lbs (59 kg)</p></div>
<div><p>Measurements</p></div><div><p>34D-26-36</p></div>
<div><p>Tattoos</p></div><div><p>None</p></div>
<div><p>Piercings</p></div><div><p>Left nipple</p></div>
<div><p>Shoe size</p></div><div><p>US 8.5</p></div>
<div><p>Astrology</p></div><div><p>Cancer</p></div>
<div><p>Databases</p></div><div><p><a href="https://www.egafd.com/actresses/gallery/veronika">EGAFD</a></p></div>
<button>Performer Credits (251)</button>
<table id="personal"><tbody>
<tr><td><a href="https://www.iafd.com/title.rme/id=x">1 By Day 120</a></td><td>2002</td><td><a href="/distrib.rme/distrib=6780/ddfnetwork%2ecom.htm">ddfnetwork.com</a></td></tr>
<tr><td><a href="https://www.iafd.com/title.rme/id=y">About Face 3</a></td><td>2006</td><td><a href="/distrib.rme/distrib=1/3rd.htm">3rd Degree</a></td></tr>
<tr><td><a href="https://www.iafd.com/title.rme/id=z">1 By Day 292</a></td><td>2002</td><td><a href="/distrib.rme/distrib=6780/ddfnetwork%2ecom.htm">ddfnetwork.com</a></td></tr>
</tbody></table>
</body></html>`;

const boobHtml = () => `<!doctype html><html><head><title>Veronica da Souza - Boobpedia</title></head><body>
<h1>Veronica da Souza</h1>
<table class="infobox"><tr><th colspan="2"><img src="/wiki/images/thumb/6/67/Veronica_da_Souza.jpg/240px-Veronica_da_Souza.jpg"></th></tr>
<tr><th>Born</th><td>July 15, 1978</td></tr>
<tr><th>Years active</th><td>2001-2024</td></tr>
<tr><th>Ethnicity</th><td>White</td></tr>
<tr><th>Nationality</th><td>Czech</td></tr>
<tr><th>Measurements</th><td>34-26-36in (86-66-91cm)</td></tr>
<tr><th>Bra/cup size</th><td>34D (75D)</td></tr>
<tr><th>Height</th><td>5 ft 6 in (1.68 m)</td></tr>
<tr><th>Weight</th><td>130 lb (59 kg)</td></tr>
<tr><th>Body type</th><td>Slim</td></tr>
<tr><th>Hair color</th><td>Brown</td></tr>
<tr><th>Eye color</th><td>Green</td></tr>
<tr><th>Also known as</th><td>Veronika De Souza, Dani, Denisa</td></tr>
<tr><th>Boobs</th><td>Natural</td></tr>
<tr><th>Pubic hair</th><td>Trimmed</td></tr>
<tr><th>Solo</th><td>Masturbation, Dildo</td></tr>
<tr><th>Boy/girl</th><td>Blowjob, Anal</td></tr></table>
<span style="display:inline-block" title="IMDb"><span typeof="mw:File"><a href="https://www.imdb.com/name/nm1546781" target="_blank"><img alt="IMDb"></a></span></span>
<ul><li><a target="_blank" class="external text" href="https://www.babepedia.com/babe/Veronica_de_Souza?utm_source=boobpedia">Veronica de Souza</a> on <a href="/boobs/Babepedia" title="Babepedia">Babepedia</a></li></ul>
<h2>Partial Filmography</h2>
<table class="wikitable"><tr><th></th><th>Title</th><th>Released</th><th>Company</th><th>Director</th><th>Starring</th><th>Notes</th></tr>
<tr><td>img</td><td>Truly Nice Tits 2</td><td>2003</td><td>DVSX</td><td>Bryan Xin</td><td>Veronica Da Souza</td><td></td></tr>
<tr><td>img</td><td>Big Wet Tits 2</td><td>2004</td><td>Elegant Angel</td><td>Thomas Zupko</td><td>Veronica Da Souza</td><td></td></tr></table>
<p><b>Veronica da Souza</b> (born July 15, 1978 in Prague) is a Czech porn star.</p>
</body></html>`;

const afdbHtml = () => `<!doctype html><html><head><title>Veronica da Souza</title></head><body>
<h1>Veronica da Souza</h1>
<div>Aliases</div><div>Dani</div><div>Denisa</div><div>Denisa K</div>
<div>Blue eyes</div><div>Brunette hair</div>
<div>Origin</div><div>Caucasian</div><div>Czech</div>
<div>Timeline</div><div>Starting Year:</div><div>2003</div>
<div>Date of Birth:</div><div>7/15/1978 (48 years old)</div>
<div>Vendor Links</div><div>AEBN</div>
</body></html>`;

const epsHtml = () => `<!doctype html><html><head><title>Veronica Da Souza Porn Galleries at Europornstar.com</title></head><body>
<div>Rating:</div><div>Also Named:</div><div>Denisa, Denisa K, Veronika De Souza, Kathy</div>
<div>Nationality: Czech</div><div>Birth date: 15 July 1978</div>
<div>Natural Tits: Yes</div><div>Hardcore Scenes: Yes</div><div>Model Status: Inactive</div>
<div>Measurements: 34D-26-36</div>
<p>Blue eyes and big tits make Veronica Da Souza a highly desirable Czech pornstar and that has been the case since she broke into the business in 2002. Any girl can get a gig like this but it takes a true talent to stick around for as long as she has.</p>
<img src="Veronica-Da-Souza.jpg"><img src="t/Veronica-Da-Souza1.jpg"><img src="t/Veronica-Da-Souza2.jpg">
</body></html>`;

// Babepedia, modelled on the real Lauren Louise page (26 Dec 2026): the
// Biography grid, About text, Galleries, Photos and the Links table.
const babeHtml = (name = 'Lauren_Louise') => `<!doctype html><html><head><title>Lauren Louise - Babepedia</title>
<link href='https://www.babepedia.com/babe/${name}' rel='canonical' /></head><body>
<h2>Recommended</h2><h1 id="babename">Lauren Louise</h1>
<div class="info-grid">
<div class="info-item"><span class="label">Born:</span> <span class="value">Wednesday <a href='/birthdays/22-05'>22nd of May</a> <a href='/born-in-the-year/1996'>1996</a></span> </div>
<div class="info-item"><span class="label">Years active:</span> <span class="value">2015-present (started around 19 years old; 11 years active)</span> </div>
<div class="info-item"><span class="label">Birthplace:</span> <span class="value"><a href="/x">Derbyshire, England</a>, <a href="/y">United Kingdom</a> <a class="countryrank" href="/z">(#582)</a></span> </div>
<div class="info-item"><span class="label">Nationality:</span> <span class="value"><span class="fi fi-gb"></span> (British)</span> </div>
<div class="info-item"><span class="label">Professions:</span> <span class="value"><a href='/a'>Adult Model</a>, <a href='/b'>Glamour Model</a>, Influencer</span> </div>
<div class="info-item"><span class="label">Height:</span> <span class="value">5'7" (or 170 cm)</span> </div>
<div class="info-item"><span class="label">Weight:</span> <span class="value">128 lbs (or 58 kg)</span> </div>
<div class="info-item"><span class="label">Measurements:</span> <span class="value">34&ndash;28&ndash;34 (<span title="Bust, waist, and hips in inches">B&ndash;W&ndash;H</span>) &middot; <span title="ratio">WHR</span> 0.82</span> </div>
<div class="info-item"><span class="label">Bra/cup size:</span> <span class="value">34D <small><a href="#" id="showcupconversions">show conversions</a></small><span id="cupconversions" style="display:none"> - UK: 34D, EU: 75D</span></span> </div>
<div class="info-item"><span class="label">Boobs:</span> <span class="value"><a href='/f'>Fake/Enhanced</a></span> </div>
<div class="info-item"><span class="label">Piercings:</span> <span class="value">Navel</span> </div>
</div>
<h2>About Lauren Louise</h2> <p id="biotext">Lauren Louise from Derbyshire has posed for many sets.<br /> <br /> As of May 2024 she has 162,000 followers.</p>
<h2>Lauren Louise Galleries</h2><div id="thumbs" class="thumbsblock">
<div class="thumbshot"><a href="/gallery/Lauren_Louise/383958"><img alt="Set one" data-src="/galleries-thumbs/BIM-One/009.jpg" class="thumbimg lazy" width=200 height=300><span class="thumbtext">Set one on the sofa</span></a></div><div class="thumbshot"><a href="/gallery/Lauren_Louise/383670"><img alt="Set two" data-src="/galleries-thumbs/BIM-Two/002.jpg" class="thumbimg lazy" width=200 height=300><span class="thumbtext">Set two in the bedroom</span></a></div></div>
<a href="/pics/Lauren%20Louise.jpg" class=img rel=gallery><img src="/pics/Lauren%20Louise_thumb.jpg"></a>
<h2>Lauren Louise Photos <small>(Uploaded By Our Users)</small></h2><div class="gallery useruploads2"><div class="thumbnail"><a href="/user-uploads/Lauren Louise10.jpg" class="img" rel="gallery"><img data-src="/user-uploads-thumbs/Lauren%20Louise10_thumb.jpg" class="lazy"></a></div></div>
<h2>Lauren Louise Links</h2> <div class="linkstable"><table><tbody>
<tr><td class="firstcol"><img data-src="/badges/onlyallsites.png"></td><td class="secondcol"><a class=outlink href='https://www.oascash.com/fhg/one/?id=2036572' target=_blank rel='nofollow noopener'>Only-Secretaries Lauren Louise in a grey minidress</a></td><td class='fourthcol'>2026-07-30</td></tr>
<tr class="alt"><td class="firstcol"><img data-src="/badges/art-lingerie.png"></td><td class="secondcol"><a class=outlink href='https://www.oascash.com/fhg/two/?id=2036572' target=_blank rel='nofollow noopener'>Art-Lingerie Lauren Louise teasing</a></td><td class='fourthcol'>2026-07-30</td></tr>
</tbody></table></div>
<h2>More Like Lauren Louise</h2><div class="thumbshot"><a href="/babe/Tamsin_K"> <img class="thumbimg lazy" data-src="/pics/Tamsin K_thumb3.jpg" alt="Tamsin K"></a> <span class="thumbtext"><a href="/babe/Tamsin_K">Tamsin K</a></span></div>
</body></html>`;

const tiktokHtml = () => `<!doctype html><html><head><title>TikTok</title></head><body>
<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
  __DEFAULT_SCOPE__: {
    'webapp.user-detail': {
      userInfo: {
        user: { uniqueId: 'miss_laurenlouise', nickname: 'Lauren L', signature: 'Instagram @laurenlouise_model\nTwitter @laurenlouise228', verified: false, bioLink: { link: 'linktr.ee/laurenlouise' } },
        stats: { followerCount: 4445, heartCount: 32000, videoCount: 140 },
      },
    },
  },
})}</script></body></html>`;

const epsGalleriesHtml = () => `<!doctype html><html><head><title>Mila Azul Nude Galleries at Europornstar.com</title></head><body>
<div class="parameter-row"><span>Also Named:</span> <strong>?</strong></div>
<div class="parameter-row"><span>Nationality:</span> <strong>Ukrainian</strong></div>
<div class="parameter-row"><span>Birth date:</span> <strong>?</strong></div>
<div class="block-galleries"><div class="headline"><h2>Galleries</h2></div><div class="list-models">
<a href="/MAG/MA-SY/" target="_blank" class="model"> <img src="/MAG/MA-SY/thumbs/MA-SY3.jpg" width="133" height="200" alt="x"> <span>Smoke eyes</span> </a>
<a href="http://galleries.payserve.com/1/24333/62037/index.html" rel="nofollow" target="_blank" class="model"> <img src="MA-cst.jpg" width="133" height="200" alt="y"> <span>Beautiful</span> </a>
</div></div></body></html>`;

const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  res.setHeader('content-type', 'text/html');
  if (url.pathname.startsWith('/person.rme/')) return res.end(iafdHtml());
  if (url.pathname.startsWith('/boobs/')) return res.end(boobHtml());
  if (url.pathname.startsWith('/actor/')) return res.end(afdbHtml());
  if (url.pathname === '/Veronica-Da-Souza/') return res.end(epsHtml());
  if (url.pathname === '/Mila-Azul/') return res.end(epsGalleriesHtml());
  if (url.pathname === '/@miss_laurenlouise') return res.end(tiktokHtml());
  if (url.pathname.startsWith('/babe/')) {
    // The real site answers a server request with a bot challenge.
    res.statusCode = 403;
    return res.end('<title>Just a moment...</title>');
  }
  res.statusCode = 404;
  res.end('nope');
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
stubPort = (stub.address() as any).port;
for (const key of ['IAFD', 'BOOBPEDIA', 'AFDB', 'EUROPORNSTAR', 'BABEPEDIA', 'TIKTOK']) process.env[`WEBSRC_${key}_BASE`] = `http://127.0.0.1:${stubPort}`;

const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { media } = await import('../routes/media.js');
const { setAdultUnlock } = await import('../auth.js');
const { parseWebUrl, parseSavedPage, WEB_SOURCES } = await import('../websources.js');

let failed = 0;
let passed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (ok) passed++;
  else failed++;
};

// --- URL validation -------------------------------------------------------------
expect('an IAFD id URL validates', parseWebUrl('iafd', 'https://www.iafd.com/person.rme/id=79e44749-6f3a-4e3b-a889-5b363d54dc30')?.id === '79e44749-6f3a-4e3b-a889-5b363d54dc30');
expect('an IAFD perfid URL validates', parseWebUrl('iafd', 'https://www.iafd.com/person.rme/perfid=veronika_cz')?.id === 'veronika_cz');
expect('an IAFD perfid URL with a /gender=f suffix (the form ThePornDB stores) validates', parseWebUrl('iafd', 'https://www.iafd.com/person.rme/perfid=Veronika_Cz_03/gender=f')?.id === 'veronika_cz_03');
expect('an IAFD search URL is refused', parseWebUrl('iafd', 'https://www.iafd.com/results.asp?searchtype=comprehensive&searchstring=veronica') === null);
expect('a Boobpedia URL validates', parseWebUrl('boobpedia', 'https://www.boobpedia.com/boobs/Veronica_da_Souza')?.id === 'Veronica_da_Souza');
expect('a Boobpedia category URL is refused', parseWebUrl('boobpedia', 'https://www.boobpedia.com/boobs/Category:Czech') === null);
expect('an AFDB URL validates with the numeric id', parseWebUrl('afdb', 'https://www.adultfilmdatabase.com/actor/veronica-da-souza-34857/')?.id === '34857');
expect('an AFDB video URL is refused', parseWebUrl('afdb', 'https://www.adultfilmdatabase.com/video/123/some-title/') === null);
expect('a EuroPornstar URL validates', parseWebUrl('europornstar', 'https://www.europornstar.com/Veronica-Da-Souza/')?.id === 'veronica-da-souza');
expect('http is refused', parseWebUrl('iafd', 'http://www.iafd.com/person.rme/id=79e44749-6f3a-4e3b-a889-5b363d54dc30') === null);
expect('another host is refused', parseWebUrl('iafd', 'https://evil.example.com/person.rme/id=79e44749-6f3a-4e3b-a889-5b363d54dc30') === null);
expect('a URL for the wrong source is refused', parseWebUrl('boobpedia', 'https://www.iafd.com/person.rme/id=79e44749-6f3a-4e3b-a889-5b363d54dc30') === null);
expect('an unknown source is refused', parseWebUrl('nope', 'https://www.iafd.com/person.rme/id=79e44749-6f3a-4e3b-a889-5b363d54dc30') === null);

// --- Parsers ----------------------------------------------------------------------
const iafdMeta = WEB_SOURCES.iafd.parse(iafdHtml(), parseWebUrl('iafd', 'https://www.iafd.com/person.rme/id=79e44749-6f3a-4e3b-a889-5b363d54dc30')!);
expect('the IAFD fixture parses', !!iafdMeta);
expect('IAFD name/born/birthplace/nationality', iafdMeta?.name === 'Veronica Da Souza' && iafdMeta?.born === '1978-07-15' && iafdMeta?.birthplace === 'Czech Republic' && iafdMeta?.nationality === 'Czech');
expect('IAFD aliases and extras', !!iafdMeta && iafdMeta.aliases.includes('Denisa K.') && iafdMeta.extras.measurements === '34D-26-36' && iafdMeta.extras.eye === 'Blue' && iafdMeta.extras.years_active === '2001-2015');
expect('IAFD headshot is the image', iafdMeta?.image_url?.includes('/graphics/headshots/') ?? false);
expect('IAFD tattoos/piercings/astrology/shoe size are parsed', iafdMeta?.extras.tattoos === 'None' && iafdMeta?.extras.piercings === 'Left nipple' && iafdMeta?.extras.astrology === 'Cancer' && iafdMeta?.extras.shoe_size === 'US 8.5');
expect('IAFD credits count and distributor studios are parsed', iafdMeta?.extras.credits === '251' && JSON.stringify(iafdMeta?.studios) === JSON.stringify(['ddfnetwork.com', '3rd Degree']));
expect('IAFD database links land in sites', iafdMeta?.sites.some((x) => x.name === 'EGAFD') ?? false);
const boobMeta = WEB_SOURCES.boobpedia.parse(boobHtml(), parseWebUrl('boobpedia', 'https://www.boobpedia.com/boobs/Veronica_da_Souza')!);
expect('the Boobpedia fixture parses', !!boobMeta);
expect('Boobpedia born/birthplace from the intro line', boobMeta?.born === '1978-07-15' && boobMeta?.birthplace === 'Prague');
expect('Boobpedia cupsize and full-size portrait', boobMeta?.extras.cupsize === '34D (75D)' && boobMeta?.image_url === 'https://www.boobpedia.com/wiki/images/6/67/Veronica_da_Souza.jpg');
expect('Boobpedia aliases, breasts and pubic hair are parsed', JSON.stringify(boobMeta?.aliases) === JSON.stringify(['Veronika De Souza', 'Dani', 'Denisa']) && boobMeta?.extras.breasts === 'Natural' && boobMeta?.extras.pubic_hair === 'Trimmed');
expect('Boobpedia performances land in activities', boobMeta?.extras.activities === 'Masturbation, Dildo, Blowjob, Anal');
expect('Boobpedia icon and link-list sites are parsed, tracking parameters dropped', (boobMeta?.sites.some((x) => x.name === 'IMDb' && x.url.includes('nm1546781')) ?? false) && (boobMeta?.sites.some((x) => x.name === 'Babepedia' && x.url === 'https://www.babepedia.com/babe/Veronica_de_Souza') ?? false));
expect('Boobpedia filmography companies land in studios', JSON.stringify(boobMeta?.studios) === JSON.stringify(['DVSX', 'Elegant Angel']));
const afdbMeta = WEB_SOURCES.afdb.parse(afdbHtml(), parseWebUrl('afdb', 'https://www.adultfilmdatabase.com/actor/veronica-da-souza-34857/')!);
expect('the AFDB fixture parses', !!afdbMeta);
expect('AFDB numeric date converts, origin splits ethnicity/nationality', afdbMeta?.born === '1978-07-15' && afdbMeta?.extras.ethnicity === 'Caucasian' && afdbMeta?.nationality === 'Czech');
expect('AFDB aliases stop before the feature tags', !!afdbMeta && afdbMeta.aliases.join(',') === 'Dani,Denisa,Denisa K' && afdbMeta.extras.eye === 'Blue' && afdbMeta.extras.hair === 'Brunette');
const epsMeta = WEB_SOURCES.europornstar.parse(epsHtml(), parseWebUrl('europornstar', 'https://www.europornstar.com/Veronica-Da-Souza/')!);
expect('the EuroPornstar fixture parses', !!epsMeta);
expect('EPS born/nationality/aliases/bio/images', epsMeta?.born === '1978-07-15' && epsMeta?.nationality === 'Czech' && epsMeta?.aliases.includes('Kathy') && !!epsMeta?.bio && epsMeta.image_urls.length === 3 && epsMeta.extras.breasts === 'Natural');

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
const veronicaC = seed('veronica.w', 1, '');
const otherC = seed('other.w', 1, 'Other');
const plainC = seed('plain.w', 0, 'Plain');
const rowsOf = (id: number) => db.prepare('SELECT * FROM creator_performer_meta WHERE creator_id = ?').all(id) as any[];

const IAFD_URL = 'https://www.iafd.com/person.rme/id=79e44749-6f3a-4e3b-a889-5b363d54dc30';
const BOOB_URL = 'https://www.boobpedia.com/boobs/Veronica_da_Souza';
const AFDB_URL = 'https://www.adultfilmdatabase.com/actor/veronica-da-souza-34857/';
const EPS_URL = 'https://www.europornstar.com/Veronica-Da-Souza/';

const badSource = await call('POST', `/api/creators/${veronicaC}/performer/web/preview`, { adult: 1, body: { source: 'nope', url: IAFD_URL } });
expect('an unknown source preview is refused 400', badSource.status === 400);
const wrongUrl = await call('POST', `/api/creators/${veronicaC}/performer/web/preview`, { adult: 1, body: { source: 'iafd', url: BOOB_URL } });
expect('a URL for another source is refused 400', wrongUrl.status === 400);
const plainPreview = await call('POST', `/api/creators/${plainC}/performer/web/preview`, { adult: 1, body: { source: 'iafd', url: IAFD_URL } });
expect('a preview for a non-adult profile is refused 400', plainPreview.status === 400);
const preview = await call('POST', `/api/creators/${veronicaC}/performer/web/preview`, { adult: 1, body: { source: 'iafd', url: IAFD_URL } });
expect('the IAFD preview answers the parsed candidate', preview.status === 200 && preview.j?.candidate?.name === 'Veronica Da Souza' && preview.j?.candidate?.born === '1978-07-15');
expect('the preview wrote nothing', rowsOf(veronicaC).length === 0);

const attachIafd = await call('POST', `/api/creators/${veronicaC}/performer/web`, { adult: 1, body: { source: 'iafd', url: IAFD_URL } });
expect('attaching IAFD answers 200', attachIafd.status === 200);
const iafdRow = rowsOf(veronicaC).find((r) => r.source === 'iafd');
expect('the IAFD row is stored under its own source and legacy key', !!iafdRow && iafdRow.source_id === '79e44749-6f3a-4e3b-a889-5b363d54dc30' && iafdRow.tpdb_id === 'iafd:79e44749-6f3a-4e3b-a889-5b363d54dc30' && iafdRow.born === '1978-07-15');
expect('the empty display_name was filled from IAFD', (db.prepare('SELECT display_name FROM creators WHERE id = ?').get(veronicaC) as any)?.display_name === 'Veronica Da Souza');
const dup = await call('POST', `/api/creators/${otherC}/performer/web`, { adult: 1, body: { source: 'iafd', url: IAFD_URL } });
expect('linking the same IAFD performer to a second creator is refused 409', dup.status === 409);

const attachBoob = await call('POST', `/api/creators/${veronicaC}/performer/web`, { adult: 1, body: { source: 'boobpedia', url: BOOB_URL } });
expect('attaching Boobpedia next to IAFD answers 200', attachBoob.status === 200 && rowsOf(veronicaC).length === 2);
const attachAfdb = await call('POST', `/api/creators/${veronicaC}/performer/web`, { adult: 1, body: { source: 'afdb', url: AFDB_URL } });
const attachEps = await call('POST', `/api/creators/${veronicaC}/performer/web`, { adult: 1, body: { source: 'europornstar', url: EPS_URL } });
expect('attaching AFDB and EuroPornstar answers 200', attachAfdb.status === 200 && attachEps.status === 200 && rowsOf(veronicaC).length === 4);
expect("each source keeps its own birthplace (IAFD's country, Boobpedia's city)", rowsOf(veronicaC).find((r) => r.source === 'iafd')?.birthplace === 'Czech Republic' && rowsOf(veronicaC).find((r) => r.source === 'boobpedia')?.birthplace === 'Prague');

const view = await call('GET', `/api/creators/veronica.w`, { adult: 1 });
const order = (view.j?.performers ?? []).map((p: any) => p.source);
expect('the profile lists sources in priority order', JSON.stringify(order) === JSON.stringify(['iafd', 'boobpedia', 'afdb', 'europornstar']));
expect('the primary performer is the highest-priority source', view.j?.performer?.source === 'iafd' && String(view.j?.performer?.url || '').includes('iafd.com/person.rme/id='));

const refresh = await call('POST', `/api/creators/${veronicaC}/performer/refresh`, { adult: 1, body: { source: 'boobpedia' } });
expect('refreshing Boobpedia answers 200 and touches only its row', refresh.status === 200 && rowsOf(veronicaC).length === 4 && rowsOf(veronicaC).find((r) => r.source === 'boobpedia')?.birthplace === 'Prague');
const unlink = await call('DELETE', `/api/creators/${veronicaC}/performer?source=afdb`, { adult: 1 });
expect('unlinking AFDB removes only its row', unlink.status === 200 && rowsOf(veronicaC).length === 3 && !rowsOf(veronicaC).some((r) => r.source === 'afdb'));
const badRefresh = await call('POST', `/api/creators/${veronicaC}/performer/refresh`, { adult: 1, body: { source: 'afdb' } });
expect('refreshing an unlinked source is refused 404', badRefresh.status === 404);

// --- Babepedia (saved page), TikTok, galleries -----------------------------------
const BABE_URL = 'https://www.babepedia.com/babe/Lauren_Louise';
const TIKTOK_URL = 'https://www.tiktok.com/@Miss_laurenlouise';
expect('a Babepedia URL validates', parseWebUrl('babepedia', BABE_URL)?.id === 'Lauren_Louise');
expect('a Babepedia gallery URL is refused', parseWebUrl('babepedia', 'https://www.babepedia.com/gallery/Lauren_Louise/383958') === null);
expect('a TikTok profile URL validates, lowercased', parseWebUrl('tiktok', TIKTOK_URL)?.url === 'https://www.tiktok.com/@miss_laurenlouise');
expect('a TikTok video URL is refused', parseWebUrl('tiktok', 'https://www.tiktok.com/@miss_laurenlouise/video/123') === null);
const babe = parseSavedPage('babepedia', BABE_URL, babeHtml());
expect('Babepedia: name, exact birth date and birthplace', babe.name === 'Lauren Louise' && babe.born === '1996-05-22' && babe.birthplace === 'Derbyshire, England, United Kingdom' && babe.nationality === 'British');
expect('Babepedia: body facts in metric and plain form', babe.extras.height === '170 cm' && babe.extras.weight === '58 kg' && babe.extras.measurements === '34-28-34' && babe.extras.cupsize === '34D' && babe.extras.breasts === 'Enhanced' && babe.extras.years_active === '2015-present' && babe.extras.professions === 'Adult Model, Glamour Model, Influencer');
expect('Babepedia: biography text', !!babe.bio && babe.bio.startsWith('Lauren Louise from Derbyshire') && babe.bio.includes('162,000 followers'));
expect('Babepedia: galleries are her picture sets only, with thumbnails', babe.galleries.length === 2 && babe.galleries[0].url === 'https://www.babepedia.com/gallery/Lauren_Louise/383958' && babe.galleries[0].title === 'Set one on the sofa' && babe.galleries[0].thumb === 'https://www.babepedia.com/galleries-thumbs/BIM-One/009.jpg');
expect('Babepedia: photos list the profile picture first, then user uploads', JSON.stringify(babe.image_urls) === JSON.stringify(['https://www.babepedia.com/pics/Lauren%20Louise.jpg', 'https://www.babepedia.com/user-uploads/Lauren%20Louise10.jpg']));
expect('Babepedia: websites come from the links table', babe.sites.length === 2 && babe.sites[1].name === 'Art-Lingerie Lauren Louise teasing' && babe.sites[1].url === 'https://www.oascash.com/fhg/two/?id=2036572');
// A browser-saved page writes its links absolute and its attributes quoted.
const babeSaved = parseSavedPage('babepedia', BABE_URL, babeHtml().replace(/href="\//g, 'href="https://www.babepedia.com/').replace(/class=img/g, 'class="img"'));
expect('Babepedia: a browser-saved page (absolute links) gives the same galleries and photos', babeSaved.galleries.length === 2 && JSON.stringify(babeSaved.image_urls) === JSON.stringify(babe.image_urls) && babeSaved.sites.length === 2);
let otherPage = '';
try {
  parseSavedPage('babepedia', BABE_URL, babeHtml('Someone_Else'));
} catch (e: any) {
  otherPage = String(e?.message);
}
expect("a saved page of another profile is refused", /not the Babepedia page/.test(otherPage));
let notSaved = '';
try {
  parseSavedPage('iafd', IAFD_URL, iafdHtml());
} catch (e: any) {
  notSaved = String(e?.message);
}
expect('a source that is fetched directly takes no saved page', /fetched directly/.test(notSaved));

const laurenC = seed('lauren.w', 1, '');
const babeBlocked = await call('POST', `/api/creators/${laurenC}/performer/web/preview`, { adult: 1, body: { source: 'babepedia', url: BABE_URL } });
expect('a Babepedia preview without a saved page answers 409 and asks for one', babeBlocked.status === 409 && /save the page/.test(babeBlocked.j?.error ?? ''));
const babePreview = await call('POST', `/api/creators/${laurenC}/performer/web/preview`, { adult: 1, body: { source: 'babepedia', url: BABE_URL, html: babeHtml() } });
expect('a Babepedia preview from the saved page answers the candidate', babePreview.status === 200 && babePreview.j?.candidate?.name === 'Lauren Louise' && babePreview.j?.candidate?.galleries === 2 && babePreview.j?.candidate?.sites === 2 && rowsOf(laurenC).length === 0);
const babeWrong = await call('POST', `/api/creators/${laurenC}/performer/web`, { adult: 1, body: { source: 'babepedia', url: BABE_URL, html: babeHtml('Someone_Else') } });
expect("attaching another profile's saved page is refused and stores nothing", babeWrong.status === 502 && rowsOf(laurenC).length === 0);
const babeAttach = await call('POST', `/api/creators/${laurenC}/performer/web`, { adult: 1, body: { source: 'babepedia', url: BABE_URL, html: babeHtml() } });
expect('attaching Babepedia from the saved page answers 200', babeAttach.status === 200 && rowsOf(laurenC).length === 1 && rowsOf(laurenC)[0].source_id === 'Lauren_Louise' && rowsOf(laurenC)[0].born === '1996-05-22');
const tiktokAttach = await call('POST', `/api/creators/${laurenC}/performer/web`, { adult: 1, body: { source: 'tiktok', url: TIKTOK_URL } });
const tiktokRow = rowsOf(laurenC).find((r) => r.source === 'tiktok');
expect('attaching TikTok stores the handle, bio and counts', tiktokAttach.status === 200 && tiktokRow?.source_id === 'miss_laurenlouise' && tiktokRow?.name === 'Lauren L' && String(tiktokRow?.bio).includes('@laurenlouise_model') && JSON.parse(tiktokRow.extras).followers === '4445');
const laurenView = await call('GET', `/api/creators/lauren.w`, { adult: 1 });
const babeP = (laurenView.j?.performers ?? []).find((p: any) => p.source === 'babepedia');
const tiktokP = (laurenView.j?.performers ?? []).find((p: any) => p.source === 'tiktok');
expect('the profile carries Babepedia galleries, websites and the saved-page flag', babeP?.galleries?.length === 2 && babeP?.sites?.length === 2 && babeP?.saved_page === true && babeP?.url === BABE_URL);
expect('the profile carries TikTok as its own source with its bio link', tiktokP?.source === 'tiktok' && tiktokP?.saved_page === false && tiktokP?.sites?.[0]?.url === 'https://linktr.ee/laurenlouise' && tiktokP?.galleries?.length === 0);
const babeRefreshBare = await call('POST', `/api/creators/${laurenC}/performer/refresh`, { adult: 1, body: { source: 'babepedia' } });
expect('refreshing Babepedia without a saved page answers 409 and keeps the row', babeRefreshBare.status === 409 && rowsOf(laurenC).length === 2);
const babeRefresh = await call('POST', `/api/creators/${laurenC}/performer/refresh`, { adult: 1, body: { source: 'babepedia', html: babeHtml() } });
expect('refreshing Babepedia from a saved page answers 200', babeRefresh.status === 200 && rowsOf(laurenC).length === 2);
const milaC = seed('mila.w', 1, '');
const epsG = await call('POST', `/api/creators/${milaC}/performer/web`, { adult: 1, body: { source: 'europornstar', url: 'https://www.europornstar.com/Mila-Azul/' } });
const milaView = await call('GET', `/api/creators/mila.w`, { adult: 1 });
const milaP = milaView.j?.performers?.[0];
expect('EuroPornstar: a "Nude Galleries" page parses and its galleries are stored', epsG.status === 200 && milaP?.name === 'Mila Azul' && milaP?.galleries?.length === 2 && milaP.galleries[0].url === 'https://www.europornstar.com/MAG/MA-SY/' && milaP.galleries[1].url === 'http://galleries.payserve.com/1/24333/62037/index.html');
expect('EuroPornstar: a "?" field is not stored as a value', milaP?.aliases?.length === 0 && !milaP?.extras?.born_text);

const imgLocked = await call('GET', `/api/performers/img?u=${encodeURIComponent('https://www.iafd.com/graphics/headshots/x.jpg')}`);
expect('the candidate image proxy refuses a locked session 403', imgLocked.status === 403);
const imgBadHost = await call('GET', `/api/performers/img?u=${encodeURIComponent('https://evil.example.com/x.jpg')}`, { adult: 1 });
expect('the candidate image proxy refuses other hosts 400', imgBadHost.status === 400);
const imgHttp = await call('GET', `/api/performers/img?u=${encodeURIComponent('http://www.iafd.com/graphics/headshots/x.jpg')}`, { adult: 1 });
expect('the candidate image proxy refuses http 400', imgHttp.status === 400);

console.log(`\n${passed} PASS, ${failed} FAIL`);
srv.close();
stub.close();
process.exit(failed ? 1 : 0);
