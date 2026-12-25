import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Avatar, Sentinel, useInfinite, usePageTitle } from '../ui';

interface CreatorRow {
  id: number;
  handle: string;
  display_name: string;
  adult: boolean;
  post_count: number;
  avatar: string;
}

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
  const list = useInfinite<CreatorRow>(`/api/creators${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  const { reload } = list;
  useEffect(() => {
    window.addEventListener('eg-adult', reload);
    return () => window.removeEventListener('eg-adult', reload);
  }, [reload]);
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
      </div>
      <div className="people" style={cols ? { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` } : undefined}>
        {list.items.map((c) => (
          <Link key={c.id} to={`/u/${c.handle}`} className="person">
            <span className="person-pic">
              <Avatar src={c.avatar} size={320} fill />
              {c.adult && <span className="pill adult">18+</span>}
            </span>
            <span className="name">{c.display_name || c.handle}</span>
            <span className="muted sub">@{c.handle}</span>
            <span className="muted sub">{c.post_count} posts</span>
          </Link>
        ))}
      </div>
      {list.loading && <div className="loading">Loading…</div>}
      {!list.loading && list.done && list.items.length === 0 && <div className="empty">No people found.</div>}
      <Sentinel onVisible={list.more} disabled={list.done} />
    </div>
  );
}
