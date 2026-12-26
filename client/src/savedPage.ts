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
    return body;
  }
  return null;
}

/** Drops what the parser never reads, to keep the upload small. */
export function slimHtml(html: string): string {
  return html
    .replace(/<(script|style|svg|noscript|iframe)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s(src|href)=(["'])data:[^"']*\2/gi, '')
    .replace(/[ \t]+/g, ' ');
}

export async function readSavedPage(file: File): Promise<string> {
  if (file.size > 40 * 1024 * 1024) throw new Error('That file is too large to be a saved profile page');
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Latin-1 keeps every byte intact, which an MHTML archive needs; a plain
  // HTML file is decoded as UTF-8 instead.
  const latin1 = new TextDecoder('latin1').decode(bytes);
  const html = htmlFromMhtml(latin1) ?? new TextDecoder('utf-8').decode(bytes);
  if (!/<html[\s>]|<body[\s>]|<h1[\s>]/i.test(html)) throw new Error('That file is not a saved web page (.html or .mhtml)');
  const slim = slimHtml(html);
  if (slim.length > MAX_HTML_CHARS) throw new Error('The saved page is too large to upload');
  return slim;
}
