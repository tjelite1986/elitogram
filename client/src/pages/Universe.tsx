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
  astrology: 'Stjärntecken',
  ethnicity: 'Etnicitet',
  cupsize: 'Kupstorlek',
  measurements: 'Mått',
  tattoos: 'Tatueringar',
  piercings: 'Piercingar',
  fake_boobs: 'Bröstimplantat',
  same_sex_only: 'Endast samkönat',
  shoe_size: 'Skostorlek',
  credits: 'Produktioner',
  born_text: 'Född enligt källa',
  body_type: 'Kroppstyp',
  breasts: 'Bröst',
  first_seen: 'Första registrering',
  last_seen: 'Senaste registrering',
  activities: 'Kategorier',
  kgid: 'KG-ID',
  favourites: 'Favoriter',
  covers: 'Omslag',
  photosets: 'Bildserier',
  videos: 'Videor',
  professions: 'Yrken',
  sexuality: 'Sexualitet',
  followers: 'Följare',
  likes: 'Gillanden',
  verified: 'Verifierad',
  pubic_hair: 'Könshår',
};
const cover = (url: string) =>
  url.startsWith('/') && !url.startsWith('//') ? url : '/api/performers/img?u=' + encodeURIComponent(url);

// Merge display values only. Keep the original data on each source card.
function factValue(field: string, raw: string) {
  const value = raw.trim().replace(/\s+/g, ' ');
  if (field === 'tattoos' && /^(?:no(?: tattoos?)?|none|inga(?: tatueringar)?|nej)\.?$/i.test(value)) return 'Inga';
  if (field === 'piercings' && /^(?:no(?: piercings?)?|none|inga(?: piercingar)?|nej)\.?$/i.test(value)) return 'Inga';
  if (field === 'measurements') {
    return value
      .toUpperCase()
      .replace(/\s*[-–—]\s*/g, '-')
      .replace(/\s*\/\s*/g, ' / ')
      .replace(/~\s*/g, '~')
      .replace(/\s*CM$/, ' cm');
  }
  if (field === 'gender') {
    if (/^(female|woman|kvinna)$/i.test(value)) return 'Kvinna';
    if (/^(male|man)$/i.test(value)) return 'Man';
  }
  if (field === 'height') {
    const metric = value.match(/^(\d+(?:[.,]\d+)?)\s*cm$/i);
    if (metric) return Number(metric[1].replace(',', '.')) + ' cm';
    const imperial = value.match(
      /^(\d)\s*(?:feet|foot|ft|['′])\s*,?\s*(\d{1,2})\s*(?:inch(?:es)?|in|["″])(?:\s*\((\d+)\s*cm\))?$/i,
    );
    if (imperial && Number(imperial[2]) < 12) {
      const cm = Math.round((Number(imperial[1]) * 12 + Number(imperial[2])) * 2.54);
      if (!imperial[3] || Number(imperial[3]) === cm) return cm + ' cm';
    }
  }
  if (field === 'birthplace') return value.replace(/\s*,\s*/g, ', ');
  return value.replace(/^(\d+)\s*kg$/i, '$1 kg').replace(/^(\d{4}-\d{2}-\d{2}) \(age \d+\)$/, '$1');
}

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
  const [portraits, setPortraits] = useState<Map<string, string>>(new Map());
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
  // Keep the header independent of the selected tab, including on deep links.
  useEffect(() => {
    const ctrl = new AbortController();
    void get<{ items: Tile[] }>(root + '/posts?kind=video', ctrl.signal)
      .then(({ items }) => {
        if (!ctrl.signal.aborted) setVideos(items.slice(0, 4));
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setMessage('Videor kunde inte hämtas.');
      });
    return () => ctrl.abort();
  }, [root]);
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
      setPhotos([]);
      const [a, d] = await Promise.all([read(root + '/posts?kind=image'), worksAllowed ? read(catalog) : null]);
      if (ctrl.signal.aborted) return;
      setPhotos(a?.items?.filter((t: Tile) => t.kind === 'image').slice(0, 3) || []);
      setPortraits(new Map(Object.entries(d?.portraits ?? {})));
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
    for (const [key, raw] of Object.entries(values)) {
      if (!raw) continue;
      const k = key === 'birthday' ? 'born' : key;
      const group = fields.get(k) ?? new Map<string, string[]>();
      const value = factValue(k, raw);
      if (!value) continue;
      const v =
        k === 'birthplace' ? ([...group.keys()].find((x) => x.toLowerCase() === value.toLowerCase()) ?? value) : value;
      group.set(v, [...new Set([...(group.get(v) || []), p.source])]);
      fields.set(k, group);
    }
  }
  // The number before a cup letter is a band size, not a bust circumference.
  // Match the supplied primary triplet without converting or guessing the bust.
  const measures = fields.get('measurements');
  if (measures) {
    for (const [full, from] of measures) {
      const match = full.match(/^(\d{2,3}[A-Z]{0,4}-\d{2,3}-\d{2,3}) \/ ~?\d{2,3}-\d{2,3}-\d{2,3}(?: cm)?$/);
      if (!match) continue;
      const short = measures.get(match[1]);
      if (!short) continue;
      const variants = [...measures.keys()].filter((v) => v.startsWith(match[1] + ' / '));
      if (variants.length === 1) {
        measures.set(full, [...new Set([...short, ...from])]);
        measures.delete(match[1]);
      }
    }
  }
  // Country-only sources support the country, not a particular city.
  const places = fields.get('birthplace');
  const broader: string[] = [];
  if (places) {
    for (const [place, from] of places) {
      if ([...places.keys()].some((other) => other.toLowerCase().endsWith(', ' + place.toLowerCase()))) {
        broader.push(place + ' · ' + from.join(' · '));
        places.delete(place);
      }
    }
  }
  const personal = ['born', 'birthplace', 'nationality', 'height', 'gender', 'astrology', 'ethnicity', 'born_text'];
  const career = [
    'years_active',
    'credits',
    'first_seen',
    'last_seen',
    'activities',
    'favourites',
    'covers',
    'photosets',
    'videos',
  ];
  const groups = [
    { title: 'Bakgrund', keys: personal },
    { title: 'Karriär', keys: career },
    {
      title: 'Kännetecken och mått',
      keys: [...fields.keys()].filter((k) => ![...personal, ...career, 'aliases', 'studios'].includes(k)),
    },
  ];
  const facts = (keys: string[], all = false) => (
    <dl>
      {keys.map((field) => {
        const values = fields.get(field);
        if (!values) return null;
        const entries = [...values].sort((a, b) => b[1].length - a[1].length);
        const [first, from] = entries[0];
        return (
          <div key={field}>
            <dt>{labels[field] || field.replaceAll('_', ' ')}</dt>
            <dd>
              {first}
              {all && <small>{from.join(' · ')}</small>}
              {all && field === 'birthplace' && broader.map((note) => <small key={note}>Endast {note}</small>)}
              {all && entries.length > 1 && (
                <details>
                  <summary>Jämför {entries.length} värden</summary>
                  {entries.slice(1).map(([v, f]) => (
                    <div key={v}>
                      {v}
                      <small>{f.join(' · ')}</small>
                    </div>
                  ))}
                </details>
              )}
            </dd>
          </div>
        );
      })}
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
      <header className="uvHero">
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
          {score != null && <strong>★ {score.toFixed(1)} / 5</strong>}
          {bio && (
            <button
              className={'uvBio ' + (expanded ? 'open' : '')}
              aria-expanded={expanded}
              onClick={() => expand(!expanded)}
            >
              {bio}
            </button>
          )}
          <div className="uvActions">
            {videos.length > 0 && (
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
      {message && <p role="status">{message}</p>}
      {tab === 'facts' && (
        <div className="uvFacts">
          <section className="uvPanel">
            <h2>
              Profilfakta <button onClick={() => go('profile')}>Källor · {sources.length} ›</button>
            </h2>
            {bio && <p>{bio}</p>}
            <small>
              {c.post_count} inlägg · {c.follower_count} följare
            </small>
          </section>
          {groups.map(
            (g) =>
              g.keys.some((k) => fields.has(k)) && (
                <section key={g.title} className="uvPanel">
                  <h2>{g.title}</h2>
                  {facts(g.keys, true)}
                </section>
              ),
          )}
          {(['aliases', 'studios'] as const).map((k) => {
            const names = [
              ...new Map(
                [...sources.flatMap((p) => p[k]), ...(k === 'aliases' ? c.aliases : [])].map((n) => [
                  n.toLowerCase().trim(),
                  n,
                ]),
              ).values(),
            ];
            return (
              names.length > 0 && (
                <details className="uvPanel" key={k}>
                  <summary>
                    {labels[k]} · {names.length}
                  </summary>
                  <div className="uvTags">
                    {names.map((n) => (
                      <span key={n}>{n}</span>
                    ))}
                  </div>
                </details>
              )
            );
          })}
        </div>
      )}
      {overview && (
        <div className="uvBody">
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
                  {type === 'movie' ? 'Filmer' : 'Scener'} i biblioteket {count} / {list.length}{' '}
                  <strong style={{ float: 'right' }}>{Math.round((count * 100) / list.length)} %</strong>
                  <progress value={count} max={list.length} />
                </button>
              ) : null;
            })}
          </div>
          <div className="uvPair">
            <section className="uvPanel">
              <h2>Profilfakta</h2>
              {fields.size ? (
                facts([...fields.keys()].filter((k) => !['aliases', 'studios'].includes(k)).slice(0, 4))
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
          <div className="uvPair uvCareer">
            {years.size > 0 && (
              <section className="uvPanel">
                <h2>Roller per år</h2>
                <div className="uvYears">
                  {[...years].sort().map(([y, n]) => (
                    <button aria-pressed={filter === y} key={y} onClick={() => setFilter(filter === y ? '' : y)}>
                      {n}
                      <i style={{ height: Math.max(3, (85 * n) / Math.max(...years.values())) }} />
                      {y}
                    </button>
                  ))}
                </div>
              </section>
            )}
            {cast.size > 0 && (
              <section className="uvPanel">
                <h2>Medverkande tillsammans</h2>
                <div className="uvCoStars">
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
                        <span className="uvFace">
                          {n.slice(0, 1).toUpperCase()}
                          {portraits.has(n) && (
                            <img
                              loading="lazy"
                              src={portraits.get(n)}
                              alt=""
                              onError={(e) => {
                                e.currentTarget.hidden = true;
                              }}
                            />
                          )}
                        </span>
                        <strong>{n}</strong>
                        <span>
                          {k} {k === 1 ? 'titel' : 'titlar'}
                        </span>
                      </button>
                    ))}
                </div>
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
