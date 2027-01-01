import { Link } from 'react-router-dom';
import type { Tile } from '../api';
import { Icon } from '../icons';
import { Sentinel } from '../ui';

export function Grid({
  items,
  more,
  loading,
  done,
  dense,
  empty = 'Nothing here yet.',
  selecting,
  selected,
  onToggle,
  linkTo,
  cols,
}: {
  items: Tile[];
  more: () => void;
  loading: boolean;
  done: boolean;
  dense?: boolean;
  empty?: string;
  /** Selection mode (stacking posts by hand): tiles toggle instead of navigating. */
  selecting?: boolean;
  selected?: Set<number>;
  onToggle?: (id: number) => void;
  /** Where a tile navigates; defaults to the standalone post page. */
  linkTo?: (t: Tile) => string;
  /** Fixed column count (Explore's layout switcher); unset keeps the stylesheet's density. */
  cols?: number;
}) {
  return (
    <>
      <div className={`grid${dense ? ' dense' : ''}`} style={cols ? { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` } : undefined}>
        {items.map((t) => {
          const inner = (
            <>
              <img src={t.thumb} alt="" loading="lazy" />
              {(t.count > 1 || t.has_video) && (
                <span className="tile-icon">
                  <Icon name={t.count > 1 ? 'multi' : 'play'} />
                </span>
              )}
            </>
          );
          if (selecting) {
            const isSel = !!selected?.has(t.id);
            return (
              <button key={`${t.id}-${t.media_id}`} type="button" className={`tile selectable${isSel ? ' selected' : ''}`} onClick={() => onToggle?.(t.id)} aria-pressed={isSel}>
                {inner}
                {isSel && <span className="tile-check">✓</span>}
              </button>
            );
          }
          return (
            <Link key={`${t.id}-${t.media_id}`} to={linkTo ? linkTo(t) : `/p/${t.id}`} className="tile">
              {inner}
            </Link>
          );
        })}
      </div>
      {loading && <div className="loading">Loading…</div>}
      {!loading && done && items.length === 0 && <div className="empty">{empty}</div>}
      <Sentinel onVisible={more} disabled={done} />
    </>
  );
}
