import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { get, type Tile, type Post } from '../api';
import { Modal, useSession } from '../ui';
import type { Creator, PerformerMeta } from './Person';
import './universe.css';

type Work = { title: string; type: string; year?: string; cover?: string; cast: string[]; post?: number };
type Props = {
  c: Creator;
  sources: PerformerMeta[];
  tab: string;
  kind: string;
  bust: number;
  change: (target: { tab: string; kind?: string; title?: string }) => void;
  edit: () => void;
  follow: () => void;
};
const labels: Record<string, string> = {
  born: 'Född',
  birthplace: 'Födelseort',
  nationality: 'Nationalitet',
  height: 'Längd',
  hair: 'Hår',
  eye: 'Ögon',
  years_active: 'Aktiv',
  aliases: 'Alias',
  studios: 'Studior',
  gender: 'Kön',
  weight: 'Vikt',
};
const cover = (url: string) =>
  url.startsWith('/') && !url.startsWith('//') ? url : '/api/performers/img?u=' + encodeURIComponent(url);

export function Universe({ c, sources, tab, kind, bust, change, edit, follow }: Props) {
  const { can } = useSession();
  const linked = sources.find((p) => p.source === 'tpdb');
  const worksAllowed = !!linked && c.adult && can('profiles');
  const gallery = [...new Set(sources.flatMap((p) => p.images || []))];
  const candidates = [
    c.has_banner ? c.banner + '?v=' + bust : '',
    ...gallery,
    c.has_avatar ? c.avatar + '?v=' + bust : '',
  ].filter(Boolean);
  const [preview, setPortrait] = useState('');
  const [broken, setBroken] = useState<string[]>([]);
  const portrait = [preview, ...candidates].find((url) => url && !broken.includes(url));
  const [image, setImage] = useState<number | null>(null);
  const [expanded, expand] = useState(false);
  const [photos, setPhotos] = useState<Tile[]>([]);
  const [videos, setVideos] = useState<Tile[]>([]);
  const [works, setWorks] = useState<Work[]>([]);
  const [filter, setFilter] = useState('');
  const shelf = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!filter || !shelf.current) return;
    shelf.current.scrollLeft = 0;
    shelf.current.scrollIntoView({ block: 'center' });
  }, [filter]);
  const [message, setMessage] = useState('');
  const [player, setPlayer] = useState('');
  const overview = tab === 'overview';
  const root = '/api/creators/' + encodeURIComponent(c.handle);
  const catalog = '/api/creators/' + c.id + '/performer/tpdb/works?overview=1';
  useEffect(() => {
    if (!overview) return;
    const ctrl = new AbortController();
    const load = async () => {
      const read = async (url: string) => {
        try {
          return await get(url, ctrl.signal);
        } catch {
          if (!ctrl.signal.aborted) setMessage('Delar av översikten kunde inte hämtas.');
          return null;
        }
      };
      setMessage('');
      setWorks([]);
      setVideos([]);
      setPhotos([]);
      const [a, b, d] = await Promise.all([
        read(root + '/posts?kind=image'),
        read(root + '/posts?kind=video'),
        worksAllowed ? read(catalog) : null,
      ]);
      if (ctrl.signal.aborted) return;
      setPhotos(a?.items?.filter((t: Tile) => t.kind === 'image').slice(0, 3) || []);
      setVideos(b?.items?.slice(0, 4) || []);
      setWorks(d?.catalog || []);
    };
    void load();
    return () => ctrl.abort();
  }, [root, catalog, overview, worksAllowed]);
  const fields = new Map<string, Map<string, string[]>>();
  for (const p of sources) {
    const values = {
      born: p.born,
      birthplace: p.birthplace,
      nationality: p.nationality,
      height: p.extras.height,
      gender: p.gender,
      aliases: p.aliases.join(', '),
      studios: p.studios.join(', '),
      ...p.extras,
    };
    for (const [k, v] of Object.entries(values)) {
      if (!v) continue;
      const group = fields.get(k) ?? new Map<string, string[]>();
      group.set(v, [...(group.get(v) || []), p.source]);
      fields.set(k, group);
    }
  }
  const facts = (all: boolean) => (
    <dl>
      {[...fields].slice(0, all ? fields.size : 4).map(([field, values]) => (
        <div key={field}>
          <dt>{labels[field] || field.replaceAll('_', ' ')}</dt>
          <dd>
            {[...values].slice(0, all ? values.size : 1).map(([value, from]) => (
              <div key={value}>
                {value} {all && <small>{from.join(' · ')}</small>}
              </div>
            ))}
            {!all && values.size > 1 && <small>{values.size} uppgifter</small>}
          </dd>
        </div>
      ))}
    </dl>
  );
  const go = (tab: string, kind?: string) => change(kind ? { tab, kind } : { tab });
  const name = c.display_name || c.handle;
  const bio = c.bio || sources.find((p) => p.bio)?.bio;
  const score = sources.find((p) => p.rating != null)?.rating;
  const years = new Map<string, number>(),
    cast = new Map<string, number>();
  const self = new Set(
    [name, c.handle, ...c.aliases, ...sources.flatMap((p) => [p.name, ...p.aliases])].map((n) => n.toLowerCase()),
  );
  for (const w of works) {
    if (w.year && /^\d{4}$/.test(w.year)) years.set(w.year, (years.get(w.year) || 0) + 1);
    for (const n of new Set(w.cast)) if (!self.has(n.toLowerCase())) cast.set(n, (cast.get(n) || 0) + 1);
  }
  const movies = works.filter((w) => w.type === 'movie');
  const featured = filter
    ? works.filter((w) => w.year === filter || w.cast.includes(filter))
    : (movies.length ? movies : works).slice(0, 10);
  const play = async () => {
    try {
      const p = await get<Post>('/api/posts/' + videos[0].id);
      const url = p.media.find((m) => m.kind === 'video')?.url;
      if (url) setPlayer(url);
      else setMessage('Videon är inte längre tillgänglig.');
    } catch {
      setMessage('Kunde inte öppna videon.');
    }
  };
  return (
    <>
      <header className={'uvHero ' + (overview ? '' : 'uvMini')}>
        {portrait && (
          <>
            <img className="uvFog" src={portrait} alt="" />
            <img className="uvPortrait" src={portrait} alt={name} onError={() => setBroken((old) => [...old, portrait])} />
          </>
        )}
        <div className="uvCopy">
          <h1>{name}</h1>
          <div>
            {[
              linked?.nationality || sources[0]?.nationality,
              sources[0]?.extras.years_active,
              '@' + c.handle,
              c.adult ? '18+' : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
          {overview && score != null && <strong>★ {score.toFixed(1)} / 5</strong>}
          {overview && bio && (
            <button
              className={'uvBio ' + (expanded ? 'open' : '')}
              aria-expanded={expanded}
              onClick={() => expand(!expanded)}
            >
              {bio}
            </button>
          )}
          <div className="uvActions">
            {overview && videos.length > 0 && (
              <button className="uvPlay" onClick={play}>
                ▶ Spela ur biblioteket
              </button>
            )}
            <button aria-pressed={c.following} aria-label={c.following ? 'Sluta följa' : 'Följ'} onClick={follow}>
              {c.following ? '♥' : '♡'}
            </button>
            <button aria-label="Redigera profil" onClick={edit}>
              •••
            </button>
          </div>
        </div>
      </header>
      <nav className="uvNav">
        {[
          ['Översikt', 'overview'],
          ['Mina titlar', 'media', 'scene'],
          ['Bilder', 'media', 'image'],
          ['Videor', 'media', 'video'],
          ['Filmografi', 'works'],
          ['Fakta', 'facts'],
          ['Källor', 'profile'],
        ]
          .filter(([, t, k]) => (t !== 'works' || worksAllowed) && (t !== 'media' || k !== 'scene' || c.adult))
          .map(([label, t, k]) => (
            <button
              key={label}
              aria-current={tab === t && (!k || k === kind || (k === 'scene' && kind === 'movie')) ? 'page' : undefined}
              onClick={() => go(t, k)}
            >
              {label}
            </button>
          ))}
      </nav>
      {tab === 'facts' && (
        <section className="uvPanel">
          <h2>Profilfakta</h2>
          <p>{bio}</p>
          <p>
            {c.post_count} inlägg · {c.follower_count} följare
          </p>
          {c.aliases.length > 0 && <p>{c.aliases.join(', ')}</p>}
          {facts(true)}
          <button onClick={() => go('profile')}>Alla källor →</button>
        </section>
      )}
      {overview && (
        <div className="uvBody">
          {message && <p role="status">{message}</p>}
          {gallery.length > 0 && (
            <div className="uvStrip">
              {gallery.map((url, i) => (
                <button key={url} onClick={() => setImage(i)}>
                  <img loading="lazy" src={url} alt={'Porträtt ' + (i + 1)} />
                </button>
              ))}
            </div>
          )}
          <div className="uvStats">
            {['movie', 'scene'].map((type) => {
              const list = works.filter((w) => w.type === type),
                count = list.filter((w) => w.post).length;
              return list.length ? (
                <button key={type} onClick={() => go('media', type)}>
                  {type === 'movie' ? 'Filmer' : 'Scener'} i biblioteket {count} / {list.length}
                  <progress value={count} max={list.length} />
                </button>
              ) : null;
            })}
          </div>
          <div className="uvPair">
            <section className="uvPanel">
              <h2>Profilfakta</h2>
              {fields.size ? (
                facts(false)
              ) : (
                <p>
                  {c.post_count} inlägg · {c.follower_count} följare
                </p>
              )}
              <button onClick={() => go('facts')}>
                Alla uppgifter {sources.length > 0 ? '· ' + sources.length + ' källor' : ''} →
              </button>
            </section>
            {photos.length > 0 && (
              <section className="uvPanel">
                <h2>
                  Senaste bilder <button onClick={() => go('media', 'image')}>Visa alla ›</button>
                </h2>
                <div className="uvMosaic">
                  {photos.map((t) => (
                    <Link key={t.id} to={'/p/' + t.id}>
                      <img src={t.thumb} alt="Öppna bild" />
                    </Link>
                  ))}
                </div>
              </section>
            )}
          </div>
          {featured.length > 0 && (
            <section>
              <h2>
                {filter || 'Ur filmografin'}{' '}
                <button onClick={() => (filter ? setFilter('') : go('works'))}>
                  {filter ? 'Rensa urval ×' : 'Visa alla ›'}
                </button>
              </h2>
              <div ref={shelf} className="uvFilms">
                {featured.map((w, i) => (
                  <button
                    key={i}
                    onClick={() =>
                      w.post
                        ? window.location.assign('/p/' + w.post)
                        : change({ tab: 'works', kind: w.type, title: w.title })
                    }
                  >
                    <span>
                      {w.cover && <img loading="lazy" alt="" src={cover(w.cover)} />}
                      {w.post && <b aria-label="I biblioteket">✓</b>}
                    </span>
                    {w.title}
                    <small>{w.year}</small>
                  </button>
                ))}
              </div>
            </section>
          )}
          {videos.length > 0 && (
            <section>
              <h2>
                Senaste videor <button onClick={() => go('media', 'video')}>Visa alla ›</button>
              </h2>
              <div className="uvVideos">
                {videos.map((t) => (
                  <Link key={t.id} to={'/p/' + t.id}>
                    <img src={t.thumb} alt="Öppna videoinlägg" />
                    <b>▶</b>
                  </Link>
                ))}
              </div>
            </section>
          )}
          <div className="uvPair">
            {years.size > 0 && (
              <section className="uvPanel">
                <h2>Roller per år</h2>
                <div className="uvYears">
                  {[...years].sort().map(([y, n]) => (
                    <button aria-pressed={filter === y} key={y} onClick={() => setFilter(filter === y ? '' : y)}>
                      {n}
                      <i style={{ height: (70 * n) / Math.max(...years.values()) }} />
                      {y}
                    </button>
                  ))}
                </div>
              </section>
            )}
            {cast.size > 0 && (
              <section className="uvPanel">
                <h2>Medverkande tillsammans</h2>
                {[...cast]
                  .sort((a, b) => b[1] - a[1])
                  .slice(0, 4)
                  .map(([n, k]) => (
                    <button
                      className="uvCast"
                      aria-pressed={filter === n}
                      key={n}
                      onClick={() => setFilter(filter === n ? '' : n)}
                    >
                      {n}
                      <span>{k} titlar</span>
                    </button>
                  ))}
              </section>
            )}
          </div>
        </div>
      )}
      {image !== null && (
        <Modal wide title={name + ' · ' + (image + 1) + ' / ' + gallery.length} onClose={() => setImage(null)}>
          <img style={{ width: '100%', maxHeight: '65vh', objectFit: 'contain' }} src={gallery[image]} alt={name} />
          <div className="row wrap">
            <button className="btn" onClick={() => setImage((image + gallery.length - 1) % gallery.length)}>
              ‹
            </button>
            <button className="btn" onClick={() => setImage((image + 1) % gallery.length)}>
              ›
            </button>
            <button
              className="btn"
              onClick={() => {
                setPortrait(gallery[image]);
                setImage(null);
              }}
            >
              Förhandsvisa som omslag
            </button>
          </div>
        </Modal>
      )}
      {player && (
        <Modal wide title={name} onClose={() => setPlayer('')}>
          <video controls autoPlay playsInline src={player} style={{ width: '100%', maxHeight: '70vh' }} />
        </Modal>
      )}
    </>
  );
}
