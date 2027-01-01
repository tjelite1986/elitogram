import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { patch, post, type Tile } from '../api';
import { Icon } from '../icons';
import { Avatar, Sentinel, errorText, useConfirm, useInfinite, usePageTitle, useSession, useToast } from '../ui';

type Audience = 'adult' | 'splus' | 'general' | 'unknown';

/**
 * The unknown audience scope: only posts and profiles nobody has classified
 * yet, and never 18+ material. The lane reads through it, so its lists are
 * exactly the work waiting for a classification — the same scope definition
 * the server applies everywhere else.
 */
const UNKNOWN_SCOPE: Record<string, string> = { 'X-Egram-Audience': 'unknown' };

const CLASS_LABEL: Record<Audience, string> = { adult: '18+', splus: 'S+', general: 'General', unknown: 'Unclassified' };

interface CreatorRow {
  id: number;
  handle: string;
  display_name: string;
  adult: boolean;
  audience: Audience;
  post_count: number;
  avatar: string;
  samples?: Tile[];
}

/**
 * The profiles queue: unclassified creators with a few of their posts as
 * samples, classified in bulk through the same endpoint and confirm flow as
 * the People page. Classified profiles leave the queue at once.
 */
function CreatorsTab() {
  const list = useInfinite<CreatorRow>('/api/creators?samples=1', { headers: UNKNOWN_SCOPE });
  const { reload } = list;
  useEffect(() => {
    window.addEventListener('eg-adult', reload);
    return () => window.removeEventListener('eg-adult', reload);
  }, [reload]);
  const toast = useToast();
  const confirm = useConfirm();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  // A profile that is already 18+ can be listed while the lane is unlocked,
  // but it is not work: the queue is the loaded rows still unclassified.
  const shown = list.items.filter((c) => c.audience === 'unknown');
  const toggle = (handle: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(handle)) next.add(handle);
      return next;
    });
  const classify = async (audience: Audience) => {
    const handles = [...selected];
    if (handles.length === 0 || busy) return;
    if (audience === 'adult') {
      const ok = await confirm({
        title: `Mark ${handles.length} ${handles.length === 1 ? 'profile' : 'profiles'} 18+?`,
        body: 'They are hidden until the PIN is entered. 18+ is not removed in bulk afterwards, only on each profile.',
        confirmLabel: 'Mark 18+',
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      const updated: string[] = [];
      const skipped: { handle: string; reason: string }[] = [];
      // The server takes at most 500 handles per request.
      for (let i = 0; i < handles.length; i += 500) {
        const r = await post<{ updated: string[]; skipped: { handle: string; reason: string }[] }>('/api/creators-classify', { handles: handles.slice(i, i + 500), audience });
        updated.push(...r.updated);
        skipped.push(...r.skipped);
      }
      // Classified profiles leave the queue; the rest of the loaded list stays put.
      list.setItems((prev) => prev.filter((c) => !updated.includes(c.handle)));
      setSelected((prev) => {
        const next = new Set(prev);
        for (const h of updated) next.delete(h);
        return next;
      });
      const skippedText = skipped.length ? `, ${skipped.length} skipped (${skipped[0].reason})` : '';
      toast({ text: `${updated.length} marked ${CLASS_LABEL[audience]}${skippedText}`, error: updated.length === 0 });
    } catch (err) {
      toast({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="row review-tools">
        <button type="button" className="btn small secondary" onClick={() => setSelected(new Set(shown.map((c) => c.handle)))}>
          All shown
        </button>
        <span className="muted">{selected.size} selected</span>
        <button type="button" className="btn small" disabled={busy || selected.size === 0} onClick={() => void classify('general')}>
          Mark general
        </button>
        <button type="button" className="btn small" disabled={busy || selected.size === 0} onClick={() => void classify('splus')}>
          Mark S+
        </button>
        <button type="button" className="btn small danger" disabled={busy || selected.size === 0} onClick={() => void classify('adult')}>
          Mark 18+
        </button>
      </div>
      <p className="muted review-note">All shown selects exactly the {shown.length} profiles loaded in the list right now. Scroll to load more first if you want a bigger batch.</p>
      <div className="review-rows">
        {shown.map((c) => (
          <div key={c.id} className="review-row">
            <input
              className="review-check"
              type="checkbox"
              checked={selected.has(c.handle)}
              onChange={() => toggle(c.handle)}
              aria-label={`Select @${c.handle}`}
            />
            <Avatar src={c.avatar} size={52} />
            <div className="review-who">
              <Link to={`/u/${c.handle}`} className="name">
                {c.display_name || c.handle}
              </Link>
              <span className="muted sub">@{c.handle}</span>
              <span className="muted sub">{c.post_count} posts</span>
            </div>
            <div className="review-samples">
              {(c.samples ?? []).map((t) => (
                <Link key={`${t.id}-${t.media_id}`} to={`/p/${t.id}`} className="review-sample">
                  <img src={t.thumb} alt="" loading="lazy" />
                  {(t.count > 1 || t.has_video) && (
                    <span className="tile-icon">
                      <Icon name={t.count > 1 ? 'multi' : 'play'} />
                    </span>
                  )}
                </Link>
              ))}
            </div>
            <Link to={`/u/${c.handle}`} className="btn small secondary">
              All posts
            </Link>
          </div>
        ))}
      </div>
      {list.loading && <div className="loading">Loading…</div>}
      {!list.loading && list.done && shown.length === 0 && <div className="empty">No unclassified profiles. The queue is clear.</div>}
      <Sentinel onVisible={list.more} disabled={list.done} />
    </>
  );
}

/**
 * The posts queue: posts in the unknown scope (unclassified, including posts
 * held for review under a general profile), each classified on its own
 * through the same post edit the post page uses. A classified post leaves
 * the queue at once.
 */
function PostsTab() {
  const grid = useInfinite<Tile>('/api/explore', { headers: UNKNOWN_SCOPE });
  const toast = useToast();
  const confirm = useConfirm();
  const [gone, setGone] = useState<Set<number>>(new Set());
  const [busyId, setBusyId] = useState<number | null>(null);
  const shown = grid.items.filter((t) => !gone.has(t.id));
  const classify = async (t: Tile, audience: 'general' | 'adult') => {
    if (busyId !== null) return;
    if (audience === 'adult') {
      const ok = await confirm({
        title: 'Mark this post 18+?',
        body: 'It is hidden until the PIN is entered.',
        confirmLabel: 'Mark 18+',
        danger: true,
      });
      if (!ok) return;
    }
    setBusyId(t.id);
    try {
      await patch(`/api/posts/${t.id}`, { audience });
      setGone((prev) => new Set(prev).add(t.id));
      toast({ text: `Post marked ${CLASS_LABEL[audience]}` });
    } catch (err) {
      toast({ text: errorText(err), error: true });
    } finally {
      setBusyId(null);
    }
  };
  return (
    <>
      <div className="grid">
        {shown.map((t) => (
          <div key={`${t.id}-${t.media_id}`} className="review-tile">
            <Link to={`/p/${t.id}`} className="tile">
              <img src={t.thumb} alt="" loading="lazy" />
              {(t.count > 1 || t.has_video) && (
                <span className="tile-icon">
                  <Icon name={t.count > 1 ? 'multi' : 'play'} />
                </span>
              )}
            </Link>
            <div className="review-tile-actions">
              <button type="button" className="btn small" disabled={busyId !== null} onClick={() => void classify(t, 'general')}>
                General
              </button>
              <button type="button" className="btn small danger" disabled={busyId !== null} onClick={() => void classify(t, 'adult')}>
                18+
              </button>
            </div>
          </div>
        ))}
      </div>
      {grid.loading && <div className="loading">Loading…</div>}
      {!grid.loading && grid.done && shown.length === 0 && <div className="empty">No posts waiting for classification.</div>}
      <Sentinel onVisible={grid.more} disabled={grid.done} />
    </>
  );
}

/**
 * The review lane: a worklist of the profiles and posts nobody has
 * classified yet. Listing something here changes nothing anywhere else —
 * everything stays exactly as visible as it is until it is classified.
 */
export function Review() {
  usePageTitle('Review');
  const { can } = useSession();
  const [tab, setTab] = useState<'creators' | 'posts'>('creators');
  if (!can('profiles')) {
    return (
      <div className="page">
        <h1>Review</h1>
        <div className="empty">The review lane needs the profiles permission.</div>
      </div>
    );
  }
  return (
    <div className="page">
      <h1>Review</h1>
      <p className="muted review-intro">
        A worklist of profiles and posts nobody has classified yet. Nothing is hidden anywhere because it is listed here: everything stays exactly as visible as it is now until you
        classify it.
      </p>
      <nav className="tabs" aria-label="Review sections">
        <button type="button" className={tab === 'creators' ? 'active' : ''} onClick={() => setTab('creators')}>
          Profiles
        </button>
        <button type="button" className={tab === 'posts' ? 'active' : ''} onClick={() => setTab('posts')}>
          Posts
        </button>
      </nav>
      {tab === 'creators' ? <CreatorsTab /> : <PostsTab />}
    </div>
  );
}
