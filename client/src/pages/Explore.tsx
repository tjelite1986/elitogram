import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { get, type Page, type Tile } from '../api';
import { Grid } from '../components/Grid';
import { clearExploreSnapshot, loadExploreSnapshot, restorePlan, saveExploreSnapshot } from '../exploreSnapshot';
import { exploreApiQuery, exploreFilterKey, explorePageQuery, exploreParams, parseExploreFilters, type ExploreFilters, type ExploreKind, type ExploreOrient } from '../exploreQuery';
import { Icon } from '../icons';
import { Avatar, usePageTitle } from '../ui';

// Grid density for Explore: 0 lets the stylesheet decide, like People.
const COLS_KEY = 'eg.exploreCols';
const COLS = [0, 2, 3, 4];
const storedCols = (): number => {
  try {
    const n = Number(localStorage.getItem(COLS_KEY));
    return COLS.includes(n) ? n : 0;
  } catch {
    return 0;
  }
};

const KIND_OPTIONS: { value: ExploreKind; label: string }[] = [
  { value: '', label: 'Everything' },
  { value: 'image', label: 'Photos' },
  { value: 'video', label: 'Videos' },
];
const ORIENT_OPTIONS: { value: ExploreOrient; label: string }[] = [
  { value: '', label: 'Any shape' },
  { value: 'portrait', label: 'Portrait' },
  { value: 'landscape', label: 'Landscape' },
  { value: 'square', label: 'Square' },
];
const CHIP_COUNT = 12;

export function Explore() {
  usePageTitle('Explore');
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => parseExploreFilters(params), [params]);
  const { q, tag } = filters;
  const filterKey = exploreFilterKey(filters);
  const [text, setText] = useState(q);
  const [suggest, setSuggest] = useState<{ creators: any[]; tags: any[] }>({ creators: [], tags: [] });
  const [topTags, setTopTags] = useState<{ tag: string; n: number }[]>([]);
  const [cols, setCols] = useState(storedCols);
  const url = `/api/explore${exploreApiQuery(filters)}`;

  const pickCols = (n: number) => {
    setCols(n);
    try {
      localStorage.setItem(COLS_KEY, String(n));
    } catch {
      // Private mode: the choice lasts for this visit only.
    }
  };

  // Changing any filter goes through the URL, so a filtered grid is
  // linkable and Back from a post restores the same view.
  const applyFilters = useCallback(
    (patch: Partial<ExploreFilters>) => {
      setParams(exploreParams({ ...filters, ...patch }));
    },
    [filters, setParams],
  );

  const loadTags = useCallback(() => {
    get<{ items: { tag: string; n: number }[] }>('/api/hashtags')
      .then((r) => setTopTags(r.items.slice(0, CHIP_COUNT)))
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    loadTags();
  }, [loadTags]);
  useEffect(() => {
    window.addEventListener('eg-adult', loadTags);
    return () => window.removeEventListener('eg-adult', loadTags);
  }, [loadTags]);

  // The grid keeps its loaded pages and scroll position in a sessionStorage
  // snapshot, so Back from a post (or from the Explore feed view) lands
  // exactly where the user left instead of on a fresh first page. The
  // snapshot belongs to one exact filter set (filterKey), not just to a
  // search text: changing a facet starts the grid over, like a new search.
  const [snapshot] = useState(() => loadExploreSnapshot<Tile>(sessionStorage, filterKey));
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

  // First mount: a snapshot for these filters means the pages are already
  // here; only a cold visit fetches page one.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (!snapshot) void load(null, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Changed filters start over: the old snapshot belongs to the old view.
  const prevKey = useRef(filterKey);
  useEffect(() => {
    if (prevKey.current === filterKey) return;
    prevKey.current = filterKey;
    clearExploreSnapshot(sessionStorage);
    scrollY.current = 0;
    gen.current++;
    busy.current = false;
    setItems([]);
    setNext(null);
    setDone(false);
    void load(null, true);
  }, [filterKey, load]);

  useEffect(() => {
    window.addEventListener('eg-adult', reload);
    return () => window.removeEventListener('eg-adult', reload);
  }, [reload]);

  // Track the scroll offset while browsing and keep the snapshot in
  // sessionStorage continuously (throttled writes), plus a write whenever
  // the page is hidden or closed. There is deliberately NO save on
  // unmount: an unmount cleanup runs only after this page's DOM has been
  // replaced by the incoming page, so the document already has that page's
  // (initially short) height and any offset read there is the browser's
  // clamped near-top value. Reading window.scrollY in an unmount cleanup
  // is what used to overwrite the good snapshot and send Back to the top
  // of the grid. The position has to be captured while the grid is live,
  // which is what scrollY.current and the writes below do.
  const stateRef = useRef({ items, next, done, key: filterKey });
  useEffect(() => {
    stateRef.current = { items, next, done, key: filterKey };
  });
  const restoring = useRef(false);
  const persist = useCallback(() => {
    const s = stateRef.current;
    if (s.items.length > 0) saveExploreSnapshot(sessionStorage, s.key, { items: s.items, next: s.next, done: s.done, scrollY: scrollY.current });
  }, []);
  useEffect(() => {
    let lastWrite = 0;
    let timer: number | undefined;
    const onScroll = () => {
      // Scroll events caused by the restore below are not the user's
      // position; recording their (possibly clamped) values would
      // corrupt the saved snapshot.
      if (restoring.current) return;
      scrollY.current = window.scrollY;
      const now = Date.now();
      if (now - lastWrite >= 200) {
        lastWrite = now;
        persist();
      } else if (timer === undefined) {
        timer = window.setTimeout(() => {
          timer = undefined;
          lastWrite = Date.now();
          persist();
        }, 200 - (now - lastWrite));
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') persist();
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', persist);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', persist);
      document.removeEventListener('visibilitychange', onVisibility);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [persist]);
  useEffect(() => {
    if (items.length > 0) saveExploreSnapshot(sessionStorage, filterKey, { items, next, done, scrollY: scrollY.current });
  }, [items, next, done, filterKey]);

  // Restore the saved offset once the seeded tiles are on screen, and keep
  // re-asserting it while the document is still growing towards it (a
  // first attempt can land clamped below the target when layout is not
  // final yet). restorePlan decides each step; a user gesture cancels the
  // restore at once so it never fights the user for the scroll position.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !snapshot || items.length === 0) return;
    restored.current = true;
    const target = snapshot.scrollY;
    if (target <= 0) return;
    restoring.current = true;
    let attempt = 0;
    let timer: number | undefined;
    const stop = () => {
      restoring.current = false;
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener('wheel', stop);
      window.removeEventListener('touchstart', stop);
    };
    const step = () => {
      const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const plan = restorePlan(target, window.scrollY, maxY, attempt);
      if (plan.action === 'settled' || plan.action === 'exhausted') {
        stop();
        return;
      }
      if (plan.action === 'scroll') window.scrollTo(0, target);
      attempt += 1;
      timer = window.setTimeout(step, attempt < 3 ? 50 : 150);
    };
    window.addEventListener('wheel', stop, { passive: true });
    window.addEventListener('touchstart', stop, { passive: true });
    timer = window.setTimeout(step, 0);
    return stop;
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

  const activeTagShown = !tag || topTags.some((t) => t.tag === tag);

  return (
    <div className="page">
      <form
        className="search-bar"
        onSubmit={(e) => {
          e.preventDefault();
          applyFilters({ q: text.trim() });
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
      <div className="row wrap explore-controls">
        <div className="row" role="group" aria-label="Media type">
          {KIND_OPTIONS.map((o) => (
            <button key={o.label} type="button" className={`btn small ${filters.kind === o.value ? '' : 'secondary'}`} aria-pressed={filters.kind === o.value} onClick={() => applyFilters({ kind: o.value })}>
              {o.label}
            </button>
          ))}
        </div>
        <div className="row" role="group" aria-label="Shape">
          {ORIENT_OPTIONS.map((o) => (
            <button key={o.label} type="button" className={`btn small ${filters.orient === o.value ? '' : 'secondary'}`} aria-pressed={filters.orient === o.value} onClick={() => applyFilters({ orient: o.value })}>
              {o.label}
            </button>
          ))}
        </div>
        <span className="grow" />
        <div className="row" role="group" aria-label="Columns">
          <span className="muted">Columns</span>
          {COLS.map((n) => (
            <button key={n} type="button" className={`btn small ${cols === n ? '' : 'secondary'}`} aria-pressed={cols === n} onClick={() => pickCols(n)}>
              {n || 'Auto'}
            </button>
          ))}
        </div>
      </div>
      {(topTags.length > 0 || tag) && (
        <div className="row wrap explore-controls" role="group" aria-label="Hashtags">
          {topTags.map((t) => (
            <button key={t.tag} type="button" className={`btn small ${tag === t.tag ? '' : 'secondary'}`} aria-pressed={tag === t.tag} onClick={() => applyFilters({ tag: tag === t.tag ? '' : t.tag })}>
              #{t.tag} <span className="muted">{t.n}</span>
            </button>
          ))}
          {!activeTagShown && (
            <button type="button" className="btn small" aria-pressed onClick={() => applyFilters({ tag: '' })}>
              #{tag} ✕
            </button>
          )}
        </div>
      )}
      {q && <h1 style={{ marginTop: 0 }}>Results for “{q}”</h1>}
      <Grid
        items={items}
        more={more}
        loading={loading}
        done={done}
        dense
        cols={cols || undefined}
        empty={q || tag || filters.kind || filters.orient ? 'No posts match.' : 'The library is empty.'}
        linkTo={(t) => `/explore/feed/${t.id}${explorePageQuery(filters)}`}
      />
    </div>
  );
}
