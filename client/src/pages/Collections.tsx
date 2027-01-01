import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { del, get, patch, post as apiPost, type Tile } from '../api';
import { Grid } from '../components/Grid';
import { Icon } from '../icons';
import { Modal, errorText, useConfirm, useInfinite, usePageTitle, useToast } from '../ui';

interface CollectionRow {
  id: number;
  name: string;
  created_at: number;
  updated_at: number;
  count: number;
  cover: Tile | null;
}

const NO_SELECTION = new Set<number>();

export function Collections() {
  usePageTitle('Collections');
  const [items, setItems] = useState<CollectionRow[] | null>(null);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const toast = useToast();

  const load = useCallback(async () => {
    try {
      setItems((await get<{ items: CollectionRow[] }>('/api/collections')).items);
    } catch (err) {
      setError(errorText(err));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="page">
      <div className="row" style={{ margin: '16px 16px 12px' }}>
        <h1 className="grow" style={{ margin: 0 }}>
          Collections
        </h1>
        <button className="btn small" onClick={() => setCreating(true)}>
          <Icon name="plus" /> New collection
        </button>
      </div>
      {error && <div className="empty">{error}</div>}
      {!items && !error && <div className="loading">Loading…</div>}
      {items && items.length === 0 && <div className="empty">No collections yet. Save a post to start one.</div>}
      <div className="collection-grid">
        {items?.map((c) => (
          <Link key={c.id} to={`/collections/${c.id}`} className="collection-card">
            {c.cover ? (
              <img src={c.cover.thumb} alt="" loading="lazy" />
            ) : (
              <div className="collection-cover-empty">
                <Icon name="bookmark" />
              </div>
            )}
            <span className="collection-meta">
              <b>{c.name}</b>
              <span className="muted">{c.count === 1 ? '1 post' : `${c.count} posts`}</span>
            </span>
          </Link>
        ))}
      </div>
      {creating && (
        <NewCollectionDialog
          onClose={() => setCreating(false)}
          onCreated={(c) => {
            setCreating(false);
            setItems((prev) => [c, ...(prev ?? [])]);
            toast({ text: `Collection “${c.name}” created` });
          }}
        />
      )}
    </div>
  );
}

function NewCollectionDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (c: CollectionRow) => void }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const created = await apiPost<{ id: number; name: string }>('/api/collections', { name: trimmed });
      onCreated({ id: created.id, name: created.name, created_at: Date.now(), updated_at: Date.now(), count: 0, cover: null });
    } catch (err) {
      toast({ text: errorText(err), error: true });
      setBusy(false);
    }
  };
  return (
    <Modal title="New collection" onClose={onClose}>
      <input
        placeholder="Collection name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        autoFocus
        aria-label="Collection name"
        onKeyDown={(e) => {
          if (e.key === 'Enter') void create();
        }}
      />
      <div className="modal-actions">
        <button className="btn secondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btn" disabled={busy || !name.trim()} onClick={() => void create()}>
          Create
        </button>
      </div>
    </Modal>
  );
}

export function CollectionDetail() {
  const { id } = useParams();
  // Remount per collection so no state can leak from one collection to the next.
  return <CollectionView key={id} id={Number(id)} />;
}

function CollectionView({ id }: { id: number }) {
  usePageTitle('Collection');
  const [collection, setCollection] = useState<CollectionRow | null>(null);
  const [missing, setMissing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [managing, setManaging] = useState(false);
  const grid = useInfinite<Tile>(`/api/collections/${id}/posts`);
  const confirm = useConfirm();
  const toast = useToast();
  const nav = useNavigate();

  useEffect(() => {
    let live = true;
    get<{ items: CollectionRow[] }>('/api/collections')
      .then((r) => {
        if (!live) return;
        const found = r.items.find((c) => c.id === id);
        if (found) setCollection(found);
        else setMissing(true);
      })
      .catch(() => {
        if (live) setMissing(true);
      });
    return () => {
      live = false;
    };
  }, [id]);

  const removeItem = async (postId: number) => {
    try {
      await del(`/api/collections/${id}/items/${postId}`);
      grid.setItems((prev) => prev.filter((t) => t.id !== postId));
      setCollection((c) => (c ? { ...c, count: Math.max(0, c.count - 1) } : c));
      toast({ text: 'Removed from the collection' });
    } catch (err) {
      toast({ text: errorText(err), error: true });
    }
  };

  const removeCollection = async () => {
    if (!collection) return;
    const ok = await confirm({
      title: `Delete collection “${collection.name}”?`,
      body: 'The collection goes away. The posts in it are not deleted.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await del(`/api/collections/${id}`);
      toast({ text: 'Collection deleted' });
      nav('/collections');
    } catch (err) {
      toast({ text: errorText(err), error: true });
    }
  };

  if (missing) return <div className="empty">Collection not found.</div>;

  return (
    <div className="page">
      <div className="row" style={{ margin: '16px 16px 12px' }}>
        <h1 className="grow" style={{ margin: 0 }}>
          {collection?.name ?? 'Collection'}
        </h1>
        {collection && <span className="muted">{collection.count === 1 ? '1 post' : `${collection.count} posts`}</span>}
      </div>
      {collection && (
        <div className="row" style={{ margin: '0 16px 12px' }}>
          <button className="btn secondary small" onClick={() => setManaging((m) => !m)}>
            {managing ? 'Done' : 'Manage'}
          </button>
          <button className="btn secondary small" onClick={() => setRenaming(true)}>
            Rename
          </button>
          <span className="grow" />
          <button className="btn secondary small" onClick={() => void removeCollection()}>
            Delete
          </button>
        </div>
      )}
      {managing && (
        <p className="muted" style={{ margin: '0 16px 12px' }}>
          Tap a post to remove it from this collection. The post itself is not deleted.
        </p>
      )}
      <Grid {...grid} empty="Nothing saved here yet." selecting={managing} selected={NO_SELECTION} onToggle={(postId) => void removeItem(postId)} />
      {renaming && collection && (
        <RenameDialog
          collection={collection}
          onClose={() => setRenaming(false)}
          onRenamed={(name) => {
            setRenaming(false);
            setCollection((c) => (c ? { ...c, name } : c));
            toast({ text: 'Collection renamed' });
          }}
        />
      )}
    </div>
  );
}

function RenameDialog({
  collection,
  onClose,
  onRenamed,
}: {
  collection: CollectionRow;
  onClose: () => void;
  onRenamed: (name: string) => void;
}) {
  const [name, setName] = useState(collection.name);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const r = await patch<{ id: number; name: string }>(`/api/collections/${collection.id}`, { name: trimmed });
      onRenamed(r.name);
    } catch (err) {
      toast({ text: errorText(err), error: true });
      setBusy(false);
    }
  };
  return (
    <Modal title="Rename collection" onClose={onClose}>
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        autoFocus
        aria-label="Collection name"
        onKeyDown={(e) => {
          if (e.key === 'Enter') void save();
        }}
      />
      <div className="modal-actions">
        <button className="btn secondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btn" disabled={busy || !name.trim()} onClick={() => void save()}>
          Save
        </button>
      </div>
    </Modal>
  );
}
