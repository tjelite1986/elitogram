import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { addMediaToPost, createCreator, createPost, currentPostAudience, findCreatorByName, indexPost, type IncomingFile } from '../library.js';
import { APP_DIRS, mediaAbs, validateHandle, moveFile, sha256File, sniffBuffer } from '../media/files.js';
import { effectiveAudience } from '../audience.js';
import { notifyFollowers } from '../notify.js';
import { fetchPerformerImage } from '../media/performerImages.js';
import { squareAvatar } from './maintenance.js';
import type { JobContext } from './scheduler.js';

const MEDIA_EXT = /\.(jpe?g|png|gif|webp|avif|mp4|m4v|mov|webm)$/i;
const SIDECAR_EXT = /\.(txt|json)$/i;
const PARTIAL = /\.(part|tmp|crdownload|filepart|partial|download)$|^\./i;
const DONE_DIR = '.processed';
const REJECTED_DIR = '.rejected';
/** How long after a file's last change the scan waits before it takes the file's identity. */
const CTIME_SETTLE_MS = 100;
/** Private holding folder of the source-folder cleanup; the scan skips dot-folders. */
const CLEANUP_DIR = '.cleanup';

export interface PendingFile {
  rel: string;
  abs: string;
  size: number;
  mtime: number;
  /** Which file this was at scan time (see fileIdentity): the cleanup deletes only this very file. */
  id?: string;
  young: boolean;
}

/**
 * Names one file object, not one path: device, inode, size and the exact
 * modification and change times. The change time is what tells a file that
 * was deleted and written again apart from the one scanned, also when the
 * filesystem hands the new file the old inode number and the writer set
 * the old modification time back: nothing can set a change time.
 */
export function fileIdentity(st: fs.BigIntStats): string | undefined {
  return st.isFile() ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : undefined;
}

async function walk(dir: string, base: string, depth: number, out: PendingFile[]): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < 2) await walk(abs, base, depth + 1, out);
      continue;
    }
    if (!e.isFile() || PARTIAL.test(e.name)) continue;
    // Change times tick coarsely (a few ms): a file written again within the
    // very tick this one was last changed in could not be told apart from it.
    // So the identity of a file changed a moment ago is taken only once that
    // tick is surely over; any later rewrite then carries a later change time.
    // Size, time, age and identity all come from one snapshot, the last one
    // taken, so they always describe the same file. A file that changed
    // while the scan waited gets no identity: the cleanup leaves it alone.
    let big = await fsp.lstat(abs, { bigint: true }).catch(() => null);
    if (!big || !big.isFile()) continue;
    let id = fileIdentity(big);
    if (Math.abs(Date.now() - Number(big.ctimeMs)) < CTIME_SETTLE_MS) {
      await new Promise((r) => setTimeout(r, CTIME_SETTLE_MS));
      const settled = await fsp.lstat(abs, { bigint: true }).catch(() => null);
      if (!settled || !settled.isFile()) continue;
      if (fileIdentity(settled) !== id) id = undefined;
      big = settled;
    }
    const mtime = Number(big.mtimeNs) / 1e6;
    out.push({ rel: path.relative(base, abs), abs, size: Number(big.size), mtime, id, young: Date.now() - mtime < config.importMinAgeSec * 1000 });
  }
}

export async function scanImportDir(): Promise<PendingFile[]> {
  const out: PendingFile[] = [];
  await walk(config.importDir, config.importDir, 0, out);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

const DATE_TOKEN = /(?:^|[_ .-])((?:19|20)\d{2}-?\d{2}-?\d{2}(?:[_ T-]?\d{2}[-.:]?\d{2}[-.:]?\d{2})?|\d{10,13})(?=$|[_ .-])/;

/** Guesses a handle from a file name like "some.handle_2024-05-01_12-00-00_1.jpg". */
export function handleFromFileName(stem: string): string | null {
  const m = DATE_TOKEN.exec(stem);
  if (!m || m.index === 0) return null;
  const candidate = stem.slice(0, m.index).replace(/[_ .-]+$/, '').toLowerCase();
  return validateHandle(candidate) ? null : candidate;
}

function dateFromName(stem: string): number | null {
  const m = DATE_TOKEN.exec(stem);
  if (!m) return null;
  const raw = m[1];
  if (/^\d{10,13}$/.test(raw)) {
    const n = Number(raw);
    const ms = raw.length === 13 ? n : n * 1000;
    return ms > Date.UTC(2005, 0, 1) && ms < Date.now() + 86_400_000 ? ms : null;
  }
  const d = raw.replace(/[^\d]/g, '');
  const iso = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(8, 10) || '12'}:${d.slice(10, 12) || '00'}:${d.slice(12, 14) || '00'}`;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * Strips a trailing index ("_1", " (2)", "-3") from a file stem. This used to
 * group unkeyed import files that only differ by that index into one post;
 * unkeyed files now import one post per file (see runImport), so the helper is
 * kept exported for other callers that still reason about base stems.
 */
export function groupKey(stem: string): string {
  return stem.replace(/(?:[_ -]\(?\d{1,2}\)?|\s\(\d+\))$/, '');
}

/** Finds the creator a file belongs to: its subfolder, then the longest known handle or alias it starts with, then a parsed handle. */
function resolveCreator(f: PendingFile): { id: number; created: boolean } | { unmatched: string } {
  const parts = f.rel.split(path.sep);
  if (parts.length > 1) {
    const folder = parts[0].toLowerCase();
    const found = findCreatorByName(folder);
    if (found) return { id: found.id, created: false };
    if (validateHandle(folder)) return { unmatched: `folder "${parts[0]}" is not a valid creator handle` };
    return { id: createCreator(folder), created: true };
  }
  const stem = path.basename(f.rel).replace(/\.[^.]+$/, '').toLowerCase();
  const names = db
    .prepare(
      `SELECT handle AS name, id FROM creators WHERE deleted = 0
       UNION ALL SELECT a.alias, a.creator_id FROM creator_aliases a JOIN creators c ON c.id = a.creator_id WHERE c.deleted = 0`,
    )
    .all() as { name: string; id: number }[];
  let best: { name: string; id: number } | null = null;
  for (const n of names) {
    if (stem === n.name || (stem.startsWith(n.name) && /[_ .-]/.test(stem[n.name.length] ?? ''))) {
      if (!best || n.name.length > best.name.length) best = n;
    }
  }
  if (best) return { id: best.id, created: false };
  const parsed = handleFromFileName(stem);
  if (parsed) return { id: createCreator(parsed), created: true };
  return { unmatched: 'no creator matches the file name' };
}

interface FileMeta {
  sidecar: string | null;
  caption: string;
  shortcode: string | null;
  postUrl: string | null;
  index: number | null;
  /** Grabbit deliveries: a stable post key (groups a carousel, dedups re-deliveries), audience and metadata. */
  postKey: string | null;
  audience: 'general' | 'unknown' | 'adult' | null;
  extra: Record<string, unknown> | null;
}

/** Keeps the fields Grabbit may deliver in `meta`, bounded in size. */
function cleanExtra(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const j = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const s = (x: unknown, max: number) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, max) : undefined);
  out.platform = s(j.platform, 40);
  out.origin = s(j.origin, 40);
  out.downloaded_at = s(j.downloaded_at, 40);
  if (Array.isArray(j.tags)) {
    const tags = j.tags.map((t) => s(t, 60)).filter(Boolean).slice(0, 30);
    if (tags.length) out.tags = tags;
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return Object.keys(out).length ? out : null;
}

/** Sidecars are small; anything larger is not one. */
const SIDECAR_MAX_BYTES = 256 * 1024;

/**
 * Reads a sidecar from the drop folder: a regular file only (a symlink could
 * point anywhere the service can read), opened without following links and
 * capped in size before it is parsed.
 */
async function readSidecarText(abs: string): Promise<string | null> {
  let fh: fsp.FileHandle | null = null;
  try {
    // Non-blocking, so a FIFO planted under a sidecar name cannot stall the import.
    fh = await fsp.open(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = await fh.stat();
    if (!st.isFile() || st.size > SIDECAR_MAX_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    const { bytesRead } = await fh.read(buf, 0, st.size, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** A sidecar's JSON object, or null when it is missing, unsafe, malformed or not a plain object. */
async function readJson(abs: string): Promise<any> {
  const text = await readSidecarText(abs);
  if (text === null) return null;
  try {
    const j = JSON.parse(text);
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}

/** Reads the per-file JSON sidecar ("<file stem>.json") that phone downloaders write next to each media file. */
async function fileMeta(f: PendingFile): Promise<FileMeta> {
  const abs = f.abs.replace(/\.[^.]+$/, '.json');
  const j = fs.existsSync(abs) ? await readJson(abs) : null;
  if (!j || typeof j !== 'object') return { sidecar: null, caption: '', shortcode: null, postUrl: null, index: null, postKey: null, audience: null, extra: null };
  const shortcode = j.source === 'instagram' && typeof j.shortcode === 'string' && /^[\w-]{5,40}$/.test(j.shortcode) ? j.shortcode : null;
  return {
    sidecar: abs,
    caption: [j.caption, j.description, j.title].find((v): v is string => typeof v === 'string') ?? '',
    shortcode,
    postUrl: typeof j.post_url === 'string' && /^https:\/\//.test(j.post_url) ? j.post_url : null,
    index: Number.isInteger(j.media_index) ? j.media_index : null,
    postKey: typeof j.post_key === 'string' && /^[\w.:-]{1,200}$/.test(j.post_key) ? j.post_key : null,
    audience: j.audience === 'general' || j.audience === 'unknown' || j.audience === 'adult' ? j.audience : null,
    extra: cleanExtra(j.meta),
  };
}

/**
 * A sidecar's profile picture, kept only when it is https on an Instagram
 * or TikTok CDN host. The host is read from the parsed URL, never matched
 * in the raw text, where a query or fragment can spell an allowed name.
 */
const PROFILE_PICTURE_DOMAINS = ['cdninstagram.com', 'fbcdn.net', 'tiktokcdn.com', 'tiktokcdn-eu.com', 'tiktokcdn-us.com'];

export function profilePictureUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    const ok = PROFILE_PICTURE_DOMAINS.some((d) => host.endsWith(`.${d}`));
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && ok ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Applies a "kind: profile" sidecar to its creator: fills empty fields and a missing avatar, never overwrites. */
async function applyProfile(f: PendingFile, j: any, ctx: JobContext): Promise<boolean> {
  const parts = f.rel.split(path.sep);
  const name = String(parts.length > 1 ? parts[0] : (j.username ?? '')).toLowerCase();
  const c = name ? (findCreatorByName(name) as { id: number } | undefined) : undefined;
  if (!c) return false;
  const row = db.prepare('SELECT handle, display_name, bio, ig_handle, avatar_path FROM creators WHERE id = ?').get(c.id) as any;
  const fullName = typeof j.full_name === 'string' ? j.full_name.slice(0, 120) : '';
  if (fullName && (!row.display_name || row.display_name === row.handle)) db.prepare('UPDATE creators SET display_name = ? WHERE id = ?').run(fullName, c.id);
  if (typeof j.bio === 'string' && j.bio && !row.bio) db.prepare('UPDATE creators SET bio = ? WHERE id = ?').run(j.bio.slice(0, 2000), c.id);
  const remote = String(j.username ?? '').toLowerCase();
  if (j.source === 'instagram' && !row.ig_handle && /^[a-z0-9._]{1,30}$/.test(remote)) db.prepare('UPDATE creators SET ig_handle = ? WHERE id = ?').run(remote, c.id);
  const picture = profilePictureUrl(j.profile_pic_url);
  if (!row.avatar_path && picture) {
    const tmp = mediaAbs(`${APP_DIRS.tmp}/profile-${c.id}-${Date.now()}`);
    try {
      const buf = await fetchPerformerImage(picture, { timeoutMs: 30_000 });
      if (!buf || sniffBuffer(buf)?.kind !== 'image') throw new Error('profile picture: not downloaded');
      await fsp.writeFile(tmp, buf);
      db.prepare("UPDATE creators SET avatar_path = ?, avatar_source = 'profile' WHERE id = ?").run(await squareAvatar(tmp, `c${c.id}`), c.id);
    } catch (err) {
      ctx.log(`${row.handle}: ${(err as Error).message}`);
    } finally {
      await fsp.rm(tmp, { force: true });
    }
  }
  return true;
}

async function readSidecar(dir: string, key: string, used: Set<string>): Promise<string> {
  for (const ext of ['.txt', '.json']) {
    const abs = path.join(dir, key + ext);
    if (!fs.existsSync(abs)) continue;
    used.add(abs);
    const text = (await readSidecarText(abs)) ?? '';
    if (ext === '.json') {
      try {
        const j = JSON.parse(text);
        return String(j.caption ?? j.description ?? j.title ?? '');
      } catch {
        return '';
      }
    }
    return text.trim();
  }
  return '';
}

async function setAside(abs: string, sub: string): Promise<void> {
  const rel = path.relative(config.importDir, abs);
  const dest = path.join(config.importDir, sub, rel);
  let target = dest;
  for (let i = 1; fs.existsSync(target); i++) target = dest.replace(/(\.[^.]+)?$/, `_${i}$1`);
  await moveFile(abs, target).catch(() => undefined);
}

/** True when any media file — or a partial download, which is a media file still being copied — remains anywhere under `dir`. */
async function hasMediaUnder(dir: string): Promise<boolean> {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (await hasMediaUnder(abs)) return true;
      continue;
    }
    if (e.isFile() && (MEDIA_EXT.test(e.name) || PARTIAL.test(e.name))) return true;
  }
  return false;
}

/** Every file left anywhere under `dir`, named relative to it. */
async function filesUnder(dir: string, base: string, out: string[]): Promise<void> {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) await filesUnder(abs, base, out);
    else out.push(path.relative(base, abs));
  }
}

/**
 * Removes source folders from the import folder once an import run is done
 * with them. A folder the importer walked (a creator folder, or a subfolder
 * inside one) goes away when every media file that was in it has been handled
 * — imported, already known, or rejected and moved out — and no media file
 * remains in it: a file that is still too new, or one no creator matched,
 * keeps its folder. A leftover file that is neither media nor a recognised
 * sidecar (the kind that used to keep an otherwise empty folder alive
 * forever) goes with the folder, and each such file is named in the log —
 * but only a leftover this run actually accounted for: it was in the run's
 * own scan, was old enough then, has not changed since, is not in `keep`
 * (files the run read but could not handle), and is not a sidecar younger
 * than a day that no media claimed. Anything else — a file that
 * arrived or was rewritten while the run worked, a hidden or partial file, a
 * file deeper than the scan goes, a link — keeps its folder for a later run.
 * Nothing is removed recursively: the vetted leftovers are unlinked one by
 * one and the folders are then removed only if empty, so a file landing in
 * the middle of the cleanup survives it. Folders left empty are pruned too.
 * The import root itself and the dot-folders (.processed, .rejected,
 * .dedupe-held) are never removed, every path is checked to stay under the
 * import folder, and the caller never calls this on a run that was stopped
 * early.
 */
const ORPHAN_SIDECAR_GRACE_MS = 24 * 60 * 60 * 1000;

async function cleanupImportDirs(ctx: JobContext, files: PendingFile[], keep: ReadonlySet<string> = new Set()): Promise<number> {
  const root = path.resolve(config.importDir);
  const addAncestors = (set: Set<string>, abs: string) => {
    let d = path.dirname(abs);
    while (d !== root && d.startsWith(root + path.sep)) {
      set.add(d);
      d = path.dirname(d);
    }
  };
  const mediaDirs = new Set<string>();
  const seenDirs = new Set<string>();
  const scanned = new Map<string, PendingFile>();
  for (const f of files) {
    scanned.set(path.resolve(f.abs), f);
    addAncestors(seenDirs, f.abs);
    if (MEDIA_EXT.test(f.rel)) addAncestors(mediaDirs, f.abs);
  }
  let removed = 0;
  const deepestFirst = [...seenDirs].sort((a, b) => b.split(path.sep).length - a.split(path.sep).length);
  for (const dir of deepestFirst) {
    if (ctx.stopped()) break;
    const resolved = path.resolve(dir);
    // Guards: never the import root, never outside it, never a dot-folder.
    if (resolved === root || !resolved.startsWith(root + path.sep)) continue;
    if (path.relative(root, resolved).split(path.sep)[0].startsWith('.')) continue;
    const st = await fsp.lstat(resolved).catch(() => null);
    if (!st || !st.isDirectory() || st.isSymbolicLink()) continue;
    const rel = path.relative(root, resolved);
    if (!mediaDirs.has(resolved)) {
      // The folder held no media this run: prune it only once it is empty.
      const entries = await fsp.readdir(resolved).catch(() => null);
      if (entries && entries.length === 0 && (await fsp.rmdir(resolved).then(() => true).catch(() => false))) {
        removed++;
        ctx.log(`Removed empty import folder ${rel}`);
      }
      continue;
    }
    if (await hasMediaUnder(resolved)) continue;
    const leftovers: string[] = [];
    await filesUnder(resolved, resolved, leftovers);
    // Only leftovers this run accounted for may go with the folder.
    let unhandled: string | null = null;
    const vetted: { rel: string; abs: string; seen: PendingFile }[] = [];
    for (const l of leftovers) {
      const abs = path.join(resolved, l);
      const seen = scanned.get(abs);
      const cur = await fsp.lstat(abs, { bigint: true }).catch(() => null);
      // Gone on its own since the listing. It is not vetted, so nothing is
      // ever deleted under its name (one that comes back is a new arrival).
      if (!cur) continue;
      // A sidecar nothing claimed may be ahead of media that is still on its
      // way (the sidecar is written first), so it is given a day.
      const waiting = /\.(json|txt)$/i.test(l) && Date.now() - Number(cur.mtimeMs) < ORPHAN_SIDECAR_GRACE_MS;
      if (!seen || seen.young || waiting || keep.has(abs) || !seen.id || fileIdentity(cur) !== seen.id) {
        unhandled = l;
        break;
      }
      vetted.push({ rel: l, abs, seen });
    }
    if (unhandled !== null) {
      ctx.log(`Kept import folder ${rel}: ${unhandled} was not handled by this run`);
      continue;
    }
    // The checks above and the delete are apart in time, and a producer may
    // put a new file under a vetted name in between. So nothing is unlinked
    // by its import path: each file is first moved (atomically, same
    // filesystem) to a private name, checked there against what the scan
    // saw, and only then deleted. Anything else goes back where it was.
    let displaced: string | null = null;
    for (const v of vetted) {
      const r = await removeVettedLeftover(root, v.abs, v.seen);
      if (r.note) ctx.log(`Import cleanup: ${r.note}`);
      if (!r.deleted) {
        displaced = v.rel;
        break;
      }
    }
    if (displaced !== null) {
      ctx.log(`Kept import folder ${rel}: ${displaced} changed while the folder was being cleaned`);
      continue;
    }
    if (await removeEmptyTree(resolved)) {
      removed++;
      ctx.log(`Removed imported folder ${rel}${leftovers.length ? ` (with leftover files: ${leftovers.join(', ')})` : ''}`);
    }
  }
  return removed;
}

let cleanupSeq = 0;

/**
 * Deletes one vetted leftover without ever unlinking by its import path.
 * The file is opened first and must be the scanned one (fileIdentity);
 * the open handle then keeps its inode from being given to another file.
 * It is renamed into the private cleanup folder, and what sits under the
 * private name must be the very file the handle holds before it is
 * unlinked. So neither a file that arrives under the old name nor one
 * that reuses the inode can be deleted in its place. Anything else that
 * got moved is put back without overwriting: under its own name, or
 * beside it as `name_recovered1.ext` when the name was taken meanwhile,
 * so the next scan still sees it. `note` says where such a file went.
 */
export async function removeVettedLeftover(root: string, abs: string, seen: PendingFile): Promise<{ deleted: boolean; note?: string }> {
  if (!seen.id) return { deleted: false };
  const holdDir = path.join(root, CLEANUP_DIR);
  const hold = path.join(holdDir, `${process.pid}-${Date.now()}-${cleanupSeq++}`);
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const held = await fh.stat({ bigint: true });
    if (fileIdentity(held) !== seen.id) return { deleted: false };
    await fsp.mkdir(holdDir, { recursive: true });
    await fsp.rename(abs, hold);
    const moved = await fsp.lstat(hold, { bigint: true });
    if (moved.isFile() && moved.dev === held.dev && moved.ino === held.ino) {
      await fsp.unlink(hold);
      return { deleted: true };
    }
    // Something else took the name between the open and the rename.
    return { deleted: false, note: await putBack(hold, abs, moved.isDirectory(), root) };
  } catch {
    return { deleted: false }; // gone, not readable or not movable: nothing was deleted
  } finally {
    await fh?.close().catch(() => undefined);
    await fsp.rmdir(holdDir).catch(() => undefined);
  }
}

/** Returns a moved-by-mistake entry to the import folder, never onto an existing name. */
export async function putBack(hold: string, abs: string, isDir: boolean, root: string): Promise<string> {
  const rel = path.relative(root, abs);
  for (let i = 0; i <= 100; i++) {
    const target = i === 0 ? abs : abs.replace(/(\.[^./]+)?$/, `_recovered${i}$1`);
    try {
      if (isDir) {
        // rename refuses a file or a folder with content at the target.
        if (fs.existsSync(target)) continue;
        await fsp.rename(hold, target);
      } else {
        await fsp.link(hold, target); // refuses an occupied name
        await fsp.unlink(hold).catch(() => undefined);
      }
      return i === 0 ? `${rel} changed during cleanup and was left in place` : `${rel} changed during cleanup; the moved copy was returned as ${path.relative(root, target)}`;
    } catch {
      /* occupied: try the next name */
    }
  }
  return `${rel} changed during cleanup and could not be returned; it is kept at ${path.relative(root, hold)}`;
}

/**
 * Removes `dir` and the folders under it, but only while they are empty:
 * rmdir refuses a folder that still holds anything, so a file that arrived
 * after the caller's checks keeps its folder (and every folder above it).
 */
async function removeEmptyTree(dir: string): Promise<boolean> {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  for (const e of entries) if (e.isDirectory()) await removeEmptyTree(path.join(dir, e.name));
  return fsp.rmdir(dir).then(
    () => true,
    () => false,
  );
}

export async function runImport(ctx: JobContext): Promise<string> {
  const files = await scanImportDir();
  const ready = files.filter((f) => !f.young && MEDIA_EXT.test(f.rel));
  const young = files.filter((f) => f.young).length;
  const groups = new Map<string, { creatorId: number; files: { f: PendingFile; meta: FileMeta }[]; dir: string; key: string; shortcode: string | null; postKey: string | null }>();
  const unmatched: string[] = [];
  let newCreators = 0;
  for (const f of ready) {
    const r = resolveCreator(f);
    if ('unmatched' in r) {
      unmatched.push(`${f.rel}: ${r.unmatched}`);
      continue;
    }
    if (r.created) {
      newCreators++;
      ctx.log(`Created creator for ${f.rel}`);
    }
    const stem = path.basename(f.rel).replace(/\.[^.]+$/, '');
    const meta = await fileMeta(f);
    // Carousel items carry their own media id in the file name, so the post shortcode (or Grabbit's post key) groups them.
    // Unkeyed files are not grouped by their shared base stem any more: each one
    // forms its own group (keyed by its full stem, trailing index included), so a
    // dropped folder of image_0.jpg..image_99.jpg becomes one post per image and
    // a stack is built by hand afterwards (posts-merge). The caption sidecar
    // lookup below uses this key, so an unkeyed file's sidecar is the one named
    // after its full stem ("image_0.txt" / "image_0.json").
    const key = meta.shortcode ? `ig:${meta.shortcode}` : meta.postKey ? `grabbit:${meta.postKey}` : stem;
    const gk = `${r.id}|${path.dirname(f.rel)}|${key}`;
    const g = groups.get(gk) ?? { creatorId: r.id, files: [], dir: path.dirname(f.abs), key, shortcode: meta.shortcode, postKey: meta.postKey };
    g.files.push({ f, meta });
    groups.set(gk, g);
  }
  let posts = 0;
  let media = 0;
  let rejected = 0;
  let known = 0;
  const knownKey = db.prepare(
    'SELECT p.id, p.creator_id, p.adult, p.audience, c.adult AS c_adult, c.audience AS c_audience FROM posts p LEFT JOIN creators c ON c.id = p.creator_id WHERE p.source_key = ? ORDER BY p.id LIMIT 1',
  );
  const tightenBytes = db.prepare('UPDATE posts SET adult = 1 WHERE adult = 0 AND id IN (SELECT post_id FROM media WHERE sha256 = ?)');
  const sidecars = new Set<string>();
  for (const g of groups.values()) {
    if (ctx.stopped()) break;
    g.files.sort((a, b) => (a.meta.index ?? 0) - (b.meta.index ?? 0) || a.f.rel.localeCompare(b.f.rel, undefined, { numeric: true }));
    for (const { meta } of g.files) if (meta.sidecar) sidecars.add(meta.sidecar);
    const sourceKey = g.shortcode ? `ig:${g.shortcode}` : g.postKey ? `grabbit:${g.postKey}` : null;
    const audiences = g.files.map((x) => x.meta.audience);
    const adult = audiences.includes('adult');
    // 18+ only ever tightens. Byte deduplication would discard a file the library
    // already holds (perhaps from an older import under another key or none), so
    // an 18+ delivery first marks every stored post that holds the same bytes.
    if (adult) {
      for (const { f } of g.files) {
        const sha = await sha256File(f.abs).catch(() => null);
        if (sha && tightenBytes.run(sha).changes) ctx.log(`Marked 18+ the stored post(s) holding the bytes of ${f.rel}`);
      }
    }
    const existing = sourceKey ? (knownKey.get(sourceKey) as any) : undefined;
    // A post held by dedupe delete-post, or purged through it, is not
    // recreated or topped up by a redelivery: the delivery is already known.
    const dedupeHeld =
      (existing && db.prepare("SELECT 1 FROM dedupe_deletes WHERE post_id = ? AND state = 'held' LIMIT 1").get(existing.id)) ||
      (sourceKey && db.prepare("SELECT 1 FROM dedupe_deletes WHERE source_key = ? AND state = 'purged' AND kind = 'post' LIMIT 1").get(sourceKey));
    if (dedupeHeld) {
      known++;
      for (const { f } of g.files) await setAside(f.abs, DONE_DIR);
      continue;
    }
    // 18+ only ever tightens, and it applies to the keyed post whatever happens
    // to the delivery's files below: the post may have been reassigned to another
    // creator since, and that must not discard the correction.
    if (existing && adult && db.prepare('UPDATE posts SET adult = 1 WHERE id = ? AND adult = 0').run(existing.id).changes) {
      ctx.log(`Marked post ${existing.id} 18+ from a redelivery of ${sourceKey}`);
    }
    if (existing && existing.creator_id !== g.creatorId) {
      // The source key is the only link, so a delivery for another creator never joins this post.
      ctx.log(`Not added to post ${existing.id}: ${sourceKey} arrived for another creator`);
      for (const { f } of g.files) await setAside(f.abs, REJECTED_DIR);
      continue;
    }
    if (existing && !adult && effectiveAudience(existing) === 'general' && !audiences.every((a) => a === 'general')) {
      // A late item joins a general post only when it is itself classified general;
      // otherwise it would be shown as general without anyone having classified it.
      let held = 0;
      for (const { f } of g.files) {
        const sha = await sha256File(f.abs).catch(() => null);
        const inLibrary = !!sha && !!db.prepare('SELECT 1 FROM media WHERE sha256 = ? LIMIT 1').get(sha);
        if (inLibrary) held++;
        await setAside(f.abs, inLibrary ? DONE_DIR : REJECTED_DIR);
      }
      if (held < g.files.length) ctx.log(`Not added to general post ${existing.id}: a late item of ${sourceKey} is not classified general`);
      else known++;
      continue;
    }
    if (existing) {
      // A redelivery or a late carousel item. 18+ only ever tightens: a
      // delivery that says 18+ marks the stored post, whatever came first.
      // Never loosened here; general/unknown on a later file changes nothing
      // (an 18+ delivery already marked the post above).
      // Items the post does not hold yet (by content) join it; the rest are done.
      // Asked again at insert time: the post may have become general while the files
      // were hashed and probed, and only an 18+ or all-general delivery may join it then.
      const allGeneral = audiences.every((a) => a === 'general');
      // An 18+ delivery sets the flag again in the same transaction as each insert:
      // the earlier update above may have been lifted while the files were probed,
      // and the new item must never inherit the post's general or unknown audience.
      const markAdult = db.prepare('UPDATE posts SET adult = 1 WHERE id = ? AND adult = 0');
      // A classified delivery that is not general on every item holds an
      // unclassified post for review, in the same transaction as the insert, so
      // classifying its creator general later cannot expose the late item.
      const classified = audiences.some((a) => a !== null);
      const holdForReview = db.prepare("UPDATE posts SET audience = 'review' WHERE id = ? AND audience = 'unknown' AND adult = 0");
      const r = await addMediaToPost(existing.id, g.files.map(({ f }) => ({ abs: f.abs, name: path.basename(f.rel) })), true, () => {
        if (adult) {
          markAdult.run(existing.id);
          return true;
        }
        if (allGeneral) return true;
        if (currentPostAudience(existing.id) === 'general') return false;
        if (classified && holdForReview.run(existing.id).changes) ctx.log(`Held post ${existing.id} for review: a late item of ${sourceKey} is not classified general`);
        return true;
      });
      if (r.added) {
        media += r.added;
        indexPost(existing.id);
        ctx.log(`Added ${r.added} late item(s) to post ${existing.id}`);
      } else known++;
      for (const x of r.rejected) {
        const it = g.files.find(({ f }) => path.basename(f.rel) === x.name);
        if (it) await setAside(it.f.abs, x.reason === 'already in the library' ? DONE_DIR : REJECTED_DIR);
      }
      continue;
    }
    const caption = g.files.map((x) => x.meta.caption).find(Boolean) ?? (g.shortcode ? '' : await readSidecar(g.dir, g.key, sidecars));
    const incoming: IncomingFile[] = g.files.map(({ f }) => ({ abs: f.abs, name: path.basename(f.rel) }));
    const created = dateFromName(path.basename(g.files[0].f.rel)) ?? Math.min(...g.files.map(({ f }) => f.mtime));
    const sourceUrl = g.files.map((x) => x.meta.postUrl).find(Boolean) ?? null;
    // Grabbit's audience: any 18+ item sets the flag for the whole post. The
    // post is general only when every item says general. A delivery that
    // carries a classification but not general on every item (one item
    // unknown, or without a recognised sidecar) is held for review: it must not
    // inherit general from its creator either. A file with no classification
    // at all (an ordinary import) stays unknown and follows its creator.
    const allGeneral = audiences.length > 0 && audiences.every((a) => a === 'general');
    const classified = audiences.some((a) => a !== null);
    const audience = adult ? 'unknown' : allGeneral ? 'general' : classified ? 'review' : 'unknown';
    const extra = g.files.map((x) => x.meta.extra).find(Boolean) ?? null;
    const result = await createPost({ author: { creatorId: g.creatorId }, caption, createdAt: created, sourceUrl, sourceKey, adult, audience, meta: extra, files: incoming, skipKnown: true });
    for (const r of result.rejected) {
      const x = g.files.find(({ f }) => path.basename(f.rel) === r.name);
      if (r.reason === 'already in the library') {
        // Known bytes, including a dedupe-purged tombstone: done, not rejected.
        if (x) await setAside(x.f.abs, DONE_DIR);
        continue;
      }
      rejected++;
      ctx.log(`Rejected ${r.name}: ${r.reason}`);
      if (x) await setAside(x.f.abs, REJECTED_DIR);
    }
    if (result.postId) {
      posts++;
      media += result.added;
      notifyFollowers(g.creatorId, result.postId, null);
    }
  }
  for (const s of sidecars) await setAside(s, DONE_DIR);
  // Leftover JSON files that describe a profile rather than a post.
  let profiles = 0;
  // Profile files this run read but could not apply: the cleanup keeps them.
  const unhandled = new Set<string>();
  for (const f of files.filter((x) => !x.young && /\.json$/i.test(x.rel) && !sidecars.has(x.abs))) {
    const j = await readJson(f.abs);
    if (j?.kind !== 'profile') continue;
    if (await applyProfile(f, j, ctx)) {
      profiles++;
      await setAside(f.abs, DONE_DIR);
    } else {
      unhandled.add(path.resolve(f.abs));
    }
  }
  for (const u of unmatched.slice(0, 50)) ctx.log(`Unmatched ${u}`);
  // Source-folder cleanup runs last, and never on a run stopped early: a
  // stopped run has not handled everything its folders held.
  let cleaned = 0;
  if (!ctx.stopped()) cleaned = await cleanupImportDirs(ctx, files, unhandled);
  const parts = [`${posts} posts / ${media} files imported`];
  if (newCreators) parts.push(`${newCreators} new creators`);
  if (known) parts.push(`${known} already in the library`);
  if (profiles) parts.push(`${profiles} profiles updated`);
  if (rejected) parts.push(`${rejected} rejected (moved to ${REJECTED_DIR})`);
  if (unmatched.length) parts.push(`${unmatched.length} unmatched left in place`);
  if (young) parts.push(`${young} too new, skipped`);
  if (cleaned) parts.push(`${cleaned} import folder(s) removed`);
  return parts.join(', ');
}

export async function importStatus() {
  const files = await scanImportDir();
  return {
    dir: config.importDir,
    pending: files.filter((f) => MEDIA_EXT.test(f.rel)).map((f) => ({ name: f.rel, size: f.size, young: f.young, guess: guessCreator(f) })),
    other: files.filter((f) => !MEDIA_EXT.test(f.rel) && !SIDECAR_EXT.test(f.rel)).map((f) => f.rel),
    rejected: (await scanSub(REJECTED_DIR)).slice(0, 200),
  };
}

function guessCreator(f: PendingFile): string | null {
  const parts = f.rel.split(path.sep);
  if (parts.length > 1) return parts[0].toLowerCase();
  const stem = path.basename(f.rel).replace(/\.[^.]+$/, '').toLowerCase();
  const all = db.prepare('SELECT handle FROM creators WHERE deleted = 0 UNION ALL SELECT alias FROM creator_aliases').pluck().all() as string[];
  const hit = all.filter((n) => stem === n || (stem.startsWith(n) && /[_ .-]/.test(stem[n.length] ?? ''))).sort((a, b) => b.length - a.length)[0];
  return hit ?? handleFromFileName(stem);
}

async function scanSub(sub: string): Promise<string[]> {
  const out: PendingFile[] = [];
  await walk(path.join(config.importDir, sub), path.join(config.importDir, sub), 0, out);
  return out.map((f) => f.rel);
}
