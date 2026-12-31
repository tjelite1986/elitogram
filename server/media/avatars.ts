import fsp from 'node:fs/promises';
import sharp from 'sharp';
import { db } from '../db/index.js';
import { APP_DIRS, mediaAbs, mediaIdentity, mediaRel, uniqueTarget } from './files.js';
import { thumbnail } from './probe.js';

/** Crops a picture to the square WebP every avatar is stored as. Returns its media-root path. */
export async function squareAvatar(srcAbs: string, prefix: string): Promise<string> {
  const dest = await uniqueTarget(APP_DIRS.avatars, `${prefix}_${Date.now()}`, '.webp');
  await sharp(srcAbs, { failOn: 'none' }).rotate().resize(320, 320, { fit: 'cover' }).webp({ quality: 82 }).toFile(dest);
  return mediaRel(dest);
}

/** Posts a creator picture may be cropped from: live, not 18+ and not held for review. */
export const AVATAR_SOURCE_POSTS = "p.deleted = 0 AND p.adult = 0 AND p.audience <> 'review' AND m.missing = 0 AND m.kind IN ('image', 'video')";

// How many of a creator's newest items are tried before giving up: one
// unreadable file must not leave the profile without a picture.
const CANDIDATES = 3;

/**
 * Gives a creator without a picture one from its own posts: the newest image
 * that is not 18+, otherwise a frame of the newest such video. A picture that
 * is already set is never replaced. Returns true when one was set.
 */
export async function avatarFromPosts(creatorId: number): Promise<boolean> {
  const missing = db.prepare('SELECT 1 FROM creators WHERE id = ? AND deleted = 0 AND avatar_path IS NULL').get(creatorId);
  if (!missing) return false;
  const pick = db.prepare(
    `SELECT m.id, m.path, m.kind, m.sha256, m.created_at FROM media m JOIN posts p ON p.id = m.post_id
      WHERE p.creator_id = ? AND ${AVATAR_SOURCE_POSTS} AND m.kind = ? ORDER BY p.created_at DESC, m.position LIMIT ${CANDIDATES}`,
  );
  let lastError: Error | null = null;
  for (const kind of ['image', 'video'] as const) {
    for (const m of pick.all(creatorId, kind) as any[]) {
      try {
        const identity = mediaIdentity(m);
        const src = kind === 'video' ? await thumbnail(m.path, 'video', `m${identity}`) : mediaAbs(m.path);
        const rel = await squareAvatar(src, `c${creatorId}`);
        const set = db.prepare('UPDATE creators SET avatar_path = ?, avatar_source = ? WHERE id = ? AND avatar_path IS NULL').run(rel, `post:${identity}`, creatorId);
        // Someone set a picture while this one was being made: theirs stays.
        if (!set.changes) await fsp.unlink(mediaAbs(rel)).catch(() => {});
        return set.changes > 0;
      } catch (err) {
        lastError = err as Error;
      }
    }
  }
  if (lastError) throw lastError;
  return false;
}
