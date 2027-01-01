import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { get, type Post } from '../api';
import { exploreApiQuery, explorePageQuery, parseExploreFilters } from '../exploreQuery';
import { FeedViewer } from '../components/FeedViewer';
import { PostCard } from '../components/PostCard';
import { Icon } from '../icons';
import { Sentinel, errorText, usePageTitle, useSession } from '../ui';
import { PinPrompt } from '../components/PinPrompt';

interface ExploreFeedPage {
  items: Post[];
  next: string | null;
  prev: string | null;
}

/**
 * Explore opened as a feed: the same posts, in the same order and with the
 * same visibility as the Explore grid (GET /api/explore-feed), rendered as
 * full posts like the home Feed. The post that was tapped is the anchor —
 * the first load is a window around it, scrolling up loads the posts above
 * it and scrolling down pages onward. Back returns to the grid, which
 * restores its items and scroll position from its snapshot.
 */
export function ExploreFeed() {
  usePageTitle('Explore');
  const { id } = useParams();
  const anchorId = Number(id);
  const [params] = useSearchParams();
  // The grid's full filter set (search, hashtag, kind, orientation) rides
  // in the URL and drives this view too, so the feed shows exactly the
  // posts the grid showed, in the same order.
  const filters = useMemo(() => parseExploreFilters(params), [params]);
  const nav = useNavigate();
  const base = `/api/explore-feed${exploreApiQuery(filters)}`;
  const exploreUrl = `/explore${explorePageQuery(filters)}`;
  const sep = base.includes('?') ? '&' : '?';
  const [items, setItems] = useState<Post[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [prev, setPrev] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [viewer, setViewer] = useState<number | null>(null);
  const [pinOpen, setPinOpen] = useState(false);
  const { adultUntil } = useSession();
  const adultUnlockedNow = !!adultUntil && adultUntil > Date.now();
  const busyTop = useRef(false);
  const busyBottom = useRef(false);
  const anchored = useRef(false);

  const loadAnchor = useCallback(async () => {
    setLoading(true);
    try {
      const page = await get<ExploreFeedPage>(`${base}${sep}anchor=${anchorId}`);
      anchored.current = false;
      setItems(page.items);
      setNext(page.next);
      setPrev(page.prev);
      setError(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [base, sep, anchorId]);

  useEffect(() => {
    void loadAnchor();
  }, [loadAnchor]);

  useEffect(() => {
    window.addEventListener('eg-adult', loadAnchor);
    return () => window.removeEventListener('eg-adult', loadAnchor);
  }, [loadAnchor]);

  useEffect(() => {
    document.documentElement.classList.add('snap-posts');
    return () => document.documentElement.classList.remove('snap-posts');
  }, []);

  // Land on the tapped post once the window is rendered.
  useEffect(() => {
    if (anchored.current || items.length === 0) return;
    const el = document.getElementById(`post-${anchorId}`);
    if (el) {
      anchored.current = true;
      el.scrollIntoView({ block: 'start' });
    }
  }, [items, anchorId]);

  const moreBottom = useCallback(() => {
    if (busyBottom.current || next === null) return;
    busyBottom.current = true;
    get<ExploreFeedPage>(`${base}${sep}cursor=${encodeURIComponent(next)}`)
      .then((page) => {
        setItems((cur) => [...cur, ...page.items]);
        setNext(page.next);
      })
      .catch(() => undefined)
      .finally(() => {
        busyBottom.current = false;
      });
  }, [base, sep, next]);

  const moreTop = useCallback(() => {
    if (busyTop.current || prev === null) return;
    busyTop.current = true;
    // Prepending grows the document above the viewport; shift the scroll
    // offset by the added height so the post on screen does not move.
    const heightBefore = document.documentElement.scrollHeight;
    const yBefore = window.scrollY;
    get<ExploreFeedPage>(`${base}${sep}before=${encodeURIComponent(prev)}`)
      .then((page) => {
        setItems((cur) => [...page.items, ...cur]);
        setPrev(page.prev);
        requestAnimationFrame(() => {
          window.scrollTo(0, yBefore + (document.documentElement.scrollHeight - heightBefore));
        });
      })
      .catch(() => undefined)
      .finally(() => {
        busyTop.current = false;
      });
  }, [base, sep, prev]);

  const back = () => {
    // Arriving from the grid there is history to pop; a direct link has not.
    if ((window.history.state as { idx?: number } | null)?.idx) nav(-1);
    else nav(exploreUrl);
  };

  return (
    <div className="page feed">
      <div className="row" style={{ padding: '8px 12px', gap: 6 }}>
        <button className="btn small secondary" onClick={back} aria-label="Back to Explore">
          <Icon name="left" /> Explore
        </button>
        <span className="grow" />
        {items.length > 0 && (
          <button className="btn small secondary" onClick={() => setViewer(Math.max(0, items.findIndex((p) => p.id === anchorId)))} aria-label="Full screen">
            <Icon name="expand" /> Full screen
          </button>
        )}
      </div>
      <Sentinel onVisible={moreTop} disabled={prev === null || loading} />
      {items.map((p, i) => (
        <PostCard key={p.id} post={p} onOpen={() => setViewer(i)} />
      ))}
      {loading && <div className="loading">Loading…</div>}
      {error && (
        <div className="empty error">
          {error === 'Post not found' && !adultUnlockedNow ? (
            <>
              <p>This post is not available while 18+ content is hidden. If it is an 18+ post, unlock to see it.</p>
              <button className="btn" onClick={() => setPinOpen(true)}>
                Unlock 18+
              </button>{' '}
              <Link to={exploreUrl}>Back to Explore</Link>
            </>
          ) : (
            <>
              {error === 'Post not found' ? 'This post is not available in Explore.' : error}{' '}
              <Link to={exploreUrl}>Back to Explore</Link>
            </>
          )}
        </div>
      )}
      {pinOpen && <PinPrompt onClose={() => setPinOpen(false)} />}
      {!loading && !error && items.length === 0 && <div className="empty">No posts.</div>}
      <Sentinel onVisible={moreBottom} disabled={next === null} />
      {viewer !== null && (
        <FeedViewer
          posts={items}
          start={viewer}
          more={moreBottom}
          done={next === null}
          onClose={(i) => {
            setViewer(null);
            requestAnimationFrame(() => document.getElementById(`post-${items[i]?.id}`)?.scrollIntoView({ block: 'start' }));
          }}
        />
      )}
    </div>
  );
}
