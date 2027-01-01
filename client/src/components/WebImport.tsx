import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { get, post } from '../api';
import { Avatar, errorText, useToast } from '../ui';

interface CreatorBrief {
  id: number;
  handle: string;
  display_name: string;
  adult: boolean;
}
interface ImportPerformer {
  id: string;
  name: string;
  linked_creator: CreatorBrief | null;
  suggestions: CreatorBrief[];
}
export interface WebImportPreview {
  source: string;
  label: string;
  page: { url: string; title: string; image_count: number; images: string[]; video: { quality: string | null; bytes: number | null; poster: string | null } | null };
  performers: ImportPerformer[];
  anchor_creator: CreatorBrief | null;
  already_post_id: number | null;
}

const previewImg = (url: string): string => `/api/performers/img?u=${encodeURIComponent(url)}`;

/** Where the set lands, picked in the preview; nothing is automatic. */
type Target =
  | { kind: 'performer'; performer: ImportPerformer }
  | { kind: 'creator'; creator: CreatorBrief; performerId?: string }
  | { kind: 'new' };

/**
 * Import a picture set from a pasted set or video page (BabesAndStars,
 * IAmXXX, EroticBeauties, Eporner, AuntMia, PornPics, EuroPornstar,
 * MetArt Magazine, EuroBabeIndex, MetArt, PornTeenGirl or Pornhub): the server parses
 * the page, a preview names the set and its performers, and only the
 * confirm saves anything -- the set's pictures, or the video, become one
 * post on the performer's profile, which is found by its link on that
 * source or created from the page. With an anchor (started from a
 * profile), the set lands on that profile. A page that names no performer
 * asks the editor to pick the profile by hand; profiles a name matches
 * are suggestions, never a silent match.
 */
export function WebImportForm({ anchor, onDone }: { anchor?: { id: number; handle: string }; onDone?: (postId: number) => void }) {
  const [url, setUrl] = useState('');
  const [preview, setPreview] = useState<WebImportPreview | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [anchorPerformer, setAnchorPerformer] = useState<string>('');
  const [newName, setNewName] = useState('');
  const [newHandle, setNewHandle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nav = useNavigate();
  const toast = useToast();
  // A creator target that came from the search row rather than a suggestion.
  const suggestionIds = new Set((preview?.performers ?? []).flatMap((p) => p.suggestions.map((s) => s.id)));
  const otherPicked = target?.kind === 'creator' && !suggestionIds.has(target.creator.id) ? target.creator : null;

  const runPreview = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setPreview(null);
    setTarget(null);
    try {
      const r = await post<WebImportPreview>('/api/web-import/preview', { url: url.trim(), creator_id: anchor?.id });
      setPreview(r);
      if (!anchor) {
        const first = r.performers[0];
        if (first) setTarget({ kind: 'performer', performer: first });
      } else {
        // The profile this was started from is one of the page's
        // performers when it is linked to one, or carries her slug.
        const mine = r.performers.find((p) => p.linked_creator?.id === anchor.id) ?? r.performers.find((p) => p.id === anchor.handle);
        setAnchorPerformer(mine?.id ?? '');
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!preview) return;
    setBusy(true);
    setError('');
    try {
      const body: Record<string, unknown> = { url: url.trim() };
      if (anchor) {
        body.creator_id = anchor.id;
        if (anchorPerformer) body.performer_id = anchorPerformer;
      } else if (target?.kind === 'performer') {
        body.performer_id = target.performer.id;
      } else if (target?.kind === 'creator') {
        body.creator_id = target.creator.id;
        if (target.performerId) body.performer_id = target.performerId;
      } else if (target?.kind === 'new') {
        const made = await post<{ id: number }>('/api/creators', { handle: newHandle.trim().toLowerCase().replace(/^@/, ''), display_name: newName.trim(), adult: true });
        body.creator_id = made.id;
        // A fresh profile made for the page's one named performer is hers:
        // the confirm registers her link on it.
        if (preview.performers.length === 1 && !preview.performers[0].linked_creator) body.performer_id = preview.performers[0].id;
      } else {
        setError('Pick the profile the set belongs to first.');
        setBusy(false);
        return;
      }
      const r = await post<{ already: boolean; post_id: number; creator?: CreatorBrief; creator_created?: boolean; fetched?: number; total?: number }>(
        '/api/web-import/confirm',
        body,
      );
      toast({
        text: r.already
          ? preview.page.video
            ? 'That video is already imported'
            : 'That picture set is already imported'
          : preview.page.video
            ? `Imported the video as one post${r.creator_created && r.creator ? ` on the new profile @${r.creator.handle}` : ''}`
            : `Imported ${r.fetched} of ${r.total} pictures as one post${r.creator_created && r.creator ? ` on the new profile @${r.creator.handle}` : ''}`,
      });
      onDone?.(r.post_id);
      nav(`/p/${r.post_id}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <form onSubmit={runPreview}>
        <label>
          <span className="label">Picture set or video page (BabesAndStars, IAmXXX, EroticBeauties, Eporner, AuntMia, PornPics, EuroPornstar, MetArt Magazine, EuroBabeIndex, MetArt, PornTeenGirl, Pornhub)</span>
          <div className="row">
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.babesandstars.com/k/kristina-fey/jjlr/" autoFocus />
            <button className="btn" disabled={busy || !url.trim()}>
              {busy && !preview ? 'Fetching…' : 'Fetch preview'}
            </button>
          </div>
        </label>
      </form>
      <p className="hint" style={{ marginTop: 8 }}>
        The server fetches and parses the page; nothing is stored until you confirm. The pictures — or the video — become one post on the performer's
        profile — found by her link on that source, or created from the page when she has none.
      </p>
      {error && (
        <p className="error" style={{ marginTop: 8 }}>
          {error}
        </p>
      )}
      {preview && (
        <div style={{ marginTop: 12 }}>
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <span className="badge">{preview.label}</span>
            <b>{preview.page.title}</b>
          </div>
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            {preview.page.video
              ? `Video${preview.page.video.quality ? ` · ${preview.page.video.quality}p` : ''}${preview.page.video.bytes ? ` · ${Math.round(preview.page.video.bytes / 1_000_000)} MB` : ''} · `
              : `${preview.page.image_count} pictures · `}
            <a href={preview.page.url} target="_blank" rel="noreferrer">
              the page
            </a>
          </div>
          {preview.page.images.length > 0 && (
            <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
              {preview.page.images.map((u) => (
                <img key={u} src={previewImg(u)} alt="" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 8 }} onError={(e) => (e.currentTarget.style.display = 'none')} />
              ))}
            </div>
          )}
          {preview.already_post_id != null ? (
            <div style={{ marginTop: 12 }}>
              <p className="muted">This set is already imported.</p>
              <button type="button" className="btn" onClick={() => nav(`/p/${preview.already_post_id}`)}>
                Open the post
              </button>
            </div>
          ) : (
            <>
              {anchor ? (
                <div style={{ marginTop: 12 }}>
                  <span className="label">The set lands on this profile (@{anchor.handle})</span>
                  {preview.performers.length > 0 && (
                    <div className="stack" style={{ gap: 4 }}>
                      {preview.performers.map((p) => (
                        <label key={p.id} className="row" style={{ gap: 8 }}>
                          <input type="radio" name="wi-anchor-performer" checked={anchorPerformer === p.id} onChange={() => setAnchorPerformer(p.id)} />
                          <span>
                            This profile is <b>{p.name}</b>
                            {p.linked_creator && p.linked_creator.id !== anchor.id ? <span className="muted"> — linked to @{p.linked_creator.handle}</span> : null}
                          </span>
                        </label>
                      ))}
                      <label className="row" style={{ gap: 8 }}>
                        <input type="radio" name="wi-anchor-performer" checked={anchorPerformer === ''} onChange={() => setAnchorPerformer('')} />
                        <span>None of these — just the pictures</span>
                      </label>
                    </div>
                  )}
                </div>
              ) : (
                <div style={{ marginTop: 12 }}>
                  <span className="label">The set belongs to</span>
                  <div className="stack" style={{ gap: 4 }}>
                    {preview.performers.map((p) => (
                      <div key={p.id}>
                        <label className="row" style={{ gap: 8 }}>
                          <input
                            type="radio"
                            name="wi-target"
                            checked={target?.kind === 'performer' && target.performer.id === p.id}
                            onChange={() => setTarget({ kind: 'performer', performer: p })}
                          />
                          <span>
                            <b>{p.name}</b>{' '}
                            {p.linked_creator ? (
                              <span className="muted">— linked to @{p.linked_creator.handle}</span>
                            ) : (
                              <span className="muted">— a new profile @{p.id} will be created</span>
                            )}
                          </span>
                        </label>
                        {p.suggestions.map((s) => (
                          <label key={s.id} className="row" style={{ gap: 8, marginLeft: 24 }}>
                            <input
                              type="radio"
                              name="wi-target"
                              checked={target?.kind === 'creator' && target.creator.id === s.id}
                              onChange={() => setTarget({ kind: 'creator', creator: s, performerId: p.id })}
                            />
                            <span>
                              Onto the existing @{s.handle}
                              {s.display_name && s.display_name !== s.handle ? <span className="muted"> ({s.display_name})</span> : null}
                              <span className="muted"> — a name match, only if you pick it</span>
                            </span>
                          </label>
                        ))}
                      </div>
                    ))}
                    <CreatorPickRow selected={otherPicked} onPick={(creator) => setTarget({ kind: 'creator', creator })} />
                    <label className="row" style={{ gap: 8 }}>
                      <input type="radio" name="wi-target" checked={target?.kind === 'new'} onChange={() => setTarget({ kind: 'new' })} />
                      <span>Create a new profile…</span>
                    </label>
                    {target?.kind === 'new' && (
                      <div className="row wrap" style={{ gap: 8, marginLeft: 24 }}>
                        <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Display name" aria-label="New profile display name" />
                        <input value={newHandle} onChange={(e) => setNewHandle(e.target.value)} placeholder="handle" aria-label="New profile handle" />
                      </div>
                    )}
                  </div>
                  {preview.performers.length === 0 && <p className="hint">This page names no performer, so the profile is picked by hand — it is never guessed from the title.</p>}
                </div>
              )}
              <div className="row" style={{ marginTop: 12 }}>
                <button type="button" className="btn" disabled={busy} onClick={() => void confirm()}>
                  {busy ? 'Importing…' : 'Import the set'}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Search-and-pick one existing creator as the import target. */
function CreatorPickRow({ selected, onPick }: { selected: CreatorBrief | null; onPick: (c: CreatorBrief) => void }) {
  const [q, setQ] = useState('');
  const [items, setItems] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<CreatorBrief | null>(null);
  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    get(`/api/creators?q=${encodeURIComponent(q)}`, ctrl.signal)
      .then((r) => setItems(r.items.slice(0, 8)))
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [q, open]);
  return (
    <div>
      <label className="row" style={{ gap: 8 }}>
        <input
          type="radio"
          name="wi-target"
          checked={!!selected}
          onChange={() => {
            if (picked) onPick(picked);
          }}
        />
        <span>Onto another existing profile…{selected ? ` (@${selected.handle})` : ''}</span>
      </label>
      <div className="mention-wrap" style={{ marginLeft: 24, marginTop: 4 }}>
        <input
          value={q}
          placeholder="Search creators"
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
          }}
          aria-label="Search creators"
        />
        {open && items.length > 0 && (
          <div className="mention-list">
            {items.map((c) => (
              <button
                key={c.id}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  const brief: CreatorBrief = { id: c.id, handle: c.handle, display_name: c.display_name, adult: !!c.adult };
                  setPicked(brief);
                  setQ(`@${c.handle}`);
                  setOpen(false);
                  onPick(brief);
                }}
              >
                <Avatar src={c.avatar} size={26} /> <b>{c.handle}</b> <span className="muted">{c.display_name}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
