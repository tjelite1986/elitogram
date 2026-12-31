/**
 * Reads a profile page the editor saved in their own browser, for a
 * performer source that refuses server requests. Accepts a plain .html
 * file or the single-file .mhtml a browser's "download page" produces,
 * and returns the page's HTML without scripts, styles and inline images,
 * so it fits the API's request size.
 */

const MAX_HTML_CHARS = 900_000;

function decodeQuotedPrintable(body: string): Uint8Array {
  const text = body.replace(/=\r?\n/g, '');
  const out = new Uint8Array(text.length);
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const hex = text[i] === '=' ? text.slice(i + 1, i + 3) : '';
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      out[n++] = parseInt(hex, 16);
      i += 2;
    } else {
      out[n++] = text.charCodeAt(i) & 0xff;
    }
  }
  return out.subarray(0, n);
}

function decodeBase64(body: string): Uint8Array {
  const bin = atob(body.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The first text/html part of an MHTML archive, decoded; null when `raw` is not MHTML. */
export function htmlFromMhtml(raw: string): string | null {
  const head = raw.slice(0, 4000);
  const boundary = /Content-Type:\s*multipart\/related;[\s\S]*?boundary="?([^"\r\n;]+)"?/i.exec(head)?.[1];
  if (!boundary) return null;
  for (const part of raw.split(`--${boundary}`).slice(1)) {
    const split = /\r?\n\r?\n/.exec(part);
    if (!split) continue;
    const headers = part.slice(0, split.index);
    if (!/Content-Type:\s*text\/html/i.test(headers)) continue;
    const body = part.slice(split.index + split[0].length);
    const encoding = /Content-Transfer-Encoding:\s*([\w-]+)/i.exec(headers)?.[1]?.toLowerCase();
    if (encoding === 'quoted-printable') return new TextDecoder('utf-8').decode(decodeQuotedPrintable(body));
    if (encoding === 'base64') return new TextDecoder('utf-8').decode(decodeBase64(body));
    // "binary" (Chrome on Android) and 8bit: the part is the page's own
    // UTF-8 bytes, which `raw` holds one byte per character.
    return new TextDecoder('utf-8').decode(Uint8Array.from(body, (ch) => ch.charCodeAt(0) & 0xff));
  }
  return null;
}

export interface SavedImage {
  url: string;
  /** The picture's bytes, base64. */
  data: string;
}

export interface SavedPage {
  html: string;
  /** Pictures the archive carries, for a source whose pictures only a browser can load. */
  images: SavedImage[];
}

const MAX_IMAGE_CHARS = 400_000;

/**
 * The raster pictures of an MHTML archive that `html` shows, largest
 * first (a profile picture outweighs the thumbnails around it), as many
 * as fit in `budget` base64 characters.
 */
export function imagesFromMhtml(raw: string, html: string, budget: number): SavedImage[] {
  const boundary = /Content-Type:\s*multipart\/related;[\s\S]*?boundary="?([^"\r\n;]+)"?/i.exec(raw.slice(0, 4000))?.[1];
  if (!boundary) return [];
  const found: SavedImage[] = [];
  for (const part of raw.split(`--${boundary}`).slice(1)) {
    const split = /\r?\n\r?\n/.exec(part);
    if (!split) continue;
    const headers = part.slice(0, split.index);
    if (!/Content-Type:\s*image\/(?:jpeg|png|webp|gif)\b/i.test(headers)) continue;
    const url = /Content-Location:\s*(https:\/\/\S{1,580})/i.exec(headers)?.[1];
    if (!url || !html.includes(url)) continue;
    const body = part.slice(split.index + split[0].length).replace(/\r?\n$/, '');
    const encoding = /Content-Transfer-Encoding:\s*([\w-]+)/i.exec(headers)?.[1]?.toLowerCase();
    let data: string;
    try {
      // A binary part is already one byte per character, which is what btoa takes.
      data = encoding === 'base64' ? body.replace(/\s+/g, '') : btoa(body);
    } catch {
      continue;
    }
    if (data && data.length <= MAX_IMAGE_CHARS && !found.some((x) => x.url === url)) found.push({ url, data });
  }
  found.sort((a, b) => b.data.length - a.data.length);
  const out: SavedImage[] = [];
  let used = 0;
  for (const img of found) {
    if (out.length >= 40 || used + img.data.length > budget) continue;
    used += img.data.length;
    out.push(img);
  }
  return out;
}

/** Drops what the parser never reads, to keep the upload small. */
export function slimHtml(html: string): string {
  return html
    // A page's structured data (ld+json) is kept: some parsers read it.
    .replace(/<(script|style|svg|noscript|iframe)\b(?![^<>]{0,200}application\/ld\+json)[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s(src|href)=(["'])data:[^"']*\2/gi, '')
    .replace(/[ \t]+/g, ' ');
}

/** The bytes as a string of the same length, one character (0-255) per byte. */
export function byteString(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return out;
}

export async function readSavedPage(file: File): Promise<SavedPage> {
  if (file.size > 40 * 1024 * 1024) throw new Error('That file is too large to be a saved profile page');
  const bytes = new Uint8Array(await file.arrayBuffer());
  // One character per byte keeps an MHTML archive intact; a plain HTML file
  // is decoded as UTF-8 instead. Not TextDecoder('latin1'): in a browser
  // that label means windows-1252, which remaps the bytes 0x80-0x9F.
  const latin1 = byteString(bytes);
  const archived = htmlFromMhtml(latin1);
  const html = archived ?? new TextDecoder('utf-8').decode(bytes);
  if (!/<html[\s>]|<body[\s>]|<h1[\s>]/i.test(html)) throw new Error('That file is not a saved web page (.html or .mhtml)');
  const slim = slimHtml(html);
  if (slim.length > MAX_HTML_CHARS) throw new Error('The saved page is too large to upload');
  // The request is capped at 1 MB; the page's quotes grow when it is sent as JSON.
  const images = archived === null ? [] : imagesFromMhtml(latin1, slim, Math.max(0, 850_000 - Math.round(slim.length * 1.15)));
  return { html: slim, images };
}
