import { Router } from 'express';
import { adultUnlocked, requirePerm } from '../auth.js';
import { ah, HttpError, str } from '../http.js';
import { refuseScoped } from '../audience.js';
import { tpdb, tpdbPerformerUrl, TpdbError } from '../tpdb.js';

export const tpdbRoutes = Router();

/** HTTP status for a TPDB failure; the message never carries the API key. */
export function tpdbStatus(e: TpdbError): number {
  if (e.code === 'not-configured') return 503;
  if (e.code === 'rate-limited') return 429;
  return 502;
}

/**
 * Performer search for the attach picker on an 18+ profile. The metadata is
 * adult data: a scoped request is refused like on the other moderation
 * surfaces, and a session that has not unlocked 18+ gets nothing. Only
 * profiles editors may search — the picker exists to change a profile.
 */
tpdbRoutes.get(
  '/tpdb/performers/search',
  refuseScoped,
  requirePerm('profiles'),
  ah(async (req, res) => {
    if (!adultUnlocked(req)) throw new HttpError(403, 'Performer metadata is 18+ data: unlock 18+ to search ThePornDB');
    const q = str(req.query.q, 200).trim();
    if (q.length < 2) throw new HttpError(400, 'Type at least 2 characters to search');
    try {
      const candidates = await tpdb.searchPerformers(q);
      res.json({
        candidates: candidates.map((c) => ({ ...c, bio: c.bio ? c.bio.slice(0, 500) : null, url: tpdbPerformerUrl(c) })),
      });
    } catch (e) {
      if (e instanceof TpdbError) throw new HttpError(tpdbStatus(e), e.message);
      throw e;
    }
  }),
);
