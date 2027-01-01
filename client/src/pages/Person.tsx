import { Universe } from './Universe';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, del, get, patch, post, upload, type Tile } from '../api';
import { readSavedPage, type SavedPage } from '../savedPage';
import { Grid } from '../components/Grid';
import { WebImportForm } from '../components/WebImport';
import { Modal, Sentinel, Switch, outLink, errorText, useConfirm, useInfinite, usePageTitle, useSession, useToast } from '../ui';

export interface PerformerMeta {
  tpdb_id: string;
  source: string;
  source_id: string | null;
  source_url: string | null;
  slug: string | null;
  name: string;
  image_url: string | null;
  bio: string | null;
  rating: number | null;
  born: string | null;
  nationality: string | null;
  gender: string | null;
  birthplace: string | null;
  aliases: string[];
  url: string;
  updated_at: number;
  extras: Record<string, string>;
  sites: { name: string; url: string }[];
  studios: string[];
  counts: { scenes: number | null; movies: number | null };
  /** Locally cached gallery, served paths, poster first. Never a hotlink. */
  images: string[];
  /** Picture sets the source page lists; thumbnails are remote URLs for the image proxy. */
  galleries?: { title: string; url: string; thumb: string | null; downloadable?: boolean; post_id?: number | null }[];
  /** True when the source refuses server requests: a refresh needs a page saved in the browser. */
  saved_page?: boolean;
  fetched_at: number | null;
}

/** A link suggestion from the server (P6): an exact source identity this profile's own data names. */
export interface LinkSuggestion {
  source: string;
  label: string;
  source_id: string;
  name: string;
  url: string;
  via: string;
}

const SOURCE_NAMES: Record<string, string> = {
  tpdb: 'ThePornDB',
  thenude: 'TheNude',
  iafd: 'IAFD',
  boobpedia: 'Boobpedia',
  afdb: 'Adult Film Database',
  europornstar: 'EuroPornstar',
  pornteengirl: 'PornTeenGirl',
  eurobabeindex: 'Eurobabeindex',
  babepedia: 'Babepedia',
  indexxx: 'Indexxx',
  metart: 'MetArt',
  metartmagazine: 'MetArt Magazine',
  pornpics: 'PornPics',
  auntmia: 'AuntMia',
  babesandstars: 'BabesAndStars',
  iamxxx: 'IAmXXX',
  eroticbeauties: 'EroticBeauties',
  eporner: 'Eporner',
  tmdb: 'TMDB',
  pornhub: 'Pornhub',
  instagram: 'Instagram',
  tiktok: 'TikTok',
};
const sourceNameOf = (source: string): string => SOURCE_NAMES[source] ?? source;
const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};

/** Candidate pictures are remote URLs on the sources' hosts; the app never
 * hotlinks (CSP), so the server proxies them (see /api/performers/img). */
const previewImg = (url: string): string => `/api/performers/img?u=${encodeURIComponent(url)}`;

/** Paste-a-profile-link sources for the performer dialog, with the URL
 * shape each one expects. ThePornDB is searched instead of pasted. */
const LINK_SOURCES: { key: string; label: string; placeholder: string }[] = [
  { key: 'thenude', label: 'TheNude', placeholder: 'https://www.thenude.com/Eufrat_3278.htm' },
  { key: 'iafd', label: 'IAFD', placeholder: 'https://www.iafd.com/person.rme/id=…' },
  { key: 'boobpedia', label: 'Boobpedia', placeholder: 'https://www.boobpedia.com/boobs/Veronica_da_Souza' },
  { key: 'afdb', label: 'Adult Film Database', placeholder: 'https://www.adultfilmdatabase.com/actor/veronica-da-souza-34857/' },
  { key: 'europornstar', label: 'EuroPornstar', placeholder: 'https://www.europornstar.com/Veronica-Da-Souza/' },
  { key: 'pornteengirl', label: 'PornTeenGirl', placeholder: 'https://www.pornteengirl.com/model/july-saint.html' },
  { key: 'eurobabeindex', label: 'Eurobabeindex', placeholder: 'https://www.eurobabeindex.com/sbandoindex/dianag.html' },
  { key: 'babepedia', label: 'Babepedia', placeholder: 'https://www.babepedia.com/babe/Lauren_Louise' },
  { key: 'indexxx', label: 'Indexxx', placeholder: 'https://www.indexxx.com/m/lauren-louise' },
  { key: 'metart', label: 'MetArt', placeholder: 'https://www.metart.com/model/diana-g' },
  { key: 'metartmagazine', label: 'MetArt Magazine', placeholder: 'https://www.metartmagazine.com/models/diana-g/' },
  { key: 'pornpics', label: 'PornPics', placeholder: 'https://www.pornpics.com/pornstars/foxy-di/' },
  { key: 'auntmia', label: 'AuntMia', placeholder: 'https://www.auntmia.com/models/Eliana' },
  { key: 'babesandstars', label: 'BabesAndStars', placeholder: 'https://www.babesandstars.com/k/kristina-fey/' },
  { key: 'iamxxx', label: 'IAmXXX', placeholder: 'https://www.iamxxx.com/cory-chase/' },
  { key: 'eroticbeauties', label: 'EroticBeauties', placeholder: 'https://www.eroticbeauties.net/model/lilly-blue/' },
  { key: 'eporner', label: 'Eporner', placeholder: 'https://www.eporner.com/pornstar/lisa-ann/' },
  { key: 'tmdb', label: 'TMDB', placeholder: 'https://www.themoviedb.org/person/224513-ana-de-armas' },
  { key: 'pornhub', label: 'Pornhub', placeholder: 'https://www.pornhub.com/pornstar/name' },
  { key: 'instagram', label: 'Instagram', placeholder: 'https://www.instagram.com/handle/' },
  { key: 'tiktok', label: 'TikTok', placeholder: 'https://www.tiktok.com/@handle' },
];

/** Sources whose pictures the server cannot fetch: they travel with the saved page. */
const SAVED_IMAGE_SOURCES = new Set(['indexxx', 'iafd']);
const savedImagesFor = (source: string, page?: SavedPage | null) => (page && SAVED_IMAGE_SOURCES.has(source) ? page.images : undefined);

const SOURCE_HOSTS: Record<string, string> = {
  'iafd.com': 'iafd',
  'boobpedia.com': 'boobpedia',
  'adultfilmdatabase.com': 'afdb',
  'europornstar.com': 'europornstar',
  'pornteengirl.com': 'pornteengirl',
  'eurobabeindex.com': 'eurobabeindex',
  'thenude.com': 'thenude',
  'babepedia.com': 'babepedia',
  'indexxx.com': 'indexxx',
  'metart.com': 'metart',
  'metartmagazine.com': 'metartmagazine',
  'pornpics.com': 'pornpics',
  'auntmia.com': 'auntmia',
  'themoviedb.org': 'tmdb',
  'pornhub.com': 'pornhub',
  'instagram.com': 'instagram',
  'tiktok.com': 'tiktok',
};

/** Which paste-a-link source a stored site URL belongs to, if any. */
function sourceKeyForSiteUrl(url: string): string | null {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    return SOURCE_HOSTS[host] ?? null;
  } catch {
    return null;
  }
}

export interface Creator {
  id: number;
  handle: string;
  display_name: string;
  bio: string;
  links: { label: string; url: string }[];
  aliases: string[];
  avatar: string;
  banner: string;
  has_avatar: boolean;
  has_banner: boolean;
  adult: boolean;
  audience?: 'adult' | 'splus' | 'general' | 'unknown';
  post_count: number;
  /** Visible posts of other authors whose caption mentions this profile. */
  mentioned_count?: number;
  follower_count: number;
  following: boolean;
  ig_handle: string | null;
  /** The Instagram account to open for this profile, when known. */
  instagram?: string | null;
  tiktok_handle: string | null;
  ig_autopoll: boolean;
  tiktok_autopoll: boolean;
  last_sync_at?: number | null;
  last_sync_result?: string | null;
  can_manage: boolean;
  performer?: PerformerMeta | null;
  /** One link per source (TPDB first); `performer` mirrors the first. */
  performers?: PerformerMeta[];
  /** Other local profiles of the same person (Unified Identity); absent when the feature is off. */
  linked?: { handle: string; display_name: string; adult: boolean }[];
}

type MediaKind = 'image' | 'video' | 'scene' | 'movie';
const mediaNames = { image:'Bilder', video:'Videor', scene:'Mina scener', movie:'Mina filmer' };
const EMPTY_MEDIA: Record<MediaKind, string> = {
  image: 'Inga bilder ännu.',
  video: 'Inga videor ännu.',
  scene: 'Välj inlägg under Bilder eller Videor för att koppla dem till en scen.',
  movie: 'Välj inlägg under Bilder eller Videor för att koppla dem till en film.',
};

type MediaOrient = '' | 'portrait' | 'landscape' | 'square';
const ORIENTS: { value: MediaOrient; label: string }[] = [
  { value: '', label: 'Any shape' },
  { value: 'portrait', label: 'Portrait' },
  { value: 'landscape', label: 'Landscape' },
  { value: 'square', label: 'Square' },
];

export function Person() {
  const { handle = '' } = useParams();
  const [c, setC] = useState<Creator | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [bust, setBust] = useState(0);
  const [syncing, setSyncing] = useState('');
  const [selecting, setSelecting] = useState(false);
  const [performerOpen, setPerformerOpen] = useState(false);
  const [performerSource, setPerformerSource] = useState<string>('tpdb');
  const [performerUrl, setPerformerUrl] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [unstacking, setUnstacking] = useState(false);
  const [onlyStacks, setOnlyStacks] = useState(false);
  const [sourceTab, setSourceTab] = useState('all');
  const [mediaScope, setMediaScope] = useState<'published' | 'mentioned'>('published');
  const [orient, setOrient] = useState<MediaOrient>('');
  const [params, setParams] = useSearchParams();
  const linkedSources = c ? (c.performers?.length ? c.performers : c.performer ? [c.performer] : []) : null;
  const hasWorks = !!linkedSources?.some((p) => p.source === 'tpdb');
  const wantedTab = params.get('tab');
  const tab = !c ? null : wantedTab === 'media' || wantedTab === 'profile' || wantedTab === 'facts' || (wantedTab === 'works' && hasWorks) ? wantedTab : 'overview';
  const wantedKind = params.get('kind');
  const mediaKind: MediaKind = wantedKind === 'video' || wantedKind === 'scene' || wantedKind === 'movie' ? wantedKind : 'image';
  // Scenes and Movies list the posts matched to a work in the filmography.
  const ownedWork = mediaKind === 'scene' || mediaKind === 'movie';
  const [matching, setMatching] = useState(false);
  const setTab = (next: { tab?: string; kind?: string; title?: string }) => {
    const p = new URLSearchParams(params);
    p.delete('title');
    if (next.tab && !next.kind) p.delete('kind');
    for (const [k, v] of Object.entries(next)) p.set(k, v);
    setParams(p, { replace: true });
    setSelected([]);
  };
  // Linked profiles of the same person are shown as one grid. Selecting works
  // on this profile's own posts, so the grid is this profile only meanwhile.
  const sameHandle = c?.handle.toLowerCase() === handle.toLowerCase();
  const linked = (sameHandle && c?.linked) || [];
  const combined = linked.length > 0 && !selecting;
  const mentionedCount = (sameHandle && c?.mentioned_count) || 0;
  // The Media tab shows either this profile's own posts (Published, the
  // default; linked profiles stay combined into it) or the posts of other
  // authors whose caption mentions this profile (Mentioned in) — one
  // control, two states, and mentioned posts are no longer mixed into the
  // published grid. Selecting works on own posts only, so switching scope
  // ends it; the shape facet applies to both lists alike.
  const mentionedMode = mediaScope === 'mentioned' && !ownedWork;
  const setScope = (next: 'published' | 'mentioned') => {
    setMediaScope(next);
    setSelecting(false);
    setSelected([]);
  };
  const applyOrient = (next: MediaOrient) => {
    setOrient(next);
    setSelected([]);
  };
  const stackedParam = onlyStacks ? '&stacked=1' : '';
  const orientParam = orient ? `&orient=${orient}` : '';
  const gridUrl = mentionedMode
    ? `/api/creators/${encodeURIComponent(handle)}/mentioned?kind=${mediaKind}${stackedParam}${orientParam}`
    : `/api/creators/${encodeURIComponent(handle)}/posts?kind=${mediaKind}${stackedParam}${combined ? '&combined=1' : ''}${ownedWork ? '' : orientParam}`;
  const grid = useInfinite<Tile>(tab === 'media' ? gridUrl : null);
  const nav = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const { can } = useSession();
  usePageTitle(c ? c.display_name || c.handle : handle);

  // P6: link suggestions for the Accounts block on the Källor tab. The
  // server derives them from this profile's own linked sources and
  // free-form links; showing one links nothing -- the Link button opens
  // the ordinary preview/confirm dialog.
  const [suggestions, setSuggestions] = useState<LinkSuggestion[]>([]);
  const canProfiles = can('profiles');
  useEffect(() => {
    if (tab !== 'profile' || !c?.id || !c.adult || !canProfiles) return;
    let live = true;
    get<{ suggestions: LinkSuggestion[] }>(`/api/creators/${c.id}/link-suggestions`)
      .then((r) => {
        if (live) setSuggestions(r.suggestions);
      })
      .catch(() => {
        if (live) setSuggestions([]);
      });
    return () => {
      live = false;
    };
  }, [tab, c?.id, c?.adult, canProfiles, bust]);

  const load = useCallback(async () => {
    try {
      setC(await get<Creator>(`/api/creators/${encodeURIComponent(handle)}`));
      setBust(Date.now());
      setError('');
    } catch (err) {
      // A mention can name a user rather than a creator.
      const user = await get(`/api/users/${encodeURIComponent(handle)}`).catch(() => null);
      if (user) nav(`/user/${handle}`, { replace: true });
      else setError(errorText(err));
    }
  }, [handle, nav]);
  const { reload } = grid;
  useEffect(() => {
    void load();
    const onAdult = () => {
      void load();
      reload();
    };
    window.addEventListener('eg-adult', onAdult);
    return () => window.removeEventListener('eg-adult', onAdult);
  }, [load, reload]);

  if (error) return <div className="empty">{error === 'Profile not found' ? 'This profile is not available.' : error}</div>;
  if (!c) return <div className="loading">Loading…</div>;

  const follow = async () => {
    try {
      const r = c.following ? await del(`/api/creators/${c.handle}/follow`) : await post(`/api/creators/${c.handle}/follow`);
      setC({ ...c, following: r.following, follower_count: c.follower_count + (r.following ? 1 : -1) });
    } catch (err) {
      toast({ text: errorText(err), error: true });
    }
  };

  const sync = async (source: 'instagram' | 'tiktok') => {
    setSyncing(source);
    try {
      const label = source === 'instagram' ? 'Instagram' : 'TikTok';
      const before = c.last_sync_at;
      await post(`/api/admin/sources/sync/${c.id}`, { source });
      toast({ text: `${label} sync started` });
      // The server answers at once; wait for the creator's sync stamp to move.
      const deadline = Date.now() + 45 * 60_000;
      for (;;) {
        await new Promise((r) => setTimeout(r, 5000));
        const fresh = await get(`/api/creators/${encodeURIComponent(c.handle)}`);
        if (fresh.last_sync_at !== before) {
          toast({ text: fresh.last_sync_result ?? `${label} sync finished` });
          break;
        }
        if (Date.now() > deadline) break;
      }
      reload();
      void load();
    } catch (err) {
      toast({ text: errorText(err), error: true });
    } finally {
      setSyncing('');
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: `Delete ${c.handle}?`,
      body: 'The profile and its posts are hidden (soft delete). Files stay on disk and the profile can be restored from Settings > Profiles.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await del(`/api/creators/${c.handle}`);
      toast({ text: `${c.handle} deleted` });
      nav('/people');
    } catch (err) {
      toast({ text: errorText(err), error: true });
    }
  };

  const unlinkPerformer = async (p: PerformerMeta) => {
    const ok = await confirm({
      title: `Remove the ${p.source === 'thenude' ? 'TheNude' : 'ThePornDB'} link?`,
      body: `${p.name} (${sourceNameOf(p.source)}) will no longer be linked to @${c.handle}. Any other performer link stays, and the profile's own name, bio and picture stay as they are.`,
      confirmLabel: 'Remove link',
      danger: true,
    });
    if (!ok) return;
    try {
      await del(`/api/creators/${c.id}/performer?source=${p.source}`);
      toast({ text: 'Performer link removed' });
      void load();
    } catch (err) {
      toast({ text: errorText(err), error: true });
    }
  };

  const performers: PerformerMeta[] = c.performers?.length ? c.performers : c.performer ? [c.performer] : [];
  // A source that was unlinked while its tab was open falls back to All.
  const shownSource = performers.some((p) => p.source === sourceTab) ? sourceTab : 'all';

  const toggleSelect = (id: number) => setSelected((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));

  const stack = async () => {
    if (selected.length < 2) return;
    const [into, ...from] = selected;
    const ok = await confirm({
      title: 'Stack these posts?',
      body: `${from.length} post(s) will be merged into the first selected post: their media is appended to it in order and the emptied posts are hidden (soft delete).`,
      confirmLabel: 'Gruppera',
    });
    if (!ok) return;
    try {
      const r = await post('/api/posts-merge', { into, from });
      toast({ text: `Stacked ${r.merged} post(s) into one (${r.media} media)` });
      setSelected([]);
      setSelecting(false);
      reload();
      void load();
    } catch (err) {
      toast({ text: errorText(err), error: true });
    }
  };

  // Unstacks the picked posts, or with nothing picked every stacked post
  // of the profile. The server does at most 200 per call.
  const unstackMany = async (all: boolean) => {
    const target = all ? { creator: c.id } : { ids: selected };
    try {
      const { count } = await post<{ count: number }>('/api/posts-unstack', { ...target, dry: true });
      if (!count) {
        toast({ text: all ? 'This profile has no stacked posts to unstack' : 'None of the selected posts is a stack' });
        return;
      }
      const ok = await confirm({
        title: all ? 'Unstack every stack in this profile?' : 'Unstack the selected posts?',
        body: `${count} stacked post(s) will be split into one post per item. The first item stays on its post, and every new post gets the same caption and classification.${all ? ' Stacks you built by hand and TheNude cover albums are left as they are.' : ''} This cannot be undone in one step.`,
        confirmLabel: `Unstack ${count}`,
        danger: true,
      });
      if (!ok) return;
      setUnstacking(true);
      const r = await post<{ posts: number; created: number; more: boolean }>('/api/posts-unstack', target);
      toast({ text: `Unstacked ${r.posts} post(s) into ${r.posts + r.created}${r.more ? '. More are left: run it again.' : ''}` });
      setSelected([]);
      setSelecting(false);
      reload();
      void load();
    } catch (err) {
      toast({ text: errorText(err), error: true });
    } finally {
      setUnstacking(false);
    }
  };

  // Takes the scene/movie match off the picked posts; they go back to
  // Photos or Videos.
  const clearMatch = async () => {
    try {
      const r = await post<{ posts: number }>('/api/posts-work', { creator: c.id, ids: selected, work_id: null });
      toast({ text: `Removed the match from ${r.posts} post(s)` });
      setSelected([]);
      setSelecting(false);
      reload();
    } catch (err) {
      toast({ text: errorText(err), error: true });
    }
  };

  return (
    <div className="page universe" data-kind={mediaKind} data-tab={tab}>
      <Universe key={c.id + ':' + bust} c={c} sources={performers} tab={tab!} kind={mediaKind} change={setTab}
        bust={bust} follow={follow} edit={() => setEditing(true)} />
      {linked.length > 0 && (
        <div className="uvTools hint">
          <span>Same person:</span>
          {linked.map((l, i) => (
            <span key={l.handle}>
              <Link to={`/u/${encodeURIComponent(l.handle)}`} title={l.display_name || l.handle}>@{l.handle}</Link>
              {i < linked.length - 1 ? ',' : ''}
            </span>
          ))}
        </div>
      )}
      {tab === 'profile' && (
      <div className="profile-meta">
        <h2 className="uvTitle">Källor</h2>
        {c.links.length > 0 && (
          <div className="links">
            {c.links.map((l) => (
              <a key={l.url} {...outLink(l.url)}>
                {l.label || l.url.replace(/^https?:\/\//, '')}
              </a>
            ))}
          </div>
        )}
        {(c.ig_handle || c.tiktok_handle) && (
          <div className="row wrap muted" style={{ marginTop: 8, fontSize: 12 }}>
            {c.ig_handle && <span>Instagram: @{c.ig_handle}{c.ig_autopoll ? ' (auto)' : ''}</span>}
            {c.tiktok_handle && <span>TikTok: @{c.tiktok_handle}{c.tiktok_autopoll ? ' (auto)' : ''}</span>}
          </div>
        )}
        {(performers.length > 0 || suggestions.length > 0) && (
          <div className="uvAccounts">
            <h3>Accounts</h3>
            {performers.length > 0 && (
              <ul className="uvAccountList">
                {performers.map((p) => (
                  <li key={p.source}>
                    <span className="uvAccountSource">{SOURCE_NAMES[p.source] ?? p.source}</span>
                    <a href={p.url} target="_blank" rel="noreferrer">
                      {p.name}
                    </a>
                    <span className="muted">{p.saved_page ? 'Linked · saved page' : 'Linked'}</span>
                  </li>
                ))}
              </ul>
            )}
            {suggestions.length > 0 && (
              <>
                <p className="muted">Suggested links, from this profile's own sources. Nothing is linked until you confirm it in the dialog.</p>
                <ul className="uvAccountList">
                  {suggestions.map((s) => (
                    <li key={`${s.source}:${s.source_id}`}>
                      <span className="uvAccountSource">{s.label}</span>
                      <a href={s.url} target="_blank" rel="noreferrer">
                        {s.name || s.source_id}
                      </a>
                      <span className="muted">{s.via}</span>
                      <button
                        type="button"
                        className="small"
                        onClick={() => {
                          setPerformerSource(s.source);
                          setPerformerUrl(s.url);
                          setPerformerOpen(true);
                        }}
                      >
                        Link
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
        <div className="uvSources">
          {performers.map(p => (
            <button key={p.source} aria-expanded={shownSource === p.source} onClick={() => setSourceTab(shownSource === p.source ? 'all' : p.source)}>
              {p.images[0] ? <img src={p.images[0]} alt="" /> : <b>{sourceNameOf(p.source)[0]}</b>}
              <span><strong>{sourceNameOf(p.source)}</strong><small>{p.name}</small><small>{p.images.length} bilder</small></span>
            </button>
          ))}
        </div>
        {shownSource === 'all' && performers.length > 0 && <p className="muted">Välj en källa för att se bilder, uppgifter och kopplingar.</p>}
        {performers.filter(p => p.source === shownSource).map((p) => (
          <PerformerSection
            key={p.source}
            c={c}
            p={p}
            onUnlink={() => void unlinkPerformer(p)}
            onChangeMatch={() => {
              setPerformerSource(p.source);
              setPerformerOpen(true);
            }}
            onReload={() => void load()}
          />
        ))}
        {can('sources') && (c.ig_handle || c.tiktok_handle) && (
          <div className="row wrap" style={{ marginTop: 8 }}>
            {c.ig_handle && (
              <button className="btn secondary small" disabled={!!syncing} onClick={() => sync('instagram')}>
                {syncing === 'instagram' ? 'Syncing…' : 'Sync Instagram now'}
              </button>
            )}
            {c.tiktok_handle && (
              <button className="btn secondary small" disabled={!!syncing} onClick={() => sync('tiktok')}>
                {syncing === 'tiktok' ? 'Syncing…' : 'Sync TikTok now'}
              </button>
            )}
            {c.last_sync_result && <span className="hint">{c.last_sync_result}</span>}
          </div>
        )}
        {can('profiles') && c.adult && (
          <div className="row wrap" style={{ marginTop: 12 }}>
            <button
              className="btn secondary small"
              onClick={() => {
                setPerformerSource('tpdb');
                setPerformerOpen(true);
              }}
            >
              {performers.length === 0 ? 'Lägg till profilkälla' : 'Lägg till källa'}
            </button>
          </div>
        )}
        {!c.bio && c.links.length === 0 && !c.ig_handle && !c.tiktok_handle && performers.length === 0 && <div className="muted">Inga källor ännu.</div>}
      </div>
      )}
      {tab === 'works' && (
        <div className="profile-meta">
          <WorksBlock initialKind={wantedKind === 'movie' ? 'movie' : 'scene'} initialQuery={params.get('title') || ''} key={String(performers.find((p) => p.source === 'tpdb')?.tpdb_id ?? '')} c={c} />
        </div>
      )}
      {tab === 'media' && (
        <div className="uvTools">
          <h2 className="uvTitle">{mediaNames[mediaKind]}</h2>
          {ownedWork && (['scene','movie'] as const).map(kind => <button key={kind} className={`btn small ${mediaKind===kind?'':'secondary'}`} onClick={()=>setTab({kind})}>{kind==='scene'?'Scener':'Filmer'}</button>)}
          {!ownedWork && (
            <>
              <button className={`btn small ${mediaScope === 'published' ? '' : 'secondary'}`} aria-pressed={mediaScope === 'published'} onClick={() => setScope('published')}>
                Published
              </button>
              <button className={`btn small ${mediaScope === 'mentioned' ? '' : 'secondary'}`} aria-pressed={mediaScope === 'mentioned'} onClick={() => setScope('mentioned')}>
                Mentioned in{mentionedCount > 0 ? ` (${mentionedCount})` : ''}
              </button>
              {ORIENTS.map((o) => (
                <button key={o.label} className={`btn small ${orient === o.value ? '' : 'secondary'}`} aria-pressed={orient === o.value} onClick={() => applyOrient(o.value)}>
                  {o.label}
                </button>
              ))}
            </>
          )}
        </div>
      )}
      {tab === 'media' && can('profiles') && (
        <div className="uvTools">
          {!mentionedMode && (
            <button
              className="btn secondary small"
              onClick={() => {
                setSelecting(!selecting);
                setSelected([]);
              }}
            >
              {selecting ? 'Avbryt' : 'Markera'}
            </button>
          )}
          {selecting && (
            <button className="btn small" disabled={selected.length < 2} onClick={stack}>
              Gruppera{selected.length > 0 ? ` (${selected.length})` : ''}
            </button>
          )}
          {selecting && (
            <button className="btn secondary small" disabled={selected.length < 1 || unstacking} onClick={() => void unstackMany(false)}>
              Dela upp markerade{selected.length > 0 ? ` (${selected.length})` : ''}
            </button>
          )}
          <button
            className={`btn small${onlyStacks ? '' : ' secondary'}`}
            aria-pressed={onlyStacks}
            onClick={() => {
              setOnlyStacks(!onlyStacks);
              setSelected([]);
            }}
          >
            {onlyStacks ? 'Visar endast grupper' : 'Endast grupper'}
          </button>
          {selecting && <button className="btn secondary small" disabled={unstacking} onClick={() => void unstackMany(true)}>
            {unstacking ? 'Delar upp…' : 'Dela upp alla grupper'}
          </button>}
          {selecting && hasWorks && (
            <button className="btn secondary small" disabled={selected.length < 1} onClick={() => setMatching(true)}>
              Koppla till scen eller film
            </button>
          )}
          {selecting && ownedWork && (
            <button className="btn secondary small" disabled={selected.length < 1} onClick={() => void clearMatch()}>
              Ta bort koppling
            </button>
          )}
          {selecting && selected.length > 0 && <span className="hint">Första valet blir gruppens omslag.</span>}
        </div>
      )}
      {tab === 'media' && ownedWork && (
        <OwnedWorks {...grid} kind={mediaKind as 'scene' | 'movie'} empty={EMPTY_MEDIA[mediaKind]} selecting={selecting} selected={new Set(selected)} onToggle={toggleSelect} />
      )}
      {tab === 'media' && !ownedWork && <Grid {...grid} empty={mentionedMode ? (onlyStacks ? 'Inga grupper ännu.' : 'Inga omnämnanden ännu.') : onlyStacks ? 'Inga grupper ännu.' : EMPTY_MEDIA[mediaKind]} selecting={selecting} selected={new Set(selected)} onToggle={toggleSelect} />}
      {matching && (
        <MatchWorkDialog
          c={c}
          ids={selected}
          onClose={() => setMatching(false)}
          onDone={(text) => {
            setMatching(false);
            toast({ text });
            setSelected([]);
            setSelecting(false);
            reload();
          }}
        />
      )}
      {performerOpen && (
        <PerformerDialog
          c={c}
          linked={performers}
          initialSource={performerSource}
          initialUrl={performerUrl || undefined}
          onClose={() => {
            setPerformerOpen(false);
            setPerformerUrl('');
          }}
          onDone={() => {
            setPerformerOpen(false);
            setPerformerUrl('');
            void load();
          }}
        />
      )}
      {editing && (
        <EditCreator
          c={c}
          onClose={() => setEditing(false)}
          onSaved={(n) => {
            setC(n);
            setBust(Date.now());
          }}
          onDelete={c.can_manage ? remove : undefined}
        />
      )}
    </div>
  );
}

function EditCreator({ c, onClose, onSaved, onDelete }: { c: Creator; onClose: () => void; onSaved: (c: Creator) => void; onDelete?: () => void }) {
  const [f, setF] = useState({
    display_name: c.display_name,
    bio: c.bio,
    links: c.links.map((l) => `${l.label ? l.label + ' ' : ''}${l.url}`).join('\n'),
    aliases: c.aliases.join(', '),
    ig_handle: c.ig_handle ?? '',
    tiktok_handle: c.tiktok_handle ?? '',
    ig_autopoll: c.ig_autopoll,
    tiktok_autopoll: c.tiktok_autopoll,
    adult: c.adult,
    audience: c.audience === 'splus' || c.audience === 'general' ? c.audience : 'unknown',
  });
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const set = (k: keyof typeof f, v: unknown) => setF((x) => ({ ...x, [k]: v }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const links = f.links
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const m = /^(.*?)\s*(https?:\/\/\S+)$/.exec(line);
        return m ? { label: m[1], url: m[2] } : { label: '', url: line };
      });
    const body: Record<string, unknown> = {
      display_name: f.display_name,
      bio: f.bio,
      links,
      aliases: f.aliases.split(/[,\s]+/).filter(Boolean),
    };
    if (c.can_manage) Object.assign(body, { ig_handle: f.ig_handle, tiktok_handle: f.tiktok_handle, ig_autopoll: f.ig_autopoll, tiktok_autopoll: f.tiktok_autopoll, adult: f.adult, audience: f.audience });
    try {
      onSaved(await patch<Creator>(`/api/creators/${c.handle}`, body));
      onClose();
      toast({ text: 'Profile saved' });
    } catch (err) {
      toast({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
    }
  };

  const uploadImage = async (kind: 'avatar' | 'banner', file: File | undefined) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    try {
      await upload(`/api/creators/${c.handle}/${kind}`, fd);
      onSaved(await get<Creator>(`/api/creators/${c.handle}`));
      toast({ text: `${kind === 'avatar' ? 'Picture' : 'Banner'} updated` });
    } catch (err) {
      toast({ text: errorText(err), error: true });
    }
  };

  return (
    <Modal title={`Edit ${c.handle}`} onClose={onClose} wide>
      <form onSubmit={save}>
        <div className="row wrap">
          <label className="btn secondary small">
            Change picture
            <input type="file" accept="image/*" hidden onChange={(e) => uploadImage('avatar', e.target.files?.[0])} />
          </label>
          <label className="btn secondary small">
            Change banner
            <input type="file" accept="image/*" hidden onChange={(e) => uploadImage('banner', e.target.files?.[0])} />
          </label>
        </div>
        <label>
          <span className="label">Display name</span>
          <input value={f.display_name} onChange={(e) => set('display_name', e.target.value)} />
        </label>
        <label>
          <span className="label">Bio</span>
          <textarea value={f.bio} onChange={(e) => set('bio', e.target.value)} />
        </label>
        <label>
          <span className="label">Links</span>
          <textarea value={f.links} onChange={(e) => set('links', e.target.value)} placeholder={'Website https://example.com'} rows={3} />
          <span className="hint">One per line: an optional label, then the URL.</span>
        </label>
        <label>
          <span className="label">Alias</span>
          <input value={f.aliases} onChange={(e) => set('aliases', e.target.value)} placeholder="old.handle, other_name" />
          <span className="hint">Other names this person goes by. Imported files that start with an alias land here.</span>
        </label>
        {c.can_manage && (
          <>
            <label>
              <span className="label">Instagram handle to sync from</span>
              <div className="row">
                <input value={f.ig_handle} onChange={(e) => set('ig_handle', e.target.value)} placeholder="remote handle" />
                <Switch checked={f.ig_autopoll} onChange={(v) => set('ig_autopoll', v)} label="Auto-poll Instagram" />
              </div>
            </label>
            <label>
              <span className="label">TikTok handle to sync from</span>
              <div className="row">
                <input value={f.tiktok_handle} onChange={(e) => set('tiktok_handle', e.target.value)} placeholder="remote handle" />
                <Switch checked={f.tiktok_autopoll} onChange={(v) => set('tiktok_autopoll', v)} label="Auto-poll TikTok" />
              </div>
            </label>
            <label className="row" style={{ marginTop: 12 }}>
              <input type="checkbox" checked={f.adult} onChange={(e) => set('adult', e.target.checked)} /> 18+ profile (hidden until the PIN is entered)
            </label>
            <label>
              <span className="label">Class</span>
              <select value={f.audience} onChange={(e) => set('audience', e.target.value)} disabled={f.adult}>
                <option value="unknown">Unclassified</option>
                <option value="general">General</option>
                <option value="splus">S+ (can be hidden in Settings)</option>
              </select>
            </label>
          </>
        )}
        <div className="modal-actions">
          {onDelete && (
            <button type="button" className="btn danger" style={{ marginRight: 'auto' }} onClick={onDelete}>
              Delete profile
            </button>
          )}
          <button type="button" className="btn secondary" onClick={onClose}>
            Cancel
          </button>
          <button className="btn" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}

const AVATAR_PALETTE = ['#f97316', '#ec4899', '#8b5cf6', '#3b82f6', '#14b8a6', '#22c55e', '#eab308', '#ef4444'];

function ageOf(born: string | null): number | null {
  if (!born) return null;
  const b = new Date(`${born}T00:00:00`);
  if (Number.isNaN(b.getTime())) return null;
  const t = new Date();
  let age = t.getFullYear() - b.getFullYear();
  if (t.getMonth() < b.getMonth() || (t.getMonth() === b.getMonth() && t.getDate() < b.getDate())) age--;
  return age >= 0 && age < 130 ? age : null;
}

function Stars({ rating }: { rating: number }) {
  const full = Math.min(5, Math.max(0, Math.round(rating)));
  return (
    <span aria-label={`Rated ${rating.toFixed(1)} of 5`} style={{ color: '#f5c518', letterSpacing: 1 }}>
      {'★'.repeat(full)}
      <span style={{ color: 'var(--muted)' }}>{'★'.repeat(5 - full)}</span>
    </span>
  );
}

/** The cached gallery as a snap-scroll strip (Thomas prefers the
 * side-scroll, 2026-12-24). The picture the button will take is the
 * SELECTED one: scrolling moves the selection to the nearest picture,
 * tapping a picture selects it directly, the selected picture carries
 * an accent ring, the button names its number, and after a pick the
 * fresh avatar shows round beside the button -- the earlier version's
 * counter-only strip left the target ambiguous and the result
 * invisible (field report 2026-12-24). */
function PerformerGallery({ images, name, onPick, fallbackImage }: { images: string[]; name: string; onPick?: (image: string) => Promise<string | null>; fallbackImage?: string }) {
  const track = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  const [pickedAvatar, setPickedAvatar] = useState<string | null>(null);
  if (!images.length && fallbackImage) {
    return (
      <div style={{ marginTop: 12, textAlign: 'center' }}>
        <img src={previewImg(fallbackImage)} alt="" style={{ height: 280, maxWidth: '88%', objectFit: 'cover', borderRadius: 10 }} onError={(e) => (e.currentTarget.style.display = 'none')} />
        {onPick && (
          <div style={{ marginTop: 6, display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'center' }}>
            <button
              className="btn secondary small"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  setPickedAvatar(await onPick(fallbackImage));
                } finally {
                  setBusy(false);
                }
              }}
            >
              Välj som profilbild
            </button>
            {pickedAvatar && <img src={pickedAvatar} alt="" style={{ width: 36, height: 36, borderRadius: '50%', objectFit: 'cover' }} />}
          </div>
        )}
      </div>
    );
  }
  if (!images.length) {
    // No picture could be cached: the initials placeholder, as profiles do.
    const initials = (name.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2) || '?').toUpperCase();
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return (
      <div
        style={{
          marginTop: 12,
          height: 220,
          borderRadius: 10,
          background: AVATAR_PALETTE[h % AVATAR_PALETTE.length],
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: '#fff',
          fontSize: 64,
          fontWeight: 600,
        }}
      >
        {initials}
      </div>
    );
  }
  const onScroll = () => {
    const el = track.current;
    if (!el) return;
    let best = 0;
    let bestDist = Infinity;
    Array.from(el.children).forEach((child, i) => {
      const d = Math.abs((child as HTMLElement).offsetLeft - el.scrollLeft);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    setSelected(best);
  };
  const pick = async () => {
    if (!onPick) return;
    setBusy(true);
    try {
      setPickedAvatar(await onPick(images[selected]));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div style={{ marginTop: 12 }}>
      <div ref={track} onScroll={onScroll} style={{ display: 'flex', gap: 8, overflowX: 'auto', scrollSnapType: 'x mandatory', scrollbarWidth: 'none' }}>
        {images.map((src, i) => (
          <img
            key={src}
            src={src}
            alt=""
            onClick={() => setSelected(i)}
            style={{
              height: 280,
              width: 'auto',
              maxWidth: '88%',
              objectFit: 'cover',
              borderRadius: 10,
              scrollSnapAlign: 'start',
              flex: '0 0 auto',
              cursor: onPick ? 'pointer' : 'default',
              boxShadow: onPick && i === selected ? '0 0 0 3px var(--accent)' : undefined,
            }}
          />
        ))}
      </div>
      {images.length > 1 && (
        <div className="muted" style={{ fontSize: 12, marginTop: 4, textAlign: 'center' }}>
          {selected + 1} of {images.length}
        </div>
      )}
      {onPick && (
        <div style={{ marginTop: 6, display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'center' }}>
          <button className="btn secondary small" disabled={busy} onClick={() => void pick()}>
            {busy ? 'Sparar…' : images.length > 1 ? `Välj bild ${selected + 1} av ${images.length} som profilbild` : 'Välj som profilbild'}
          </button>
          {pickedAvatar && <img src={pickedAvatar} alt="" title="Current profile picture" style={{ width: 36, height: 36, borderRadius: '50%', objectFit: 'cover' }} />}
        </div>
      )}
    </div>
  );
}

const INFO_ROWS: [string, string][] = [
  ['Birthday', 'birthday'],
  ['Astrology', 'astrology'],
  ['Birthplace', 'birthplace'],
  ['Ethnicity', 'ethnicity'],
  ['Nationality', 'nationality'],
  ['Cupsize', 'cupsize'],
  ['Hair', 'hair'],
  ['Eye', 'eye'],
  ['Height', 'height'],
  ['Weight', 'weight'],
  ['Measurements', 'measurements'],
  ['Tattoos', 'tattoos'],
  ['Piercings', 'piercings'],
  ['Fake boobs', 'fake_boobs'],
  ['Same-sex only', 'same_sex_only'],
  ['Born', 'born_text'],
  ['First seen', 'first_seen'],
  ['Last seen', 'last_seen'],
  ['Years active', 'years_active'],
  ['Credits', 'credits'],
  ['Shoe size', 'shoe_size'],
  ['Body type', 'body_type'],
  ['Breasts', 'breasts'],
  ['Breast size', 'breast_size'],
  ['Pubic hair', 'pubic_hair'],
  ['Activities', 'activities'],
  ['Tags', 'tags'],
  ['Covers', 'covers'],
  ['Magazines', 'magazines'],
  ['Photosets', 'photosets'],
  ['Videos', 'videos'],
  ['Posts', 'posts'],
  ['Category', 'category'],
  ['Professions', 'professions'],
  ['Sexuality', 'sexuality'],
  ['Followers', 'followers'],
  ['Likes', 'likes'],
  ['Verified', 'verified'],
];

/**
 * The linked performer's section on an 18+ profile, modelled on Grabbit's
 * Adflix performer page in this app's own styling: cached gallery, rating,
 * expandable bio, the Info & sites rows TPDB reported, and -- for profile
 * editors -- the link footer (refresh / change match / unlink).
 */
interface ThenudeCoverItem {
  cover_id: string | null;
  cover_url: string | null;
  title: string;
  studio: string | null;
  date_text: string | null;
  date: string | null;
  set_count: number | null;
  alias: string | null;
  photographer: string | null;
  thumb_url: string | null;
  downloadable: boolean;
  downloaded: boolean;
  post_id: number | null;
}

/**
 * The covers list of a TheNude-linked performer, for profile editors:
 * one page of 24 at a time from TheNude, thumbnails proxied through the
 * server (never hotlinked), and a per-cover Download that stores the
 * cover picture plus its gallery pictures as one post on this profile.
 */
function ThenudeCovers({ c }: { c: Creator }) {
  const toast = useToast();
  const nav = useNavigate();
  const [started, setStarted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [covers, setCovers] = useState<ThenudeCoverItem[] | null>(null);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = async (p: number) => {
    setLoading(true);
    try {
      const r = await get<{ covers: ThenudeCoverItem[]; page: number; total_pages: number }>(`/api/creators/${c.id}/performer/thenude/covers?page=${p}`);
      setCovers(r.covers);
      setPage(r.page);
      setTotalPages(r.total_pages);
      setStarted(true);
    } catch (err) {
      toast({ text: errorText(err), error: true });
    } finally {
      setLoading(false);
    }
  };

  const download = async (item: ThenudeCoverItem) => {
    if (!item.cover_id || !item.cover_url) return;
    setBusyId(item.cover_id);
    try {
      const r = await post<{ already: boolean; repaired?: boolean; caption_fixed?: boolean; post_id: number; fetched: number; total: number }>(`/api/creators/${c.id}/performer/thenude/covers/download`, {
        coverUrl: item.cover_url,
        title: item.title,
        studio: item.studio ?? '',
        dateText: item.date_text ?? '',
        date: item.date ?? '',
      });
      setCovers((list) => (list ? list.map((x) => (x.cover_id === item.cover_id ? { ...x, downloaded: true, post_id: r.post_id } : x)) : list));
      toast({ text: r.already ? (r.caption_fixed ? 'Fixed the caption of the existing post' : 'That cover is already downloaded') : r.repaired ? `Completed the existing post: ${r.fetched} of ${r.total} pictures` : `Downloaded ${r.fetched} of ${r.total} pictures as one post` });
    } catch (err) {
      toast({ text: errorText(err), error: true });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div style={{ marginTop: 16, borderTop: '1px solid var(--border, #333)', paddingTop: 10 }}>
      <h4 style={{ margin: '4px 0 8px' }}>Covers on TheNude</h4>
      {!started && (
        <button className="btn secondary small" disabled={loading} onClick={() => void load(1)}>
          {loading ? 'Loading covers…' : 'Show covers'}
        </button>
      )}
      {started && covers && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 10 }}>
            {covers.map((item, i) => (
              <div key={item.cover_id ?? `x-${i}`} style={{ fontSize: 12 }}>
                {item.thumb_url ? (
                  <img
                    src={`/api/creators/${c.id}/performer/thenude/covers/thumb?u=${encodeURIComponent(item.thumb_url)}`}
                    alt={item.title}
                    loading="lazy"
                    style={{ width: '100%', aspectRatio: '3 / 4', objectFit: 'cover', borderRadius: 6, display: 'block' }}
                  />
                ) : (
                  <div className="muted" style={{ aspectRatio: '3 / 4', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid var(--border, #333)', borderRadius: 6 }}>
                    No cover picture
                  </div>
                )}
                <div style={{ marginTop: 4 }}>{item.title}</div>
                <div className="muted">
                  {[item.studio, item.date_text].filter(Boolean).join(' · ')}
                  {item.set_count != null ? ` · ${item.set_count} images in the studio's full set` : ''}
                </div>
                <div style={{ marginTop: 4 }}>
                  {!item.downloadable ? (
                    <span className="muted">External set — not downloadable from TheNude</span>
                  ) : item.downloaded && item.post_id ? (
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                      <button className="btn secondary small" onClick={() => nav(`/p/${item.post_id}`)}>
                        Downloaded — view post
                      </button>
                      <button className="btn secondary small" disabled={busyId === item.cover_id} onClick={() => void download(item)}>
                        {busyId === item.cover_id ? 'Downloading…' : 'Download again'}
                      </button>
                    </span>
                  ) : (
                    <button className="btn secondary small" disabled={busyId === item.cover_id} onClick={() => void download(item)}>
                      {busyId === item.cover_id ? 'Downloading…' : 'Download album'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          <div className="row" style={{ marginTop: 10, gap: 8, alignItems: 'center' }}>
            <button className="btn secondary small" disabled={loading || page <= 1} onClick={() => void load(page - 1)}>
              Previous
            </button>
            <span className="muted" style={{ fontSize: 12 }}>
              Page {page} of {totalPages}
            </span>
            <button className="btn secondary small" disabled={loading || page >= totalPages} onClick={() => void load(page + 1)}>
              Next
            </button>
            {loading && <span className="muted" style={{ fontSize: 12 }}>Loading…</span>}
          </div>
          <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
            An album is the cover picture plus the gallery pictures TheNude itself shows for the set (at most 15) — not the studio's full set. Many covers have no gallery on TheNude at all; those albums are the cover picture only (1 of 1). Download again on a downloaded cover completes its pictures and fixes its caption.
          </div>
        </>
      )}
    </div>
  );
}

interface PerformerWork {
  work_id: string;
  type: string;
  title: string;
  date: string | null;
  site_name: string | null;
  url: string | null;
  poster_url: string | null;
  image_url: string | null;
  duration: number | null;
  rating: number | null;
  performers: string[];
  tags: string[];
  /** The library post matched to this work, when the profile owns it. */
  post?: number | null;
}

/** A grid tile of an owned scene or movie carries the work it is matched to. */
type WorkTile = Tile & { work?: { work_id: string; kind: string; title: string; year: string | null; site: string | null; cover: string | null } };

/**
 * Owned scenes and movies as work cards: a 16:9 still per scene, a 2:3
 * poster per movie, each with its title -- the file's own thumbnail only
 * when the work has no picture. Selection mode toggles like the grid.
 */
function OwnedWorks({ items, more, loading, done, kind, empty, selecting, selected, onToggle }: { items: WorkTile[]; more: () => void; loading: boolean; done: boolean; kind: 'scene' | 'movie'; empty: string; selecting: boolean; selected: Set<number>; onToggle: (id: number) => void }) {
  const picture = (t: WorkTile): string => (t.work?.cover ? (t.work.cover.startsWith('/') ? t.work.cover : previewImg(t.work.cover)) : t.thumb);
  return (
    <>
      <div className={`uvWorks ${kind === 'movie' ? 'uvMovies' : 'uvScenes'} uvOwned`}>
        {items.map((t) => {
          const isSel = selected.has(t.id);
          const inner = (
            <>
              <div className={kind === 'movie' ? 'uvPoster' : 'uvStill'}>
                <img
                  src={picture(t)}
                  alt=""
                  loading="lazy"
                  onError={(e) => {
                    const img = e.currentTarget;
                    if (img.src !== new URL(t.thumb, window.location.href).href) img.src = t.thumb;
                  }}
                />
                {selecting && isSel && <span className="tile-check">✓</span>}
              </div>
              <div>{t.work?.title ?? 'Untitled'}</div>
              <div className="muted">{[t.work?.year, t.work?.site].filter(Boolean).join(' · ')}</div>
            </>
          );
          return selecting ? (
            <button key={t.id} type="button" className={isSel ? 'selected' : ''} aria-pressed={isSel} onClick={() => onToggle(t.id)}>
              {inner}
            </button>
          ) : (
            <Link key={t.id} to={`/p/${t.id}`}>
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

/** Picks the scene or movie the selected posts are. The list is the
 * profile's stored ThePornDB filmography; the kind follows the pick. */
function MatchWorkDialog({ c, ids, onClose, onDone }: { c: Creator; ids: number[]; onClose: () => void; onDone: (text: string) => void }) {
  const [kind, setKind] = useState<'scene' | 'movie'>('scene');
  const [query, setQuery] = useState('');
  const [works, setWorks] = useState<PerformerWork[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    const t = setTimeout(
      () =>
        void get<{ works: PerformerWork[] }>(`/api/creators/${c.id}/performer/tpdb/works?type=${kind}&q=${encodeURIComponent(query)}&page=1&per_page=40`)
          .then((r) => live && setWorks(r.works))
          .catch((err) => live && setError(errorText(err))),
      query ? 300 : 0,
    );
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [c.id, kind, query]);

  const pick = async (w: PerformerWork) => {
    setBusy(true);
    setError('');
    try {
      const r = await post<{ posts: number; kind: string; title: string }>('/api/posts-work', { creator: c.id, ids, work_id: w.work_id });
      onDone(`${r.posts} post(s) matched to the ${r.kind} "${r.title}"`);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Modal title={`Match ${ids.length} post(s) to a scene or movie`} onClose={onClose}>
      <div className="row wrap" style={{ gap: 6 }}>
        <button className={`btn small ${kind === 'scene' ? '' : 'secondary'}`} onClick={() => setKind('scene')}>
          Scenes
        </button>
        <button className={`btn small ${kind === 'movie' ? '' : 'secondary'}`} onClick={() => setKind('movie')}>
          Movies
        </button>
      </div>
      <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Search ${kind === 'scene' ? 'scenes' : 'movies'} by title`} style={{ width: '100%', marginTop: 10 }} />
      {error && <p className="error">{error}</p>}
      <div className="stack" style={{ gap: 6, marginTop: 10, maxHeight: '50vh', overflowY: 'auto' }}>
        {works.map((w) => (
          <button key={w.work_id} className="btn secondary" disabled={busy} style={{ textAlign: 'left', justifyContent: 'flex-start', minHeight: 44 }} onClick={() => void pick(w)}>
            <span>
              {w.title}
              <span className="muted" style={{ display: 'block', fontSize: 12 }}>{[w.date, w.site_name].filter(Boolean).join(' · ')}</span>
            </span>
          </button>
        ))}
        {works.length === 0 && <div className="muted">Nothing in the stored list matches. Refresh the list under Scenes/Movies if it is missing.</div>}
      </div>
    </Modal>
  );
}

/** The performer's ThePornDB filmography, split the way Grabbit's
 * Adflix page splits it: Scenes and Movies are separate lists with
 * their own counts and search. Scenes render as landscape cards on
 * their backdrop image, movies as portrait posters. Rows are fetched
 * on demand into local storage; listing reads only the local rows. */
function WorksBlock({ c, initialKind, initialQuery }: { c: Creator; initialKind: 'movie' | 'scene'; initialQuery: string }) {
  const [tab, setTab] = useState<'scene' | 'movie'>(initialKind);
  const [works, setWorks] = useState<PerformerWork[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState({ scenes: 0, movies: 0 });
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState(initialQuery);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const toast = useToast();
  const PER_PAGE = 60;

  const load = useCallback(
    async (nextPage: number, kind: 'scene' | 'movie', q: string) => {
      try {
        const r = await get<{ works: PerformerWork[]; total: number; scenes: number; movies: number; fetched_at: number | null }>(
          `/api/creators/${c.id}/performer/tpdb/works?type=${kind}&q=${encodeURIComponent(q)}&page=${nextPage + 1}&per_page=${PER_PAGE}`,
        );
        setWorks((prev) => (nextPage === 0 ? r.works : [...prev, ...r.works]));
        setTotal(r.total);
        setCounts({ scenes: r.scenes, movies: r.movies });
        setFetchedAt(r.fetched_at);
        setPage(nextPage);
      } catch (err) {
        setError(errorText(err));
      }
    },
    [c.id],
  );

  useEffect(() => {
    const t = setTimeout(() => void load(0, tab, query), query ? 300 : 0);
    return () => clearTimeout(t);
  }, [load, tab, query]);

  const fetchWorks = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await post<{ fetched: number; scenes: number; movies: number; partial?: boolean }>(`/api/creators/${c.id}/performer/tpdb/works/fetch`, {});
      toast({
        text: r.partial
          ? `ThePornDB is rate-limiting: ${r.scenes} scenes and ${r.movies} movies stored so far. Fetch again in a minute to continue.`
          : `Fetched ${r.scenes} scenes and ${r.movies} movies from ThePornDB`,
      });
      await load(0, tab, query);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const minutes = (sec: number | null) => (sec ? `${Math.round(sec / 60)} min` : null);
  // A locally cached picture is served by the app itself; anything else
  // still arrives through the candidate image proxy.
  const workImg = (u: string): string => (u.startsWith('/') ? u : previewImg(u));
  const known = counts.scenes + counts.movies;
  // An owned work opens its post in the library; any other opens its page
  // on ThePornDB.
  const workLink = (w: PerformerWork) => (w.post ? { href: `/p/${w.post}` } : { href: w.url ?? undefined, target: '_blank', rel: 'noreferrer noopener' });
  const ownedMark = (w: PerformerWork) => (w.post ? <b className="uvOwnedMark" aria-label="In the library" title="In the library">✓</b> : null);

  return (
    <div className="uvCatalog"><h2 className="uvTitle">Filmografi</h2>
      {error && <p className="error">{error}</p>}
      {known === 0 ? (
        <button className="btn secondary small" disabled={busy} onClick={() => void fetchWorks()}>
          {busy ? 'Hämtar…' : 'Hämta scener och filmer från ThePornDB'}
        </button>
      ) : (
        <>
          <div className="row wrap" style={{ gap: 6 }}>
            <button className={`btn small ${tab === 'scene' ? '' : 'secondary'}`} onClick={() => setTab('scene')}>
              Scener · {counts.scenes}
            </button>
            <button className={`btn small ${tab === 'movie' ? '' : 'secondary'}`} onClick={() => setTab('movie')}>
              Filmer · {counts.movies}
            </button>
            <button className="btn secondary small" disabled={busy} onClick={() => void fetchWorks()}>
              {busy ? 'Hämtar…' : 'Uppdatera'}
            </button>
            {fetchedAt && (
              <span className="muted" style={{ fontSize: 12 }}>
                Hämtad {new Date(fetchedAt).toISOString().slice(0, 10)}
              </span>
            )}
          </div>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Sök bland ${tab === 'scene' ? 'scener' : 'filmer'}`}
            style={{ width: '100%', marginTop: 10 }}
          />
          {tab === 'scene' ? (
            <div className="uvWorks uvScenes">
              {works.map((w) => (
                <a key={w.work_id} {...workLink(w)} style={{ textDecoration: 'none', color: 'inherit' }}>
                  <div style={{ position: 'relative', aspectRatio: '16/9', background: 'var(--surface-muted, #222)', borderRadius: 8, overflow: 'hidden' }}>
                    {(w.image_url || w.poster_url) && (
                      <img
                        src={workImg(w.image_url ?? w.poster_url ?? '')}
                        alt=""
                        loading="lazy"
                        style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                        onError={(e) => {
                          // A backdrop that will not load (a studio CDN
                          // refusing the fetch) falls back to the poster
                          // before the card gives up on a picture.
                          const img = e.currentTarget;
                          const poster = w.poster_url ? workImg(w.poster_url) : '';
                          if (poster && img.src !== new URL(poster, window.location.href).href) img.src = poster;
                          else img.style.display = 'none';
                        }}
                      />
                    )}
                    {ownedMark(w)}
                    <span style={{ position: 'absolute', left: 6, bottom: 6, fontSize: 11, background: 'rgba(0,0,0,.65)', padding: '2px 6px', borderRadius: 6 }}>
                      {[w.date, minutes(w.duration), w.site_name].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                  <div style={{ fontSize: 13, marginTop: 5, lineHeight: 1.3 }}>{w.title}</div>
                  {w.performers.length > 0 && (
                    <div className="row wrap" style={{ gap: 4, marginTop: 4 }}>
                      {w.performers.slice(0, 4).map((n) => (
                        <span key={n} className="pill" style={{ fontSize: 11 }}>
                          {n}
                        </span>
                      ))}
                    </div>
                  )}
                </a>
              ))}
            </div>
          ) : (
            <div className="uvWorks uvMovies">
              {works.map((w) => (
                <a key={w.work_id} {...workLink(w)} style={{ textDecoration: 'none', color: 'inherit' }}>
                  <div style={{ position: 'relative', aspectRatio: '2/3', background: 'var(--surface-muted, #222)', borderRadius: 8, overflow: 'hidden' }}>
                    {w.poster_url && (
                      <img
                        src={workImg(w.poster_url)}
                        alt=""
                        loading="lazy"
                        style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                        onError={(e) => (e.currentTarget.style.display = 'none')}
                      />
                    )}
                    {ownedMark(w)}
                  </div>
                  <div style={{ fontSize: 12, marginTop: 4, lineHeight: 1.3 }}>{w.title}</div>
                  <div className="muted" style={{ fontSize: 11 }}>
                    {[w.date, w.site_name].filter(Boolean).join(' · ')}
                  </div>
                </a>
              ))}
            </div>
          )}
          {works.length === 0 && <p className="muted">Inga träffar.</p>}
          {works.length < total && (
            <button className="btn secondary small" style={{ marginTop: 10 }} onClick={() => void load(page + 1, tab, query)}>
              Visa fler · {works.length} av {total}
            </button>
          )}
        </>
      )}
    </div>
  );
}

function PerformerSection({ c, p, onUnlink, onChangeMatch, onReload }: { c: Creator; p: PerformerMeta; onUnlink: () => void; onChangeMatch: () => void; onReload: () => void }) {
  const sourceName = sourceNameOf(p.source);
  const { can } = useSession();
  const toast = useToast();
  const [bioOpen, setBioOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const age = ageOf(p.born);
  const metaLine = [age != null ? `${age} years` : null, p.nationality, p.gender].filter(Boolean).join(' · ');
  const infoRows = INFO_ROWS.filter(([, key]) => p.extras[key]);
  const hasInfo = infoRows.length > 0 || p.aliases.length > 0 || p.studios.length > 0;
  const galleries = p.galleries ?? [];
  const nav = useNavigate();
  const [setBusy, setSetBusy] = useState<string | null>(null);
  const [setPosts, setSetPosts] = useState<Record<string, number>>({});
  // A picture set becomes one post on this profile; a second download only points at it.
  const downloadSet = async (url: string) => {
    setSetBusy(url);
    try {
      const r = await post<{ already: boolean; post_id: number; fetched?: number; total?: number }>(`/api/creators/${c.id}/performer/web/gallery/download`, { source: p.source, url });
      setSetPosts((m) => ({ ...m, [url]: r.post_id }));
      toast({ text: r.already ? 'That picture set is already downloaded' : `Downloaded ${r.fetched} of ${r.total} pictures as one post` });
    } catch (err) {
      toast({ text: errorText(err), error: true });
    } finally {
      setSetBusy(null);
    }
  };
  const pageInput = useRef<HTMLInputElement>(null);
  // Set once the source has refused a request: the next refresh takes a saved page.
  const [wantsPage, setWantsPage] = useState(false);
  const counts = [
    p.counts.scenes != null ? `${p.counts.scenes.toLocaleString('en-US')} scenes on ${sourceName}` : null,
    p.counts.movies != null ? `${p.counts.movies.toLocaleString('en-US')} movies on ${sourceName}` : null,
  ].filter(Boolean);

  const pickAvatar = async (image: string): Promise<string | null> => {
    try {
      const r = await post<{ creator: Creator }>(`/api/creators/${c.id}/performer/avatar`, { source: p.source, image });
      toast({ text: 'Profile picture updated' });
      onReload();
      return `${r.creator.avatar}?v=${Date.now()}`;
    } catch (err) {
      toast({ text: errorText(err), error: true });
      return null;
    }
  };

  // A source that refuses server requests is refreshed from a page the
  // editor saved in their own browser; every other source is re-fetched.
  const refresh = async (file?: File) => {
    setRefreshing(true);
    try {
      const page = file ? await readSavedPage(file) : undefined;
      await post(`/api/creators/${c.id}/performer/refresh`, { source: p.source, html: page?.html, images: savedImagesFor(p.source, page) });
      toast({ text: `Performer detail refreshed from ${sourceName}` });
      setWantsPage(false);
      onReload();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && !file) setWantsPage(true);
      toast({ text: errorText(err), error: true });
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="uvSourceDetail">
      <PerformerGallery images={p.images} name={p.name} fallbackImage={p.image_url ?? undefined} onPick={can('profiles') ? pickAvatar : undefined} />
      <h3 style={{ margin: '12px 0 2px' }}>
        {p.name} <span className="pill adult">{sourceName}</span>
      </h3>
      {p.rating != null && (
        <div style={{ fontSize: 14 }}>
          <Stars rating={p.rating} /> <b>{p.rating.toFixed(1)}</b>
        </div>
      )}
      {metaLine && <div className="muted" style={{ fontSize: 13, marginTop: 2 }}>{metaLine}</div>}
      {p.bio && (
        <div className="caption" style={{ marginTop: 6 }}>
          {bioOpen || p.bio.length <= 400 ? p.bio : p.bio.slice(0, 400) + '…'}
          {p.bio.length > 400 && (
            <>
              {' '}
              <button type="button" className="btn secondary small" onClick={() => setBioOpen(!bioOpen)}>
                {bioOpen ? 'Visa mindre' : 'Läs mer'}
              </button>
            </>
          )}
        </div>
      )}
      {counts.length > 0 && <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>{counts.join(' · ')}</div>}
      <div style={{ marginTop: 6 }}>
        <a {...outLink(p.url)}>
          Öppna {sourceName} ↗
        </a>
      </div>
      {p.source === 'thenude' && can('profiles') && <ThenudeCovers c={c} />}
      {galleries.length > 0 && (
        <section className="srcSection">
          <h4>Galleries · {galleries.length}</h4>
          <div className="srcGalleries">
            {galleries.map((g) => {
              const postId = setPosts[g.url] ?? g.post_id ?? null;
              return (
                <div key={g.url} className="srcGallery">
                  <a {...outLink(g.url)} title={g.title}>
                    {g.thumb && can('profiles') ? <img loading="lazy" src={previewImg(g.thumb)} alt="" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} /> : <i />}
                    <span>{g.title}</span>
                  </a>
                  {g.downloadable &&
                    can('profiles') &&
                    (postId ? (
                      <button className="btn secondary small" onClick={() => nav(`/p/${postId}`)}>
                        Open post
                      </button>
                    ) : (
                      <button className="btn secondary small" disabled={setBusy !== null} onClick={() => void downloadSet(g.url)}>
                        {setBusy === g.url ? 'Downloading…' : 'Download'}
                      </button>
                    ))}
                </div>
              );
            })}
          </div>
        </section>
      )}
      {p.sites.length > 0 && (
        <details className="srcSection" open={p.sites.length <= 8}>
          <summary>Websites · {p.sites.length}</summary>
          <ul className="srcSites">
            {p.sites.map((s) => (
              <li key={s.url}>
                <a {...outLink(s.url)}>
                  {s.name}
                </a>
                <small>{hostOf(s.url)}</small>
              </li>
            ))}
          </ul>
        </details>
      )}
      {hasInfo && (
        <details><summary>Alla uppgifter och länkar</summary>
          <div className="stack" style={{ gap: 6 }}>
            {infoRows.map(([label, key]) => (
              <div key={key} className="row" style={{ gap: 12, alignItems: 'flex-start' }}>
                <span className="muted" style={{ width: 110, flex: '0 0 auto', fontSize: 13 }}>{label}</span>
                <span style={{ fontSize: 13 }}>{key === 'birthday' && age != null ? `${p.extras[key]} (age ${age})` : p.extras[key]}</span>
              </div>
            ))}
            {p.aliases.length > 0 && (
              <div className="row" style={{ gap: 12, alignItems: 'flex-start' }}>
                <span className="muted" style={{ width: 110, flex: '0 0 auto', fontSize: 13 }}>Alias</span>
                <span style={{ fontSize: 13 }}>{p.aliases.join(', ')}</span>
              </div>
            )}
          </div>
          {p.studios.length > 0 && (
            <div className="row wrap" style={{ marginTop: 10, gap: 6 }}>
              <span className="muted" style={{ fontSize: 13 }}>Studior</span>
              {p.studios.map((s) => (
                <span key={s} className="pill">{s}</span>
              ))}
            </div>
          )}
        </details>
      )}
      {can('profiles') && (
        <div style={{ marginTop: 16, borderTop: '1px solid var(--border, #333)', paddingTop: 10 }}>
          <div className="muted" style={{ fontSize: 12 }}>
            Kopplad till {sourceName} som {p.name}.{p.fetched_at ? ` Hämtad ${new Date(p.fetched_at).toISOString().slice(0, 10)}.` : ''}
          </div>
          <div className="row wrap" style={{ marginTop: 8 }}>
            <button className="btn secondary small" disabled={refreshing} onClick={() => (p.saved_page || wantsPage ? pageInput.current?.click() : void refresh())}>
              {refreshing ? 'Uppdaterar…' : `Uppdatera från ${sourceName}`}
            </button>
            {(p.saved_page || wantsPage) && (
              <input
                ref={pageInput}
                type="file"
                accept=".html,.htm,.mhtml,.mht,text/html,multipart/related"
                hidden
                aria-label={`Saved ${sourceName} page`}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void refresh(file);
                }}
              />
            )}
            <button className="btn secondary small" onClick={onChangeMatch}>
              Byt koppling
            </button>
            <button className="btn secondary small" onClick={onUnlink}>
              Koppla från {sourceName}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface ThenudeCandidate {
  source_id: string;
  source_url: string;
  name: string;
  image_url: string | null;
  bio: string | null;
  born: string | null;
  birthplace: string | null;
  aliases: string[];
  extras: Record<string, string>;
  studios: string[];
  image_urls: string[];
}

interface FavSummary {
  rows: number;
  matched: number;
  filled: number;
  upgraded: number;
  conflicts: number;
  unmatched: number;
}
interface FavChange {
  creator_id: number;
  name: string;
  actions: string[];
}

/**
 * Link a performer to this 18+ profile, from either source. ThePornDB:
 * search, pick a candidate by hand, confirm. TheNude (for performers
 * TPDB does not carry): paste a profile URL, the server fetches and
 * parses the page, a preview is shown, and only the confirm stores
 * anything. The dialog also hosts the favourites enrichment: paste a
 * shared TheNude favourites list URL to fill empty birth dates and
 * birthplaces on performer links that already exist (preview first;
 * nothing is written until Apply, and conflicts are never overwritten).
 */
function PerformerDialog({ c, linked, initialSource, initialUrl, onClose, onDone }: { c: Creator; linked: PerformerMeta[]; initialSource: string; initialUrl?: string; onClose: () => void; onDone: () => void }) {
  const [tab, setTab] = useState<'tpdb' | 'link' | 'import'>(initialSource === 'tpdb' ? 'tpdb' : 'link');
  const [linkSource, setLinkSource] = useState<string>(initialSource === 'tpdb' ? 'thenude' : initialSource);
  const [q, setQ] = useState(c.display_name && c.display_name !== c.handle ? c.display_name : c.handle);
  const [results, setResults] = useState<PerformerMeta[] | null>(null);
  const [picked, setPicked] = useState<PerformerMeta | null>(null);
  const [tnUrl, setTnUrl] = useState(initialUrl ?? '');
  const [tnCandidate, setTnCandidate] = useState<ThenudeCandidate | null>(null);
  const [tnPicked, setTnPicked] = useState<ThenudeCandidate | null>(null);
  const [favUrl, setFavUrl] = useState('');
  const [favSummary, setFavSummary] = useState<FavSummary | null>(null);
  const [favChanges, setFavChanges] = useState<FavChange[]>([]);
  const [favApplied, setFavApplied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // A source that refuses server requests answers 409: the dialog then
  // asks for the page as saved in the editor's own browser.
  const [needsPage, setNeedsPage] = useState(false);
  const [pageDrag, setPageDrag] = useState(false);
  const [savedPage, setSavedPage] = useState<SavedPage | null>(null);
  const toast = useToast();

  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setPicked(null);
    try {
      const r = await get<{ candidates: PerformerMeta[] }>(`/api/tpdb/performers/search?q=${encodeURIComponent(q)}`);
      setResults(r.candidates);
      if (!r.candidates.length) setError('No performers matched that name on ThePornDB.');
    } catch (err) {
      setResults(null);
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const attach = async () => {
    if (!picked) return;
    setBusy(true);
    setError('');
    try {
      await post(`/api/creators/${c.id}/performer`, { tpdbId: picked.tpdb_id });
      toast({ text: `Linked ${picked.name} from ThePornDB` });
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const runPreview = async (source: string, url: string, page?: SavedPage) => {
    const html = page?.html;
    setBusy(true);
    setError('');
    setTnCandidate(null);
    setTnPicked(null);
    setSavedPage(page ?? null);
    if (!html) setNeedsPage(false);
    try {
      const r =
        source === 'thenude'
          ? await post<{ candidate: ThenudeCandidate }>(`/api/creators/${c.id}/performer/thenude/preview`, { url })
          : await post<{ candidate: ThenudeCandidate }>(`/api/creators/${c.id}/performer/web/preview`, { source, url, html });
      setTnCandidate(r.candidate);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && !html) setNeedsPage(true);
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  // Opened from an Accounts suggestion (P6): the URL is already chosen,
  // so its preview runs at once; attaching still needs the editor's
  // explicit confirm below, exactly like a pasted URL.
  const autoPreviewed = useRef(false);
  useEffect(() => {
    if (autoPreviewed.current || !initialUrl) return;
    autoPreviewed.current = true;
    void runPreview(initialSource === 'thenude' ? 'thenude' : initialSource, initialUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const previewThenude = async (e: React.FormEvent) => {
    e.preventDefault();
    await runPreview(linkSource, tnUrl);
  };

  const previewSavedPage = async (file: File) => {
    let page: SavedPage;
    try {
      page = await readSavedPage(file);
    } catch (err) {
      setError(errorText(err));
      return;
    }
    await runPreview(linkSource, tnUrl, page);
  };

  // Sources this profile is not linked to yet, whose URLs another linked
  // source already reported in its sites list (ThePornDB lists most of
  // them): one tap previews the match instead of copy-pasting the URL.
  const linkedSources = new Set(linked.map((p) => p.source));
  const suggestions: { key: string; label: string; url: string }[] = [];
  for (const p of linked) {
    for (const site of p.sites) {
      const key = sourceKeyForSiteUrl(site.url);
      if (!key || linkedSources.has(key) || suggestions.some((x) => x.key === key)) continue;
      suggestions.push({ key, label: sourceNameOf(key), url: site.url });
    }
  }

  const pickSuggestion = (sg: { key: string; url: string }) => {
    setTab('link');
    setLinkSource(sg.key);
    setTnUrl(sg.url);
    void runPreview(sg.key, sg.url);
  };

  const attachThenude = async () => {
    if (!tnPicked) return;
    setBusy(true);
    setError('');
    try {
      if (linkSource === 'thenude') {
        await post(`/api/creators/${c.id}/performer/thenude`, { url: tnPicked.source_url });
      } else {
        await post(`/api/creators/${c.id}/performer/web`, { source: linkSource, url: tnPicked.source_url, html: savedPage?.html, images: savedImagesFor(linkSource, savedPage) });
      }
      toast({ text: `Linked ${tnPicked.name} from ${sourceNameOf(linkSource)}` });
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const previewFavourites = async () => {
    setBusy(true);
    setError('');
    setFavApplied(false);
    try {
      const r = await post<{ summary: FavSummary; changes: FavChange[] }>('/api/performers/thenude/favourites/preview', { url: favUrl });
      setFavSummary(r.summary);
      setFavChanges(r.changes);
    } catch (err) {
      setFavSummary(null);
      setFavChanges([]);
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const applyFavourites = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await post<{ summary: FavSummary; changes: FavChange[] }>('/api/performers/thenude/favourites/apply', { url: favUrl });
      setFavSummary(r.summary);
      setFavChanges(r.changes);
      setFavApplied(true);
      toast({ text: 'Performer details enriched from the favourites list' });
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Performer metadata for @${c.handle}`} onClose={onClose} wide>
      {!picked && !tnPicked ? (
        <>
          {suggestions.length > 0 && !tnPicked && !picked && (
            <div style={{ marginBottom: 12 }}>
              <span className="label">Already known from her other profiles</span>
              <div className="row wrap" style={{ gap: 8 }}>
                {suggestions.map((sg) => (
                  <button key={sg.key} type="button" className="btn secondary small" disabled={busy} onClick={() => pickSuggestion(sg)}>
                    Link {sg.label}
                  </button>
                ))}
              </div>
              <p className="muted" style={{ fontSize: 12, margin: '6px 0 0' }}>
                These URLs came from the sites list of a source already linked here — one tap fetches a preview, nothing is stored until you confirm.
              </p>
            </div>
          )}
          <div className="row wrap" style={{ gap: 8, marginBottom: 12 }}>
            <button type="button" className={tab === 'tpdb' ? 'btn small' : 'btn secondary small'} onClick={() => setTab('tpdb')}>
              ThePornDB search
            </button>
            <button type="button" className={tab === 'link' ? 'btn small' : 'btn secondary small'} onClick={() => setTab('link')}>
              Paste a profile link
            </button>
            <button type="button" className={tab === 'import' ? 'btn small' : 'btn secondary small'} onClick={() => setTab('import')}>
              Import a picture set
            </button>
          </div>
          {tab === 'import' ? (
            <WebImportForm anchor={{ id: c.id, handle: c.handle }} onDone={() => onDone()} />
          ) : tab === 'tpdb' ? (
            <>
              <form onSubmit={search}>
                <label>
                  <span className="label">Performer name on ThePornDB</span>
                  <div className="row">
                    <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Performer name" autoFocus />
                    <button className="btn" disabled={busy || q.trim().length < 2}>
                      {busy ? 'Searching…' : 'Search'}
                    </button>
                  </div>
                </label>
              </form>
              {results && results.length > 0 && (
                <div className="stack" style={{ marginTop: 12 }}>
                  {results.map((r) => (
                    <button
                      key={r.tpdb_id}
                      type="button"
                      className="btn secondary"
                      style={{ display: 'flex', alignItems: 'center', gap: 12, textAlign: 'left', width: '100%' }}
                      onClick={() => setPicked(r)}
                    >
                      {r.image_url && <img src={previewImg(r.image_url)} alt="" style={{ width: 44, height: 44, objectFit: 'cover', borderRadius: 8 }} onError={(e) => (e.currentTarget.style.display = 'none')} />}
                      <span className="grow">
                        <b>{r.name}</b>
                        {r.rating != null && <span className="muted"> ★ {r.rating.toFixed(1)}</span>}
                        <br />
                        <span className="muted" style={{ fontSize: 12 }}>
                          {[r.born ? `Born ${r.born}` : null, r.nationality, r.aliases.length ? `aka ${r.aliases.join(', ')}` : null].filter(Boolean).join(' · ')}
                        </span>
                        {r.bio && (
                          <span className="muted" style={{ fontSize: 12, display: 'block' }}>
                            {r.bio.length > 160 ? r.bio.slice(0, 160) + '…' : r.bio}
                          </span>
                        )}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <form onSubmit={previewThenude}>
                <label>
                  <span className="label">Source</span>
                  <select
                    value={linkSource}
                    onChange={(e) => {
                      setLinkSource(e.target.value);
                      setTnCandidate(null);
                      setTnPicked(null);
                      setError('');
                      setNeedsPage(false);
                      setSavedPage(null);
                    }}
                  >
                    {LINK_SOURCES.map((ls) => (
                      <option key={ls.key} value={ls.key}>
                        {ls.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={{ marginTop: 8 }}>
                  <span className="label">{sourceNameOf(linkSource)} profile URL</span>
                  <div className="row">
                    <input value={tnUrl} onChange={(e) => setTnUrl(e.target.value)} placeholder={LINK_SOURCES.find((ls) => ls.key === linkSource)?.placeholder} autoFocus />
                    <button className="btn" disabled={busy || !tnUrl.trim()}>
                      {busy ? 'Hämtar…' : 'Fetch preview'}
                    </button>
                  </div>
                </label>
              </form>
              <p className="hint" style={{ marginTop: 8 }}>
                For performers ThePornDB does not carry, or as an extra source next to it. The server fetches and parses the page; nothing is stored until you confirm. Each source is stored separately and never overwrites another source's values.
              </p>
              {needsPage && (
                <label
                  style={{
                    marginTop: 12,
                    display: 'block',
                    padding: pageDrag ? 10 : 0,
                    border: pageDrag ? '2px dashed var(--accent, #6ea8fe)' : '2px dashed transparent',
                    borderRadius: 8,
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setPageDrag(true);
                  }}
                  onDragLeave={() => setPageDrag(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setPageDrag(false);
                    const file = e.dataTransfer.files?.[0];
                    if (file && !busy) void previewSavedPage(file);
                  }}
                >
                  <span className="label">Saved {sourceNameOf(linkSource)} page (.html or .mhtml)</span>
                  <input
                    type="file"
                    accept=".html,.htm,.mhtml,.mht,text/html,multipart/related"
                    disabled={busy}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) void previewSavedPage(file);
                    }}
                  />
                  <span className="hint" style={{ display: 'block', marginTop: 4 }}>
                    {sourceNameOf(linkSource)} only answers a real browser, so this one file is still uploaded by hand: open the profile in your browser, save the page as .mhtml or a complete page (Chrome: menu → Save page / Download page), then drop the saved file here or choose it above.
                  </span>
                </label>
              )}
              {tnCandidate && (
                <button
                  type="button"
                  className="btn secondary"
                  style={{ display: 'flex', alignItems: 'center', gap: 12, textAlign: 'left', width: '100%', marginTop: 12 }}
                  onClick={() => setTnPicked(tnCandidate)}
                >
                  {tnCandidate.image_url && <img src={previewImg(tnCandidate.image_url)} alt="" style={{ width: 44, height: 44, objectFit: 'cover', borderRadius: 8 }} onError={(e) => (e.currentTarget.style.display = 'none')} />}
                  <span className="grow">
                    <b>{tnCandidate.name}</b>
                    <br />
                    <span className="muted" style={{ fontSize: 12 }}>
                      {[tnCandidate.extras.born_text ? `Born ${tnCandidate.extras.born_text}` : tnCandidate.born ? `Born ${tnCandidate.born}` : null, tnCandidate.birthplace, tnCandidate.aliases.length ? `aka ${tnCandidate.aliases.slice(0, 6).join(', ')}` : null]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    {tnCandidate.bio && (
                      <span className="muted" style={{ fontSize: 12, display: 'block' }}>
                        {tnCandidate.bio.length > 160 ? tnCandidate.bio.slice(0, 160) + '…' : tnCandidate.bio}
                      </span>
                    )}
                  </span>
                </button>
              )}
            </>
          )}
          {error && <div className="hint" style={{ marginTop: 10 }}>{error}</div>}
          <div style={{ marginTop: 20, borderTop: '1px solid var(--border, #333)', paddingTop: 12 }}>
            <span className="label">Enrich from a shared TheNude favourites list</span>
            <p className="hint" style={{ marginTop: 4 }}>
              A shared favourites list carries exact birth dates for many models. This only fills empty fields on performer links that already exist, and upgrades a
              partial birth date when month and year agree — it never creates profiles and never overwrites a stored value.
            </p>
            <div className="row" style={{ marginTop: 8 }}>
              <input value={favUrl} onChange={(e) => { setFavUrl(e.target.value); setFavSummary(null); setFavApplied(false); }} placeholder="https://www.thenude.com/index.php?page=favourites&action=shared&member_id=…" />
              <button type="button" className="btn secondary" disabled={busy || !favUrl.trim()} onClick={previewFavourites}>
                {busy ? 'Working…' : 'Preview enrichment'}
              </button>
            </div>
            {favSummary && (
              <div style={{ marginTop: 10 }}>
                <div className="muted" style={{ fontSize: 13 }}>
                  {favSummary.rows} rows · {favSummary.matched} matched · {favSummary.filled} to fill · {favSummary.upgraded} partial dates to upgrade · {favSummary.conflicts} conflicts (kept
                  as stored) · {favSummary.unmatched} unmatched
                </div>
                {favChanges.length > 0 && (
                  <div className="stack" style={{ gap: 4, marginTop: 8 }}>
                    {favChanges.map((ch) => (
                      <div key={ch.creator_id} style={{ fontSize: 12 }}>
                        <b>{ch.name}</b> — {ch.actions.join('; ')}
                      </div>
                    ))}
                  </div>
                )}
                {!favApplied ? (
                  <div className="row" style={{ marginTop: 10 }}>
                    <button type="button" className="btn" disabled={busy} onClick={applyFavourites}>
                      {busy ? 'Applying…' : 'Apply enrichment'}
                    </button>
                  </div>
                ) : (
                  <div className="hint" style={{ marginTop: 8 }}>Enrichment applied.</div>
                )}
              </div>
            )}
          </div>
          <div className="modal-actions">
            <button type="button" className="btn secondary" onClick={onClose}>
              Cancel
            </button>
          </div>
        </>
      ) : picked ? (
        <>
          <div className="row" style={{ alignItems: 'flex-start', gap: 12 }}>
            {picked.image_url && <img src={previewImg(picked.image_url)} alt="" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 10 }} onError={(e) => (e.currentTarget.style.display = 'none')} />}
            <div className="grow">
              <div>
                <b>{picked.name}</b>
                {picked.rating != null && <span className="muted"> ★ {picked.rating.toFixed(1)}</span>}
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                {[picked.born ? `Born ${picked.born}` : null, picked.nationality].filter(Boolean).join(' · ')}
              </div>
              {picked.bio && (
                <div className="caption" style={{ marginTop: 4 }}>
                  {picked.bio.length > 400 ? picked.bio.slice(0, 400) + '…' : picked.bio}
                </div>
              )}
            </div>
          </div>
          <p className="hint" style={{ marginTop: 12 }}>
            Link this performer to @{c.handle}? The metadata is stored on the profile. Fields the profile already has (name, bio,
            picture) are kept — only empty ones are filled from ThePornDB.
          </p>
          {error && <div className="hint" style={{ marginTop: 8 }}>{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn secondary" onClick={() => setPicked(null)}>
              Back
            </button>
            <button type="button" className="btn" disabled={busy} onClick={attach}>
              {busy ? 'Linking…' : 'Link performer'}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="row" style={{ alignItems: 'flex-start', gap: 12 }}>
            {tnPicked!.image_url && <img src={previewImg(tnPicked!.image_url)} alt="" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 10 }} onError={(e) => (e.currentTarget.style.display = 'none')} />}
            <div className="grow">
              <div>
                <b>{tnPicked!.name}</b>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                {[tnPicked!.extras.born_text ? `Born ${tnPicked!.extras.born_text}` : tnPicked!.born ? `Born ${tnPicked!.born}` : null, tnPicked!.birthplace, tnPicked!.extras.measurements, tnPicked!.extras.height]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
              {tnPicked!.bio && (
                <div className="caption" style={{ marginTop: 4 }}>
                  {tnPicked!.bio.length > 400 ? tnPicked!.bio.slice(0, 400) + '…' : tnPicked!.bio}
                </div>
              )}
            </div>
          </div>
          <p className="hint" style={{ marginTop: 12 }}>
            Link this performer to @{c.handle}? The metadata is stored on the profile. Fields the profile already has (name, bio,
            picture) are kept — only empty ones are filled from {sourceNameOf(linkSource)}.
          </p>
          {error && <div className="hint" style={{ marginTop: 8 }}>{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn secondary" onClick={() => setTnPicked(null)}>
              Back
            </button>
            <button type="button" className="btn" disabled={busy} onClick={attachThenude}>
              {busy ? 'Linking…' : 'Link performer'}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
