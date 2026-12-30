import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { post } from '../api';
import { Icon } from '../icons';
import { Avatar, Sentinel, errorText, instagramAppUrl, useConfirm, useInfinite, usePageTitle, useSession, useToast } from '../ui';

interface CreatorRow {
  id: number;
  handle: string;
  display_name: string;
  adult: boolean;
  audience: Audience;
  post_count: number;
  avatar: string;
  /** The Instagram account to open for this profile, when known. */
  instagram?: string | null;
}

type Audience = 'adult' | 'splus' | 'general' | 'unknown';

const CLASS_LABEL: Record<Audience, string> = { adult: '18+', splus: 'S+', general: 'General', unknown: 'Unclassified' };

// How many profiles one row holds: 0 lets the width decide.
const COLS_KEY = 'eg.peopleCols';
const COLS = [0, 2, 3, 4, 5, 6];
const storedCols = (): number => {
  try {
    const n = Number(localStorage.getItem(COLS_KEY));
    return COLS.includes(n) ? n : 0;
  } catch {
    return 0;
  }
};

export function People() {
  usePageTitle('People');
  const [cols, setCols] = useState(storedCols);
  const pickCols = (n: number) => {
    setCols(n);
    try {
      localStorage.setItem(COLS_KEY, String(n));
    } catch {
      // Private mode: the choice lasts for this visit only.
    }
  };
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);
  // Profiles with a profile picture of their own, without one, or both.
  const [pic, setPic] = useState<'' | 'with' | 'without'>('');
  // Only profiles holding posts downloaded from Instagram.
  const [fromIg, setFromIg] = useState(false);
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (pic === 'without') params.set('nopic', '1');
  if (pic === 'with') params.set('haspic', '1');
  if (fromIg) params.set('src', 'instagram');
  const query = params.toString();
  const list = useInfinite<CreatorRow>(`/api/creators${query ? `?${query}` : ''}`);
  const { reload } = list;
  useEffect(() => {
    window.addEventListener('eg-adult', reload);
    return () => window.removeEventListener('eg-adult', reload);
  }, [reload]);

  // Bulk classification (profiles permission). Selection is by handle and
  // survives paging; a new search or filter starts it over.
  const { can } = useSession();
  const toast = useToast();
  const confirm = useConfirm();
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  // Classes set in this visit, shown without reloading (a reload would lose the scroll position).
  const [marks, setMarks] = useState<Record<string, Audience>>({});
  useEffect(() => {
    setSelected(new Set());
    setMarks({});
  }, [query]);
  const toggle = (handle: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(handle)) next.add(handle);
      return next;
    });
  const stopSelecting = () => {
    setSelecting(false);
    setSelected(new Set());
  };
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
      setMarks((prev) => {
        const next = { ...prev };
        for (const h of updated) next[h] = audience;
        return next;
      });
      const skippedText = skipped.length ? `, ${skipped.length} skipped (${skipped[0].reason})` : '';
      toast({ text: `${updated.length} marked ${CLASS_LABEL[audience]}${skippedText}`, error: updated.length === 0 });
      setSelected(new Set());
    } catch (err) {
      toast({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
    }
  };
  const classOf = (c: CreatorRow): Audience => {
    const mark = marks[c.handle];
    // Nothing set here takes 18+ off a profile.
    if (c.adult || c.audience === 'adult') return 'adult';
    return mark ?? c.audience;
  };
  const pill = (c: CreatorRow) => {
    const a = classOf(c);
    return a === 'adult' ? <span className="pill adult">18+</span> : a === 'splus' ? <span className="pill splus">S+</span> : null;
  };
  const card = (c: CreatorRow) => (
    <>
      <span className="person-pic">
        <Avatar src={c.avatar} size={320} fill />
        {selecting && <span className="person-check">{selected.has(c.handle) ? '✓' : ''}</span>}
        {pill(c)}
      </span>
      <span className="name">{c.display_name || c.handle}</span>
      <span className="muted sub">@{c.handle}</span>
      <span className="muted sub">{c.post_count} posts</span>
    </>
  );
  return (
    <div className="page">
      <div className="search-bar">
        <input type="search" placeholder="Search people" value={text} onChange={(e) => setText(e.target.value)} aria-label="Search people" />
        <div className="row people-cols" role="group" aria-label="Profiles per row">
          <span className="muted">Per row</span>
          {COLS.map((n) => (
            <button key={n} type="button" className={`btn small ${cols === n ? '' : 'secondary'}`} aria-pressed={cols === n} onClick={() => pickCols(n)}>
              {n || 'Auto'}
            </button>
          ))}
        </div>
        <div className="row people-tools">
          <button type="button" className={`btn small ${fromIg ? '' : 'secondary'}`} aria-pressed={fromIg} onClick={() => setFromIg(!fromIg)}>
            Instagram
          </button>
          <button type="button" className={`btn small ${pic === 'with' ? '' : 'secondary'}`} aria-pressed={pic === 'with'} onClick={() => setPic(pic === 'with' ? '' : 'with')}>
            With picture
          </button>
          <button type="button" className={`btn small ${pic === 'without' ? '' : 'secondary'}`} aria-pressed={pic === 'without'} onClick={() => setPic(pic === 'without' ? '' : 'without')}>
            Without picture
          </button>
          {can('profiles') && (
            <button type="button" className={`btn small ${selecting ? '' : 'secondary'}`} aria-pressed={selecting} onClick={() => (selecting ? stopSelecting() : setSelecting(true))}>
              {selecting ? 'Cancel' : 'Select'}
            </button>
          )}
          {selecting && (
            <>
              <button type="button" className="btn small secondary" onClick={() => setSelected(new Set(list.items.map((c) => c.handle)))}>
                All shown
              </button>
              <span className="muted">{selected.size} selected</span>
              <button type="button" className="btn small" disabled={busy || selected.size === 0} onClick={() => void classify('splus')}>
                Mark S+
              </button>
              <button type="button" className="btn small danger" disabled={busy || selected.size === 0} onClick={() => void classify('adult')}>
                Mark 18+
              </button>
              <button type="button" className="btn small secondary" disabled={busy || selected.size === 0} onClick={() => void classify('unknown')}>
                Unclassified
              </button>
            </>
          )}
        </div>
      </div>
      <div className="people" style={cols ? { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` } : undefined}>
        {list.items.map((c) =>
          selecting ? (
            <button key={c.id} type="button" className={`person${selected.has(c.handle) ? ' selected' : ''}`} aria-pressed={selected.has(c.handle)} onClick={() => toggle(c.handle)}>
              {card(c)}
            </button>
          ) : (
            <div key={c.id} className="person-cell">
              <Link to={`/u/${c.handle}`} className="person">
                {card(c)}
              </Link>
              {c.instagram && (
                <a className="person-open" href={instagramAppUrl(c.instagram)} target="_blank" rel="noreferrer noopener" aria-label={`Open @${c.instagram} in Instagram`} title={`Open @${c.instagram} in Instagram`}>
                  <Icon name="external" />
                </a>
              )}
            </div>
          ),
        )}
      </div>
      {list.loading && <div className="loading">Loading…</div>}
      {!list.loading && list.done && list.items.length === 0 && <div className="empty">No people found.</div>}
      <Sentinel onVisible={list.more} disabled={list.done} />
    </div>
  );
}
