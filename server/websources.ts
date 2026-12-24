/**
 * Web performer sources, batch 1: IAFD, Boobpedia, Adult Film Database
 * and EuroPornstar -- plain-HTML performer profile pages the editor links
 * by pasting the profile URL, exactly like TheNude (server/thenude.ts).
 *
 * None of these sites has an API: the server validates the pasted URL
 * strictly (https, the source's own hosts, the source's profile path
 * shape), fetches the page itself and parses the labelled fields it
 * carries. Nothing is hotlinked -- picture URLs found on a page go
 * through the same local caching as the other sources
 * (server/media/performerImages.ts) before anything is shown.
 *
 * Honesty rules, mirroring thenude.ts: every field is optional and only
 * stored when the page actually carries it; a birth date is stored in
 * the exact `born` column only when the page states a full date -- a
 * partial date stays text in extras (born_text) and no day is ever
 * invented. Sources disagree with each other often enough that the
 * caller keeps one stored row per source and never merges values across
 * sources. A 429 or a block stops the fetch; nothing is retried in a
 * loop. Redirects are followed only while they stay on the source's
 * hosts.
 *
 * WEBSRC_<KEY>_BASE exists so tests can point a source at a local stub,
 * the THENUDE_BASE pattern; it is never set in production.
 */

const TIMEOUT_MS = 15_000;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

export class WebSourceError extends Error {
  constructor(
    public code: 'bad-url' | 'rate-limited' | 'blocked' | 'http' | 'network' | 'bad-response',
    message: string,
  ) {
    super(message);
    this.name = 'WebSourceError';
  }
}

export interface WebRef {
  /** The source's own performer id (uuid, slug or numeric id, per source). */
  id: string;
  /** Canonical profile URL on the source's www host. */
  url: string;
}

export interface WebMeta {
  source_id: string;
  source_url: string;
  name: string;
  image_url: string | null;
  bio: string | null;
  /** Full ISO date only when the page states one; partial dates stay in extras.born_text. */
  born: string | null;
  birthplace: string | null;
  nationality: string | null;
  gender: string | null;
  aliases: string[];
  extras: Record<string, string>;
  sites: { name: string; url: string }[];
  studios: string[];
  counts: { scenes: number | null; movies: number | null };
  image_urls: string[];
}

// --- HTML helpers (the thenude.ts set, kept local so that module stays untouched) ---

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&nbsp;': ' ',
  '&raquo;': '»',
  '&laquo;': '«',
};
function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_m, n: string) => {
      const code = Number(n);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
    })
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? ' ');
}

const splitList = (v: string | null, cap: number): string[] =>
  (v ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter((a) => a && a.length <= 60)
    .slice(0, cap);

const stripTags = (s2: string): string => s2.replace(/<[^>]*>/g, ' ');

const clean = (v: unknown, max = 300): string | null => {
  const s = typeof v === 'string' ? decodeEntities(v).replace(/\s+/g, ' ').trim() : '';
  return s ? s.slice(0, max) : null;
};

/** Page HTML -> plain text lines (block tags become line breaks). */
function textLines(html: string): string[] {
  const noScripts = html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ');
  const withBreaks = noScripts
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|td|th|h[1-6]|section|article)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ');
  return decodeEntities(withBreaks)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

/**
 * A stated birth date -> the exact ISO date when the page gives a full
 * one ("July 15, 1978", "15 July 1978", "7/15/1978"); anything partial
 * stays text only. Trailing age notes ("(48 years old)") are dropped.
 */
function bornOf(raw: string | null): { born: string | null; bornText: string | null } {
  if (!raw) return { born: null, bornText: null };
  const text = raw.replace(/\s*\([^)]*\)\s*$/, '').slice(0, 60).trim();
  if (!text) return { born: null, bornText: null };
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) return { born: `${iso[1]}-${iso[2]}-${iso[3]}`, bornText: text };
  const mdy = /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(text);
  if (mdy) {
    const mo = MONTHS[mdy[1].toLowerCase()];
    const day = Number(mdy[2]);
    if (mo && day >= 1 && day <= 31) return { born: `${mdy[3]}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`, bornText: text };
  }
  const dmy = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/.exec(text);
  if (dmy) {
    const mo = MONTHS[dmy[2].toLowerCase()];
    const day = Number(dmy[1]);
    if (mo && day >= 1 && day <= 31) return { born: `${dmy[3]}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`, bornText: text };
  }
  const numeric = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (numeric) {
    const mo = Number(numeric[1]);
    const day = Number(numeric[2]);
    if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31) return { born: `${numeric[3]}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`, bornText: text };
  }
  return { born: null, bornText: text };
}

/**
 * Labelled fields from text lines, in the two layouts these sites use:
 * "Label: value" on one line, or the label alone on a line with the value
 * on the next. `block` labels instead collect every following line until
 * the next known label (AKA / alias lists).
 */
function labelledFields(lines: string[], labels: string[], block: string[] = []): Map<string, string[]> {
  const norm = (s: string) => s.toLowerCase().replace(/:$/, '').trim();
  const known = new Set(labels.map(norm));
  const blockSet = new Set(block.map(norm));
  const out = new Map<string, string[]>();
  const push = (key: string, value: string) => {
    const v = value.trim();
    if (!v) return;
    const list = out.get(key) ?? [];
    list.push(v);
    out.set(key, list);
  };
  let currentBlock: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const inline = /^([^:]{2,40}):\s+(.+)$/.exec(line);
    if (inline && known.has(norm(inline[1]))) {
      push(norm(inline[1]), inline[2]);
      currentBlock = blockSet.has(norm(inline[1])) ? norm(inline[1]) : null;
      continue;
    }
    if (known.has(norm(line))) {
      const key = norm(line);
      if (blockSet.has(key)) {
        currentBlock = key;
        continue;
      }
      currentBlock = null;
      if (lines[i + 1] && !known.has(norm(lines[i + 1]))) push(key, lines[i + 1]);
      continue;
    }
    if (currentBlock) {
      if (line.length > 60 || /[:;]$/.test(line)) {
        currentBlock = null;
      } else {
        push(currentBlock, line);
      }
    }
  }
  return out;
}

const first = (fields: Map<string, string[]>, key: string): string | null => clean(fields.get(key)?.[0] ?? null);
const all = (fields: Map<string, string[]>, key: string): string[] => fields.get(key) ?? [];

function h1Of(html: string): string | null {
  const m = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  return m ? clean(m[1].replace(/<[^>]*>/g, ' '), 120) : null;
}

function emptyMeta(ref: WebRef, name: string): WebMeta {
  return {
    source_id: ref.id,
    source_url: ref.url,
    name,
    image_url: null,
    bio: null,
    born: null,
    birthplace: null,
    nationality: null,
    gender: null,
    aliases: [],
    extras: {},
    sites: [],
    studios: [],
    counts: { scenes: null, movies: null },
    image_urls: [],
  };
}

function putExtra(meta: WebMeta, key: string, value: string | null): void {
  if (value) meta.extras[key] = value;
}

// --- Source adapters -----------------------------------------------------------

export interface WebSourceDef {
  key: string;
  label: string;
  hosts: Set<string>;
  parseUrl: (raw: unknown) => WebRef | null;
  parse: (html: string, ref: WebRef) => WebMeta | null;
}

function urlOf(raw: unknown, hosts: Set<string>): URL | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (!hosts.has(u.hostname.toLowerCase())) return null;
  return u;
}

// IAFD: https://www.iafd.com/person.rme/id=<uuid> (older links use perfid=<slug>).
const IAFD_HOSTS = new Set(['www.iafd.com', 'iafd.com']);
const iafd: WebSourceDef = {
  key: 'iafd',
  label: 'IAFD',
  hosts: IAFD_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, IAFD_HOSTS);
    if (!u) return null;
    // IAFD profile URLs carry the id in the path: /person.rme/id=<uuid>
    // (older links: /person.rme/perfid=<slug>); a query form is accepted too.
    const path = /^\/person\.rme\/(?:id=([0-9a-f-]{36})|perfid=([a-z0-9_.-]{2,80}))(?:\/gender=[fm])?\/?$/i.exec(u.pathname);
    const id = path?.[1] ?? u.searchParams.get('id');
    if (id && /^[0-9a-f-]{36}$/i.test(id)) return { id: id.toLowerCase(), url: `https://www.iafd.com/person.rme/id=${id.toLowerCase()}` };
    const perfid = path?.[2] ?? u.searchParams.get('perfid');
    if (perfid && /^[a-z0-9_.-]{2,80}$/i.test(perfid)) return { id: perfid.toLowerCase(), url: `https://www.iafd.com/person.rme/perfid=${perfid.toLowerCase()}` };
    return null;
  },
  parse(html, ref) {
    const name = h1Of(html);
    if (!name) return null;
    const meta = emptyMeta(ref, name);
    const lines = textLines(html);
    const labels = ['AKA', 'Birthday', 'Astrology', 'Birthplace', 'Gender', 'Years Active', 'Ethnicity', 'Nationality', 'Hair Colors', 'Eye Color', 'Height', 'Weight', 'Measurements', 'Tattoos', 'Piercings', 'Shoe size'];
    const f = labelledFields(lines, labels, ['AKA']);
    const b = bornOf(first(f, 'birthday'));
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    meta.birthplace = first(f, 'birthplace');
    meta.nationality = first(f, 'nationality');
    meta.gender = first(f, 'gender');
    putExtra(meta, 'ethnicity', first(f, 'ethnicity'));
    putExtra(meta, 'hair', first(f, 'hair colors'));
    putExtra(meta, 'eye', first(f, 'eye color'));
    putExtra(meta, 'height', first(f, 'height'));
    putExtra(meta, 'weight', first(f, 'weight'));
    putExtra(meta, 'measurements', first(f, 'measurements'));
    putExtra(meta, 'years_active', first(f, 'years active'));
    // The word Astrology also appears in the page's search menu; the
    // profile value is the one that is a zodiac sign.
    const astro = all(f, 'astrology').find((v) => /^(aries|taurus|gemini|cancer|leo|virgo|libra|scorpio|sagittarius|capricorn|aquarius|pisces)$/i.test(v));
    putExtra(meta, 'astrology', astro ?? null);
    putExtra(meta, 'tattoos', first(f, 'tattoos'));
    putExtra(meta, 'piercings', first(f, 'piercings'));
    putExtra(meta, 'shoe_size', first(f, 'shoe size'));
    meta.aliases = all(f, 'aka').filter((a) => a.length <= 60).slice(0, 20);
    // The Databases list links the performer's page on sister databases
    // (EGAFD for European performers); keep them as external sites.
    for (const m of html.matchAll(/<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([^<]{2,40})<\/a>/gi)) {
      if ((/egafd/i.test(m[1]) || /egafd/i.test(m[2])) && new URL(m[1]).pathname.length > 1) meta.sites.push({ name: clean(m[2], 40) ?? 'EGAFD', url: m[1] });
    }
    // The credits button states the filmography size; the table itself
    // names every distributor she is credited with, which is the studio
    // list for this source (the titles themselves are IAFD's catalogue,
    // not imported).
    const credits = /Performer Credits \((\d+)\)/.exec(html);
    if (credits) putExtra(meta, 'credits', credits[1]);
    const dists = [...html.matchAll(/<a href="\/distrib\.rme\/[^"]*">([^<]+)<\/a>/gi)].map((m) => clean(m[1], 60)).filter((d): d is string => !!d);
    meta.studios = [...new Set(dists)].slice(0, 80);
    const shot = /<img[^>]+src=["'](https:\/\/www\.iafd\.com\/graphics\/headshots\/[^"']+\.jpe?g)["']/i.exec(html);
    if (shot) {
      meta.image_url = shot[1];
      meta.image_urls = [shot[1]];
    }
    return meta;
  },
};

// Boobpedia (MediaWiki): https://www.boobpedia.com/boobs/<Name_With_Underscores>
const BOOB_HOSTS = new Set(['www.boobpedia.com', 'boobpedia.com']);
const boobpedia: WebSourceDef = {
  key: 'boobpedia',
  label: 'Boobpedia',
  hosts: BOOB_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, BOOB_HOSTS);
    if (!u) return null;
    const m = /^\/boobs\/([A-Za-z0-9][A-Za-z0-9_.'-]*)$/.exec(u.pathname);
    if (!m) return null;
    return { id: m[1], url: `https://www.boobpedia.com/boobs/${m[1]}` };
  },
  parse(html, ref) {
    const name = h1Of(html);
    if (!name) return null;
    const meta = emptyMeta(ref, name);
    const lines = textLines(html);
    const labels = ['Born', 'Also known as', 'Years active', 'Ethnicity', 'Nationality', 'Measurements', 'Bra/cup size', 'Boobs', 'Height', 'Weight', 'Body type', 'Hair', 'Hair color', 'Hair colour', 'Eye color', 'Eye colour', 'Pubic hair', 'Solo', 'Girl/girl', 'Boy/girl', 'Special'];
    const f = labelledFields(lines, labels);
    // The infobox splits the Born value across elements; the article's
    // first paragraph states it whole: "(born July 15, 1978 in Prague)".
    const text = lines.join(' ');
    const intro = /\(born\s+([A-Z][a-z]+\s+\d{1,2},\s+\d{4})(?:\s+in\s+([^)]{2,60}))?\)/.exec(text);
    const b = bornOf(intro ? intro[1] : first(f, 'born'));
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    meta.birthplace = intro?.[2] ? clean(intro[2], 120) : null;
    meta.nationality = first(f, 'nationality');
    putExtra(meta, 'ethnicity', first(f, 'ethnicity'));
    putExtra(meta, 'measurements', first(f, 'measurements'));
    putExtra(meta, 'cupsize', first(f, 'bra/cup size'));
    putExtra(meta, 'height', first(f, 'height'));
    putExtra(meta, 'weight', first(f, 'weight'));
    putExtra(meta, 'body_type', first(f, 'body type'));
    for (const [k, v] of f) f.set(k, v.map((x) => x.replace(/\[\s*\d+\s*\]/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean));
    putExtra(meta, 'hair', first(f, 'hair') ?? first(f, 'hair color') ?? first(f, 'hair colour'));
    putExtra(meta, 'eye', first(f, 'eye color') ?? first(f, 'eye colour'));
    putExtra(meta, 'years_active', first(f, 'years active'));
    meta.aliases = splitList(first(f, 'also known as'), 20);
    putExtra(meta, 'breasts', first(f, 'boobs'));
    putExtra(meta, 'pubic_hair', first(f, 'pubic hair'));
    // The Performances rows are her activity list, in the wiki's own terms.
    const acts = [...splitList(first(f, 'solo'), 20), ...splitList(first(f, 'girl/girl'), 20), ...splitList(first(f, 'boy/girl'), 20), ...splitList(first(f, 'special'), 20)];
    putExtra(meta, 'activities', acts.length ? [...new Set(acts)].slice(0, 30).join(', ') : null);
    // Icon links in the infobox (Databases, Links and profiles): the
    // wrapping span's title names the target, the anchor is her page there.
    for (const m of html.matchAll(/<span[^>]*\btitle="([^"]{2,40})"[^>]*>\s*<span typeof="mw:File">\s*<a href="(https?:\/\/[^"]+)"/gi)) {
      const name = clean(m[1], 40);
      if (name && !meta.sites.some((x) => x.url === m[2])) meta.sites.push({ name, url: m[2] });
    }
    // The link lists (Big boob movies / pictures, External links) name
    // her page on each site: <a class="external" href="her page">name</a>
    // on <a href="/boobs/Site">Site</a>. Tracking parameters are dropped.
    for (const m of html.matchAll(/<a[^>]+class="external[^"]*"[^>]*href="(https?:\/\/[^"]+)"[^>]*>[^<]*<\/a>\s*on\s*(?:<span typeof="mw:File">[\s\S]*?<\/span>\s*)?<a href="\/boobs\/[^"]*"[^>]*>([^<]+)<\/a>/gi)) {
      const name = clean(m[2], 60);
      if (!name) continue;
      let url = m[1].replace(/&amp;/g, '&');
      try {
        const u = new URL(url);
        for (const k of [...u.searchParams.keys()]) if (k.startsWith('utm_')) u.searchParams.delete(k);
        url = u.toString();
      } catch { /* keep the URL as printed */ }
      if (!meta.sites.some((x) => x.url === url)) meta.sites.push({ name, url });
      if (meta.sites.length >= 40) break;
    }
    // Partial Filmography: the Company column is this source's studio
    // list (the titles themselves are the wiki's catalogue, not imported).
    const filmStart = html.indexOf('Partial Filmography');
    if (filmStart >= 0) {
      const seg = html.slice(filmStart, filmStart + 120_000);
      const companies: string[] = [];
      for (const row of seg.split('<tr').slice(1)) {
        const tds = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => clean(stripTags(x[1]), 60));
        const company = tds.length >= 6 ? tds[3] : null;
        if (company && !companies.includes(company)) companies.push(company);
        if (companies.length >= 40) break;
      }
      meta.studios = companies;
    }
    // Infobox portrait: a /wiki/images/thumb/ URL whose file is the page's
    // own portrait; the full-size original drops the thumb segments.
    const thumbs = [...html.matchAll(/<img[^>]+src=["'](\/wiki\/images\/thumb\/[^"']+)["']/gi)].map((m) => m[1]);
    const own = thumbs.find((t) => t.toLowerCase().includes(`/${ref.id.toLowerCase()}.jpg/`)) ?? thumbs[0];
    if (own) {
      const full = `https://www.boobpedia.com${own.replace('/thumb/', '/').replace(/\/[^/]+$/, '')}`;
      meta.image_url = full;
      meta.image_urls = [full];
    }
    return meta;
  },
};

// Adult Film Database: https://www.adultfilmdatabase.com/actor/<slug>-<numericId>/
const AFDB_HOSTS = new Set(['www.adultfilmdatabase.com', 'adultfilmdatabase.com']);
const afdb: WebSourceDef = {
  key: 'afdb',
  label: 'Adult Film Database',
  hosts: AFDB_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, AFDB_HOSTS);
    if (!u) return null;
    const m = /^\/actor\/([a-z0-9][a-z0-9-]*)-(\d+)\/?$/i.exec(u.pathname);
    if (!m) return null;
    return { id: m[2], url: `https://www.adultfilmdatabase.com/actor/${m[1].toLowerCase()}-${m[2]}/` };
  },
  parse(html, ref) {
    const name = h1Of(html);
    if (!name) return null;
    const meta = emptyMeta(ref, name);
    const lines = textLines(html);
    const labels = ['Aliases', 'Origin', 'Date of Birth', 'Links', 'Vendor Links', 'Timeline', 'Appearance'];
    const f = labelledFields(lines, labels, ['Aliases', 'Origin']);
    const b = bornOf(first(f, 'date of birth'));
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    // The Origin block lists ethnicity first, then nationality.
    const origin = all(f, 'origin');
    putExtra(meta, 'ethnicity', origin[0] ?? null);
    meta.nationality = origin[1] ?? null;
    // Feature tags on the page read "Blue eyes" / "Brunette hair".
    for (const line of lines.slice(0, 120)) {
      if (/^[A-Z][a-z]+(?: [A-Z][a-z]+)? eyes$/.test(line)) putExtra(meta, 'eye', line.replace(/ eyes$/, ''));
      if (/^[A-Z][a-z]+(?: [A-Z][a-z]+)? hair$/.test(line)) putExtra(meta, 'hair', line.replace(/ hair$/, ''));
    }
    meta.aliases = [...new Set(all(f, 'aliases'))]
      .filter((a) => a.length <= 60 && !/eyes$|hair$/.test(a) && !/^\d/.test(a))
      .slice(0, 20);
    return meta;
  },
};

// EuroPornstar: https://www.europornstar.com/<Name-With-Dashes>/
const EPS_HOSTS = new Set(['www.europornstar.com', 'europornstar.com']);
const europornstar: WebSourceDef = {
  key: 'europornstar',
  label: 'EuroPornstar',
  hosts: EPS_HOSTS,
  parseUrl(raw) {
    const u = urlOf(raw, EPS_HOSTS);
    if (!u) return null;
    const m = /^\/([A-Za-z][A-Za-z0-9-]*)\/?$/.exec(u.pathname);
    if (!m || /^(index|models|galleries|videos|search|contact|about)$/i.test(m[1])) return null;
    return { id: m[1].toLowerCase(), url: `https://www.europornstar.com/${m[1]}/` };
  },
  parse(html, ref) {
    const title = /<title>([^<]+?)\s+Porn Galleries/i.exec(html);
    const name = title ? clean(title[1], 120) : null;
    if (!name) return null;
    const meta = emptyMeta(ref, name);
    const lines = textLines(html);
    const labels = ['Also Named', 'Nationality', 'Birth date', 'Natural Tits', 'Hardcore Scenes', 'Measurements', 'Model Status'];
    const f = labelledFields(lines, labels);
    const b = bornOf(first(f, 'birth date'));
    meta.born = b.born;
    putExtra(meta, 'born_text', b.born ? null : b.bornText);
    meta.nationality = first(f, 'nationality');
    putExtra(meta, 'measurements', first(f, 'measurements'));
    const natural = first(f, 'natural tits');
    if (natural) putExtra(meta, 'breasts', /^yes$/i.test(natural) ? 'Natural' : 'Enhanced');
    meta.aliases = (first(f, 'also named') ?? '')
      .split(',')
      .map((a) => a.trim())
      .filter((a) => a && a.length <= 60)
      .slice(0, 20);
    // The short editorial paragraph is the page's only long line of prose.
    const bio = lines.find((l) => l.length > 150 && !/visit|sample|galleries at/i.test(l));
    meta.bio = bio ? clean(bio, 2000) : null;
    // Sample pictures sit next to the page: <slug>.jpg and t/<slug><n>.jpg.
    const imgs = [...html.matchAll(/(?:src|href)=["']((?:t\/)?[A-Za-z0-9-]+\.jpe?g)["']/gi)]
      .map((m) => m[1])
      .filter((p) => p.toLowerCase().includes(ref.id.replace(/-/g, '')) || p.toLowerCase().includes(ref.id));
    const abs = [...new Set(imgs)].slice(0, 9).map((p) => new URL(p, ref.url).toString());
    if (abs.length) {
      meta.image_url = abs[0];
      meta.image_urls = abs;
    }
    return meta;
  },
};

export const WEB_SOURCES: Record<string, WebSourceDef> = {
  iafd,
  boobpedia,
  afdb,
  europornstar,
};

export const WEB_SOURCE_KEYS = Object.keys(WEB_SOURCES);

export function isWebSource(source: string): boolean {
  return Object.prototype.hasOwnProperty.call(WEB_SOURCES, source);
}

export function parseWebUrl(source: string, raw: unknown): WebRef | null {
  const def = WEB_SOURCES[source];
  return def ? def.parseUrl(raw) : null;
}

// --- Fetching -------------------------------------------------------------------

function baseOverride(source: string): string | null {
  const v = process.env[`WEBSRC_${source.toUpperCase()}_BASE`];
  return v ? v.replace(/\/$/, '') : null;
}

async function fetchPage(def: WebSourceDef, ref: WebRef): Promise<string> {
  const override = baseOverride(def.key);
  let url = override ? `${override}${new URL(ref.url).pathname}${new URL(ref.url).search}` : ref.url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
      });
    } catch {
      throw new WebSourceError('network', `Could not reach ${def.label}`);
    }
    if (res.status === 429) throw new WebSourceError('rate-limited', `${def.label} is rate-limiting requests; try again later`);
    if (res.status === 403 || res.status === 401) throw new WebSourceError('blocked', `${def.label} refused the request`);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || hop === MAX_REDIRECTS) throw new WebSourceError('http', `${def.label} answered HTTP ${res.status}`);
      const next = new URL(loc, url);
      if (!override && !def.hosts.has(next.hostname.toLowerCase())) throw new WebSourceError('blocked', `${def.label} redirected off-site`);
      url = next.toString();
      continue;
    }
    if (!res.ok) throw new WebSourceError('http', `${def.label} answered HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_PAGE_BYTES) throw new WebSourceError('bad-response', `The ${def.label} page is unexpectedly large`);
    return buf.toString('utf8');
  }
  throw new WebSourceError('http', `${def.label} redirected too often`);
}

/** Fetch and parse one performer profile page from a web source. */
export async function getWebPerformer(source: string, rawUrl: string): Promise<WebMeta> {
  const def = WEB_SOURCES[source];
  if (!def) throw new WebSourceError('bad-url', 'Unknown performer source');
  const ref = def.parseUrl(rawUrl);
  if (!ref) throw new WebSourceError('bad-url', `Paste a ${def.label} profile URL`);
  try {
    const html = await fetchPage(def, ref);
    const meta = def.parse(html, ref);
    if (!meta) throw new WebSourceError('bad-response', `No performer profile was found on that ${def.label} page`);
    return meta;
  } catch (e) {
    // Some sources are case-sensitive about the name in the URL while
    // other databases store it lowercased (ThePornDB stores Boobpedia
    // and EuroPornstar links in lowercase, which those sites 404). On a
    // 404, retry once with each name segment capitalised.
    if (!(e instanceof WebSourceError) || e.code !== 'http' || !/404/.test(e.message)) throw e;
    const altId = ref.id.replace(/(^|[_-])([a-z])/g, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
    if (altId === ref.id) throw e;
    const altRef = def.parseUrl(ref.url.replace(ref.id, altId));
    if (!altRef) throw e;
    const html = await fetchPage(def, altRef);
    const meta = def.parse(html, altRef);
    if (!meta) throw e;
    return meta;
  }
}
