import { ItemConsign } from '../components/ConsignGlance';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { db } from '../app/db';
import { usePref } from '../app/prefs';
import { useCtx } from '../app/useCtx';
import { ConfirmButton } from '../components/ConfirmButton';
import { NumberField } from '../components/NumberField';
import { PageHeader } from '../components/PageHeader';
import { PageTabs } from '../components/PageTabs';
import { PrintPlan } from '../components/PrintPlan';
import { PrintRunRow } from '../components/PrintRunRow';
import { StockFix } from '../components/StockFix';
import { useToast } from '../components/Toast';
import type { ItemKind } from '../db/types';
import { shrinkImage } from '../lib/image';
import { addPrintRun, deleteItem, deliverableEvents, productionCost, restoreItem, saveItem, saveOwner, saveProductionCost, setItemArchived, setItemCover } from '../domain/catalog';
import { COLOR_LABEL, ITEM_COLORS, colorVar } from '../domain/colors';
import { hasConsignors } from '../domain/consign';
import { breakEvenQty } from '../domain/ledger';
import { storageStock } from '../domain/stock';
import { todayIso, yen } from '../lib/format';
import { useOnce } from '../lib/once';

const NEW_OWNER = '__new__';

// 品目の登録・編集(F-101〜104)と刷り記録(F-102)
// 別の品目に切り替わったら作り直す(前の品目の入力を残さない)
export function ItemEditPage() {
  const { itemId } = useParams();
  return <ItemForm key={itemId ?? 'new'} itemId={itemId} />;
}

function ItemForm({ itemId }: { itemId: string | undefined }) {
  const [params, setParams] = useSearchParams();
  const isNew = !itemId || itemId === 'new';
  const ctx = useCtx();
  const navigate = useNavigate();
  const toast = useToast();

  const [trackHome] = usePref('trackHome');
  const data = useLiveQuery(async () => {
    if (!ctx) return null;
    const [item, owners, items, storages, runs, comps, stock, prodCost, events] = await Promise.all([
      isNew ? undefined : db.items.get(itemId!),
      db.owners.where('circle_id').equals(ctx.circleId).toArray(),
      db.items.where('circle_id').equals(ctx.circleId).toArray(),
      db.locations.where('circle_id').equals(ctx.circleId).filter((l) => l.kind === 'storage').toArray(),
      isNew ? [] : db.print_runs.where('item_id').equals(itemId!).sortBy('edition'),
      isNew ? [] : db.set_components.where('set_item_id').equals(itemId!).toArray(),
      isNew ? new Map<string, number>() : storageStock(db, ctx.circleId),
      isNew ? 0 : productionCost(db, itemId!),
      isNew ? [] : deliverableEvents(db, ctx.circleId, todayIso()),
    ]);
    // しまった受託元は選べないようにする(この品目の今の持ち主だけは残す)
    return { item, owners: owners.filter((o) => !o.archived_at || o.id === item?.owner_id), items, storages, runs, comps, prodCost, stock, events };
  }, [ctx?.circleId, itemId]);

  const [form, setForm] = useState({ name: '', kind: 'book' as ItemKind, price: '', ownerId: '', low: '3', color: null as string | null, issuedOn: '', memo: '' });
  const [newOwner, setNewOwner] = useState({ name: '', fee: '0' });
  const [components, setComponents] = useState<Map<string, number>>(new Map());
  const [run, setRun] = useState({ qty: '', cost: '', date: '', printer: '' });
  const [runTo, setRunTo] = useState('');
  const [coverBusy, setCoverBusy] = useState(false);
  const [error, setError] = useState('');
  const [runError, setRunError] = useState('');
  const [prod, setProd] = useState<string | null>(null);
  const [prodError, setProdError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const once = useOnce();

  useEffect(() => {
    if (!data || loaded) return;
    const self = data.owners.find((o) => o.is_self);
    if (data.item) {
      setForm({ name: data.item.name, kind: data.item.kind, price: String(data.item.price), ownerId: data.item.owner_id, low: String(data.item.low_threshold), color: data.item.color ?? null, issuedOn: data.item.issued_on ?? '', memo: data.item.memo ?? '' });
    } else if (self) {
      setForm((f) => ({ ...f, ownerId: self.id }));
    }
    setLoaded(true);
  }, [data, loaded]);

  if (!ctx || !data) return <main className="page" />;
  if (!isNew && !data.item) {
    return <main className="page"><p>品目が見つかりません。</p><Link to="/items">品目の一覧に戻る</Link></main>;
  }
  const item = data.item;
  const owner = data.owners.find((o) => o.id === form.ownerId);
  const isOwn = form.ownerId !== NEW_OWNER && (owner?.is_self ?? false);
  // 受託元を登録するまで、持ち主の欄は出さない(Issue #22。受託元は設定で追加する)
  const consign = hasConsignors(data.owners);
  const candidates = data.items.filter((i) => i.kind !== 'set' && i.id !== item?.id && !i.archived_at && !i.deleted_at);
  const printCost = data.runs.reduce((a, r) => a + r.total_cost, 0);
  // 損益分岐の費用 = 印刷費 + 制作費(F-107)
  const fixedCost = printCost + data.prodCost;
  const prodValue = prod ?? (data.prodCost > 0 ? String(data.prodCost) : '');
  const printed = data.runs.reduce((a, r) => a + r.qty, 0);
  const activeStorages = data.storages.filter((l) => !l.archived_at);
  const home = activeStorages.find((l) => l.id === runTo) ?? activeStorages[0];
  // 直接搬入するイベント(F-302)。選んでいなければ保管場所に入れる
  const runEvent = runTo.startsWith('event:') ? data.events.find((e) => `event:${e.id}` === runTo) : undefined;

  async function save() {
    setError('');
    try {
      // 品目の入力に間違いがあったら、受託元も作らない(直して押し直したときに、同じ受託元が2つできないように)
      const saved = await db.transaction('rw', ['owners', 'items', 'set_components', 'outbox'], async () => {
        let ownerId = form.ownerId;
        if (ownerId === NEW_OWNER) {
          const fee = Number(newOwner.fee);
          ownerId = (await saveOwner(db, ctx!, { name: newOwner.name, feeRate: Number.isFinite(fee) ? fee / 100 : NaN })).id;
        }
        return saveItem(db, ctx!, {
          id: item?.id, name: form.name, kind: form.kind, price: Number(form.price === '' ? NaN : form.price), ownerId,
          lowThreshold: Number(form.low === '' ? NaN : form.low),
          color: form.color,
          issuedOn: form.issuedOn || null,
          memo: form.memo,
          components: [...components].filter(([, q]) => q > 0).map(([id, q]) => ({ itemId: id, qty: q })),
        });
      });
      toast(item ? '保存しました' : `${saved.name} を登録しました`);
      if (!item) navigate(`/items/${saved.id}`, { replace: true });
      else setForm((f) => ({ ...f, ownerId: saved.owner_id }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function addRun() {
    setRunError('');
    if (!item || !home) return;
    try {
      await addPrintRun(db, ctx!, {
        itemId: item.id, qty: Number(run.qty || NaN), totalCost: Number(run.cost || NaN),
        printedOn: run.date || null, printer: run.printer, toLocationId: home.id, toEventId: runEvent?.id ?? null,
      });
      setRun({ qty: '', cost: '', date: '', printer: '' });
      setRunTo('');
      toast(runEvent ? `刷り記録を追加し、${runEvent.name}の持ち込みに入れました(直接搬入)` : trackHome ? `刷り記録を追加し、${home.name}に入れました` : '刷り記録を追加しました');
    } catch (e) {
      setRunError(e instanceof Error ? e.message : String(e));
    }
  }

  async function saveProd() {
    setProdError('');
    if (!item) return;
    try {
      const amount = prodValue === '' ? 0 : Number(prodValue);
      await saveProductionCost(db, ctx!, item.id, amount);
      setProd(null);
      toast(amount > 0 ? `制作費を ${yen(amount)} にしました` : '制作費を0円にしました');
    } catch (e) {
      setProdError(e instanceof Error ? e.message : String(e));
    }
  }

  const be = item && item.kind !== 'set' ? breakEvenQty(fixedCost, item.price) : null;

  // 自分の本・グッズは、刷り記録と費用を別のタブに分ける。目安の画面から来たとき(?plan=1)は、そのタブを開く
  const hasPrint = !!item && item.kind !== 'set' && isOwn;
  const tab = hasPrint && (params.get('tab') === 'print' || (params.get('plan') === '1' && params.get('tab') !== 'info')) ? 'print' : 'info';
  const dirty = !!item && loaded && (
    form.name !== item.name || form.price !== String(item.price) || form.ownerId !== item.owner_id || form.low !== String(item.low_threshold)
    || form.color !== (item.color ?? null) || form.issuedOn !== (item.issued_on ?? '') || form.memo !== (item.memo ?? '')
  );

  return (
    <>
    <main className="page">
      <PageHeader
        title={item ? item.name : '品目を追加'} back="/items" backLabel="品目"
        below={hasPrint ? (
          <PageTabs
            label="品目の内容" current={tab} onSelect={(k) => setParams(k === 'info' ? (params.get('plan') ? { tab: 'info' } : {}) : { tab: k }, { replace: true })}
            tabs={[['info', '基本', yen(item.price)], ['print', '刷り記録と費用', printed ? `${printed}部・${yen(fixedCost)}` : '未入力']]}
          />
        ) : undefined}
      />

      <section className="prep-panel" hidden={tab !== 'info'} aria-label="基本">
      <form id="item-form" className="card form" onSubmit={(e) => { e.preventDefault(); void once(save); }}>
        <label htmlFor="item-name">品目名</label>
        <input id="item-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="新刊「夜行列車の記録」" />

        <span className="label-like">種類</span>
        <div className="chips" role="radiogroup" aria-label="種類">
          {(['book', 'goods', 'set'] as const).map((k) => (
            <button
              key={k} type="button" className="chip" role="radio" aria-checked={form.kind === k} aria-pressed={form.kind === k}
              disabled={!!item && item.kind !== k}
              onClick={() => setForm({ ...form, kind: k })}
            >
              {k === 'book' ? '本' : k === 'goods' ? 'グッズ' : 'セット'}
            </button>
          ))}
        </div>

        <label htmlFor="item-price">頒布価格(円)</label>
        <input id="item-price" inputMode="numeric" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value.replace(/\D/g, '') })} placeholder="800" />

        <span className="label-like" id="item-color-label">レジでの色(任意)</span>
        <div className="color-picks" role="radiogroup" aria-labelledby="item-color-label">
          <button type="button" role="radio" aria-checked={form.color === null} aria-pressed={form.color === null} aria-label="色なし" onClick={() => setForm({ ...form, color: null })}>なし</button>
          {ITEM_COLORS.map((c) => (
            <button
              key={c} type="button" role="radio" aria-checked={form.color === c} aria-pressed={form.color === c} aria-label={COLOR_LABEL[c]}
              style={{ '--item-color': colorVar(c) } as React.CSSProperties}
              onClick={() => setForm({ ...form, color: c })}
            />
          ))}
        </div>
        <small className="k">レジのボタンの左端に色の帯が付きます。似た品目を見分けるのに使います。</small>

        {form.kind !== 'set' && consign && (
          <>
            <label htmlFor="item-owner">持ち主</label>
            <select id="item-owner" value={form.ownerId} onChange={(e) => setForm({ ...form, ownerId: e.target.value })}>
              {data.owners.map((o) => <option key={o.id} value={o.id}>{o.is_self ? '自分' : `受託: ${o.name}`}</option>)}
              <option value={NEW_OWNER}>受託元を新しく追加…</option>
            </select>
            {item && form.ownerId !== item.owner_id && (
              <p className="warnnote">
                持ち主を付け替えると、過去のイベントのレポート・収支・精算書も、新しい持ち主で計算し直します(終了処理を済ませたイベントも含む)。
                在庫の数は変わりません。手元の数が合わなくなったら、「刷り記録と費用」の「手元の在庫」で直してください。
              </p>
            )}
            {form.ownerId === NEW_OWNER && (
              <div className="subform">
                <label htmlFor="owner-name">受託元のサークル名</label>
                <input id="owner-name" value={newOwner.name} onChange={(e) => setNewOwner({ ...newOwner, name: e.target.value })} placeholder="サークルB" />
                <label htmlFor="owner-fee">受託手数料(%)</label>
                <input id="owner-fee" inputMode="decimal" value={newOwner.fee} onChange={(e) => setNewOwner({ ...newOwner, fee: e.target.value })} />
              </div>
            )}
          </>
        )}

        {form.kind === 'set' && (
          <>
            <span className="label-like">セットの中身</span>
            {item ? (
              <ul className="plain">
                {data.comps.map((c) => (
                  <li key={c.component_item_id}>{data.items.find((i) => i.id === c.component_item_id)?.name ?? '不明な品目'} ×{c.qty}</li>
                ))}
                <li className="note">中身は作ったあとで変えられません。変えるときは新しいセットを作ってください。</li>
              </ul>
            ) : (
              <div className="comp-list">
                {candidates.length === 0 && <p className="note">先にセットに入れる品目を登録してください。</p>}
                {candidates.map((i) => (
                  <div className="rowx" key={i.id}>
                    <span>{i.name}<small className="k"> {yen(i.price)}</small></span>
                    <NumberField
                      id={`comp-${i.id}`} label={`${i.name}の数`} value={components.get(i.id) ?? 0}
                      onCommit={(v) => setComponents((m) => new Map(m).set(i.id, v))}
                    />
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        <details className="prep-more" open={!!item && (!!item.issued_on || !!item.memo)}>
        <summary>くわしい設定</summary>
        <div className="form-more">
        <label htmlFor="item-low">「残りわずか」と表示する部数</label>
        <input id="item-low" inputMode="numeric" value={form.low} onChange={(e) => setForm({ ...form, low: e.target.value.replace(/\D/g, '') })} />

        <label htmlFor="item-issued">発行日<small className="k">(任意)</small></label>
        <input id="item-issued" type="date" value={form.issuedOn} onChange={(e) => setForm({ ...form, issuedOn: e.target.value })} />
        <label htmlFor="item-memo">メモ<small className="k">(任意。判型・ページ数・印刷所など)</small></label>
        <textarea id="item-memo" rows={2} maxLength={2000} value={form.memo} onChange={(e) => setForm({ ...form, memo: e.target.value })} />

        </div>
        </details>

        {error && <p className="error">{error}</p>}
        {!item && <button className="btn primary">登録する</button>}
      </form>

      {item && (
        <>
          <h3 className="section">表紙画像</h3>
          <div className="card cover-card">
            {item.cover ? <img className="cover-preview" src={item.cover} alt={`${item.name}の表紙`} /> : <span className="k">まだありません。レジのボタンと品目の一覧に小さく出ます。</span>}
            <div className="cover-actions">
              <label className="sbtn acc file-btn">
                {item.cover ? '入れ替える' : '写真を選ぶ'}
                <input
                  type="file" accept="image/*" disabled={coverBusy}
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (!f) return;
                    setCoverBusy(true);
                    try {
                      await setItemCover(db, item.id, await shrinkImage(f));
                      toast('表紙画像を入れました');
                    } catch (err) {
                      toast(err instanceof Error ? err.message : String(err));
                    } finally {
                      setCoverBusy(false);
                    }
                  }}
                />
              </label>
              {item.cover && (
                <button className="link-btn small-link" onClick={async () => { await setItemCover(db, item.id, null); toast('表紙画像を消しました'); }}>消す</button>
              )}
            </div>
            <small className="k">端末の中で小さくしてから保存し、ほかの端末にも同期します(電波がなくても出ます)。自分の作品の画像を入れてください。</small>
          </div>
        </>
      )}

      </section>

      {hasPrint && (
        <section className="prep-panel" hidden={tab !== 'print'} aria-label="刷り記録と費用">
          <h3 className="section">手元の在庫</h3>
          <StockFix
            ctx={ctx} itemId={item.id} itemName={item.name}
            rows={data.storages
              .map((loc) => ({ loc, qty: data.stock.get(`${item.id}|${loc.id}`) ?? 0 }))
              .filter((r) => !r.loc.archived_at || r.qty !== 0)}
          />
          <ItemConsign circleId={ctx.circleId} itemId={item.id} />

          <h3 className="section">刷り記録</h3>
          <div className="card">
            {data.runs.length === 0 && <span className="k">まだありません。刷った部数と印刷費を入れると、損益分岐が出せます。</span>}
            {data.runs.map((r) => <PrintRunRow key={r.id} ctx={ctx} run={r} />)}
            {data.runs.length > 0 && be !== null && (
              <p className="note">
                印刷費の合計 {yen(printCost)}(1部あたり {yen(Math.round(printCost / printed))})
                {data.prodCost > 0 && `、制作費 ${yen(data.prodCost)}`}。{yen(item.price)}で {be}部売ると回収できます。
              </p>
            )}
            {data.runs.length > 0 && (
              <Link className="sub-link" to={`/analysis?tab=item&item=${item.id}`}>損益分岐のグラフを見る</Link>
            )}
          </div>

          <form className="card form" onSubmit={(e) => { e.preventDefault(); void once(addRun); }}>
            <b>刷り記録を追加</b>
            <div className="two">
              <span>
                <label htmlFor="run-qty">刷った部数</label>
                <input id="run-qty" inputMode="numeric" value={run.qty} onChange={(e) => setRun({ ...run, qty: e.target.value.replace(/\D/g, '') })} placeholder="50" />
              </span>
              <span>
                <label htmlFor="run-cost">印刷費(円)</label>
                <input id="run-cost" inputMode="numeric" value={run.cost} onChange={(e) => setRun({ ...run, cost: e.target.value.replace(/\D/g, '') })} placeholder="30000" />
              </span>
            </div>
            <div className="two">
              <span>
                <label htmlFor="run-date">刷った日</label>
                <input id="run-date" type="date" value={run.date} onChange={(e) => setRun({ ...run, date: e.target.value })} />
              </span>
              <span>
                <label htmlFor="run-printer">印刷所</label>
                <input id="run-printer" value={run.printer} onChange={(e) => setRun({ ...run, printer: e.target.value })} placeholder="任意" />
              </span>
            </div>
            {isOwn && ((trackHome && activeStorages.length > 1) || data.events.length > 0) && (
              <>
                <label htmlFor="run-to">届け先</label>
                <select id="run-to" value={runEvent ? runTo : home?.id ?? ''} onChange={(e) => setRunTo(e.target.value)}>
                  {(trackHome ? activeStorages : activeStorages.slice(0, 1)).map((l) => <option key={l.id} value={l.id}>{trackHome ? l.name : '手元(会場には持ち込みで運ぶ)'}</option>)}
                  {data.events.map((e) => <option key={e.id} value={`event:${e.id}`}>会場に直接: {e.name}({e.held_on})</option>)}
                </select>
                {runEvent && <p className="note">印刷所から会場へ直接届く分として、{runEvent.name}の持ち込みに加えます。会場で残った分は、終了処理で持ち帰ります。</p>}
              </>
            )}
            {runError && <p className="error">{runError}</p>}
            <button className="btn">{runEvent ? `追加して${runEvent.name}に直接搬入` : trackHome ? `追加して${home?.name ?? '自宅'}に入れる` : '刷り記録を追加'}</button>
          </form>
          <form className="card form" onSubmit={(e) => { e.preventDefault(); void saveProd(); }}>
            <label htmlFor="prod-cost">制作費(円)</label>
            <div className="copy-row">
              <input id="prod-cost" inputMode="numeric" value={prodValue} onChange={(e) => setProd(e.target.value.replace(/\D/g, ''))} placeholder="0" />
              <button className="sbtn acc" disabled={prod === null || prod === (data.prodCost > 0 ? String(data.prodCost) : '')}>保存</button>
            </div>
            <small className="k">表紙イラストやデザインの外注費、資料代など、印刷費のほかに払った金額の合計。初版の費用に入り、再版には入りません。自分の作業時間は入れません。</small>
            {prodError && <p className="error">{prodError}</p>}
          </form>
          <PrintPlan item={item} ctx={ctx} />
        </section>
      )}

      {item && tab === 'info' && (
        <button
          className="link-btn"
          onClick={async () => {
            await setItemArchived(db, item.id, !item.archived_at);
            toast(item.archived_at ? 'アーカイブから戻しました' : 'アーカイブしました。新しいイベントの候補に出なくなります');
          }}
        >
          {item.archived_at ? 'アーカイブから戻す' : 'この品目をアーカイブする'}
        </button>
      )}

      {item && tab === 'info' && (item.deleted_at ? (
        <div className="card">
          <p className="note">この品目は削除済みです。</p>
          <button className="btn" onClick={async () => { await restoreItem(db, item.id); toast('元に戻しました'); }}>元に戻す</button>
        </div>
      ) : (
        <ConfirmButton
          label="この品目を削除する"
          confirmLabel="もう一度押すと削除します"
          onConfirm={async () => {
            try {
              await deleteItem(db, item.id);
              toast(`${item.name} を削除しました。「品目」の画面の下から元に戻せます`);
              navigate('/items');
            } catch (e) {
              toast(e instanceof Error ? e.message : String(e));
            }
          }}
        />
      ))}
    </main>
    {dirty && (
      <div className="save-bar end" role="region" aria-label="まだ保存していない変更">
        <span>変更は、まだ保存していません</span>
        <button className="btn primary" form="item-form">保存する</button>
      </div>
    )}
    </>
  );
}
