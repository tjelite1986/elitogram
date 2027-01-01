import { useEffect, useState } from 'react';
import { del, get, post as apiPost, type Media, type Post } from '../api';
import { Icon } from '../icons';
import { Modal, errorText, outLink, useToast } from '../ui';

interface CollectionRow {
  id: number;
  name: string;
  count: number;
}

/** The post's URL as an absolute link, for copy and share. */
function postUrl(post: Post): string {
  return new URL(`/p/${post.id}`, location.origin).href;
}

/** A sensible download filename for a media item: elitogram-<post>-<media>.<ext>. */
function downloadName(post: Post, media: Media): string {
  const ext = (media.mime.split('/')[1] ?? '').replace('jpeg', 'jpg') || 'bin';
  return `elitogram-${post.id}-${media.id}.${ext}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * The viewer's overflow (⋯) menu: save to a collection, copy link, share,
 * download the shown file, and open the source. One component shared by
 * PostPage, its lightbox and the feed viewer, so the actions behave the
 * same everywhere. `media` is the item currently on screen; the download
 * follows it, not the post's first item.
 */
export function PostActionsButton({
  post,
  media,
  className = 'icon-btn',
}: {
  post: Post;
  media: Media | undefined;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className={className} onClick={() => setOpen(true)} aria-label="Post actions" title="Post actions">
        <Icon name="more" />
      </button>
      {open && media && <PostActionsMenu post={post} media={media} onClose={() => setOpen(false)} />}
    </>
  );
}

function PostActionsMenu({ post, media, onClose }: { post: Post; media: Media; onClose: () => void }) {
  const [picking, setPicking] = useState(false);
  const toast = useToast();

  const copyLink = async () => {
    if (await copyText(postUrl(post))) toast({ text: 'Link copied' });
    else toast({ text: 'Could not copy the link', error: true });
    onClose();
  };

  const share = async () => {
    const url = postUrl(post);
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ url, title: document.title });
      } catch {
        /* The user dismissed the share sheet; nothing to report. */
      }
      onClose();
      return;
    }
    if (await copyText(url)) toast({ text: 'Link copied' });
    else toast({ text: 'Could not copy the link', error: true });
    onClose();
  };

  const download = () => {
    const a = document.createElement('a');
    a.href = media.url;
    a.download = downloadName(post, media);
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast({ text: 'Download started' });
    onClose();
  };

  if (picking) return <CollectionPicker post={post} onBack={() => setPicking(false)} onClose={onClose} />;

  return (
    <Modal title="Post actions" onClose={onClose}>
      <div className="stack">
        <button className="btn ghost menu-row" onClick={() => setPicking(true)}>
          <Icon name="bookmark" /> Save to a collection
        </button>
        <button className="btn ghost menu-row" onClick={() => void copyLink()}>
          <Icon name="link" /> Copy link
        </button>
        <button className="btn ghost menu-row" onClick={() => void share()}>
          <Icon name="share" /> Share…
        </button>
        <button className="btn ghost menu-row" onClick={download}>
          <Icon name="download" /> Download this file
        </button>
        {post.source_url && (
          <a className="btn ghost menu-row" {...outLink(post.source_url)} onClick={onClose}>
            <Icon name="external" /> Open the source
          </a>
        )}
      </div>
      <div className="modal-actions">
        <button className="btn secondary" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}

/** The "save to" sheet: the caller's collections with this post's membership ticked. */
function CollectionPicker({ post, onBack, onClose }: { post: Post; onBack: () => void; onClose: () => void }) {
  const [collections, setCollections] = useState<CollectionRow[] | null>(null);
  const [memberOf, setMemberOf] = useState<Set<number>>(new Set());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState('');
  const toast = useToast();

  useEffect(() => {
    let live = true;
    Promise.all([get<{ items: CollectionRow[] }>('/api/collections'), get<{ items: number[] }>(`/api/posts/${post.id}/collections`)])
      .then(([list, membership]) => {
        if (!live) return;
        setCollections(list.items);
        setMemberOf(new Set(membership.items));
      })
      .catch((err) => {
        if (live) setError(errorText(err));
      });
    return () => {
      live = false;
    };
  }, [post.id]);

  const toggle = async (c: CollectionRow) => {
    if (busy) return;
    setBusy(true);
    const member = memberOf.has(c.id);
    try {
      if (member) {
        await del(`/api/collections/${c.id}/items/${post.id}`);
        setMemberOf((prev) => {
          const next = new Set(prev);
          next.delete(c.id);
          return next;
        });
        setCollections((prev) => (prev ?? []).map((x) => (x.id === c.id ? { ...x, count: Math.max(0, x.count - 1) } : x)));
        toast({ text: `Removed from ${c.name}` });
      } else {
        await apiPost(`/api/collections/${c.id}/items`, { post_id: post.id });
        setMemberOf((prev) => new Set(prev).add(c.id));
        setCollections((prev) => (prev ?? []).map((x) => (x.id === c.id ? { ...x, count: x.count + 1 } : x)));
        toast({ text: `Saved to ${c.name}` });
      }
    } catch (err) {
      toast({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    const name = newName.trim();
    if (!name || busy) return;
    setBusy(true);
    try {
      const created = await apiPost<{ id: number; name: string }>('/api/collections', { name });
      await apiPost(`/api/collections/${created.id}/items`, { post_id: post.id });
      setCollections((prev) => [{ id: created.id, name: created.name, count: 1 }, ...(prev ?? [])]);
      setMemberOf((prev) => new Set(prev).add(created.id));
      setNewName('');
      toast({ text: `Saved to ${created.name}` });
    } catch (err) {
      toast({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Save to a collection" onClose={onClose}>
      {error && <p className="error">{error}</p>}
      {!collections && !error && <div className="loading">Loading…</div>}
      {collections && collections.length === 0 && <div className="empty">No collections yet. Create the first one below.</div>}
      <div className="stack">
        {collections?.map((c) => {
          const member = memberOf.has(c.id);
          return (
            <button key={c.id} className="btn ghost menu-row" disabled={busy} onClick={() => void toggle(c)} aria-pressed={member}>
              <Icon name="bookmark" />
              <span className="grow" style={{ textAlign: 'left' }}>
                {c.name} <span className="muted">{c.count === 1 ? '1 post' : `${c.count} posts`}</span>
              </span>
              {member && <span aria-label="Saved in this collection">✓</span>}
            </button>
          );
        })}
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <input
          className="grow"
          placeholder="New collection name"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          aria-label="New collection name"
          onKeyDown={(e) => {
            if (e.key === 'Enter') void create();
          }}
        />
        <button className="btn small" disabled={busy || !newName.trim()} onClick={() => void create()}>
          Create
        </button>
      </div>
      <div className="modal-actions">
        <button className="btn secondary" onClick={onBack}>
          Back
        </button>
        <button className="btn secondary" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  );
}
