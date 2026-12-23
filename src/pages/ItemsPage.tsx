import { useLiveQuery } from 'dexie-react-hooks';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { db } from '../app/db';
import { usePref } from '../app/prefs';
import { useCtx } from '../app/useCtx';
import { PageHeader } from '../components/PageHeader';
import { useToast } from '../components/Toast';
import { restoreItem } from '../domain/catalog';
import { storageStock } from '../domain/stock';
import { yen } from '../lib/format';
import { nameMatches } from '../lib/names';

/** 品目がこれより多いときだけ、絞り込みの欄を出す */
const SEARCH_FROM = 8;

const KIND_LABEL = { book: '本', goods: 'グッズ', set: 'セット' } as const;

// 品目の一覧(F-101、F-203)。持ち主ごとに分け、自宅などの在庫も出す
export function ItemsPage() {
  const ctx = useCtx();
  const [showArchived, setShowArchived] = useState(false);
  const [query, setQuery] = useState('');
  const [showDeleted, setShowDeleted] = useState(false);
  const toast = useToast();
  const [trackHome] = usePref('trackHome');
  const data = useLiveQuery(async () => {
    if (!ctx) return null;
    const [items, owners, storages, stock] = await Promise.all([
      db.items.where('circle_id').equals(ctx.circleId).toArray(),
      db.owners.where('circle_id').equals(ctx.circleId).toArray(),
      db.locations.where('circle_id').equals(ctx.circleId).filter((l) => l.kind === 'storage').toArray(),
      storageStock(db, ctx.circleId),
    ]);
    return { items, owners, storages, stock };
  }, [ctx?.circleId]);

  if (!data) return <main className="page" />;
  const { items, owners, storages, stock } = data;
  const atStorage = (id: string) => storages.reduce((a, l) => a + (stock.get(`${id}|${l.id}`) ?? 0), 0);
  const groups = [...owners].sort((a, b) => Number(b.is_self) - Number(a.is_self));
  const live = items.filter((i) => !i.deleted_at);
  const deleted = items.filter((i) => i.deleted_at);
  const archivedCount = live.filter((i) => i.archived_at).length;
  const activeStorages = storages.filter((l) => !l.archived_at);
  // 絞り込んでいるあいだは、アーカイブ済みも探す
  const searching = query.trim() !== '';
  const shown = live.filter((i) => (searching ? nameMatches(i.name, query) : showArchived || !i.archived_at));

  return (
    <main className="page">
      <PageHeader title="品目" right={<Link className="sbtn acc" to="/items/new">品目を追加</Link>} />
      {trackHome && <Link className="card row-link" to="/stocktake">
        <span><b>棚卸し</b><small>{activeStorages.length > 1 ? '保管場所' : activeStorages[0]?.name ?? '自宅'}の在庫を数えて、実際の数に合わせる(通販で発送した分など)</small></span>
        <span className="go-label">数える</span>
      </Link>}
      {trackHome && activeStorages.length > 1 && (
        <Link className="card row-link" to="/items/move">
          <span><b>在庫を移す</b><small>保管場所どうしで在庫を動かす({activeStorages.map((l) => l.name).join('・')})</small></span>
          <span className="go-label">移す</span>
        </Link>
      )}

      {live.length === 0 && (
        <div className="card">
          <p>まだ品目がありません。頒布する本やグッズを登録してください。</p>
          <Link className="btn primary center" to="/items/new">品目を追加</Link>
        </div>
      )}

      {live.length > SEARCH_FROM && (
        <input
          type="search" className="search-in" aria-label="品目を名前で探す" placeholder="名前で探す" enterKeyHint="search"
          value={query} onChange={(e) => setQuery(e.target.value)}
        />
      )}
      {searching && shown.length === 0 && <div className="card"><p className="note">「{query.trim()}」に合う品目はありません。</p></div>}

      {groups.map((o) => {
        const mine = shown.filter((i) => i.owner_id === o.id);
        if (mine.length === 0) return null;
        return (
          <section key={o.id} className="group">
            <h3 className="section">{o.is_self ? '自分の頒布物' : `受託: ${o.name}(手数料 ${Math.round(o.default_fee_rate * 100)}%)`}<small className="k"> {mine.length}品目</small></h3>
            <ul className="card item-list">
              {mine.map((i) => (
                <li key={i.id}>
                  <Link className={`item-row${i.archived_at ? ' archived' : ''}`} to={`/items/${i.id}`}>
                    {i.cover && <img className="list-cover" src={i.cover} alt="" />}
                    <span className="grow">
                      <b>{i.name}</b>
                      <small>{KIND_LABEL[i.kind]}・{yen(i.price)}{i.archived_at ? '・アーカイブ済み' : ''}</small>
                    </span>
                    {trackHome && o.is_self && i.kind !== 'set' && (
                      !i.archived_at && atStorage(i.id) <= i.low_threshold
                        ? <span className="low-tag num">保管 {atStorage(i.id)}・残りわずか</span>
                        : <span className="k num">保管 {atStorage(i.id)}</span>
                    )}
                    <span className="go-label" aria-hidden="true">›</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        );
      })}

      {archivedCount > 0 && !searching && (
        <button className="link-btn" onClick={() => setShowArchived((v) => !v)}>
          {showArchived ? 'アーカイブ済みを隠す' : `アーカイブ済みも表示(${archivedCount}件)`}
        </button>
      )}

      {deleted.length > 0 && (
        <>
          <button className="link-btn" onClick={() => setShowDeleted((v) => !v)}>
            {showDeleted ? '削除した品目を隠す' : `削除した品目(${deleted.length}件)`}
          </button>
          {showDeleted && (
            <div className="card">
              {deleted.map((i) => (
                <div className="rowx" key={i.id}>
                  <span>{i.name}<small className="k"> {yen(i.price)}</small></span>
                  <button className="sbtn" onClick={async () => { await restoreItem(db, i.id); toast(`${i.name} を元に戻しました`); }}>元に戻す</button>
                </div>
              ))}
              <p className="note">削除した品目は、一覧・イベントの準備・分析に出なくなります。売った記録は残っているので、元に戻せます。</p>
            </div>
          )}
        </>
      )}
    </main>
  );
}
