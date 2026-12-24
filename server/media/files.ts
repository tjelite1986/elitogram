import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';

// App-owned folders inside the media root. All start with "_", and creator
// handles may never start with "_" — the reserved list below is a second guard.
export const APP_DIRS = {
  avatars: '_avatars',
  banners: '_banners',
  stories: '_stories',
  performers: '_performers',
  thumbs: '_thumbs',
  users: '_users',
  tmp: '_tmp',
} as const;

const RESERVED = new Set([
  'avatars', 'avatar', 'banners', 'banner', 'stories', 'story', 'thumbs', 'thumbnails', 'users', 'user',
  'tmp', 'temp', 'import', 'imports', 'backup', 'backups', 'cookies', 'trash', 'media', 'data', 'api',
  'static', 'assets', 'uploads', 'upload', 'unsorted', 'unmatched', 'lost+found', 'admin', 'settings',
]);

export function isReservedName(name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n || n.startsWith('_') || n.startsWith('.')) return true;
  if (RESERVED.has(n)) return true;
  return Object.values(APP_DIRS).some((d) => d.toLowerCase() === n);
}

const HANDLE_RE = /^[a-z0-9][a-z0-9._-]{0,59}$/;

/** Returns an error message, or null when the handle is acceptable. */
export function validateHandle(handle: string): string | null {
  const h = handle.trim().toLowerCase();
  if (!HANDLE_RE.test(h)) return 'Handle must be 1-60 characters: a-z, 0-9, ".", "_" or "-", starting with a letter or digit';
  if (isReservedName(h)) return `"${h}" is a reserved name`;
  if (h.includes('..')) return 'Handle may not contain ".."';
  return null;
}

/** Resolves a path relative to the media root and refuses anything that escapes it. */
/**
 * A media row's identity beyond its SQLite id, which is reused after the
 * highest row is purged. Derived files (thumbnails) and references (a creator
 * picture cropped from a post) carry it, so a new row that inherits the id of
 * a purged one never inherits what was derived from the old bytes.
 */
export function mediaIdentity(m: { id: number; sha256?: string | null; path: string; created_at: number }): string {
  const basis = m.sha256 || `${m.path}|${m.created_at}`;
  return `${m.id}-${crypto.createHash('sha256').update(basis).digest('hex').slice(0, 12)}`;
}

export function mediaAbs(rel: string): string {
  const root = config.mediaRoot;
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error(`Path escapes media root: ${rel}`);
  return abs;
}

export function mediaRel(abs: string): string {
  return path.relative(config.mediaRoot, abs).split(path.sep).join('/');
}

export function ensureMediaDirs(): void {
  fs.mkdirSync(config.mediaRoot, { recursive: true });
  for (const d of Object.values(APP_DIRS)) fs.mkdirSync(path.join(config.mediaRoot, d), { recursive: true });
  fs.mkdirSync(config.importDir, { recursive: true });
  fs.mkdirSync(config.backupDir, { recursive: true });
}

export interface Sniffed {
  kind: 'image' | 'video';
  mime: string;
  ext: string;
}

/** Identifies a media file by its leading bytes; the extension is never trusted. */
export function sniffBuffer(b: Buffer): Sniffed | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: 'image', mime: 'image/jpeg', ext: '.jpg' };
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: 'image', mime: 'image/png', ext: '.png' };
  if (b.toString('ascii', 0, 6) === 'GIF87a' || b.toString('ascii', 0, 6) === 'GIF89a') return { kind: 'image', mime: 'image/gif', ext: '.gif' };
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return { kind: 'image', mime: 'image/webp', ext: '.webp' };
  if (b.toString('ascii', 4, 8) === 'ftyp') {
    const brand = b.toString('ascii', 8, 12);
    if (brand === 'avif' || brand === 'avis') return { kind: 'image', mime: 'image/avif', ext: '.avif' };
    if (['heic', 'heix', 'mif1', 'msf1', 'hevc'].includes(brand)) return null; // browsers can't show HEIC
    if (brand === 'qt  ') return { kind: 'video', mime: 'video/quicktime', ext: '.mov' };
    return { kind: 'video', mime: 'video/mp4', ext: '.mp4' };
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { kind: 'video', mime: 'video/webm', ext: '.webm' };
  return null;
}

export async function sniffFile(abs: string): Promise<Sniffed | null> {
  const fh = await fsp.open(abs, 'r');
  try {
    const buf = Buffer.alloc(64);
    const { bytesRead } = await fh.read(buf, 0, 64, 0);
    return sniffBuffer(buf.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

export function sha256File(abs: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(abs).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
  });
}

function safeBase(name: string): string {
  const base = path.basename(name).replace(/\.[^.]*$/, '').normalize('NFKD').replace(/[^\w.-]+/g, '_').replace(/^[._]+/, '');
  return base.slice(0, 80) || 'file';
}

/** Picks a free file name inside a media-root folder. */
export async function uniqueTarget(dirRel: string, nameHint: string, ext: string): Promise<string> {
  const dirAbs = mediaAbs(dirRel);
  await fsp.mkdir(dirAbs, { recursive: true });
  const base = safeBase(nameHint);
  for (let i = 0; i < 1000; i++) {
    const name = i === 0 ? `${base}${ext}` : `${base}_${i}${ext}`;
    const abs = path.join(dirAbs, name);
    if (!fs.existsSync(abs)) return abs;
  }
  return path.join(dirAbs, `${base}_${crypto.randomBytes(4).toString('hex')}${ext}`);
}

/**
 * Moves a file without ever replacing one: an existing `dest` fails with EEXIST.
 * A hard link places the file, then the source goes. Across mounts (or where
 * the source cannot be linked) the bytes are copied to a temporary name only
 * this call owns, beside `dest`, and that copy is linked to `dest`; only the
 * temporary name is ever cleaned up, so a failure never removes a file another
 * writer placed. When the source cannot be removed afterwards (another move
 * took it first), the new `dest`, which this call created, is removed again.
 */
export async function moveFile(src: string, dest: string): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fsp.link(src, dest);
  } catch (err: any) {
    if (err.code !== 'EXDEV' && err.code !== 'EPERM' && err.code !== 'ENOTSUP') throw err;
    const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.part-${crypto.randomBytes(6).toString('hex')}`);
    try {
      await fsp.copyFile(src, tmp, fs.constants.COPYFILE_EXCL);
      try {
        await fsp.link(tmp, dest);
      } catch (linkErr: any) {
        if (linkErr.code !== 'EPERM' && linkErr.code !== 'ENOTSUP') throw linkErr;
        // A file system without hard links: an exclusive copy. On failure `dest`
        // is left alone, since this call cannot tell whether it created it.
        await fsp.copyFile(tmp, dest, fs.constants.COPYFILE_EXCL);
      }
    } finally {
      await fsp.unlink(tmp).catch(() => undefined);
    }
  }
  try {
    await fsp.unlink(src);
  } catch (err) {
    await fsp.unlink(dest).catch(() => undefined);
    throw err;
  }
}

/**
 * Moves a file to a free name in `dirRel` and returns its absolute path. Two
 * writers may pick the same free name at once; the loser takes the next one.
 */
export async function placeFile(src: string, dirRel: string, nameHint: string, ext: string): Promise<string> {
  for (let i = 0; ; i++) {
    const dest = await uniqueTarget(dirRel, nameHint, ext);
    try {
      await moveFile(src, dest);
      return dest;
    } catch (err: any) {
      if (err.code === 'EEXIST' && i < 20) continue;
      throw err;
    }
  }
}

export function creatorDir(handle: string): string {
  const err = validateHandle(handle);
  if (err) throw new Error(err);
  return handle.toLowerCase();
}

export function userDir(userId: number): string {
  return `${APP_DIRS.users}/${userId}`;
}
