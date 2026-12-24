import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { get, type Page, type Tile } from '../api';
import { Grid } from '../components/Grid';
import { clearExploreSnapshot, loadExploreSnapshot, saveExploreSnapshot } from '../exploreSnapshot';
import { Icon } from '../icons';
import { Avatar, usePageTitle } from '../ui';

export function Explore() {
  usePageTitle('Explore');
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const [text, setText] = useState(q);
  const [suggest, setSuggest] = useState<{ creators: any[]; tags: any[] }>({ creators: [], tags: [] });
  const url = `/api/explore${q ? `?q=${encodeURIComponent(q)}` : ''}`;

  // The grid keeps its loaded pages and scroll position in a sessionStorage
  // snapshot, so Back from a post (or from the Explore feed view) lands
  // exactly where the user left instead of on a fresh first page.
  const [snapshot] = useState(() => loadExploreSnapshot<Tile>(sessionStorage, q));
  const [items, setItems] = useState<Tile[]>(snapshot?.items ?? []);
  const [next, setNext] = useState<string | number | null>(snapshot?.next ?? null);
  const [done, setDone] = useState(snapshot?.done ?? false);
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);
  const gen = useRef(0);
  const scrollY = useRef(snapshot?.scrollY ?? 0);

  const load = useCallback(
    async (cursor: string | number | null, reset: boolean) => {
      if (busy.current) return;
      busy.current = true;
      const my = gen.current;
      setLoading(true);
      try {
        const sep = url.includes('?') ? '&' : '?';
        const key = typeof cursor === 'number' ? 'offset' : 'cursor';
        const page = await get<Page<Tile>>(cursor !== null ? `${url}${sep}${key}=${encodeURIComponent(String(cursor))}` : url);
        if (my !== gen.current) return;
        setItems((prev) => (reset ? page.items : [...prev, ...page.items]));
        setNext(page.next);
        setDone(page.next === null);
      } catch {
        // Explore has never surfaced load errors; a failed page just stops.
      } finally {
        busy.current = false;
        if (my === gen.current) setLoading(false);
      }
    },
    [url],
  );

  const more = useCallback(() => {
    if (!done && next !== null) void load(next, false);
  }, [done, next, load]);

  const reload = useCallback(() => {
    gen.current++;
    busy.current = false;
    void load(null, true);
  }, [load]);

  // First mount: a snapshot for this search means the pages are already
  // here; only a cold visit fetches page one.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (!snapshot) void load(null, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A changed search starts over: the old snapshot belongs to the old text.
  const prevQ = useRef(q);
  useEffect(() => {
    if (prevQ.current === q) return;
    prevQ.current = q;
    clearExploreSnapshot(sessionStorage);
    scrollY.current = 0;
    gen.current++;
    busy.current = false;
    setItems([]);
    setNext(null);
    setDone(false);
    void load(null, true);
  }, [q, load]);

  useEffect(() => {
    window.addEventListener('eg-adult', reload);
    return () => window.removeEventListener('eg-adult', reload);
  }, [reload]);

  // Track the scroll offset while browsing, persist it with the loaded
  // pages whenever they change, and take a final reading on the way out.
  useEffect(() => {
    const onScroll = () => {
      scrollY.current = window.scrollY;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  useEffect(() => {
    if (items.length > 0) saveExploreSnapshot(sessionStorage, q, { items, next, done, scrollY: scrollY.current });
  }, [items, next, done, q]);
  // Final save on the way out, with the offset as it stands at navigation:
  // scrolling after the last page load changes no state, so only this
  // cleanup sees the true final position.
  const stateRef = useRef({ items, next, done, q });
  useEffect(() => {
    stateRef.current = { items, next, done, q };
  });
  useEffect(
    () => () => {
      const s = stateRef.current;
      if (s.items.length > 0) saveExploreSnapshot(sessionStorage, s.q, { items: s.items, next: s.next, done: s.done, scrollY: window.scrollY });
    },
    [],
  );

  // Restore the saved offset once the seeded tiles are on screen. Tiles are
  // fixed-aspect squares, so the layout height is final before images load.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !snapshot || items.length === 0) return;
    restored.current = true;
    const y = snapshot.scrollY;
    requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo(0, y)));
  }, [snapshot, items]);

  useEffect(() => {
    const t = text.trim();
    if (!t) {
      setSuggest({ creators: [], tags: [] });
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      get(`/api/search?q=${encodeURIComponent(t)}`, ctrl.signal)
        .then(setSuggest)
        .catch(() => undefined);
    }, 200);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [text]);

  return (
    <div className="page">
      <form
        className="search-bar"
        onSubmit={(e) => {
          e.preventDefault();
          setParams(text.trim() ? { q: text.trim() } : {});
        }}
      >
        <div className="row">
          <input type="search" placeholder="Search creators, captions or #hashtags" value={text} onChange={(e) => setText(e.target.value)} aria-label="Search" />
          <button className="btn" aria-label="Search">
            <Icon name="search" />
          </button>
        </div>
        {text.trim() && text.trim() !== q && (suggest.creators.length > 0 || suggest.tags.length > 0) && (
          <div className="suggest">
            {suggest.creators.map((c) => (
              <Link key={c.id} to={`/u/${c.handle}`}>
                <Avatar src={c.avatar} size={32} />
                <span>
                  <b>{c.handle}</b> <span className="muted">{c.display_name}</span>
                </span>
              </Link>
            ))}
            {suggest.tags.map((t) => (
              <Link key={t.tag} to={`/tags/${encodeURIComponent(t.tag)}`}>
                <span className="avatar row" style={{ width: 32, height: 32, justifyContent: 'center', border: '1px solid var(--border)' }}>
                  #
                </span>
                <span>
                  <b>#{t.tag}</b> <span className="muted">{t.n} posts</span>
                </span>
              </Link>
            ))}
          </div>
        )}
      </form>
      {q && <h1 style={{ marginTop: 0 }}>Results for “{q}”</h1>}
      <Grid
        items={items}
        more={more}
        loading={loading}
        done={done}
        dense
        empty={q ? 'No posts match.' : 'The library is empty.'}
        linkTo={(t) => `/explore/feed/${t.id}${q ? `?q=${encodeURIComponent(q)}` : ''}`}
      />
    </div>
  );
}
