import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../app/AuthProvider';
import { db } from '../app/db';
import { useChoice, usePayMethods, usePref } from '../app/prefs';
import { useCtx } from '../app/useCtx';
import { useDeviceNames } from '../app/useDeviceNames';
import { AccountBar } from '../components/AccountBar';
import { DataExport } from '../components/DataExport';
import { EquipmentCard } from '../components/Equipment';
import { PageHeader } from '../components/PageHeader';
import { PageTabs } from '../components/PageTabs';
import { RegisterTour } from '../components/RegisterTour';
import { SyncStatus } from '../components/SyncStatus';
import { AppVersion } from '../components/UpdateBanner';
import { useToast } from '../components/Toast';
import { useOnce } from '../lib/once';
import type { Owner } from '../db/types';
import { addStorage, renameLocation, saveCircleName, saveOwner, setOwnerArchived, setStorageArchived } from '../domain/catalog';
import { saveDeviceName } from '../domain/devices';
import { PAYMENT_LABEL } from '../domain/payment';
import { byName } from '../lib/names';

// 設定: サークル名、保管場所の名前、受託元(持ち主)、ログイン
const TABS = ['circle', 'device', 'data'] as const;
type SettingsTab = (typeof TABS)[number];

export function SettingsPage() {
  const [params, setParams] = useSearchParams();
  const ctx = useCtx();
  const toast = useToast();
  const { role } = useAuth();
  const data = useLiveQuery(async () => {
    if (!ctx) return null;
    const [circle, storages, owners] = await Promise.all([
      db.circles.get(ctx.circleId),
      db.locations.where('circle_id').equals(ctx.circleId).filter((l) => l.kind === 'storage').toArray(),
      db.owners.where('circle_id').equals(ctx.circleId).toArray(),
    ]);
    return { circle, storages, owners };
  }, [ctx?.circleId]);
  const [circleName, setCircleName] = useState('');
  const [newOwner, setNewOwner] = useState({ name: '', fee: '' });
  const [showArchived, setShowArchived] = useState(false);
  const [showArchivedStorages, setShowArchivedStorages] = useState(false);
  const [newStorage, setNewStorage] = useState('');
  const once = useOnce();

  useEffect(() => {
    if (data?.circle) setCircleName(data.circle.name);
  }, [data?.circle?.name]);

  if (!ctx || !data) return <main className="page" />;
  if (role !== 'owner') {
    return (
      <main className="page">
        <p className="lead">サークルの設定はサークル主が変えます。この端末の表示は、ここで変えられます。</p>
        <h3 className="section">この端末の名前</h3>
        <DeviceNameCard />
        <h3 className="section">レジと表示(この端末だけ)</h3>
        <DisplaySettings owner={false} />
        <h3 className="section">同期の状態</h3>
        <SyncStatus />
        <AccountBar />
        <AppVersion />
        <Link className="link-btn" to="/">ホームに戻る</Link>
      </main>
    );
  }

  const activeStorages = data.storages.filter((l) => !l.archived_at);
  const archivedStorages = data.storages.length - activeStorages.length;
  const attempt = async (fn: () => Promise<void>, done: string) => {
    try {
      await fn();
      toast(done);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };
  const consign = data.owners.filter((o) => !o.is_self).sort((a, b) => byName(a.name, b.name));
  const archivedCount = consign.filter((o) => o.archived_at).length;

  const asked = params.get('tab') as SettingsTab | null;
  const tab: SettingsTab = asked && TABS.includes(asked) ? asked : 'circle';

  return (
    <main className="page">
      <PageHeader
        title="設定"
        below={<PageTabs
          label="設定の内容" current={tab} onSelect={(k) => setParams(k === 'circle' ? {} : { tab: k }, { replace: true })}
          tabs={[['circle', 'サークル'], ['device', 'この端末'], ['data', 'データとログイン']]}
        />}
      />

      <section className="prep-panel" hidden={tab !== 'circle'} aria-label="サークル">
      <h3 className="section">サークル</h3>
      <form
        className="card form"
        onSubmit={(e) => { e.preventDefault(); void attempt(() => saveCircleName(db, ctx, circleName), 'サークル名を保存しました'); }}
      >
        <label htmlFor="circle-name">サークル名</label>
        <input id="circle-name" value={circleName} onChange={(e) => setCircleName(e.target.value)} />
        <button className="btn primary" disabled={!circleName.trim() || circleName.trim() === data.circle?.name}>保存する</button>
      </form>

      <h3 className="section">保管場所</h3>
      <div className="card">
        {data.storages.filter((l) => showArchivedStorages || !l.archived_at).map((l) => (
          <div key={l.id} className={`owner-row${l.archived_at ? ' archived' : ''}`}>
            <NameRow label="保管場所の名前" value={l.name} onSave={(v) => attempt(() => renameLocation(db, l.id, v), '保管場所の名前を保存しました')} />
            {(l.archived_at || activeStorages.length > 1) && (
              <button
                className="link-btn small-link"
                onClick={() => void attempt(() => setStorageArchived(db, ctx, l.id, !l.archived_at), l.archived_at ? `「${l.name}」を戻しました` : `「${l.name}」をしまいました`)}
              >{l.archived_at ? '戻す' : 'しまう'}</button>
            )}
          </div>
        ))}
        {archivedStorages > 0 && (
          <button className="link-btn small-link" onClick={() => setShowArchivedStorages(!showArchivedStorages)}>
            {showArchivedStorages ? 'しまった保管場所を隠す' : `しまった保管場所も表示(${archivedStorages}件)`}
          </button>
        )}
        <form
          className="name-row"
          onSubmit={(e) => { e.preventDefault(); void once(() => attempt(async () => { await addStorage(db, ctx, newStorage); setNewStorage(''); }, `「${newStorage.trim()}」を足しました`)); }}
        >
          <input aria-label="新しい保管場所の名前" placeholder="例: 実家、倉庫" value={newStorage} onChange={(e) => setNewStorage(e.target.value)} />
          <button className="sbtn" disabled={!newStorage.trim()}>足す</button>
        </form>
        <p className="note">在庫を置いている場所です(例: 自宅、実家、倉庫)。2つ以上あると、品目の画面の「在庫を移す」で場所どうしを動かせ、持ち込み・刷り記録・終了処理の戻し先で場所を選べます。在庫が残っている場所はしまえません。</p>
      </div>

      <h3 className="section">備品</h3>
      <EquipmentCard ctx={ctx} />

      <h3 className="section">受託元(預かる本の持ち主)</h3>
      <div className="card">
        {consign.length === 0 && <p className="note">ほかのサークルの本を預かって売る(受託)ときに、ここで受託元を追加します。追加するまで、品目の持ち主・精算・受託手数料の欄は出ません。</p>}
        {consign.filter((o) => showArchived || !o.archived_at).map((o) => (
          <OwnerRow
            key={o.id}
            owner={o}
            onSave={(name, fee) => attempt(async () => { await saveOwner(db, ctx, { id: o.id, name, feeRate: fee }); }, `${name} を保存しました`)}
            onArchive={(on) => attempt(() => setOwnerArchived(db, o.id, on), on ? `${o.name} をしまいました` : `${o.name} を戻しました`)}
          />
        ))}
        {archivedCount > 0 && (
          <button className="link-btn" onClick={() => setShowArchived((v) => !v)}>
            {showArchived ? 'しまった受託元を隠す' : `しまった受託元も表示(${archivedCount}件)`}
          </button>
        )}
        <form
          className="owner-add"
          onSubmit={(e) => {
            e.preventDefault();
            const fee = newOwner.fee === '' ? 0 : Number(newOwner.fee) / 100;
            void once(() => attempt(async () => {
              await saveOwner(db, ctx, { name: newOwner.name, feeRate: fee });
              setNewOwner({ name: '', fee: '' });
            }, `${newOwner.name.trim()} を追加しました`));
          }}
        >
          <input aria-label="受託元の名前" placeholder="サークル名" value={newOwner.name} onChange={(e) => setNewOwner({ ...newOwner, name: e.target.value })} />
          <span className="exp-amount">
            <input className="price-in fee-in" inputMode="decimal" aria-label="受託手数料(%)" placeholder="0" value={newOwner.fee} onChange={(e) => setNewOwner({ ...newOwner, fee: e.target.value.replace(/[^\d.]/g, '') })} />
            <small className="k">%</small>
          </span>
          <button className="sbtn" disabled={!newOwner.name.trim()}>追加</button>
        </form>
        <p className="note">受託手数料は、売上から差し引いて自分の収入にする割合です。しまった受託元は、品目の登録で選べなくなります。過去の記録と精算は残ります。</p>
      </div>
      </section>

      <section className="prep-panel" hidden={tab !== 'device'} aria-label="この端末">
      <h3 className="section">この端末の名前</h3>
      <DeviceNameCard />

      <h3 className="section">レジと表示(この端末だけ)</h3>
      <DisplaySettings owner />
      </section>

      <section className="prep-panel" hidden={tab !== 'data'} aria-label="データとログイン">
      <h3 className="section">同期の状態</h3>
      <SyncStatus />

      <h3 className="section">データ</h3>
      <DataExport ctx={ctx} />

      <h3 className="section">ログイン</h3>
      <AccountBar />
      <AppVersion />
      </section>
    </main>
  );
}

function NameRow({ label, value, onSave }: { label: string; value: string; onSave: (v: string) => Promise<void> }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <form className="name-row" onSubmit={(e) => { e.preventDefault(); void onSave(v); }}>
      <input aria-label={label} value={v} onChange={(e) => setV(e.target.value)} />
      <button className="sbtn" disabled={!v.trim() || v.trim() === value}>保存</button>
    </form>
  );
}

function OwnerRow({ owner, onSave, onArchive }: {
  owner: Owner; onSave: (name: string, fee: number) => Promise<void>; onArchive: (on: boolean) => Promise<void>;
}) {
  const pct = (r: number) => String(Math.round(r * 10000) / 100);
  const [name, setName] = useState(owner.name);
  const [fee, setFee] = useState(pct(owner.default_fee_rate));
  useEffect(() => { setName(owner.name); setFee(pct(owner.default_fee_rate)); }, [owner.name, owner.default_fee_rate]);
  const changed = name.trim() !== owner.name || Number(fee || 0) !== Number(pct(owner.default_fee_rate));
  return (
    <div className={`owner-row${owner.archived_at ? ' archived' : ''}`}>
      <form className="owner-add" onSubmit={(e) => { e.preventDefault(); void onSave(name, Number(fee || 0) / 100); }}>
        <input aria-label={`${owner.name}の名前`} value={name} onChange={(e) => setName(e.target.value)} />
        <span className="exp-amount">
          <input className="price-in fee-in" inputMode="decimal" aria-label={`${owner.name}の受託手数料(%)`} value={fee} onChange={(e) => setFee(e.target.value.replace(/[^\d.]/g, ''))} />
          <small className="k">%</small>
        </span>
        <button className="sbtn" disabled={!changed || !name.trim()}>保存</button>
      </form>
      <button className="link-btn small-link" onClick={() => void onArchive(!owner.archived_at)}>
        {owner.archived_at ? '戻す' : 'しまう'}
      </button>
    </div>
  );
}

const SEG = {
  theme: [['auto', '端末に合わせる'], ['light', '明るい'], ['dark', '暗い']],
  regSize: [['normal', '標準'], ['large', '大きい']],
  regCols: [['2', '2列'], ['3', '3列']],
} as const;

/** この端末だけの表示の設定。スタッフの端末でも変えられる */
function DisplaySettings({ owner }: { owner: boolean }) {
  const [showBE, setShowBE] = usePref('showBreakEven');
  const [instant, setInstant] = usePref('instantSale');
  const [soldOutLast, setSoldOutLast] = usePref('soldOutLast');
  const [lastOneRed, setLastOneRed] = usePref('lastOneRed');
  const [regCovers, setRegCovers] = usePref('regCovers');
  const [trackHome, setTrackHome] = usePref('trackHome');
  const [payMethods, setPayMethods] = usePayMethods();
  const [haptics, setHaptics] = usePref('haptics');
  const [tour, setTour] = useState(false);
  const [theme, setTheme] = useChoice('theme');
  const [regSize, setRegSize] = useChoice('regSize');
  const [regCols, setRegCols] = useChoice('regCols');
  return (
    <div className="card">
      <div className="seg-row">
        <span className="k">画面の明るさ</span>
        <div className="chips" role="radiogroup" aria-label="画面の明るさ">
          {SEG.theme.map(([v, l]) => <button key={v} className="chip" role="radio" aria-checked={theme === v} aria-pressed={theme === v} onClick={() => setTheme(v)}>{l}</button>)}
        </div>
        <small className="k">会場が明るくて画面が見づらいときは「明るい」にします。</small>
      </div>
      <div className="seg-row">
        <span className="k">レジの文字とボタンの大きさ</span>
        <div className="chips" role="radiogroup" aria-label="レジの文字とボタンの大きさ">
          {SEG.regSize.map(([v, l]) => <button key={v} className="chip" role="radio" aria-checked={regSize === v} aria-pressed={regSize === v} onClick={() => setRegSize(v)}>{l}</button>)}
        </div>
      </div>
      <div className="seg-row">
        <span className="k">レジの品目の列</span>
        <div className="chips" role="radiogroup" aria-label="レジの品目の列">
          {SEG.regCols.map(([v, l]) => <button key={v} className="chip" role="radio" aria-checked={regCols === v} aria-pressed={regCols === v} onClick={() => setRegCols(v)}>{l}</button>)}
        </div>
        <small className="k">品目が多いときは3列にすると、スクロールせずに全部見えます。</small>
      </div>
      <label className="check">
        <input type="checkbox" checked={haptics} onChange={(e) => setHaptics(e.target.checked)} />
        <span>
          <b>記録・決済したときに振動させる</b>
          <small className="k">振動に対応している端末(主に Android)だけで効きます。iPhone のブラウザは振動しません。</small>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={lastOneRed} onChange={(e) => setLastOneRed(e.target.checked)} />
        <span>
          <b>レジで残り1部の品目を赤で示す</b>
          <small className="k">最後の1部になった品目のボタンを赤くして「残1・最後」と出します。オフにすると、ほかの残りわずかと同じ黄色で出します。</small>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={regCovers} onChange={(e) => setRegCovers(e.target.checked)} />
        <span>
          <b>レジのボタンに表紙画像を出す</b>
          <small className="k">品目の画面で表紙画像を入れた品目だけに出ます。ボタンが窮屈なときはオフにしてください。</small>
        </span>
      </label>
      <div className="seg-row">
        <span className="k">受け取る支払い方法</span>
        <div className="chips" role="group" aria-label="受け取る支払い方法">
          {(['qr', 'card', 'other'] as const).map((m) => (
            <button
              key={m} className="chip" aria-pressed={payMethods.includes(m)}
              onClick={() => setPayMethods(payMethods.includes(m) ? payMethods.filter((x) => x !== m) : [...payMethods, m])}
            >{PAYMENT_LABEL[m]}</button>
          ))}
        </div>
        <small className="k">現金はいつも使えます。PayPay などで受け取るときは「コード決済」を選ぶと、レジで支払い方法を選べるようになり、その分は現金の数え合わせから除きます。</small>
      </div>
      <label className="check">
        <input type="checkbox" checked={soldOutLast} onChange={(e) => setSoldOutLast(e.target.checked)} />
        <span>
          <b>レジで完売した品目を最後に回す</b>
          <small className="k">準備画面で決めた並び順は変わりません。この端末のレジの表示だけが変わります。</small>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={instant} onChange={(e) => setInstant(e.target.checked)} />
        <span>
          <b>レジでタップしたらすぐ記録する</b>
          <small className="k">オフ(おすすめ)のときは、タップした品目をカートに入れ、「決済」を押して記録します。オンにすると、タップした瞬間に1部ずつ記録し、まとめ買いは「カート」から入れます。</small>
        </span>
      </label>
      {owner && (
        <label className="check">
          <input type="checkbox" checked={trackHome} onChange={(e) => setTrackHome(e.target.checked)} />
          <span>
            <b>家の在庫を数える</b>
            <small className="k">オンにすると、品目の一覧に保管場所の在庫と「在庫を移す」が出て、持ち込みのときに家の在庫と比べます。オフ(既定)のときは出しません。記録はどちらでも残ります。</small>
          </span>
        </label>
      )}
      {owner && (
        <label className="check">
          <input type="checkbox" checked={showBE} onChange={(e) => setShowBE(e.target.checked)} />
          <span>
            <b>レジに黒字までの残り金額を出す</b>
            <small className="k">経費を入れたイベントで、レジの上に「黒字まで あと◯円」を小さく出します。サークル主の端末だけに出ます。</small>
          </span>
        </label>
      )}
      <button className="btn" onClick={() => setTour(true)}>レジの使い方を見る</button>
      {tour && <RegisterTour instant={instant} onClose={() => setTour(false)} />}
    </div>
  );
}

/** この端末の名前。レポートと履歴で「誰が売ったか」を見分けるのに使う */
function DeviceNameCard() {
  const ctx = useCtx();
  const toast = useToast();
  const names = useDeviceNames(ctx?.circleId);
  const saved = ctx ? names.get(ctx.deviceId) ?? '' : '';
  const [v, setV] = useState(saved);
  useEffect(() => setV(saved), [saved]);
  if (!ctx) return null;
  return (
    <form
      className="card form"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          await saveDeviceName(db, ctx, ctx.deviceId, v);
          toast('この端末の名前を保存しました');
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err));
        }
      }}
    >
      <label htmlFor="device-name">名前</label>
      <div className="copy-row">
        <input id="device-name" value={v} maxLength={30} onChange={(e) => setV(e.target.value)} placeholder="Aさんのスマホ" />
        <button className="sbtn acc" disabled={!v.trim() || v.trim() === saved}>保存</button>
      </div>
      <small className="k">レポートの「記録した端末ごと」と履歴に出ます。同期すると、サークル主の端末にも出ます。</small>
    </form>
  );
}
