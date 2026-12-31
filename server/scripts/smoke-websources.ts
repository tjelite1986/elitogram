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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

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

// The second EuroPornstar shape: the profile is a page inside the folder.
const epsFileHtml = () => `<!doctype html><html><head><title>July Saint Free Galleries at Europornstar.com</title></head><body>
<img src="July-Saint.jpg" width="240" height="360" alt="July Saint">
<div class="parameter-row"><span>Also Named:</span> <strong>Diana G, Mira</strong></div>
<div class="parameter-row"><span>Nationality:</span> <strong>Latvian</strong></div>
<div class="parameter-row"><span>Birth date:</span> <strong>05 May 1990</strong></div>
<div class="list-pics"><a href="July-Saint1.jpg"><img src="t/July-Saint1.jpg" alt="x"></a></div>
<div class="block-galleries"><div class="headline"><h2>Galleries</h2></div><div class="list-models">
<a href="http://access.met-art.com/track/181.MA.1.2.5.73836.0/" rel="nofollow" target="_blank" class="model">
 <img src="JS-Adestra.jpg" width="133" height="200" alt="x"> <span>Adestra</span> </a>
</div></div>
<div class="block-availables"><div class="headline"><h2>Available In The Web</h2></div><div class="list-availables">
<a href="/XXX/M-A/" rel="nofollow" target="_blank"> <strong>Met-Art.com</strong> <span>as Diana G</span> <em>solo</em> </a>
<a href="/XXX/KPC/" rel="nofollow" target="_blank"> <strong>KarupsPC.com</strong> <span>as July Saint</span> <em>solo, toys</em> </a>
</div></div></body></html>`;

const ptgHtml = () => `<!doctype html><html><head><title>July Saint from Latvia on PornTeenGirl.com</title></head><body>
<ul><li><a href="https://join.example.com/track/other" target="_blank" class="screenshot guest" rel="/images/scenes/full_thumbs/202612/1.jpg"><img src="/images/scenes/full_thumbs/202612/1.jpg"></a>
<div><span>2026-12-26</span> <span>someoneelse</span></div></li></ul>
<div id="global"><section> <header>Details of July Saint</header> <div class="model-detail">
<div class="model-detail-img guest"> <img src="/images/models/full/201108/02409.jpg" alt="July Saint"> <span>Copyrighted by karupspc</span> </div>
<div class="model-detail-info">
<span style="color:#506173;"><plop style="color:#000;">Origin: </plop>Latvia <img src="/images/countries/Latvia.gif" alt="From Latvia"></span>
<span style="color:#506173;"><plop style="color:#000;">Debut year: </plop>2010</span>
<span style="color:#506173;"><plop style="color:#000;">Breast: </plop>Small</span>
<span style="color:#506173;"><plop style="color:#000;">Birthday: </plop>1990-?-?</span>
<span style="color:#506173;"><plop style="color:#000;">Hair Color: </plop>Brown</span>
<span>Agency: <a class="agency" href="https://julmodels.com/model/1/" title="Julmodels" target="_blank"><img src="/images/agencies/Julmodels.jpg" alt="Julmodels"/></a></span>
<span style="color:#e0fcff;"><plop style="color:#000;">Tattoos:</plop> <div class="tattoo">
<a href="/images/tattoos/july-saint/801.jpg" alt="Tattoo on upper back" title="Tattoo on upper back" class="highslide" onclick="return hs.expand(this)"><img src="/images/tattoos/july-saint/801.jpg"/></a></div></span>
<span style="color:#506173;"><plop style="color:#000;">Piercings: </plop></span>
<span style="color:#506173;"><plop style="color:#000;">Alias:</span>
<div uk-dropdown>
 ,Diana G,July
Saint,Mira </div>
<span style="color:#506173;"><plop style="color:#000;">Socials: </plop><a href="https://twitter.com/julysaint?aff=ABC" target="_blank"> <img src="/images/various/socials/twitter.png" alt="twitter" title="twitter"> </a></span>
</div>
<div class="model-detail-meter meter-BG"><span>SOLO / LESBIAN / BLOWJOB / BG / ANAL</span></div>
<section class="model-detail-websites"> <header>Websites</header> <ul class="websites-list">
<li> <a href="/out/metart" rel="nofollow noopener" target="_blank"><span style="color:#9d7f90;">metart</span></a> <span style="color:#3cb371;">Diana G</span> <span style="color:#0066CC;">Solo</span> </li>
<li> <a href="/out/n-timate" rel="nofollow noopener" target="_blank"><span style="color:#9d7f90;">n-timate</span></a> <span style="color:#3cb371;">Mira</span> <span style="color:#0066CC;">Lez,BG</span> </li>
<li> <a href="/out/showybeauty" rel="nofollow noopener" target="_blank"><span style="color:#9d7f90;">showybeauty</span></a> <span style="color:#3cb371;"></span> <span style="color:#0066CC;">Solo</span> </li>
</ul> </section></div></section>
<section> <header>July Saint scene list</header> <ul id="scenesContainer">
<li> <a href="http://fhg.met-art.com/2015-06-04/ADESTRA/?PA=1" target="_blank" class="screenshot guest"
 rel="/images/scenes/full_thumbs/201506/45329.jpg" loading="lazy"> <img src="/images/scenes/full_thumbs/201506/45329.jpg" alt="metart scene"> </a>
<div class="badges"><span class="scene-models-list"><ul><li><a href="/model/july-saint.html" class="screenshot" rel="/images/models/faces/201108/02409.jpg">July Saint (Solo)</a></li></ul></span>
<div> <span>2015-06-05</span> <span>metart</span> </div></div> </li>
<li> <a href="http://fhg.example.com/undated/" target="_blank" class="screenshot guest" rel="/images/scenes/full_thumbs/201501/1.jpg"> <img src="/images/scenes/full_thumbs/201501/1.jpg"> </a> </li>
<li> <a href="http://fhg.thelifeerotic.com/2014-12-30/X/?PA=1" target="_blank" class="screenshot guest" rel="/images/scenes/full_thumbs/201412/41626.jpg"> <img src="/images/scenes/full_thumbs/201412/41626.jpg"> </a>
<div class="badges"><div> <span>2014-12-31</span> <span>thelifeerotic</span> </div></div> </li>
</ul></section></div></body></html>`;

const ebiHtml = () => `<!doctype html><html><head><title>Eurobabeindex - Diana G</title></head><body>
<div id="banner"><h1>A l&aacute;ny sz&eacute;p!</h1></div>
<div id="threecolumns"><div id="baberight"><div id="babeimg">
<img src="/sbandoindex/girls/dianag_p2.jpg" name="babeimg" onClick="rotate(1)"></div>
<div id="babegal"> <h1>GALLERIES</h1>
<div class="tgpthumb"><a href="http://hosted.femjoy.com/galleries/115188/?affid=1" target="_blank"><img src="/tgp/shadows/gal10156.jpg"></a><br/><a href="http://hosted.femjoy.com/galleries/115188/?affid=1">femjoy</a></div>
<div class="tgpthumb"><a href="http://fhg.met-art.com/2012-08-23/Tharos/?PA=1" target="_blank"><img src="/tgp/shadows/gal10158.jpg"></a><br/><a href="http://fhg.met-art.com/2012-08-23/Tharos/?PA=1">met-art</a></div>
</div></div> <!-- baberight -->
<div id="babeinfo"> <div class="babeheader"> <span class="babeid">
<a href="/modules/search.py?what=Search%20Country&text=lv"><img src="/sbandoindex/tools/lv.gif" border="0" alt="Latvia" title="Latvia (click for more)"></a>
2011
</span> <span class="babename">DIANA G</span> </div>
<h2>ALSO KNOWN AS</h2>
<ul><li> Diala, July Saint, Mira B </li></ul>
<h2>INFO</h2>
<table>
<tr><td> <a href="http://www.adultdvdempire.com/1/diana-g-pornstars.html?partner_id=13546389" target="_blank">Diana @ ADULTDVDEMPIRE</a> </td></tr>
<tr><td> <a href="https://www.indexxx.com/m/diana-g" target="_blank">IndeXXX</a> </td></tr>
</table>
<h2>WEB</h2>
<table>
<tr><td>
<a href="http://www.eurobabeindex.com/fclick/fclick.php?fid=met-art" target="_blank" class="tip weblink">met-art.com<span>as Diana G</span></a>
(solo)
</td></tr>
<tr><td>
n-timate.com
(b/g)
</td></tr>
<tr><td>
showybeauty.com
</td></tr>
<tr><td>
x-art.com
(solo, b/g)
</td></tr>
</table>
<h2>VIDEOS</h2>
<table>
<tr><td> <a href="http://www.adultempire.com/1673681/?partner_id=1" target="_blank" class="tip">A Day In The Life<span>as Diana G</span></a> (Viv Thomas)
(lez)
</td></tr>
<tr><td> Power Play (Viv Thomas) </td></tr>
</table>
<h2>MAGS</h2>
<table>
<tr><td>
18Eighteen (Feb 2013)
</td></tr>
<tr><td>
Naughty Neighbors (June 2013)
</td></tr>
</table>
</div> <!-- babeinfo -->
<div id="babeleft"><div class="neighbour"><a href="dianagold.html">Diana Gold</a></div></div>
<div id="footer"><h2>LEGAL STUFF</h2><div class="box"><p>Footer text</p></div></div>
</body></html>`;

// --- Batch 4 fixtures: PornPics, MetArt (JSON), MetArt Magazine -----------------
const ppTile = (href: string, title: string, img: string) =>
  `<li class='thumbwook' style='aspect-ratio: 300/450;'><a class='rel-link' href='${href}' data-gid='1' data-tid="2" data-mid="1_2" title='${title}' ><img src='https://static.pornpics.com/style/img/1px.png' data-src='${img}' alt='${title}' width='300' height='450' /></a></li>`;
const ppHtml = () => `<!doctype html><html><head><title>Diana G Porn Pics &amp; Naked Photos - PornPics.com</title></head><body>
<a href="/pornstars/">Pornstars</a><h1>Diana G Porn Pics</h1><ul id="tiles">
${ppTile('https://www.pornpics.com/galleries/model-diana-g-first-set-11111111/', 'Model Diana G first set', 'https://cdni.pornpics.com/460/1/91/11111111/11111111_015_d73f.jpg')}
${ppTile('https://www.pornpics.com/galleries/model-diana-g-second-set-22222222/', 'Diana G &amp; a friend', 'https://evil.example.com/460/x.jpg')}
${ppTile('https://www.pornpics.com/galleries/model-diana-g-first-set-11111111/', 'A repeat of the first set', 'https://cdni.pornpics.com/460/1/91/11111111/11111111_016_aaaa.jpg')}
${ppTile('https://evil.example.com/galleries/off-site-33333333/', 'An off-site tile', 'https://cdni.pornpics.com/460/1/91/33333333/33333333_001_bbbb.jpg')}
${ppTile('https://www.pornpics.com/tags/brunette/', 'Not a gallery', 'https://cdni.pornpics.com/460/1/91/44444444/44444444_001_cccc.jpg')}
</ul></body></html>`;
const ppEmptyHtml = () => `<!doctype html><html><body><h1>Zzqqxx Porn Pics</h1><ul id="tiles"></ul></body></html>`;
const MA_SITE = 'E6B595104E3411DF98790800200C9A66';
const MA_SET = 'B8264A59F556969419E53DEA8BB6FD2D';
const maGallery = (over: Record<string, unknown> = {}) => ({
  name: 'Adestra',
  path: '/model/diana-g/gallery/20150303/ADESTRA',
  publishedAt: '2015-03-03T08:00:00.000Z',
  siteUUID: MA_SITE,
  thumbnailCoverPath: `/media/${MA_SET}/t_cover_${MA_SET}.jpg`,
  type: 'GALLERY',
  ...over,
});
const maJson = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    age: 36,
    biography: 'I am a professional gymnast.',
    breasts: 'medium',
    country: { UUID: 'X', name: 'Latvia', isoCode3: 'LVA' },
    ethnicity: 'caucasian',
    eyes: 'green',
    debutYear: '2011',
    gender: 'female',
    galleriesCount: 27,
    hair: 'brown',
    headshotImagePath: '/media/headshots/diana-g.jpg',
    height: 175,
    moviesCount: 1,
    name: 'Diana G',
    path: '/model/diana-g',
    pubicHair: 'shaved',
    siteUUID: MA_SITE,
    size: '89/61/89',
    weight: 50,
    latestGalleries: [
      maGallery(),
      maGallery({ name: 'Athena Movie', path: '/model/diana-g/movie/20130514/ATHENA MOVIE', type: 'MOVIE' }),
      maGallery({ name: 'Diseno', path: '/model/diana-g/gallery/20120508/DISENO', publishedAt: 'soon', siteUUID: 'https://evil.example.com', thumbnailCoverPath: '/media/../../x.jpg' }),
      maGallery({ name: 'Offsite', path: '//evil.example.com/model/x/gallery/20120508/X' }),
    ],
    ...over,
  });
const mamThumb = (slug: string, img: string, alt: string) => `<div>
                <a href="/gallery/${slug}/" data-id="20105098100831" target="_blank">
                	<img src="${img}" width="300" height="450" alt="${alt}">
                </a>
            </div>`;
const mamHtml = () => `<!doctype html><html><head><title>Diana G Metart Galleries</title></head><body>
<ul><li><a href="/models/diana-f/">Diana F</a></li><li><a href="/models/diana-g/">Diana G</a></li></ul>
<div class="thumbs">${mamThumb('a-menu-teaser-that-is-not-hers', '/thumbs/01/001.jpg', 'A teaser above her block')}</div>
<div class="button_models"><a href="/models/" target="_top">Show All Models</a></div>
<h1>Diana G</h1>
<div class="thumbs infinite">
${mamThumb('dark-haired-chick-takes-off-her-skimpy-lingerie-to', '/thumbs/13/800.jpg', 'Dark-haired chick takes off her lingerie')}
${mamThumb('fetching-brunette-with-round-ass-goes-on-all-fours', '/thumbs/16/873.jpg', 'Fetching brunette &amp; a round chair')}
</div></body></html>`;

// --- AuntMia fixture (modelled on the real Eliana page, 31 Dec 2026) -------------
const amTile = (site: string, href: string, img: string, alt: string, date: string) =>
  `<div class='c' data-g='${site}'><a class='c-link' href='${href}'><span class='c-media' style='--r:1.5'><img src='${img}' alt='${alt}' width='460' height='690' loading='lazy' id='0_1'><time class='c-date' datetime='${date}'>30 Jun 2012</time></span></a><span class='c-badges'><span class='c-badge c-b-ch'>Site</span></span></div>`;
const amHtml = (canonical = 'https://www.auntmia.com/models/Eliana') => `<!doctype html><html><head><title>Eliana Nude - Naked Pics &amp; XXX Photos</title>
<link rel="canonical" href="${canonical}"></head><body><main><div class="wrap m-model"><div class="mhero">
<div class="mh-face">
      <img src="https://pics.auntmia.com/thumbs/erroticaarchives/45952/4cc_021.jpg" alt="Eliana" width="300" height="450">
      <a class="minfo-jump mj-face" href="#model-info">Model info</a></div>
<div class="mh-body"><div class="mh-title"><h1>Eliana<span class="h1-sub"> Nude Pics</span></h1></div>
<div class="facts">
  <a class="fact" href="/pornstars/belgian/"><img class="flag" src="/flags/be.png" alt="Belgian" width="20" height="15"> <i>Nationality</i><b>Belgian</b></a>
  <a class="fact" href="/pornstars/white/"> <i>Race</i><b>White</b></a>
  <a class="fact" href="/pornstars/babe/"> <i>Age</i><b>Babe</b></a>
  <a class="fact" href="/pornstars/slim/"> <i>Body</i><b>Slim</b></a>
  <a class="fact" href="/pornstars/fake-tits/"><i>Breasts</i><b>Fake</b></a>
  <span class="fact fact-plain"><i>Born</i><b><time datetime="1989-07-15">July 15, 1989</time> · 37</b></span><span class="fact fact-plain"><i>Height</i><b>178 cm</b></span></div>
<p class="mh-lead">Eliana is an Ukrainian model, born July 15, 1989 in Ukraine. She has modeled for Femjoy &amp; Met Art.</p>
</div></div>
<div id="feed"><div class='grid gal-grid' id='gal'>
${amTile('erroticaarchives', '/gallery/magnetic-teen-eliana-4619295/', 'https://pics.auntmia.com/thumbs/erroticaarchives/46377/46d_038.jpg', 'Magnetic Eliana &amp; her first set', '2012-06-30')}
${amTile('femjoy', '/gallery/eliana-in-nature-1440807/', 'https://evil.example.com/thumbs/x.jpg', 'Eliana in nature', '2013-02-26')}
<div class='c c-wide'><div class="minfo-box" id="model-info">
 <h2>About Eliana</h2>
 <div class="mprof"><div class="pfgrid"><div class="pf"><i>Born</i><b><time datetime="1989-07-15">July 15, 1989</time> (37)</b></div><div class="pf"><i>Birthplace</i><b>Ukraine</b></div><div class="pf"><i>Height</i><b>178 cm · 5′10″</b></div><div class="pf"><i>Weight</i><b>55 kg · 121 lb</b></div><div class="pf"><i>Measurements</i><b>34B-24-35</b></div><div class="pf"><i>Hair</i><b>Black</b></div><div class="pf"><i>Eyes</i><b>Brown</b></div><div class="pf"><i>Nationality</i><b>Ukraine</b></div><div class="pf"><i>Career</i><b>2011–2014</b></div></div><div class="mi-row"><span class="mi-k">Known as</span><span class="mi-v">Influencer</span></div><div class="mi-row"><span class="mi-k">Tattoos</span><span class="mi-v mi-clamp">2 — left upper back, right stomach</span></div><div class="mi-row"><span class="mi-k">Official</span><span class="mi-v mlinks"><a href="https://x.com/eliana" rel="nofollow noopener" target="_blank">X</a><a href="javascript:alert(1)" rel="nofollow">Bad</a></span></div><div class="mi-row"><span class="mi-k">Profile source</span><span class="mi-v mlinks"><a href="https://www.babepedia.com/babe/Eliana_Salgueiro" rel="nofollow noopener" target="_blank">Babepedia</a></span></div></div>
 <div class="mi-row"><span class="mi-k">Sites</span>
  <div class="mchips">
   <a class="mchip on" href="/models/Eliana"><span>All galleries</span></a> <a class="mchip" href="/search/eliana-femjoy/"><img src="https://pics.auntmia.com/thumbs/femjoy/534487/a2e_054.jpg" alt="" loading="lazy" width="34" height="34"><span>Femjoy</span></a> <a class="mchip" href="/search/eliana-met-art/"><span>Met Art</span></a> </div>
 </div>
 <div class="mi-row"><span class="mi-k">Genres</span>
  <div class="mchips"><a class="mchip" href="/search/eliana-solo/"><span>Solo</span></a> <a class="mchip" href="/search/eliana-feet/"><span>Feet</span></a></div>
 </div>
 <div class="mi-row"><span class="mi-k">Topics</span>
  <div class="mchips"><span class="mchip"><span>Belgian</span></span> <a class="mchip" href="/pics/white/"><span>White</span></a></div>
 </div>
 <div class="mi-row"><span class="mi-k">Also known as</span>
  <div class="taglist plain"><span>Jenifer M</span><span>Stacie A</span><span>Eliana</span></div>
 </div>
 <div class="mi-rev"><section class="rev" id="reviews"><h2>Comments <span class="rev-n">0</span></h2><span>No comments yet.</span></section></div>
</div></div>
${amTile('erroticaarchives', '/gallery/magnetic-teen-eliana-4619295/', 'https://pics.auntmia.com/thumbs/erroticaarchives/46377/46d_039.jpg', 'A repeat of the first set', '2012-06-30')}
<div class='c c-tile'><a class='c-link' href='/pics/erotica/' title='Erotica'><span class='c-media'><img src='https://pics.auntmia.com/thumbs/2026-04-11/stunning18/879250/c00_077.jpg' alt='Erotica' width='460' height='690' loading='lazy'><span class='c-tile-name'>Erotica</span></span></a></div>
</div></div></main></body></html>`;

const amSetTile = (img: string, i: number) => `<div class='c'><a class='c-link gal-i' href='${img}' data-i='${i}'><span class='c-media' style='--r:1.5'><img src='${img.replace('big.jpg', '.jpg')}' alt='A set' width='460' height='690' loading='lazy'></span></a></div>`;
const AM_SET = 'https://www.auntmia.com/gallery/magnetic-teen-eliana-4619295/';
const amSetHtml = (canonical = AM_SET) => `<!doctype html><html><head><title>A set</title><link rel="canonical" href="${canonical}">
<script type="application/ld+json">{"@type":"ImageGallery","name":"Magnetic Eliana","datePublished":"2012-06-30"}</script></head><body><main>
<h1 title="Errotica Archives: Magnetic Eliana &amp; her first set">Errotica Archives: Magnetic Eliana &amp; her first set</h1>
<div id="feed"><div class='grid gal-grid' id='gal'>
${amSetTile('https://pics.auntmia.com/thumbs/erroticaarchives/46377/f86_008big.jpg', 0)}
${amSetTile('https://pics.auntmia.com/thumbs/erroticaarchives/46377/afc_007big.jpg', 1)}
${amSetTile('https://evil.example.com/thumbs/x_001big.jpg', 2)}
${amSetTile('https://pics.auntmia.com/thumbs/erroticaarchives/46377/f86_008big.jpg', 3)}
${amSetTile('https://pics.auntmia.com/thumbs/erroticaarchives/46377/bad_009big.jpg', 4)}
${amTile('', '/gallery/eliana-in-nature-1440807/', 'https://pics.auntmia.com/thumbs/femjoy/534487/a2e_054.jpg', 'Another set listed under this one', '2013-02-26')}
</div></div></main></body></html>`;
const amSeen: string[] = [];
const amPicture = (seed: number) => sharp({ create: { width: 40 + seed, height: 60, channels: 3, background: { r: 200, g: 30 * seed, b: 90 } } }).jpeg().toBuffer();

const seenAccept: string[] = [];
// --- TMDB fixture (cut from the real person page, 31 Dec 2026) -------------------
const tmdbHtml = (id = '5142586', ld = true) => `<!DOCTYPE html><html lang="en"><head><title>Reya Lovenlight — The Movie Database (TMDB)</title>
    <link rel="canonical" href="https://www.themoviedb.org/person/${id}-reya-lovenlight">
      <meta property="og:title" content="Reya Lovenlight"></head><body>
        <section id="original_header" class="images inner">
            <div class="image_content profile">
                      <img class="profile w-full" src="https://media.themoviedb.org/t/p/w300_and_h450_face/eAGODN8N4gRkGPhDK0kmrOj1Fz3.jpg" srcset="https://media.themoviedb.org/t/p/w300_and_h450_face/eAGODN8N4gRkGPhDK0kmrOj1Fz3.jpg 1x" alt="Reya Lovenlight">
            </div>
        </section>
    <div class="social_links"><div><a class="social_link" title="Visit Instagram" href="https://instagram.com/reyalovenlight" target="_blank" rel="noopener"><span class="glyphicons_v2 instagram"></span></a></div><div><a class="social_link" href="https://www.themoviedb.org/login">x</a></div></div>
  <h3><bdi>Personal Info</bdi></h3>
  <section class="facts">
    <p><strong><bdi>Known For</bdi></strong> Acting</p>
    <p><strong><bdi>Known Credits</bdi></strong> 7</p>
    <p><strong><bdi>Gender</bdi></strong> Female</p>
      <p><strong><bdi>Adult Actor</bdi></strong> True</p>
    <p class="full">
      <strong><bdi>Birthday</bdi></strong>
        January  1, 1974 (53 years old)
    </p>
    <p class="full"><strong><bdi>Place of Birth</bdi></strong> United States</p>
      <details class="also_known_as" open>
        <summary class="full false">
          <strong><bdi>Also Known As</bdi></strong>
        </summary>
        <ul>
            <li>-</li>
        </ul>
      </details>
  </section>
  <section class="content_score"><h4 class="flex" dir="auto">Content Score</h4></section>
          <section>
            <div class="title" dir="auto">
              <h2 class="title"><a href="/person/${id}-reya-lovenlight">Reya Lovenlight</a></h2>
            </div>
          </section>
        <section class="full_wrapper biography">
          <h3 dir="auto">Biography</h3>
          <div dir="auto" class="biography false">
              <p>We don't have a biography for Reya Lovenlight.</p>
          </div>
        </section>
${ld ? `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Person","name":"Reya Lovenlight","url":"https://www.themoviedb.org/person/${id}-reya-lovenlight","birthDate":"1974-01-01","gender":"Female","image":"https://image.tmdb.org/t/p/w500/eAGODN8N4gRkGPhDK0kmrOj1Fz3.jpg","jobTitle":["Actor"],"sameAs":["https://www.imdb.com/name/nm16500325","https://www.wikidata.org/wiki/Q131383924"]}</script>` : ''}
</body></html>`;

// --- Pornhub fixture (cut from the real pornstar page, 31 Dec 2026) ---------------
const phHtml = (kind = 'pornstar') => `<!DOCTYPE html><html><head><title>Reya Lovenlight Porn Videos - Verified Pornstar Profile &#124; Pornhub</title>
    <link rel="canonical" href="https://www.pornhub.com/${kind}/reya-lovenlight" /></head><body>
	<div class="withCover" itemscope itemtype="http://schema.org/Person">
			<div id="avatarPicture">
					                    <img id="getAvatar" src="https://ei.phncdn.com/(m=bLWsSeKlbyaT)(mh=ed5WQAFXnYBkvkAW)927247d6-39ca-40b9-aa78-8537b1831d22.jpg" class="jcrop-preview" alt="Reya Lovenlight"/>
			</div>
			<div class="coverImage">
                                <img id="coverPictureDefault" src="https://evil.example.com/cover.jpg" width="100%" alt="Reya Lovenlight"/>
							<h1 itemprop="name">
								Reya Lovenlight							</h1>
    	<div class="tooltipTrig infoBox videoViews" data-title="Video views: 14,564,740"><span class="big">14.6M</span></div>
    	<div class="tooltipTrig infoBox subscribers" data-title="Subscribers: 10,089"><span class="big">10.1K</span></div>
			</div>
                        <section class="aboutMeSection sectionDimensions">
                                                            <div class="title">About Reya Lovenlight</div>
                                <div>
                                    A grown woman. I do what I want.                                </div>
                                                    </section>
                                                    <div class="featuredIn">
                                Featured in:
                                                                <a href="/channels/aunt-judys-xxx" target="_blank">
                                    Aunt Judys XXX</a>                                                                <a href="/channels/naughtyamerica" target="_blank">
                                    Naughty America</a>                                                            </div>
                                            <ul class="socialList js-highestChild">
                                                                                        <li>
                                    <a class="js-ckeckExternalSource" href="https://x.com/reyalovenlight" target="_blank" rel="nofollow">
                                        <i class="ph-icon-twitterX js-checkExternalSourceTwitter"></i><span class="socialText js-checkExternalSourceTwitter">Twitter</span>
                                    </a>
                                </li>
                                                        <li>
                                <a href="https://www.tiktok.com/@www.tiktok.com/@reyalovenlight" class="js-ckeckExternalSource" target="_blank" rel="nofollow">
                                    <svg class="social tiktokIcon js-checkExternalSourceTiktok" role="img"></svg><span class="socialText js-checkExternalSourceTiktok">Tiktok</span>
                                </a>
                            </li>
                                                    </ul>
                                    <div class="infoPiece"><span>Relationship status:</span>
                    <span class="smallInfo">Single</span></div>
                                                    <div class="infoPiece"><span>Born:</span>
                    <span itemprop="birthDate" class="smallInfo">Jul 15, 1990</span></div>
                                                                    <div class="infoPiece"><span>Gender:</span>
                    <span itemprop="gender" class="smallInfo">Female</span></div>
                                                    <div class="infoPiece"><span>Birth Place:</span>
                    <span itemprop="birthPlace" class="smallInfo">United States of America</span></div>
                                                                                    <div class="infoPiece"><span>Measurements:</span>
                        <span class="smallInfo">34D-28-40</span></div>
                                                                    <div class="infoPiece"><span>Height:</span>
                        <span itemprop="height" class="smallInfo">5 ft 8 in (173 cm)</span></div>
                                                    <div class="infoPiece"><span>Background:</span>
                        <span class="smallInfo">American</span></div>
                                                    <div class="infoPiece"><span>Hair Color:</span>
                        <span class="smallInfo">Blonde</span></div>
		<div class="showingCounter pornstarVideosCounter">
			Showing 1-12 of 27		</div>
</div></body></html>`;

const stub = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://stub');
  res.setHeader('content-type', 'text/html');
  if (url.pathname === '/gallery/magnetic-teen-eliana-4619295/') {
    amSeen.push(url.pathname);
    return res.end(amSetHtml());
  }
  if (url.pathname.startsWith('/thumbs/erroticaarchives/46377/')) {
    amSeen.push(url.pathname);
    if (url.pathname.includes('bad_')) {
      res.statusCode = 404;
      return res.end('gone');
    }
    res.setHeader('content-type', 'image/jpeg');
    void amPicture(url.pathname.includes('f86') ? 1 : 2).then((b) => res.end(b));
    return;
  }
  if (url.pathname.startsWith('/person.rme/')) return res.end(iafdHtml());
  // TMDB answers its browser check with 403 once it has seen a few requests.
  if (url.pathname === '/person/403') {
    res.statusCode = 403;
    return res.end('<html><head><title>Just a moment...</title></head></html>');
  }
  if (url.pathname === '/person/5142586') {
    res.writeHead(301, { location: '/person/5142586-reya-lovenlight' });
    return res.end();
  }
  if (url.pathname.startsWith('/person/')) return res.end(tmdbHtml());
  if (url.pathname === '/pornstar/reya-lovenlight') return res.end(phHtml());
  if (url.pathname === '/model/reya-lovenlight') return res.end(phHtml('model'));
  if (url.pathname.startsWith('/pornstar/')) return res.end('<html><head><link rel="canonical" href="https://www.pornhub.com/pornstars" /></head><body><h1>Pornstars</h1></body></html>');
  if (url.pathname.startsWith('/boobs/')) return res.end(boobHtml());
  if (url.pathname.startsWith('/actor/')) return res.end(afdbHtml());
  if (url.pathname === '/Veronica-Da-Souza/') return res.end(epsHtml());
  if (url.pathname === '/Mila-Azul/') return res.end(epsGalleriesHtml());
  if (url.pathname === '/July-Saint/July.html') return res.end(epsFileHtml());
  if (url.pathname === '/July-Saint/') {
    // The real site refuses the bare folder of a profile filed as a page.
    res.statusCode = 403;
    return res.end('<title>403 Forbidden</title>');
  }
  if (url.pathname === '/model/july-saint.html') return res.end(ptgHtml());
  // PornPics answers a name without a model page by redirecting to its search.
  if (url.pathname === '/pornstars/diana-g/') {
    res.writeHead(302, { location: '/?q=diana+g' });
    return res.end();
  }
  if (url.pathname === '/' && url.searchParams.get('q') === 'diana g') return res.end(ppHtml());
  if (url.pathname === '/pornstars/zzqqxx/') {
    res.statusCode = 404;
    return res.end(ppEmptyHtml());
  }
  if (url.pathname === '/api/model') {
    seenAccept.push(String(req.headers.accept));
    if (url.searchParams.get('name') !== 'diana-g') {
      res.statusCode = 404;
      return res.end('{"error":"Model url invalid"}');
    }
    return res.end(maJson());
  }
  if (url.pathname === '/models/diana-g/') return res.end(mamHtml());
  // AuntMia files a model under her name as written and redirects other spellings there.
  if (url.pathname === '/models/eliana') {
    res.writeHead(301, { location: '/models/Eliana' });
    return res.end();
  }
  if (url.pathname === '/models/Eliana') return res.end(amHtml());
  if (url.pathname === '/models/Katrin%201') return res.end(amHtml());
  if (url.pathname === '/sbandoindex/dianag.html') return res.end(ebiHtml());
  if (url.pathname === '/@miss_laurenlouise') return res.end(tiktokHtml());
  if (url.pathname.startsWith('/babe/') || url.pathname.startsWith('/m/')) {
    // The real site answers a server request with a bot challenge.
    res.statusCode = 403;
    return res.end('<title>Just a moment...</title>');
  }
  res.statusCode = 404;
  res.end('nope');
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
stubPort = (stub.address() as any).port;
for (const key of ['IAFD', 'BOOBPEDIA', 'AFDB', 'EUROPORNSTAR', 'PORNTEENGIRL', 'EUROBABEINDEX', 'BABEPEDIA', 'INDEXXX', 'PORNPICS', 'METART', 'METARTMAGAZINE', 'AUNTMIA', 'TMDB', 'PORNHUB', 'TIKTOK']) process.env[`WEBSRC_${key}_BASE`] = `http://127.0.0.1:${stubPort}`;

// Instagram is read through gallery-dl with a session cookie: a stand-in
// downloader answers from fixtures, and records the arguments it was given.
const igDir = fs.mkdtempSync(path.join(process.env.T || os.tmpdir(), 'igdl-'));
const igUser = (over: Record<string, unknown> = {}) => ({
  username: 'Diana.G_official',
  full_name: 'Diana G',
  biography: 'Gymnast.\nCoach & referee.',
  external_url: 'https://example.com/diana',
  bio_links: [{ url: 'https://example.com/diana', title: 'Site' }, { url: 'linktr.ee/dianag' }, { url: 'javascript:alert(1)' }],
  profile_pic_url: 'https://scontent-arn2-1.cdninstagram.com/v/t51/small.jpg?sig=1',
  profile_pic_url_hd: 'https://scontent-arn2-1.cdninstagram.com/v/t51/large.jpg?sig=2',
  is_verified: true,
  category_name: 'Athlete',
  edge_followed_by: { count: 12345 },
  edge_owner_to_timeline_media: { count: 321, edges: [] },
  ...over,
});
const igDump = (user: unknown) => JSON.stringify([[2, '', user]]);
fs.writeFileSync(
  path.join(igDir, 'answers.json'),
  JSON.stringify({
    'diana.g_official': { out: igDump(igUser()) },
    'no.such.user': { out: JSON.stringify([[-1, { error: 'NotFoundError', message: 'Requested user could not be found' }]]) },
    'refused.user': { out: '', err: '[instagram][error] HTTP redirect to login page (https://www.instagram.com/accounts/login/)', code: 1 },
  }),
);
fs.writeFileSync(
  path.join(igDir, 'gallery-dl'),
  `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(igDir, 'calls.log'))}, JSON.stringify(args) + '\\n');
const handle = (/instagram\\.com\\/([^/]+)\\/info\\/$/.exec(args[args.length - 1]) || [])[1];
const a = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(igDir, 'answers.json'))}, 'utf8'))[handle] || { out: '', err: 'unexpected', code: 2 };
if (a.err) process.stderr.write(a.err + '\\n');
process.stdout.write(a.out);
process.exit(a.code || 0);
`,
  { mode: 0o755 },
);
process.env.GALLERYDL_BIN = path.join(igDir, 'gallery-dl');


const { db } = await import('../db/index.js');
const { creators } = await import('../routes/creators.js');
const { media } = await import('../routes/media.js');
const { setAdultUnlock } = await import('../auth.js');
const { parseWebUrl, parseSavedPage, savedPageOnly, WEB_SOURCES } = await import('../websources.js');
// What the browser sends of a saved page (the client module, loaded by path: it sits outside the server tree).
const { slimHtml } = (await import(path.resolve(process.cwd(), 'client/src/savedPage.ts'))) as { slimHtml: (html: string) => string };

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
  parseSavedPage('boobpedia', BOOB_URL, boobHtml());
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

// --- Batch 3: EuroPornstar's second URL shape, PornTeenGirl, Eurobabeindex ---------
const EPS_FILE_URL = 'https://www.europornstar.com/July-Saint/July.html';
const PTG_URL = 'https://www.pornteengirl.com/model/july-saint.html';
const EBI_URL = 'https://www.eurobabeindex.com/sbandoindex/dianag.html';
const epsFileRef = parseWebUrl('europornstar', EPS_FILE_URL);
expect('EuroPornstar: a profile filed as a page validates and keeps the file in its URL', epsFileRef?.id === 'july-saint' && epsFileRef?.url === EPS_FILE_URL);
expect('EuroPornstar: a deeper path or another file type is refused', parseWebUrl('europornstar', 'https://www.europornstar.com/July-Saint/t/x.html') === null && parseWebUrl('europornstar', 'https://www.europornstar.com/July-Saint/July-Saint.jpg') === null && parseWebUrl('europornstar', 'https://www.europornstar.com/XXX/KPC/') === null);
const epsFile = WEB_SOURCES.europornstar.parse(epsFileHtml(), epsFileRef!);
expect('EuroPornstar: a "Free Galleries" page parses with its pictures resolved next to the file', epsFile?.name === 'July Saint' && epsFile?.born === '1990-05-05' && epsFile?.image_url === 'https://www.europornstar.com/July-Saint/July-Saint.jpg' && epsFile?.galleries.length === 1 && epsFile.galleries[0].thumb === 'https://www.europornstar.com/July-Saint/JS-Adestra.jpg');
expect('EuroPornstar: "Available In The Web" lands in sites, linked directly with the name used there', JSON.stringify(epsFile?.sites) === JSON.stringify([{ name: 'Met-Art.com (as Diana G)', url: 'https://met-art.com/' }, { name: 'KarupsPC.com (as July Saint)', url: 'https://karupspc.com/' }]));

expect('a PornTeenGirl model URL validates, lowercased', parseWebUrl('pornteengirl', 'https://pornteengirl.com/model/July-Saint.html')?.url === PTG_URL);
expect('a PornTeenGirl list, forum or outbound URL is refused', parseWebUrl('pornteengirl', 'https://www.pornteengirl.com/list/models') === null && parseWebUrl('pornteengirl', 'https://www.pornteengirl.com/forum/viewtopic.php?f=4&t=7079') === null && parseWebUrl('pornteengirl', 'https://www.pornteengirl.com/out/metart') === null);
const ptg = WEB_SOURCES.pornteengirl.parse(ptgHtml(), parseWebUrl('pornteengirl', PTG_URL)!);
expect('the PornTeenGirl fixture parses', !!ptg);
expect('PornTeenGirl: name, origin, picture; a year-only birthday stays text', ptg?.name === 'July Saint' && ptg?.nationality === 'Latvia' && ptg?.born === null && ptg?.extras.born_text === '1990' && ptg?.image_url === 'https://www.pornteengirl.com/images/models/full/201108/02409.jpg');
expect('PornTeenGirl: debut year, breast size, hair, tattoo captions; an empty field is not stored', ptg?.extras.first_seen === '2010' && ptg?.extras.breast_size === 'Small' && ptg?.extras.hair === 'Brown' && ptg?.extras.tattoos === 'Upper back' && !('piercings' in (ptg?.extras ?? {})));
expect('PornTeenGirl: aliases are rejoined across line breaks and drop her own name', JSON.stringify(ptg?.aliases) === JSON.stringify(['Diana G', 'Mira']));
expect('PornTeenGirl: agency, socials (affiliate tag dropped) and websites land in sites', JSON.stringify(ptg?.sites) === JSON.stringify([{ name: 'Agency: Julmodels', url: 'https://julmodels.com/model/1/' }, { name: 'Twitter', url: 'https://twitter.com/julysaint' }, { name: 'metart (as Diana G)', url: 'https://www.pornteengirl.com/out/metart' }, { name: 'n-timate (as Mira)', url: 'https://www.pornteengirl.com/out/n-timate' }, { name: 'showybeauty', url: 'https://www.pornteengirl.com/out/showybeauty' }]));
expect('PornTeenGirl: activities come from the website rows, not from the scale legend', ptg?.extras.activities === 'Solo, Lez, BG');
expect("PornTeenGirl: only her own scene list is read; an undated tile is skipped and never borrows the next tile's date; the short list is not stored as a scene count", ptg?.counts.scenes === null && JSON.stringify(ptg?.galleries) === JSON.stringify([{ title: 'metart 2015-06-05', url: 'http://fhg.met-art.com/2015-06-04/ADESTRA/?PA=1', thumb: 'https://www.pornteengirl.com/images/scenes/full_thumbs/201506/45329.jpg' }, { title: 'thelifeerotic 2014-12-31', url: 'http://fhg.thelifeerotic.com/2014-12-30/X/?PA=1', thumb: 'https://www.pornteengirl.com/images/scenes/full_thumbs/201412/41626.jpg' }]));
const offHost = (html: string) => html.replace('src="/images/models/full/201108/02409.jpg"', 'src="http://169.254.169.254/latest/meta-data/x.jpg"').replace('src="/sbandoindex/girls/dianag_p2.jpg"', 'src="https://evil.example.com/x.jpg"');
expect('a profile picture that is not https on the source\'s own host is not taken', WEB_SOURCES.pornteengirl.parse(offHost(ptgHtml()), parseWebUrl('pornteengirl', PTG_URL)!)?.image_url === null && WEB_SOURCES.pornteengirl.parse(offHost(ptgHtml()), parseWebUrl('pornteengirl', PTG_URL)!)?.image_urls.length === 0 && WEB_SOURCES.eurobabeindex.parse(offHost(ebiHtml()), parseWebUrl('eurobabeindex', EBI_URL)!)?.image_url === null);
expect('PornTeenGirl: a page without a model block is no profile', WEB_SOURCES.pornteengirl.parse('<html><body><header>Latest scenes</header></body></html>', parseWebUrl('pornteengirl', PTG_URL)!) === null);

expect('a Eurobabeindex profile URL validates', parseWebUrl('eurobabeindex', EBI_URL)?.id === 'dianag');
expect("Eurobabeindex's own list pages and scripts are refused", parseWebUrl('eurobabeindex', 'https://www.eurobabeindex.com/sbandoindex/thumbs_a.html') === null && parseWebUrl('eurobabeindex', 'https://www.eurobabeindex.com/sbandoindex/appendix_2.html') === null && parseWebUrl('eurobabeindex', 'https://www.eurobabeindex.com/modules/search.py?text=lv') === null && parseWebUrl('eurobabeindex', 'https://www.eurobabeindex.com/sbandoindex/dianag.rss') === null);
const ebi = WEB_SOURCES.eurobabeindex.parse(ebiHtml(), parseWebUrl('eurobabeindex', EBI_URL)!);
expect('the Eurobabeindex fixture parses', !!ebi);
expect('Eurobabeindex: the name as written, country, debut year, picture, aliases', ebi?.name === 'Diana G' && ebi?.nationality === 'Latvia' && ebi?.extras.first_seen === '2011' && ebi?.image_url === 'https://www.eurobabeindex.com/sbandoindex/girls/dianag_p2.jpg' && JSON.stringify(ebi?.aliases) === JSON.stringify(['Diala', 'July Saint', 'Mira B']));
expect('Eurobabeindex: INFO links and WEB rows land in sites; linked and unlinked rows alike, click counters bypassed', JSON.stringify(ebi?.sites) === JSON.stringify([{ name: 'Diana @ ADULTDVDEMPIRE', url: 'http://www.adultdvdempire.com/1/diana-g-pornstars.html' }, { name: 'IndeXXX', url: 'https://www.indexxx.com/m/diana-g' }, { name: 'met-art.com (as Diana G)', url: 'https://met-art.com/' }, { name: 'n-timate.com', url: 'https://n-timate.com/' }, { name: 'showybeauty.com', url: 'https://showybeauty.com/' }, { name: 'x-art.com', url: 'https://x-art.com/' }]));
expect('Eurobabeindex: activities, video count, studios and magazines; nothing leaks in from after the last table', ebi?.extras.activities === 'solo, b/g, lez' && ebi?.counts.movies === 2 && JSON.stringify(ebi?.studios) === JSON.stringify(['Viv Thomas']) && ebi?.extras.magazines === '18Eighteen (Feb 2013), Naughty Neighbors (June 2013)');
expect('Eurobabeindex: galleries carry the site as title and the index thumbnail', JSON.stringify(ebi?.galleries) === JSON.stringify([{ title: 'femjoy', url: 'http://hosted.femjoy.com/galleries/115188/?affid=1', thumb: 'https://www.eurobabeindex.com/tgp/shadows/gal10156.jpg' }, { title: 'met-art', url: 'http://fhg.met-art.com/2012-08-23/Tharos/?PA=1', thumb: 'https://www.eurobabeindex.com/tgp/shadows/gal10158.jpg' }]));
expect('Eurobabeindex: a list page is no profile', WEB_SOURCES.eurobabeindex.parse('<html><head><title>Eurobabeindex - Thumbnails</title></head><body><h2>INFO</h2></body></html>', parseWebUrl('eurobabeindex', EBI_URL)!) === null);

const julyC = seed('july.w', 1, '');
const epsFileAttach = await call('POST', `/api/creators/${julyC}/performer/web`, { adult: 1, body: { source: 'europornstar', url: EPS_FILE_URL } });
const ptgPreview = await call('POST', `/api/creators/${julyC}/performer/web/preview`, { adult: 1, body: { source: 'pornteengirl', url: PTG_URL } });
expect('a PornTeenGirl preview answers the candidate and stores nothing', ptgPreview.status === 200 && ptgPreview.j?.candidate?.name === 'July Saint' && rowsOf(julyC).length === 1);
const ptgAttach = await call('POST', `/api/creators/${julyC}/performer/web`, { adult: 1, body: { source: 'pornteengirl', url: PTG_URL } });
const ebiAttach = await call('POST', `/api/creators/${julyC}/performer/web`, { adult: 1, body: { source: 'eurobabeindex', url: EBI_URL } });
expect('attaching the page-shaped EuroPornstar profile, PornTeenGirl and Eurobabeindex answers 200', epsFileAttach.status === 200 && ptgAttach.status === 200 && ebiAttach.status === 200 && rowsOf(julyC).length === 3);
const julyView = await call('GET', `/api/creators/july.w`, { adult: 1 });
const julyPs: any[] = julyView.j?.performers ?? [];
expect('the three sources are listed in priority order', JSON.stringify(julyPs.map((p) => p.source)) === JSON.stringify(['europornstar', 'pornteengirl', 'eurobabeindex']));
expect('the profile carries each source under its own URL, with its galleries and websites', julyPs[0]?.url === EPS_FILE_URL && julyPs[1]?.url === PTG_URL && julyPs[1]?.galleries?.length === 2 && julyPs[1]?.sites?.length === 5 && julyPs[2]?.url === EBI_URL && julyPs[2]?.galleries?.length === 2 && julyPs[2]?.sites?.length === 6);
const epsFileRefresh = await call('POST', `/api/creators/${julyC}/performer/refresh`, { adult: 1, body: { source: 'europornstar' } });
expect('refreshing the page-shaped EuroPornstar profile refetches the page, not the refused folder', epsFileRefresh.status === 200 && rowsOf(julyC).length === 3);
const ptgMissing = await call('POST', `/api/creators/${julyC}/performer/web/preview`, { adult: 1, body: { source: 'pornteengirl', url: 'https://www.pornteengirl.com/model/no-such-model.html' } });
expect('a PornTeenGirl model that does not exist is an error, not a profile', ptgMissing.status >= 400 && ptgMissing.status !== 409);

// --- Batch 4: PornPics, MetArt, MetArt Magazine -----------------------------------
const PP_URL = 'https://www.pornpics.com/pornstars/diana-g/';
const MA_URL = 'https://www.metart.com/model/diana-g';
const MAM_URL = 'https://www.metartmagazine.com/models/diana-g/';
expect('PornPics: a search URL and a model URL are the same profile', parseWebUrl('pornpics', 'https://www.pornpics.com/?q=Diana+G')?.url === PP_URL && parseWebUrl('pornpics', 'https://pornpics.com/pornstars/Diana-G')?.id === 'diana-g');
expect('PornPics: a gallery, a tag page, an empty or an unreadable search is refused', ['https://www.pornpics.com/galleries/x-1/', 'https://www.pornpics.com/tags/brunette/', 'https://www.pornpics.com/', 'https://www.pornpics.com/?q=', 'https://www.pornpics.com/?q=%3Cscript%3E', 'https://www.pornpics.com/?q=../x'].every((u) => parseWebUrl('pornpics', u) === null));
const pp = WEB_SOURCES.pornpics.parse(ppHtml(), parseWebUrl('pornpics', PP_URL)!);
expect('PornPics: the name is the heading without its suffix; nothing else is claimed', pp?.name === 'Diana G' && pp?.image_url === null && pp?.bio === null && Object.keys(pp?.extras ?? {}).length === 0);
expect(
  'PornPics: galleries are its own gallery pages, once each; a thumbnail off its image host is dropped',
  JSON.stringify(pp?.galleries) ===
    JSON.stringify([
      { title: 'Model Diana G first set', url: 'https://www.pornpics.com/galleries/model-diana-g-first-set-11111111/', thumb: 'https://cdni.pornpics.com/460/1/91/11111111/11111111_015_d73f.jpg' },
      { title: 'Diana G & a friend', url: 'https://www.pornpics.com/galleries/model-diana-g-second-set-22222222/', thumb: null },
    ]),
);
expect('PornPics: a search that found nothing is no profile', WEB_SOURCES.pornpics.parse(ppEmptyHtml(), parseWebUrl('pornpics', PP_URL)!) === null);

expect("MetArt: a model URL and her tabs are one profile; other pages are refused", parseWebUrl('metart', 'https://www.metart.com/model/Diana-G/photos/latest')?.url === MA_URL && parseWebUrl('metart', 'https://metart.com/model/diana-g')?.id === 'diana-g' && parseWebUrl('metart', 'https://www.metart.com/models') === null && parseWebUrl('metart', 'https://www.metart.com/api/model?name=diana-g') === null);
const maRef = parseWebUrl('metart', MA_URL)!;
const ma = WEB_SOURCES.metart.parse(maJson(), maRef);
expect('MetArt: name, bio, country, gender and the headshot on the network CDN', ma?.name === 'Diana G' && ma?.bio === 'I am a professional gymnast.' && ma?.nationality === 'Latvia' && ma?.gender === 'female' && ma?.image_url === `https://gccdn.metartnetwork.com/${MA_SITE}/media/headshots/diana-g.jpg`);
expect(
  'MetArt: body fields are stored under the shared keys; the age is not stored',
  JSON.stringify(ma?.extras) === JSON.stringify({ ethnicity: 'Caucasian', eye: 'Green', hair: 'Brown', breast_size: 'Medium', pubic_hair: 'Shaved', height: '175 cm', weight: '50 kg', measurements: '89-61-89', first_seen: '2011' }) && ma?.born === null && ma?.counts.scenes === 1,
);
expect(
  'MetArt: galleries carry name and date; a movie and an off-site path are skipped; a picture path that leaves the CDN folder is dropped',
  JSON.stringify(ma?.galleries) ===
    JSON.stringify([
      { title: 'Adestra (2015-03-03)', url: 'https://www.metart.com/model/diana-g/gallery/20150303/ADESTRA', thumb: `https://gccdn.metartnetwork.com/${MA_SITE}/media/${MA_SET}/t_cover_${MA_SET}.jpg` },
      { title: 'Diseno', url: 'https://www.metart.com/model/diana-g/gallery/20120508/DISENO', thumb: null },
    ]),
);
expect('MetArt: a headshot path outside the headshot folder is not taken', WEB_SOURCES.metart.parse(maJson({ headshotImagePath: '/media/headshots/../../../x.jpg' }), maRef)?.image_url === null && WEB_SOURCES.metart.parse(maJson({ siteUUID: 'evil.example.com/x' }), maRef)?.image_url === null);
expect("MetArt: another model's record, an error body and a page that is not JSON are no profile", WEB_SOURCES.metart.parse(maJson({ path: '/model/diana-f' }), maRef) === null && WEB_SOURCES.metart.parse('{"error":"Model url invalid"}', maRef) === null && WEB_SOURCES.metart.parse('<html></html>', maRef) === null && WEB_SOURCES.metart.parse('null', maRef) === null);

expect('MetArt Magazine: a model URL validates; the model list and a gallery are refused', parseWebUrl('metartmagazine', 'https://metartmagazine.com/models/Diana-G')?.url === MAM_URL && parseWebUrl('metartmagazine', 'https://www.metartmagazine.com/models/') === null && parseWebUrl('metartmagazine', 'https://www.metartmagazine.com/gallery/x/') === null);
const mam = WEB_SOURCES.metartmagazine.parse(mamHtml(), parseWebUrl('metartmagazine', MAM_URL)!);
expect(
  'MetArt Magazine: her name and only the sets under her own heading',
  mam?.name === 'Diana G' &&
    JSON.stringify(mam?.galleries) ===
      JSON.stringify([
        { title: 'Dark-haired chick takes off her lingerie', url: 'https://www.metartmagazine.com/gallery/dark-haired-chick-takes-off-her-skimpy-lingerie-to/', thumb: 'https://www.metartmagazine.com/thumbs/13/800.jpg' },
        { title: 'Fetching brunette & a round chair', url: 'https://www.metartmagazine.com/gallery/fetching-brunette-with-round-ass-goes-on-all-fours/', thumb: 'https://www.metartmagazine.com/thumbs/16/873.jpg' },
      ]),
);
expect('MetArt Magazine: a page without a model heading over a set list is no profile', WEB_SOURCES.metartmagazine.parse('<html><body><h1>Models</h1><ul><li>Diana G</li></ul></body></html>', parseWebUrl('metartmagazine', MAM_URL)!) === null);

const dianaC = seed('diana.w', 1, '');
const ppAttach = await call('POST', `/api/creators/${dianaC}/performer/web`, { adult: 1, body: { source: 'pornpics', url: 'https://www.pornpics.com/?q=diana+g' } });
const mamAttach = await call('POST', `/api/creators/${dianaC}/performer/web`, { adult: 1, body: { source: 'metartmagazine', url: MAM_URL } });
expect('attaching PornPics (through its redirect to the search) and MetArt Magazine answers 200', ppAttach.status === 200 && mamAttach.status === 200 && rowsOf(dianaC).length === 2);
const maPreview = await call('POST', `/api/creators/${dianaC}/performer/web/preview`, { adult: 1, body: { source: 'metart', url: 'https://www.metart.com/model/diana-g/photos/latest' } });
expect('a MetArt preview reads the JSON behind the page and stores nothing', maPreview.status === 200 && maPreview.j?.candidate?.name === 'Diana G' && rowsOf(dianaC).length === 2);
expect('the MetArt data request asks for JSON', seenAccept.length > 0 && seenAccept.every((a) => a === 'application/json'));
const dianaPs = ((await call('GET', `/api/creators/diana.w`, { adult: 1 })).j?.performers ?? []) as any[];
expect('the new sources are listed in priority order under their profile URLs, with their galleries', JSON.stringify(dianaPs.map((p) => [p.source, p.url, p.galleries?.length])) === JSON.stringify([['metartmagazine', MAM_URL, 2], ['pornpics', PP_URL, 2]]));
const ppMissing = await call('POST', `/api/creators/${dianaC}/performer/web/preview`, { adult: 1, body: { source: 'pornpics', url: 'https://www.pornpics.com/?q=zzqqxx' } });
const maMissing = await call('POST', `/api/creators/${dianaC}/performer/web/preview`, { adult: 1, body: { source: 'metart', url: 'https://www.metart.com/model/no-such-model' } });
expect('a PornPics search with no results and an unknown MetArt model are errors, not profiles', ppMissing.status >= 400 && ppMissing.status !== 409 && maMissing.status >= 400 && maMissing.status !== 409);

// --- TMDB --------------------------------------------------------------------------
const TMDB_URL = 'https://www.themoviedb.org/person/5142586-reya-lovenlight';
const tmdbUrlRef = parseWebUrl('tmdb', TMDB_URL)!;
expect(
  'TMDB: a person URL validates under its numeric id, with or without the name, and nothing else does',
  JSON.stringify(tmdbUrlRef) === JSON.stringify({ id: '5142586', url: TMDB_URL }) &&
    parseWebUrl('tmdb', 'https://themoviedb.org/person/5142586?language=sv-SE')?.url === 'https://www.themoviedb.org/person/5142586' &&
    parseWebUrl('tmdb', 'https://www.themoviedb.org/movie/5142586-x') === null &&
    parseWebUrl('tmdb', 'https://www.themoviedb.org/person/abc') === null &&
    parseWebUrl('tmdb', 'https://evil.example.com/person/5142586') === null,
);
const tmdbMeta = WEB_SOURCES.tmdb.parse(tmdbHtml(), tmdbUrlRef);
expect(
  'TMDB: name, birthday, birthplace, gender, credits and the links it keeps',
  tmdbMeta?.name === 'Reya Lovenlight' && tmdbMeta.born === '1974-01-01' && tmdbMeta.birthplace === 'United States' && tmdbMeta.gender === 'Female' && tmdbMeta.extras.credits === '7' && tmdbMeta.counts.movies === 7 && tmdbMeta.extras.professions === 'Acting' &&
    JSON.stringify(tmdbMeta.sites.map((x) => x.name)) === JSON.stringify(['IMDb', 'Wikidata', 'Instagram']),
);
expect('TMDB: the picture is the original on the image CDN; no alias and no biography are invented', tmdbMeta?.image_url === 'https://image.tmdb.org/t/p/original/eAGODN8N4gRkGPhDK0kmrOj1Fz3.jpg' && tmdbMeta.aliases.length === 0 && tmdbMeta.bio === null);
const tmdbPlain = WEB_SOURCES.tmdb.parse(tmdbHtml('5142586', false), tmdbUrlRef);
expect('TMDB: a page without its structured data still gives the profile', tmdbPlain?.born === '1974-01-01' && tmdbPlain.gender === 'Female' && tmdbPlain.image_url === tmdbMeta?.image_url && tmdbPlain.sites.length === 1);
expect("TMDB: another person's page and the browser check are no profile", WEB_SOURCES.tmdb.parse(tmdbHtml('99'), tmdbUrlRef) === null && WEB_SOURCES.tmdb.parse('<html><head><title>Just a moment...</title></head></html>', tmdbUrlRef) === null);
const tmdbC = seed('reya.tmdb', 1, '');
const tmdbPreview = await call('POST', `/api/creators/${tmdbC}/performer/web/preview`, { adult: 1, body: { source: 'tmdb', url: 'https://www.themoviedb.org/person/5142586' } });
expect('TMDB: a preview fetches the page, following the redirect to the named URL', tmdbPreview.status === 200 && tmdbPreview.j?.candidate?.name === 'Reya Lovenlight');
const tmdbBlocked = await call('POST', `/api/creators/${tmdbC}/performer/web/preview`, { adult: 1, body: { source: 'tmdb', url: 'https://www.themoviedb.org/person/403' } });
expect('TMDB: a refused request answers 409 and asks for a saved page', tmdbBlocked.status === 409 && /save the page/.test(tmdbBlocked.j?.error ?? ''));
const tmdbSaved = await call('POST', `/api/creators/${tmdbC}/performer/web/preview`, { adult: 1, body: { source: 'tmdb', url: TMDB_URL, html: slimHtml(tmdbHtml()) } });
const tmdbSavedOther = await call('POST', `/api/creators/${tmdbC}/performer/web/preview`, { adult: 1, body: { source: 'tmdb', url: TMDB_URL, html: tmdbHtml('99') } });
expect('TMDB: a saved page is read with its structured data kept, and only for its own profile', tmdbSaved.status === 200 && tmdbSaved.j?.candidate?.sites === 3 && tmdbSavedOther.status >= 400);
expect('a source that is tried with a request first does not carry the saved-page flag', savedPageOnly('babepedia') && !savedPageOnly('tmdb') && !savedPageOnly('iafd') && !savedPageOnly('boobpedia'));

// --- IAFD from a saved page ----------------------------------------------------------
const iafdSaved = (head: string) => iafdHtml().replace('</title>', `</title>${head}`);
let iafdBare = '';
try {
  parseSavedPage('iafd', IAFD_URL, iafdHtml());
} catch (e: any) {
  iafdBare = String(e?.message);
}
expect(
  'IAFD: a saved page is accepted when it names the profile as canonical or og:url, and refused otherwise',
  parseSavedPage('iafd', IAFD_URL, iafdSaved(`<link rel="canonical" href="${IAFD_URL}">`)).name === 'Veronica Da Souza' &&
    parseSavedPage('iafd', IAFD_URL, iafdSaved(`<meta property="og:url" content="${IAFD_URL}">`)).image_url !== null &&
    /not the IAFD page/.test(iafdBare),
);

// A saved page is an upload: no input may make a parser run long.
const hostile = (unit: string) => `<html><body><h1>Name</h1>${unit.repeat(Math.ceil(1_000_000 / unit.length))}`;
let slowest = 0;
for (const key of ['iafd', 'tmdb', 'babepedia', 'indexxx']) {
  const def = WEB_SOURCES[key];
  const ref = { id: 'x', url: `https://${[...def.hosts][0]}/x` };
  for (const unit of ['<h1>', '<', '<script', '<style>', '<a ', '<a href="/distrib.rme/', '<a href="https://', '<img ', '<link ', '<br ', '&']) {
    const t0 = Date.now();
    def.parse(hostile(unit), ref);
    def.savedPageMatches?.(hostile(unit), ref);
    slowest = Math.max(slowest, Date.now() - t0);
  }
}
expect(`a 1 MB page built to stall a saved-page parser is read in under two seconds (slowest ${slowest} ms)`, slowest < 2000);

// --- Pornhub -------------------------------------------------------------------------
const PH_URL = 'https://www.pornhub.com/pornstar/reya-lovenlight';
const phRef = parseWebUrl('pornhub', PH_URL)!;
expect(
  'Pornhub: pornstar and model URLs validate, on a language edition too; a video URL does not',
  JSON.stringify(phRef) === JSON.stringify({ id: 'reya-lovenlight', url: PH_URL }) &&
    JSON.stringify(parseWebUrl('pornhub', 'https://de.pornhub.com/model/Some_One/videos')) === JSON.stringify({ id: 'model/some_one', url: 'https://www.pornhub.com/model/some_one' }) &&
    parseWebUrl('pornhub', 'https://www.pornhub.com/view_video.php?viewkey=1') === null &&
    parseWebUrl('pornhub', 'https://pornhub.com.evil.example.com/pornstar/x') === null,
);
const phMeta = WEB_SOURCES.pornhub.parse(phHtml(), phRef);
expect(
  'Pornhub: name, an abbreviated birthday as a full date, origin, body and counts',
  phMeta?.name === 'Reya Lovenlight' && phMeta.born === '1990-07-15' && phMeta.birthplace === 'United States of America' && phMeta.nationality === 'American' && phMeta.gender === 'Female' && phMeta.extras.measurements === '34D-28-40' && phMeta.extras.hair === 'Blonde' &&
    phMeta.extras.followers === '10089' && phMeta.counts.scenes === 27 && phMeta.bio === 'A grown woman. I do what I want.',
);
expect(
  'Pornhub: channels, social links with the doubled TikTok prefix repaired, and only pictures on its own CDN',
  JSON.stringify(phMeta?.studios) === JSON.stringify(['Aunt Judys XXX', 'Naughty America']) &&
    JSON.stringify(phMeta?.sites) === JSON.stringify([{ name: 'Twitter', url: 'https://x.com/reyalovenlight' }, { name: 'Tiktok', url: 'https://www.tiktok.com/@reyalovenlight' }]) &&
    JSON.stringify(phMeta?.image_urls) === JSON.stringify(['https://ei.phncdn.com/(m=bLWsSeKlbyaT)(mh=ed5WQAFXnYBkvkAW)927247d6-39ca-40b9-aa78-8537b1831d22.jpg']),
);
expect('Pornhub: a page that moved to /model/ is stored under the URL the page names', WEB_SOURCES.pornhub.parse(phHtml('model'), phRef)?.source_url === 'https://www.pornhub.com/model/reya-lovenlight');
const phC = seed('reya.ph', 1, '');
const phPreview = await call('POST', `/api/creators/${phC}/performer/web/preview`, { adult: 1, body: { source: 'pornhub', url: PH_URL } });
const phMissing = await call('POST', `/api/creators/${phC}/performer/web/preview`, { adult: 1, body: { source: 'pornhub', url: 'https://www.pornhub.com/pornstar/nobody-here' } });
expect('Pornhub: a preview fetches the page; a name that only gives the pornstar list is an error', phPreview.status === 200 && phPreview.j?.candidate?.name === 'Reya Lovenlight' && phMissing.status >= 400 && phMissing.status !== 409);

// --- AuntMia ---------------------------------------------------------------------
const AM_URL = 'https://www.auntmia.com/models/Eliana';
expect(
  'AuntMia: a model URL validates under her hyphenated lowercase id, in any spelling and from a later gallery page',
  JSON.stringify(parseWebUrl('auntmia', AM_URL)) === JSON.stringify({ id: 'eliana', url: AM_URL }) &&
    JSON.stringify(parseWebUrl('auntmia', 'https://auntmia.com/models/Alyx%20Star/2/')) === JSON.stringify({ id: 'alyx-star', url: 'https://www.auntmia.com/models/Alyx%20Star' }) &&
    parseWebUrl('auntmia', 'https://www.auntmia.com/models/alyx-star')?.id === 'alyx-star',
);
expect(
  'AuntMia: the model list, a gallery, a category, http and another host are refused',
  parseWebUrl('auntmia', 'https://www.auntmia.com/models/') === null &&
    parseWebUrl('auntmia', 'https://www.auntmia.com/gallery/magnetic-teen-eliana-4619295/') === null &&
    parseWebUrl('auntmia', 'https://www.auntmia.com/pornstars/belgian/') === null &&
    parseWebUrl('auntmia', 'http://www.auntmia.com/models/Eliana') === null &&
    parseWebUrl('auntmia', 'https://www.auntmia.com.evil.example/models/Eliana') === null &&
    parseWebUrl('auntmia', 'https://www.auntmia.com/models/%E0%A4%A') === null,
);
const am = WEB_SOURCES.auntmia.parse(amHtml(), parseWebUrl('auntmia', AM_URL)!);
expect(
  'AuntMia: name, picture, bio and the profile box; the box wins over the header where both state a value',
  am?.name === 'Eliana' &&
    am?.image_url === 'https://pics.auntmia.com/thumbs/erroticaarchives/45952/4cc_021.jpg' &&
    am?.bio === 'Eliana is an Ukrainian model, born July 15, 1989 in Ukraine. She has modeled for Femjoy & Met Art.' &&
    am?.born === '1989-07-15' &&
    am?.birthplace === 'Ukraine' &&
    am?.nationality === 'Ukraine' &&
    JSON.stringify(am?.extras) ===
      JSON.stringify({ ethnicity: 'White', body_type: 'Slim', breasts: 'Enhanced', height: '178 cm', weight: '55 kg', measurements: '34B-24-35', hair: 'Black', eye: 'Brown', years_active: '2011-2014', professions: 'Influencer', tattoos: '2 — left upper back, right stomach', activities: 'Solo, Feet' }),
);
expect(
  'AuntMia: aliases without her own name, the sites she modelled for, and only https links to her other pages',
  JSON.stringify(am?.aliases) === JSON.stringify(['Jenifer M', 'Stacie A']) &&
    JSON.stringify(am?.studios) === JSON.stringify(['Femjoy', 'Met Art']) &&
    JSON.stringify(am?.sites) === JSON.stringify([{ name: 'X', url: 'https://x.com/eliana' }, { name: 'Babepedia', url: 'https://www.babepedia.com/babe/Eliana_Salgueiro' }]),
);
expect(
  'AuntMia: her sets once each with their date, no category tile, and no thumbnail from another host',
  JSON.stringify(am?.galleries) ===
    JSON.stringify([
      { title: 'Magnetic Eliana & her first set (2012-06-30)', url: 'https://www.auntmia.com/gallery/magnetic-teen-eliana-4619295/', thumb: 'https://pics.auntmia.com/thumbs/erroticaarchives/46377/46d_038.jpg' },
      { title: 'Eliana in nature (2013-02-26)', url: 'https://www.auntmia.com/gallery/eliana-in-nature-1440807/', thumb: null },
    ]),
);
expect(
  "AuntMia: another model's page, a page without a canonical URL and a page without a model heading are no profile",
  WEB_SOURCES.auntmia.parse(amHtml('https://www.auntmia.com/models/Katrin%201'), parseWebUrl('auntmia', AM_URL)!) === null &&
    WEB_SOURCES.auntmia.parse(amHtml().replace(/<link rel="canonical"[^>]*>/, ''), parseWebUrl('auntmia', AM_URL)!) === null &&
    WEB_SOURCES.auntmia.parse('<html><head><link rel="canonical" href="https://www.auntmia.com/models/Eliana"></head><body><h1>404</h1></body></html>', parseWebUrl('auntmia', AM_URL)!) === null,
);
const elianaC = seed('eliana.w', 1, '');
const amPreview = await call('POST', `/api/creators/${elianaC}/performer/web/preview`, { adult: 1, body: { source: 'auntmia', url: 'https://www.auntmia.com/models/eliana' } });
expect('an AuntMia preview follows the redirect to the name as written and stores nothing', amPreview.status === 200 && amPreview.j?.candidate?.name === 'Eliana' && amPreview.j?.candidate?.source_id === 'eliana' && amPreview.j?.candidate?.source_url === AM_URL && rowsOf(elianaC).length === 0);
const amAttach = await call('POST', `/api/creators/${elianaC}/performer/web`, { adult: 1, body: { source: 'auntmia', url: 'https://www.auntmia.com/models/eliana' } });
const elianaPs = ((await call('GET', `/api/creators/eliana.w`, { adult: 1 })).j?.performers ?? []) as any[];
expect('attaching AuntMia stores one row under the canonical profile URL, with its galleries', amAttach.status === 200 && JSON.stringify(elianaPs.map((p) => [p.source, p.url, p.galleries?.length])) === JSON.stringify([['auntmia', AM_URL, 2]]));
const amWrong = await call('POST', `/api/creators/${elianaC}/performer/web/preview`, { adult: 1, body: { source: 'auntmia', url: 'https://www.auntmia.com/models/Katrin%201' } });
const amMissing = await call('POST', `/api/creators/${elianaC}/performer/web/preview`, { adult: 1, body: { source: 'auntmia', url: 'https://www.auntmia.com/models/Nobody' } });
expect("an AuntMia page that names another model and an unknown model are errors, not profiles", amWrong.status >= 400 && amMissing.status >= 400 && rowsOf(elianaC).length === 1);

// AuntMia picture sets: one set downloaded as one keyed post.
const { parseWebGalleryUrl } = await import('../websources.js');
expect(
  'AuntMia: a set URL validates under its number; a model page, a set without a number and another host are refused',
  JSON.stringify(parseWebGalleryUrl('auntmia', 'https://auntmia.com/gallery/Magnetic-Teen-Eliana-4619295')) === JSON.stringify({ id: '4619295', url: AM_SET }) &&
    parseWebGalleryUrl('auntmia', AM_URL) === null &&
    parseWebGalleryUrl('auntmia', 'https://www.auntmia.com/gallery/no-number/') === null &&
    parseWebGalleryUrl('auntmia', 'https://evil.example.com/gallery/magnetic-teen-eliana-4619295/') === null &&
    parseWebGalleryUrl('pornpics', AM_SET) === null,
);
const amSet = WEB_SOURCES.auntmia.gallery!.parse(amSetHtml(), parseWebGalleryUrl('auntmia', AM_SET)!);
expect(
  "AuntMia: a set's title, date and its own full-size pictures once each, none from another host or another set",
  amSet?.title === 'Errotica Archives: Magnetic Eliana & her first set' &&
    amSet?.date === '2012-06-30' &&
    JSON.stringify(amSet?.image_urls) === JSON.stringify(['https://pics.auntmia.com/thumbs/erroticaarchives/46377/f86_008big.jpg', 'https://pics.auntmia.com/thumbs/erroticaarchives/46377/afc_007big.jpg', 'https://pics.auntmia.com/thumbs/erroticaarchives/46377/bad_009big.jpg']),
);
expect("AuntMia: another set's page is not this set", WEB_SOURCES.auntmia.gallery!.parse(amSetHtml('https://www.auntmia.com/gallery/eliana-in-nature-1440807/'), parseWebGalleryUrl('auntmia', AM_SET)!) === null);
const elianaSets = () => db.prepare("SELECT id, caption, source_key, source_url, created_at FROM posts WHERE source_key LIKE 'auntmia-gallery:%' AND deleted = 0").all() as any[];
const amListed = (((await call('GET', `/api/creators/eliana.w`, { adult: 1 })).j?.performers ?? []) as any[])[0]?.galleries ?? [];
expect('the listed AuntMia sets are marked downloadable and not yet downloaded', amListed.length === 2 && amListed.every((g: any) => g.downloadable === true && g.post_id === null));
amSeen.length = 0;
const amUnlisted = await call('POST', `/api/creators/${elianaC}/performer/web/gallery/download`, { adult: 1, body: { source: 'auntmia', url: 'https://www.auntmia.com/gallery/some-other-set-9999999/' } });
const amOtherSource = await call('POST', `/api/creators/${elianaC}/performer/web/gallery/download`, { adult: 1, body: { source: 'pornpics', url: AM_SET } });
const amUnlinked = await call('POST', `/api/creators/${dianaC}/performer/web/gallery/download`, { adult: 1, body: { source: 'auntmia', url: AM_SET } });
expect('a set the linked profile does not list, a source without sets and an unlinked profile are refused before anything is fetched', amUnlisted.status === 400 && amOtherSource.status === 400 && amUnlinked.status === 404 && amSeen.length === 0 && elianaSets().length === 0);
const amRace = await Promise.all([1, 2].map(() => call('POST', `/api/creators/${elianaC}/performer/web/gallery/download`, { adult: 1, body: { source: 'auntmia', url: AM_SET } })));
const amDl = amRace.find((r) => r.status === 200) ?? amRace[0];
expect('two requests for one set at once: one downloads it, the other is refused', JSON.stringify(amRace.map((r) => r.status).sort()) === JSON.stringify([200, 409]));
const amPost = elianaSets();
expect(
  'downloading a listed set makes one post of the pictures that arrived, dated and captioned from the set page',
  amDl.status === 200 && amDl.j?.already === false && amDl.j?.fetched === 2 && amDl.j?.total === 3 && amDl.j?.failed === 1 && amDl.j?.added === 2 &&
    amPost.length === 1 && amPost[0].id === amDl.j?.post_id && amPost[0].source_key === 'auntmia-gallery:4619295' && amPost[0].source_url === AM_SET &&
    amPost[0].caption === 'Errotica Archives: Magnetic Eliana & her first set\nAuntMia \u00b7 2012-06-30' && amPost[0].created_at === Date.parse('2012-06-30T12:00:00Z') &&
    (db.prepare('SELECT COUNT(*) AS n FROM media WHERE post_id = ?').get(amPost[0].id) as any).n === 2,
);
const amSeenOnce = amSeen.length;
const amAgain = await call('POST', `/api/creators/${elianaC}/performer/web/gallery/download`, { adult: 1, body: { source: 'auntmia', url: AM_SET } });
expect('a second download of the same set points at the existing post and fetches nothing', amAgain.status === 200 && amAgain.j?.already === true && amAgain.j?.post_id === amDl.j?.post_id && amSeen.length === amSeenOnce && elianaSets().length === 1);
const amListedAfter = (((await call('GET', `/api/creators/eliana.w`, { adult: 1 })).j?.performers ?? []) as any[])[0]?.galleries ?? [];
expect('the downloaded set is listed with its post', amListedAfter.find((g: any) => g.url === AM_SET)?.post_id === amDl.j?.post_id && amListedAfter.filter((g: any) => g.post_id).length === 1);
// --- Instagram: read through gallery-dl with the session cookie -----------------
const IG_URL = 'https://www.instagram.com/diana.g_official/';
expect('Instagram: a profile URL validates, lowercased; posts, reels and site pages are refused', parseWebUrl('instagram', 'https://instagram.com/Diana.G_official')?.url === IG_URL && ['https://www.instagram.com/p/Cabc123/', 'https://www.instagram.com/reels/', 'https://www.instagram.com/explore/', 'https://www.instagram.com/accounts/login/', 'https://www.instagram.com/diana/tagged/', 'https://www.instagram.com/', 'https://www.instagram.com/.hidden/'].every((u) => parseWebUrl('instagram', u) === null));
const igRef = parseWebUrl('instagram', IG_URL)!;
const igParsed = WEB_SOURCES.instagram.parse(igDump(igUser()), igRef);
expect('Instagram: name, bio and the larger picture on its own CDN', igParsed?.name === 'Diana G' && igParsed?.bio === 'Gymnast.\nCoach & referee.' && igParsed?.image_url === 'https://scontent-arn2-1.cdninstagram.com/v/t51/large.jpg?sig=2');
expect('Instagram: followers, posts, verified and category', JSON.stringify(igParsed?.extras) === JSON.stringify({ followers: '12345', posts: '321', verified: 'Yes', category: 'Athlete' }));
expect('Instagram: the profile links land in sites once each; a script link is dropped', JSON.stringify(igParsed?.sites) === JSON.stringify([{ name: 'example.com', url: 'https://example.com/diana' }, { name: 'linktr.ee', url: 'https://linktr.ee/dianag' }]));
expect('Instagram: a picture that is not https on its CDN is not taken', WEB_SOURCES.instagram.parse(igDump(igUser({ profile_pic_url_hd: 'https://evil.example.com/x.jpg', profile_pic_url: 'http://scontent.cdninstagram.com/x.jpg' })), igRef)?.image_url === null && WEB_SOURCES.instagram.parse(igDump(igUser({ profile_pic_url_hd: 'https://cdninstagram.com.evil.example.com/x.jpg', profile_pic_url: null })), igRef)?.image_url === null);
expect("Instagram: another user's record, an error answer and text that is not JSON are no profile", WEB_SOURCES.instagram.parse(igDump(igUser({ username: 'someone.else' })), igRef) === null && WEB_SOURCES.instagram.parse(JSON.stringify([[-1, { error: 'NotFoundError', username: 'diana.g_official' }]]), igRef) === null && WEB_SOURCES.instagram.parse('<html>', igRef) === null);

const igC = seed('diana.ig', 1, '');
const igNoCookie = await call('POST', `/api/creators/${igC}/performer/web/preview`, { adult: 1, body: { source: 'instagram', url: IG_URL } });
expect('Instagram without a session cookie is an error that says so, and the downloader is not run', igNoCookie.status >= 400 && /cookie/i.test(String(igNoCookie.j?.error)) && !fs.existsSync(path.join(igDir, 'calls.log')));
const { saveCookieFile } = await import('../sync/cookies.js');
const igCookieId = saveCookieFile('smoke', '# Netscape HTTP Cookie File\n.instagram.com\tTRUE\t/\tTRUE\t0\tsessionid\tfixture\n');
const igPreview = await call('POST', `/api/creators/${igC}/performer/web/preview`, { adult: 1, body: { source: 'instagram', url: 'https://www.instagram.com/Diana.G_official/' } });
expect('an Instagram preview answers the candidate and stores nothing', igPreview.status === 200 && igPreview.j?.candidate?.name === 'Diana G' && rowsOf(igC).length === 0);
const igCalls = fs.readFileSync(path.join(igDir, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
expect('the downloader is given the cookie file and only the profile-info URL of the validated handle', igCalls.length === 1 && igCalls[0].length === 4 && igCalls[0][0] === '--cookies' && igCalls[0][2] === '--dump-json' && igCalls[0][3] === 'https://www.instagram.com/diana.g_official/info/');
const igMissing = await call('POST', `/api/creators/${igC}/performer/web/preview`, { adult: 1, body: { source: 'instagram', url: 'https://www.instagram.com/no.such.user/' } });
const cookieRow = () => db.prepare('SELECT cooldown_until, last_error FROM cookies WHERE id = ?').get(igCookieId) as any;
expect('an Instagram handle that does not exist is an error, and does not pause the cookie', igMissing.status >= 400 && igMissing.status !== 409 && !cookieRow().cooldown_until);
const igRefused = await call('POST', `/api/creators/${igC}/performer/web/preview`, { adult: 1, body: { source: 'instagram', url: 'https://www.instagram.com/refused.user/' } });
expect('a refused session is an error and pauses the cookie, as the sync does', igRefused.status >= 400 && cookieRow().cooldown_until > Date.now() / 1000 - 5 && /login/.test(String(cookieRow().last_error)));
const igPaused = await call('POST', `/api/creators/${igC}/performer/web/preview`, { adult: 1, body: { source: 'instagram', url: IG_URL } });
expect('while the cookie is paused the downloader is not run again', igPaused.status >= 400 && fs.readFileSync(path.join(igDir, 'calls.log'), 'utf8').trim().split('\n').length === 3);

const imgNewHosts = await Promise.all(['https://cdni.pornpics.com.evil.example.com/x.jpg', 'https://evilmetartnetwork.com/x.jpg'].map((u) => call('GET', `/api/performers/img?u=${encodeURIComponent(u)}`, { adult: 1 })));
expect('the candidate image proxy refuses lookalikes of the new image hosts 400', imgNewHosts.every((r) => r.status === 400));

const imgLocked = await call('GET', `/api/performers/img?u=${encodeURIComponent('https://www.iafd.com/graphics/headshots/x.jpg')}`);
expect('the candidate image proxy refuses a locked session 403', imgLocked.status === 403);
const imgBadHost = await call('GET', `/api/performers/img?u=${encodeURIComponent('https://evil.example.com/x.jpg')}`, { adult: 1 });
expect('the candidate image proxy refuses other hosts 400', imgBadHost.status === 400);
const imgHttp = await call('GET', `/api/performers/img?u=${encodeURIComponent('http://www.iafd.com/graphics/headshots/x.jpg')}`, { adult: 1 });
expect('the candidate image proxy refuses http 400', imgHttp.status === 400);

// --- Indexxx (saved page, pictures out of the saved file) ------------------------
// Modelled on the real Lauren Louise page as Chrome on Android saved it
// (26 Dec 2026): absolute links, double-quoted attributes.
const idxHtml = (slug = 'lauren-louise') => `<!DOCTYPE html><html lang="en"><head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
<link rel="canonical" href="https://www.indexxx.com/m/${slug}"></head><body>
<div id="modelTitleSection" class="d-flex flex-row align-items-center">
 <h1 id="model-name" class="pe-2" itemprop="name">Lauren Louise</h1>
 <div class="pe-2 h2"><span class="flag-badge me-1" title="United Kingdom"><img alt="United Kingdom" src="https://www.indexxx.com/static/flagicons-7.5.0/4x3/gb.svg" width="31" height="23"></span></div>
</div>
<div id="model-header"><img class="model-img modelImg" itemprop="image" style="display:table" alt="Lauren Louise" src="https://img.indexxx.com/images/models/lauren-louise-1288374.jpg"></div>
<div id="model-websites-box" hx-swap-oob="true"><div class="box-title">Websites</div><div class="box-body"><ul>
 <li class="mt-1 mt-md-0"> <a href="https://www.indexxx.com/out/website/7434-bentbox.co/" rel="nofollow noopener" target="_blank" class="websiteLink">bentbox.co</a> <a href="https://www.indexxx.com/websites/7434/bentbox.co/" class="internalWebsiteLink" title="website models/sets overview">i</a>
 <ul>
 <li class="mt-1 mt-md-0"> <span><span class="alias">Lauren</span> <span class="descr">@asnphoto, @cashmerecuties</span></span></li>
 <li class="mt-1 mt-md-0"> <span><span class="alias">Lauren Louise</span> <span class="descr">@artofboudoir</span></span></li>
 </ul>
 </li>
 <li class="mt-1 mt-md-0"> <a href="https://www.indexxx.com/out/website/523-bodyinmind.com/" rel="nofollow noopener" target="_blank" class="websiteLink">bodyinmind.com</a> <a href="https://www.indexxx.com/websites/523/bodyinmind.com/" class="internalWebsiteLink">i</a> <span class="alias">Lauren Louise</span> <span class="descr">solo</span></li>
 <li class="mt-1 mt-md-0"> <a href="https://www.indexxx.com/out/website/1-downblouseloving.com/" rel="nofollow noopener" target="_blank" class="websiteLink">downblouseloving.com</a> <a href="https://www.indexxx.com/websites/1/downblouseloving.com/" class="internalWebsiteLink">i</a> <span class="alias">Eleanor</span> <span class="descr">solo, lesbian</span></li>
 <li class="mt-1 mt-md-0"> <a href="https://www.indexxx.com/out/website/2-fetishvilla.com/" rel="nofollow noopener" target="_blank" class="websiteLink">fetishvilla.com</a> <a href="https://www.indexxx.com/websites/2/fetishvilla.com/" class="internalWebsiteLink">i</a></li>
</ul></div></div>
<div id="comments-box"><div class="box-title">Comments <span>(1)</span></div><span class="alias">Not An Alias</span>
 <a href="https://evil.example/" class="websiteLink">evil.example</a></div>
<div id="tagBox" class="tagsPanel" hx-swap-oob="true"><div class="box-title">Tags</div><div class="box-body"><ul class="list-inline my-auto tagList">
 <li class="list-inline-item"><a href="https://www.indexxx.com/tags/3092/34d/">34d</a></li>
 <li class="list-inline-item"><a href="https://www.indexxx.com/tags/12005/birth-year-1996/">birth.year=1996</a></li>
 <li class="list-inline-item"><a href="https://www.indexxx.com/tags/1/breast-size-34d/">breast.size=34d</a></li>
 <li class="list-inline-item"><a href="https://www.indexxx.com/tags/2/brown-eyes/">brown.eyes</a></li>
</ul><ul><li><a href="https://www.indexxx.com/tags/9/x/">birth.year=1901</a></li></ul></div></div>
<h2 class="title3">Portfolio:</h2>
<div class="floatingElementsContainer d-flex flex-wrap">
 <div class="pset card text-center border-0 smaller mb-3 mb-md-0" itemscope="itemscope" itemtype="http://schema.org/Photograph">
 <div class="photoSection card-img-top"><div><img class="psetImg" src="https://img.indexxx.com/images/thumbs/160x181/sets/1004965-onlysilkandsatin.jpg" alt="Lauren Louise in at onlysilkandsatin.com" loading="lazy"></div></div>
 <div class="psetInfo">
 <div class="psWebsite card-link"><a target="_blank" itemprop="provider" rel="noopener nofollow" href="https://www.indexxx.com/out/website/593-onlysilkandsatin/" title="Go to: Only Silk and Satin">onlysilkandsatin.com</a></div>
 <div class="my-2"><a href="https://www.indexxx.com/set/1004965/only-silk-and-satin-lauren-louise/" itemprop="url"><time class="date" itemprop="datePublished">2020-05-15</time></a></div>
 </div></div>
 <div class="pset card text-center border-0 smaller mb-3 mb-md-0" itemscope="itemscope">
 <div class="psetInfo">
 <div class="psWebsite card-link"><a target="_blank" itemprop="provider" rel="noopener nofollow" href="https://www.indexxx.com/out/website/9-onlytease/" title="Go to: Only Tease">onlytease.com</a></div>
 <div class="my-2"><a href="https://evil.example/set/1/x/" itemprop="url"><time class="date" itemprop="datePublished">2020-06-01</time></a></div>
 </div></div>
</div></body></html>`;
const IDX_URL = 'https://www.indexxx.com/m/lauren-louise';
const IDX_IMG = 'https://img.indexxx.com/images/models/lauren-louise-1288374.jpg';
expect('an Indexxx URL validates, in any case and with a trailing slash', parseWebUrl('indexxx', 'https://www.indexxx.com/m/Lauren-Louise/')?.id === 'lauren-louise');
expect('an Indexxx set or site URL is refused', parseWebUrl('indexxx', 'https://www.indexxx.com/set/1004965/x/') === null && parseWebUrl('indexxx', 'https://www.indexxx.com/websites/523/bodyinmind.com/') === null);
const idx = parseSavedPage('indexxx', IDX_URL, idxHtml());
expect('Indexxx: name, country from the flag, profile picture', idx.name === 'Lauren Louise' && idx.nationality === 'United Kingdom' && idx.image_url === IDX_IMG && idx.image_urls.length === 1);
expect('Indexxx: websites carry the names used there and link the site itself', idx.sites.length === 4 && idx.sites[0].name === 'bentbox.co (Lauren / Lauren Louise)' && idx.sites[0].url === 'https://bentbox.co/' && idx.sites[3].name === 'fetishvilla.com');
expect('Indexxx: nothing outside the websites box is read as a site or alias', !idx.sites.some((x) => x.url.includes('evil')) && JSON.stringify(idx.aliases) === JSON.stringify(['Lauren', 'Eleanor']));
expect('Indexxx: scene kinds are collected, handles are not', idx.extras.activities === 'solo, lesbian');
expect('Indexxx: facts stated by tags, a birth year stays text', idx.born === null && idx.extras.born_text === '1996' && idx.extras.cupsize === '34D' && idx.extras.eye === 'Brown');
expect('Indexxx: the portfolio lists her sets on Indexxx only, without a remote thumbnail', idx.galleries.length === 1 && idx.galleries[0].title === 'onlysilkandsatin.com 2020-05-15' && idx.galleries[0].url === 'https://www.indexxx.com/set/1004965/only-silk-and-satin-lauren-louise/' && idx.galleries[0].thumb === null);
expect('Indexxx: a profile picture on another host is dropped', parseSavedPage('indexxx', IDX_URL, idxHtml().replace('https://img.indexxx.com/images/models/', 'https://img.indexxx.com.evil.example/')).image_url === null);
let idxOther = '';
try {
  parseSavedPage('indexxx', IDX_URL, idxHtml('someone-else'));
} catch (e: any) {
  idxOther = String(e?.message);
}
expect("Indexxx: a saved page of another profile is refused", /not the Indexxx page/.test(idxOther));

const idxC = seed('lauren.idx', 1, '');
const idxBlocked = await call('POST', `/api/creators/${idxC}/performer/web/preview`, { adult: 1, body: { source: 'indexxx', url: IDX_URL } });
expect('an Indexxx preview without a saved page answers 409 and asks for one', idxBlocked.status === 409 && /save the page/.test(idxBlocked.j?.error ?? ''));
const idxPng = (await sharp({ create: { width: 8, height: 8, channels: 3, background: '#a33' } }).png().toBuffer()).toString('base64');
const idxNoPic = await call('POST', `/api/creators/${idxC}/performer/web`, { adult: 1, body: { source: 'indexxx', url: IDX_URL, html: idxHtml(), images: [{ url: 'https://img.indexxx.com/images/models/other.jpg', data: idxPng }, { url: IDX_IMG, data: Buffer.from('<html>not a picture</html>').toString('base64') }, { url: IDX_IMG, data: '!!!' }, 7] } });
expect('Indexxx: pictures for other URLs or that are not pictures are not stored', idxNoPic.status === 200 && rowsOf(idxC).length === 1 && JSON.parse(rowsOf(idxC)[0].images).length === 0);
const idxAttach = await call('POST', `/api/creators/${idxC}/performer/refresh`, { adult: 1, body: { source: 'indexxx', html: idxHtml(), images: [{ url: IDX_IMG, data: idxPng }] } });
const idxImages: string[] = idxAttach.status === 200 ? JSON.parse(rowsOf(idxC)[0].images) : [];
expect('Indexxx: the profile picture comes out of the saved file', idxImages.length === 1 && /^\/m\/pf\/p\d+_\d+_0\.png$/.test(idxImages[0]) && fs.readFileSync(path.join(process.env.MEDIA_ROOT!, '_performers', path.basename(idxImages[0]))).toString('base64') === idxPng);
const idxRefreshBare = await call('POST', `/api/creators/${idxC}/performer/refresh`, { adult: 1, body: { source: 'indexxx' } });
expect('an Indexxx refresh without a saved page answers 409 and keeps the stored picture', idxRefreshBare.status === 409 && JSON.parse(rowsOf(idxC)[0].images).length === 1);
// Pictures sent along for a source that downloads its own are ignored.
const babeC2 = seed('lauren.b2', 1, '');
const babeWithImages = await call('POST', `/api/creators/${babeC2}/performer/web`, { adult: 1, body: { source: 'babepedia', url: BABE_URL, html: babeHtml(), images: [{ url: 'https://www.babepedia.com/pics/Lauren%20Louise.jpg', data: idxPng }] } });
expect('pictures sent with a Babepedia page are ignored: that source downloads', babeWithImages.status !== 200 || JSON.parse(rowsOf(babeC2)[0].images).length === 0);

// The dialog's reader for a saved file (client/src/savedPage.ts). Chrome on
// Android writes every part "binary": the page as raw UTF-8, a picture as
// raw bytes, including 0x80-0x9F, which a windows-1252 decoder would remap.
// Loaded by a computed path: the client is outside the server's rootDir.
const savedPagePath = new URL('../../client/src/savedPage.ts', import.meta.url).href;
const { byteString, htmlFromMhtml, imagesFromMhtml } = (await import(savedPagePath)) as {
  byteString: (bytes: Uint8Array) => string;
  htmlFromMhtml: (raw: string) => string | null;
  imagesFromMhtml: (raw: string, html: string, budget: number) => { url: string; data: string }[];
};
const rawPicture = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const mhtPage = `<html><body><h1>Zoë – »</h1><img src="${IDX_IMG}"><img src="https://img.indexxx.com/b.png"></body></html>`;
const mhtPart = (type: string, location: string, body: Buffer) => Buffer.concat([Buffer.from(`------B\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: binary\r\nContent-Location: ${location}\r\n\r\n`), body, Buffer.from('\r\n')]);
const mht = Buffer.concat([
  Buffer.from('From: <Saved by Blink>\r\nContent-Type: multipart/related;\r\n\ttype="text/html";\r\n\tboundary="----B"\r\n\r\n'),
  mhtPart('text/html', IDX_URL, Buffer.from(mhtPage, 'utf8')),
  mhtPart('image/jpeg', IDX_IMG, rawPicture),
  mhtPart('image/png', 'https://img.indexxx.com/b.png', Buffer.from('small')),
  mhtPart('image/png', 'https://img.indexxx.com/not-on-the-page.png', rawPicture),
  mhtPart('image/svg+xml', 'https://img.indexxx.com/c.svg', Buffer.from('<svg/>')),
  Buffer.from('------B--\r\n'),
]);
const mhtRaw = byteString(new Uint8Array(mht));
expect('a saved file is read one character per byte', mhtRaw.length === mht.length && mhtRaw.charCodeAt(mht.indexOf(rawPicture) + 0x85) === 0x85);
expect('a binary-encoded saved page keeps its non-ASCII text', htmlFromMhtml(mhtRaw)?.trim() === mhtPage);
const mhtImages = imagesFromMhtml(mhtRaw, mhtPage, 100_000);
expect('pictures of a saved file: those the page shows, byte for byte, largest first', mhtImages.length === 2 && mhtImages[0].url === IDX_IMG && Buffer.from(mhtImages[0].data, 'base64').equals(rawPicture) && Buffer.from(mhtImages[1].data, 'base64').toString() === 'small');
expect('pictures of a saved file stop at the size budget', imagesFromMhtml(mhtRaw, mhtPage, 100).length === 1 && imagesFromMhtml(mhtRaw, mhtPage, 100)[0].url === 'https://img.indexxx.com/b.png');

console.log(`\n${passed} PASS, ${failed} FAIL`);
srv.close();
stub.close();
process.exit(failed ? 1 : 0);
