import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { del, get, patch, post, upload, type Tile } from '../api';
import { Grid } from '../components/Grid';
import { Icon } from '../icons';
import { Avatar, Modal, Switch, errorText, useConfirm, useInfinite, usePageTitle, useSession, useToast } from '../ui';

interface PerformerMeta {
  tpdb_id: string;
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
}

interface Creator {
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
  post_count: number;
  follower_count: number;
  following: boolean;
  ig_handle: string | null;
  tiktok_handle: string | null;
  ig_autopoll: boolean;
  tiktok_autopoll: boolean;
  last_sync_at?: number | null;
  last_sync_result?: string | null;
  can_manage: boolean;
  performer?: PerformerMeta | null;
}

export function Person() {
  const { handle = '' } = useParams();
  const [c, setC] = useState<Creator | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [bust, setBust] = useState(0);
  const [syncing, setSyncing] = useState('');
  const [selecting, setSelecting] = useState(false);
  const [performerOpen, setPerformerOpen] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const grid = useInfinite<Tile>(`/api/creators/${encodeURIComponent(handle)}/posts`);
  const nav = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const { can } = useSession();
  usePageTitle(c ? c.display_name || c.handle : handle);

  const load = useCallback(async () => {
    try {
      setC(await get<Creator>(`/api/creators/${encodeURIComponent(handle)}`));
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

  const unlinkPerformer = async () => {
    if (!c.performer) return;
    const ok = await confirm({
      title: `Remove the performer link?`,
      body: `${c.performer.name} (ThePornDB) will no longer be linked to @${c.handle}. The profile's own name, bio and picture stay as they are.`,
      confirmLabel: 'Remove link',
      danger: true,
    });
    if (!ok) return;
    try {
      await del(`/api/creators/${c.id}/performer`);
      toast({ text: 'Performer link removed' });
      void load();
    } catch (err) {
      toast({ text: errorText(err), error: true });
    }
  };

  const toggleSelect = (id: number) => setSelected((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));

  const stack = async () => {
    if (selected.length < 2) return;
    const [into, ...from] = selected;
    const ok = await confirm({
      title: 'Stack these posts?',
      body: `${from.length} post(s) will be merged into the first selected post: their media is appended to it in order and the emptied posts are hidden (soft delete).`,
      confirmLabel: 'Stack selected',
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

  return (
    <div className="page">
      {c.has_banner && <img className="banner" src={`${c.banner}?v=${bust}`} alt="" />}
      <div className={`profile-head${c.has_banner ? '' : ' no-banner'}`}>
        <Avatar src={`${c.avatar}?v=${bust}`} size={96} />
        <div className="grow" />
        <div className="row wrap" style={{ justifyContent: 'flex-end' }}>
          <button className={`btn small${c.following ? ' secondary' : ''}`} onClick={follow}>
            {c.following ? 'Following' : 'Follow'}
          </button>
          <button className="btn secondary small" onClick={() => setEditing(true)}>
            <Icon name="edit" style={{ width: 16, height: 16 }} /> Edit
          </button>
        </div>
      </div>
      <div className="profile-meta">
        <h2>
          {c.display_name || c.handle} {c.adult && <span className="pill adult">18+</span>}
        </h2>
        <div className="muted">
          @{c.handle}
          {c.aliases.length > 0 && <> · also {c.aliases.join(', ')}</>}
        </div>
        <div className="profile-stats">
          <span>
            <b>{c.post_count}</b> posts
          </span>
          <span>
            <b>{c.follower_count}</b> followers
          </span>
        </div>
        {c.bio && <div className="caption">{c.bio}</div>}
        {c.links.length > 0 && (
          <div className="links">
            {c.links.map((l) => (
              <a key={l.url} href={l.url} target="_blank" rel="noreferrer noopener">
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
        {c.performer && (
          <div className="row" style={{ marginTop: 12, alignItems: 'flex-start', gap: 12 }}>
            {c.performer.image_url && <img src={c.performer.image_url} alt="" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 10 }} />}
            <div className="grow">
              <div>
                <b>{c.performer.name}</b>
                {c.performer.rating != null && <span className="muted"> ★ {c.performer.rating.toFixed(1)}</span>}
                <span className="pill adult" style={{ marginLeft: 8 }}>ThePornDB</span>
              </div>
              {(c.performer.born || c.performer.nationality || c.performer.birthplace) && (
                <div className="muted" style={{ fontSize: 12 }}>
                  {[c.performer.born ? `Born ${c.performer.born}` : null, c.performer.birthplace, c.performer.nationality].filter(Boolean).join(' · ')}
                </div>
              )}
              {c.performer.aliases.length > 0 && <div className="muted" style={{ fontSize: 12 }}>Also known as {c.performer.aliases.join(', ')}</div>}
              {c.performer.bio && (
                <div className="caption" style={{ marginTop: 4 }}>
                  {c.performer.bio.length > 400 ? c.performer.bio.slice(0, 400) + '…' : c.performer.bio}
                </div>
              )}
              <div style={{ marginTop: 4 }}>
                <a href={c.performer.url} target="_blank" rel="noreferrer noopener">
                  View on ThePornDB
                </a>
              </div>
            </div>
          </div>
        )}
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
      </div>
      {can('profiles') && (
        <div className="row wrap" style={{ margin: '8px 0' }}>
          <button
            className="btn secondary small"
            onClick={() => {
              setSelecting(!selecting);
              setSelected([]);
            }}
          >
            {selecting ? 'Cancel selection' : 'Select posts'}
          </button>
          {selecting && (
            <button className="btn small" disabled={selected.length < 2} onClick={stack}>
              Stack selected{selected.length > 0 ? ` (${selected.length})` : ''}
            </button>
          )}
          {selecting && selected.length > 0 && <span className="hint">The first selected post becomes the stack.</span>}
          {c.adult &&
            (c.performer ? (
              <button className="btn secondary small" onClick={unlinkPerformer}>
                Remove performer link
              </button>
            ) : (
              <button className="btn secondary small" onClick={() => setPerformerOpen(true)}>
                Add performer metadata
              </button>
            ))}
        </div>
      )}
      <Grid {...grid} empty="No posts yet." selecting={selecting} selected={new Set(selected)} onToggle={toggleSelect} />
      {performerOpen && (
        <PerformerDialog
          c={c}
          onClose={() => setPerformerOpen(false)}
          onDone={() => {
            setPerformerOpen(false);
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
    if (c.can_manage) Object.assign(body, { ig_handle: f.ig_handle, tiktok_handle: f.tiktok_handle, ig_autopoll: f.ig_autopoll, tiktok_autopoll: f.tiktok_autopoll, adult: f.adult });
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
          <span className="label">Aliases</span>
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

/**
 * Search ThePornDB for a performer and link the pick to this 18+ profile.
 * Nothing is applied from the search alone: a candidate is chosen by hand
 * and confirmed, then the server stores the metadata. When TPDB has no API
 * key configured the server's answer says so, and the dialog shows it.
 */
function PerformerDialog({ c, onClose, onDone }: { c: Creator; onClose: () => void; onDone: () => void }) {
  const [q, setQ] = useState(c.display_name && c.display_name !== c.handle ? c.display_name : c.handle);
  const [results, setResults] = useState<PerformerMeta[] | null>(null);
  const [picked, setPicked] = useState<PerformerMeta | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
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

  return (
    <Modal title={`Performer metadata for @${c.handle}`} onClose={onClose} wide>
      {!picked ? (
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
          {error && <div className="hint" style={{ marginTop: 10 }}>{error}</div>}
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
                  {r.image_url && <img src={r.image_url} alt="" style={{ width: 44, height: 44, objectFit: 'cover', borderRadius: 8 }} />}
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
          <div className="modal-actions">
            <button type="button" className="btn secondary" onClick={onClose}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="row" style={{ alignItems: 'flex-start', gap: 12 }}>
            {picked.image_url && <img src={picked.image_url} alt="" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 10 }} />}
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
      )}
    </Modal>
  );
}
