import { useLiveQuery } from 'dexie-react-hooks';
import { useMemo, useRef, useState } from 'react';
import { usePref } from '../app/prefs';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../app/AuthProvider';
import { db } from '../app/db';
import { useSync } from '../app/SyncProvider';
import { useCtx } from '../app/useCtx';
import { EventNav } from '../components/EventNav';
import { NumberField } from '../components/NumberField';
import { useToast } from '../components/Toast';
import type { CountHandling } from '../db/types';
import {
  DENOMINATIONS, cashDiffHints, computeMoney, confirmClosing, planCounts, plannedExtraSales, reopenClosing, saveCash, saveCount,
  moneyAfterClosing, saveCountFrom, settlementText, type CountRow,
} from '../domain/closing';
import type { Ctx } from '../domain/record';
import { deviceStatuses } from '../domain/devices';
import { historyRows } from '../domain/history';
import { methodOf } from '../domain/payment';
import { paymentBreakdown } from '../domain/report';
import { exportLedger, importLedger, type LedgerFile } from '../sync/file';
import { hhmm, yen } from '../lib/format';
import { useEventData } from './useEventData';
import { eventHasConsignment } from '../domain/consign';

const STEPS = ['同期の確認', '残数の確認', '現金の数え合わせ', '精算と在庫'] as const;
const HANDLING_LABEL: Record<CountHandling, string> = {
  add_sale: '販売を追加', lost: '紛失として記録', fix_bring: '持ち込み数を修正', keep: 'そのまま',
};

type Data = NonNullable<ReturnType<typeof useEventData>>;

// 終了処理(F-500〜506)。数えた値は入れるそばから保存されるので、途中で閉じても続きから再開できる
export function ClosingPage() {
  const { eventId = '' } = useParams();
  const ctx = useCtx();
  const { role } = useAuth();
  const data = useEventData(eventId);
  const navigate = useNavigate();
  const toast = useToast();
  const [step, setStep] = useState(0);
  const [dest, setDest] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const body = useRef<HTMLElement>(null);

  const rows = useMemo(() => (data ? planCounts(data) : []), [data]);
  const money = useMemo(() => (data ? computeMoney(data, rows) : null), [data, rows]);

  if (data === undefined || ctx === undefined) return <main className="page" />;
  if (role === 'staff') {
    return (
      <main className="page">
        <p className="lead">終了処理はサークル主が行います。</p>
        <Link className="link-btn" to={`/events/${eventId}/register`}>レジに戻る</Link>
      </main>
    );
  }
  if (data === null || ctx === null || !money) {
    return (
      <main className="page">
        <p>イベントが見つかりません。</p>
        <Link to="/">ホームに戻る</Link>
      </main>
    );
  }

  const done = !!data.closing;
  const returnTo = dest ?? data.storages[0]?.id ?? null;
  const go = (n: number) => {
    setStep(n);
    body.current?.scrollTo({ top: 0 });
  };

  async function confirm() {
    if (!returnTo) return toast('戻し先の置き場所がありません');
    setBusy(true);
    try {
      await confirmClosing(db, ctx!, eventId, { returnLocationId: returnTo });
      toast('終了処理を確定しました');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="closing">
      <header className="c-top">
        <div className="c-title">
          <b>終了処理</b>
          <span>{done ? '確定済み' : `${step + 1} / 4 ${STEPS[step]}`}</span>
        </div>
      </header>
      <div className="c-steps">{STEPS.map((s, i) => <span key={s} className={done || i <= step ? 'on' : ''} />)}</div>

      <main className="c-body" ref={body}>
        {!done && data.held.size > 0 && (
          <p className="warnnote">
            渡していない取り置きが {[...data.held.values()].reduce((a, n) => a + n, 0)}部あります(在庫には残っています)。
            渡したなら、先にレジの「取り置き」から記録してください。来なかった分は、このまま持ち帰りの数に入ります。
          </p>
        )}
        {done ? <DoneView data={data} ctx={ctx} onReopened={() => go(1)} />
          : step === 0 ? <SyncStep data={data} ctx={ctx} />
          : step === 1 ? <CountStep data={data} ctx={ctx} rows={rows} />
          : step === 2 ? <CashStep data={data} ctx={ctx} rows={rows} money={money} />
          : <SettleStep data={data} rows={rows} money={money} returnTo={returnTo} setDest={setDest} />}
        {done && (
          <button className="btn primary" onClick={() => navigate(`/events/${eventId}/register`)}>レジに戻る</button>
        )}
      </main>

      {!done && (
        <footer className="foot">
          <button className="fbtn" onClick={() => (step === 0 ? navigate(`/events/${eventId}/register`) : go(step - 1))}>
            {step === 0 ? 'レジに戻る' : '戻る'}
          </button>
          <button className="fbtn primary" disabled={busy} onClick={() => (step < 3 ? go(step + 1) : void confirm())}>
            {step < 3 ? '次へ' : '終了処理を確定'}
          </button>
        </footer>
      )}
      <EventNav eventId={eventId} current="closing" />
    </div>
  );
}

function SyncStep({ data, ctx }: { data: Data; ctx: Ctx }) {
  const { pending, state, syncNow } = useSync();
  const toast = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const sync = useLiveQuery(async () => ({
    rows: await db.device_syncs.where('circle_id').equals(ctx.circleId).toArray(),
    names: new Map((await db.devices.where('circle_id').equals(ctx.circleId).toArray()).map((d) => [d.id, d.name])),
  }), [ctx.circleId]);
  const others = useMemo(
    () => (sync ? deviceStatuses({ txns: data.txns, syncs: sync.rows, names: sync.names, myDeviceId: ctx.deviceId, now: new Date() }) : []),
    [data.txns, sync, ctx.deviceId],
  );

  async function sendFile() {
    const ledger = await exportLedger(db, data.event.id, ctx.deviceId);
    const name = `haifu-${data.event.held_on}-${ctx.deviceId.slice(-6)}.json`;
    const file = new File([JSON.stringify(ledger)], name, { type: 'application/json' });
    try {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: '頒布レジの記録' });
        return;
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  return (
    <>
      <p className="lead">すべての端末の記録がそろってから数え合わせます。</p>
      <div className={`card${pending ? ' warn' : ''}`}>
        <div className="rowx">
          <div className="dev"><b>この端末</b><small>{pending ? `未送信 ${pending}件` : '未送信 0件'}{state.kind === 'local' ? '・同期先は未設定' : ''}</small></div>
        </div>
        {state.kind === 'partial' && (
          <p className="warnnote">一部の記録が送れていません。理由は設定の「同期の状態」で見られます。送れない間は「記録をファイルで送る」も使えます。</p>
        )}
        <div className="btns">
          <button className="sbtn acc" onClick={async () => toast(await syncNow())}>同期する</button>
          <button className="sbtn" onClick={() => void sendFile()}>記録をファイルで送る</button>
        </div>
      </div>
      <div className="card">
        <b>ほかの端末の記録</b>
        {others.length === 0 && <p className="note">この端末に届いている、ほかの端末の記録はありません。</p>}
        {others.map((d) => (
          <div className={`dev-sync${d.warn ? ' warn' : ''}`} key={d.id}>
            <div className="rowx">
              <b>{d.label}</b>
              <span className="k">{d.count > 0 ? `記録 ${d.count}件・最後 ${hhmm(d.lastRecord!)}` : '記録なし'}</span>
            </div>
            <small className={d.warn ? 'warnnote' : 'k'}>
              {d.syncedAt === null
                ? '同期した時刻は分かりません(古い版のアプリか、まだ同期していません)'
                : `最後の同期 ${hhmm(d.syncedAt)}・そのとき未送信 ${d.pending}件`}
              {d.warn ? `。${d.warn}` : ''}
            </small>
          </div>
        ))}
        {others.length > 0 && <p className="note">ほかの端末の同期の様子は、この端末で「同期する」を押すと新しくなります。</p>}
        <p className="note">売り子の端末がまだ送れていないときは、売り子の端末で「記録をファイルで送る」を押し、AirDropなどでこの端末に送って取り込んでください。</p>
        <button className="sbtn" onClick={() => fileInput.current?.click()}>ファイルを取り込む</button>
        <input
          ref={fileInput}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            try {
              const text = await f.text();
              let file: LedgerFile;
              try {
                file = JSON.parse(text);
              } catch {
                throw new Error('このファイルは読み込めません。「記録をファイルで送る」で作ったファイルを選んでください');
              }
              const n = await importLedger(db, file);
              toast(n ? `${n}件を取り込みました` : '取り込み済みです。重複はありません');
            } catch (err) {
              toast(err instanceof Error ? err.message : 'このファイルは読み込めません');
            }
          }}
        />
      </div>
    </>
  );
}

function CountStep({ data, ctx, rows }: { data: Data; ctx: Ctx; rows: CountRow[] }) {
  const toast = useToast();
  const bad = rows.filter((r) => r.diff !== 0).length;
  const left = rows.filter((r) => !r.done).length;
  const save = (p: Promise<void>) => p.catch((e: Error) => toast(e.message));
  return (
    <>
      <p className="lead">残った数を数え、記録と同じなら丸を押します。違うときは、数えた数に直してください。</p>
      <div className={`card count-sum${bad ? ' warn' : left === 0 ? ' good' : ''}`} role="status">
        <b>{left === 0 ? `${rows.length}品目すべて数えました` : `${rows.length}品目中 ${rows.length - left}品目を数えました`}</b>
        <span>{bad ? `合わない品目が${bad}件あります` : left === 0 ? 'すべて合っています' : `あと${left}品目`}</span>
      </div>
      <div className="card prep">
      {rows.map((r) => {
        const owner = data.ownerById.get(r.item.owner_id);
        const choices: CountHandling[] = r.diff < 0 ? ['add_sale', 'lost', 'keep'] : r.diff > 0 ? ['fix_bring', 'keep'] : [];
        const label = (h: CountHandling) =>
          h === 'add_sale' ? `販売を追加 ${yen(-r.diff * data.priceOf(r.item))}`
          : h === 'fix_bring' ? `持ち込み数を${r.diff}部増やす`
          : HANDLING_LABEL[h];
        return (
          <div key={r.item.id} className={`prep-row count-row${r.diff ? ' bad' : ''}`}>
            <div className="prep-line">
              <button
                type="button" className={`count-ok${r.done ? ' on' : ''}`} disabled={r.done}
                aria-label={r.done ? `${r.item.name}は数えました` : `${r.item.name}は${r.counted}部で合っている`}
                onClick={() => void save(saveCountFrom(db, ctx, data.event.id, r, r.counted))}
              >
                <span aria-hidden="true">{r.done ? (r.diff ? '!' : '✓') : ''}</span>
              </button>
              <div className="prep-name">
                <b>{r.item.name}</b>
                <small className="k">記録では <b className={`num${r.theo < 0 ? ' neg-num' : ''}`}>{r.theo}</b>部{owner && !owner.is_self ? `・受託: ${owner.name}` : ''}</small>
              </div>
              <NumberField
                id={`count-${r.item.id}`}
                label={`${r.item.name}の実数`}
                value={r.counted}
                onCommit={(v) => void save(saveCountFrom(db, ctx, data.event.id, r, v))}
              />
            </div>
            {r.diff < 0 && <p className="msg">{-r.diff}部足りません。打ち漏れの可能性があります。</p>}
            {r.diff > 0 && (
              <p className="msg">
                {r.theo < 0
                  ? `残数0のあとに${-r.theo}部販売しています。持ち込み数の入力漏れかもしれません。`
                  : `理論より${r.diff}部多くあります。持ち込み数の入力漏れか、記録のしすぎかもしれません。`}
              </p>
            )}
            {choices.length > 0 && (
              <div className="chips">
                {choices.map((h) => (
                  <button
                    key={h}
                    className="chip"
                    aria-pressed={r.handling === h}
                    onClick={() => void save(saveCount(db, ctx, data.event.id, r.item.id, { counted: r.counted, handling: h }))}
                  >
                    {label(h)}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
      </div>
    </>
  );
}

function CashStep({ data, ctx, rows, money }: { data: Data; ctx: Ctx; rows: CountRow[]; money: ReturnType<typeof computeMoney> }) {
  const toast = useToast();
  const counts = new Map(data.cash.filter((c) => c.phase === 'close').map((c) => [c.denomination, c.count]));
  const extra = plannedExtraSales(data, rows);
  // 現金以外(コード決済・カードなど)で受け取った売上は、現金箱に入っていないので除く(#15)
  const cashless = data.totals.amount - data.totals.cash;
  const theo = data.float + data.totals.cash + extra;
  const diff = data.counted - theo;
  const hints = cashDiffHints(
    diff,
    data.eventItems.flatMap((e) => { const i = data.itemById.get(e.item_id); return i ? [{ name: i.name, price: data.priceOf(i) }] : []; }),
    rows,
    historyRows(data.txns, data.linesByTxn, data.itemById).filter((r) => r.kind === 'sale' && !r.voided)
      .map((r) => ({ at: r.txn.recorded_at, label: r.label, amount: r.amount, method: methodOf(r.txn) })),
  );
  const cashlessRows = paymentBreakdown(data).filter((p) => p.method !== 'cash');
  return (
    <>
      <p className="lead">現金箱の中身を金種ごとに数えて入れてください。{eventHasConsignment(data) && '受託分の売上も同じ箱に入っている前提です。'}</p>
      <div className="card">
        {DENOMINATIONS.map((d) => (
          <div className="dn" key={d}>
            <span className="num">{d.toLocaleString('ja-JP')}円</span>
            <NumberField
              id={`cash-${d}`}
              label={`${d}円の枚数`}
              value={counts.get(d) ?? 0}
              onCommit={(v) => void saveCash(db, ctx, data.event.id, d, v).catch((e: Error) => toast(e.message))}
            />
            <span className="sub num">{yen(d * (counts.get(d) ?? 0))}</span>
          </div>
        ))}
      </div>
      <div className="card">
        <div className="rowx"><span className="k">数えた額</span><b className="num">{yen(data.counted)}</b></div>
        <div className="rowx"><span className="k">理論残高</span><b className="num">{yen(theo)}</b></div>
        <table className="tbl num sub-tbl">
          <tbody>
            <tr><td>釣り銭準備金</td><td>{yen(data.float)}</td></tr>
            {eventHasConsignment(data) ? (
              <>
                <tr><td>自分の分の売上</td><td>{yen(money.own)}</td></tr>
                <tr><td>受託分の売上</td><td>{yen(money.consigned)}</td></tr>
              </>
            ) : <tr><td>売上</td><td>{yen(money.own)}</td></tr>}
            {extra > 0 && <tr><td>うち残数確認で追加した販売</td><td>{yen(extra)}</td></tr>}
            {cashless > 0 && <tr><td>キャッシュレスで受け取った分(現金箱にないので除く)</td><td>−{yen(cashless)}</td></tr>}
          </tbody>
        </table>
      </div>
      {cashlessRows.length > 0 && (
        <div className="card">
          <b>キャッシュレスで受け取った分</b>
          {cashlessRows.map((p) => (
            <div className="rowx" key={p.method}><span className="k">{p.label} {p.txns}件</span><b className="num">{yen(p.amount)}</b></div>
          ))}
          <p className="note">決済アプリや端末の入金の記録と見比べてください。</p>
        </div>
      )}
      {data.counted === 0 ? (
        <p className="lead">枚数を入れると差異を表示します。</p>
      ) : (
        <>
          <div className={`bigdiff ${diff === 0 ? 'ok' : 'ng'}`}>
            <span>{diff === 0 ? '一致しました' : '差異'}</span>
            <strong className="num">{diff > 0 ? '+' : ''}{yen(diff)}</strong>
          </div>
          {hints.length > 0 && (
            <div className="card">
              <b>考えられる原因</b>
              <ul className="cands">{hints.map((h) => <li key={h}>{h}</li>)}</ul>
              <Link className="link-btn" to={`/events/${data.event.id}/history`}>履歴を見て直す</Link>
            </div>
          )}
        </>
      )}
    </>
  );
}

function SettleStep(props: {
  data: Data; rows: CountRow[]; money: ReturnType<typeof computeMoney>; returnTo: string | null; setDest: (id: string) => void;
}) {
  // 家の在庫を数えないときは、残りの戻し先を聞かない(戻し先は最初の保管場所のまま)
  const [trackHome] = usePref('trackHome');
  const { data, rows, money, returnTo, setDest } = props;
  const toast = useToast();
  const [fallback, setFallback] = useState<{ owner: string; text: string } | null>(null);
  const ownLeft = rows.filter((r) => data.ownerById.get(r.item.owner_id)?.is_self).reduce((a, r) => a + r.counted, 0);
  const consign = eventHasConsignment(data);
  const uncounted = rows.filter((r) => !r.done);
  const off = rows.filter((r) => r.diff !== 0);
  const cashDiff = data.counted - (data.float + data.totals.cash + plannedExtraSales(data, rows));
  const effect = (r: CountRow) =>
    r.handling === 'add_sale' ? `販売を${-r.diff}部追加 ${yen(-r.diff * data.priceOf(r.item))}`
    : r.handling === 'lost' ? `紛失 ${-r.diff}部`
    : r.handling === 'fix_bring' ? `持ち込み数を${r.diff}部増やす`
    : `そのまま(${Math.abs(r.diff)}部${r.diff < 0 ? '足りない' : '多い'})`;

  return (
    <>
      {uncounted.length > 0 && (
        <p className="warnnote">
          まだ数えていない品目が{uncounted.length}件あります({uncounted.slice(0, 3).map((r) => r.item.name).join('、')}{uncounted.length > 3 ? ' など' : ''})。
          このまま確定すると、記録どおりの数が残っているものとして扱います。
        </p>
      )}
      <h3>確定で反映すること</h3>
      <div className="card">
        {off.length === 0 && <span className="k">残数はすべて記録どおりです</span>}
        {off.map((r) => <div className="rowx" key={r.item.id}><span>{r.item.name}</span><span className="k">{effect(r)}</span></div>)}
        <div className="rowx">
          <span>現金の差異</span>
          <b className={`num${data.counted > 0 && cashDiff !== 0 ? ' neg-num' : ''}`}>
            {data.counted === 0 ? '数えていません' : cashDiff === 0 ? '一致' : `${cashDiff > 0 ? '+' : ''}${yen(cashDiff)}`}
          </b>
        </div>
      </div>
      {consign && <h3>受託分の精算</h3>}
      {consign && money.settlements.length === 0 && <p className="note">受託分の販売はありません。</p>}
      {money.settlements.map((x) => (
        <div className="card" key={x.ownerId}>
          <div className="rowx">
            <b>{x.name}</b>
            <button
              className="sbtn"
              onClick={async () => {
                const text = settlementText(data.event.name, x);
                try {
                  await navigator.clipboard.writeText(text);
                  toast('精算書をコピーしました');
                } catch {
                  setFallback({ owner: x.ownerId, text });
                }
              }}
            >
              精算書をコピー
            </button>
          </div>
          <table className="tbl num">
            <tbody>
              {x.lines.map((l) => (
                <tr key={l.item.id}><td>{l.item.name}</td><td>{l.soldQty}部 {yen(l.amount)}・返却 {l.returnedQty}部</td></tr>
              ))}
              <tr><td>受託手数料({Math.round(x.feeRate * 1000) / 10}%)</td><td>−{yen(x.fee)}</td></tr>
              <tr className="total-row"><td>お支払い</td><td>{yen(x.payout)}</td></tr>
            </tbody>
          </table>
          {fallback?.owner === x.ownerId && (
            <>
              <p className="note">コピーできなかったため、下の文章を選んでコピーしてください。</p>
              <textarea className="copyfallback" readOnly value={fallback.text} onFocus={(e) => e.target.select()} autoFocus />
            </>
          )}
        </div>
      ))}

      {(trackHome || consign) && <h3>{consign ? '自分の分の持ち帰り' : '持ち帰り'}</h3>}
      {(trackHome || consign) && (
        <div className="card">
          {trackHome ? (
            <div className="rowx">
              <label htmlFor="dest">残り <b className="num">{ownLeft}</b>部の戻し先</label>
              <select id="dest" value={returnTo ?? ''} onChange={(e) => setDest(e.target.value)}>
                {data.storages.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
            </div>
          ) : <p>残り <b className="num">{ownLeft}</b>部を持ち帰ります。</p>}
          {consign && <p className="note">受託分の残りは持ち主に返却します。</p>}
        </div>
      )}

      <h3>{consign ? 'このイベントの収支(自分の分)' : 'このイベントの収支'}</h3>
      <div className="card">
        <table className="tbl num">
          <tbody>
            <tr><td>売上</td><td>{yen(money.own)}</td></tr>
            {consign && <tr><td>受託手数料</td><td>+{yen(money.fee)}</td></tr>}
            <tr><td>経費</td><td>−{yen(money.expenses)}</td></tr>
            <tr><td>頒布分の原価</td><td>−{yen(money.cost)}</td></tr>
            <tr className="total-row"><td>収支</td><td className={money.profit >= 0 ? 'pos' : 'neg-num'}>{money.profit >= 0 ? '+' : ''}{yen(money.profit)}</td></tr>
          </tbody>
        </table>
      </div>
      <p className="lead">確定すると、上の「確定で反映すること」を記録に書き、このイベントの記録をロックします。</p>
    </>
  );
}

/** 確定したあとで、ほかの端末に送れていない記録が見つかったときの知らせ(F-500) */
function LateRecords({ data, ctx }: { data: Data; ctx: Ctx }) {
  const late = useLiveQuery(async () => {
    const [syncs, devices] = await Promise.all([
      db.device_syncs.where('circle_id').equals(ctx.circleId).toArray(),
      db.devices.where('circle_id').equals(ctx.circleId).toArray(),
    ]);
    return deviceStatuses({ txns: data.txns, syncs, names: new Map(devices.map((d) => [d.id, d.name])), myDeviceId: ctx.deviceId, now: new Date() })
      .filter((d) => d.pending > 0 && d.syncedAt !== null && Date.parse(d.syncedAt) > Date.parse(data.closing!.closed_at));
  }, [data, ctx.circleId, ctx.deviceId]);
  if (!late?.length) return null;
  return (
    <div className="card warn">
      <b>確定のあとに、送れていない記録が見つかりました</b>
      {late.map((d) => <div className="rowx" key={d.id}><span>{d.label}</span><span className="k">未送信 {d.pending}件</span></div>)}
      <p className="note">
        このイベントの販売なら、いまの集計に入っていません。下の「確定を取り消してやり直す」を押し、その端末で「同期する」を押してもらってから、確定し直してください。
      </p>
    </div>
  );
}

function DoneView({ data, ctx, onReopened }: { data: Data; ctx: Ctx; onReopened: () => void }) {
  const [trackHome] = usePref('trackHome');
  const c = data.closing!;
  const toast = useToast();
  const [fallback, setFallback] = useState<{ owner: string; text: string } | null>(null);
  // いまの記録と持ち主で計算し直す(F-709)。持ち主を付け替えると、確定したときの値から変わる
  const money = useMemo(() => moneyAfterClosing(data), [data]);
  const payoutChanged = money.settlements.length !== c.summary.payouts.length
    || money.settlements.some((x) => c.summary.payouts.find((p) => p.owner_id === x.ownerId)?.amount !== x.payout);
  const stale = money.total !== c.summary.sales || money.profit !== c.summary.profit || payoutChanged;
  return (
    <>
      <div className="card good">
        <b>{hhmm(c.closed_at)} に終了処理を確定しました</b>
        <span className="note">このイベントの記録はロックされています。</span>
      </div>
      <LateRecords data={data} ctx={ctx} />
      <div className="metrics">
        <div className="metric"><small>売上(全体)</small><strong className="num">{yen(money.total)}</strong></div>
        <div className="metric"><small>販売部数</small><strong className="num">{c.summary.count}</strong></div>
        <div className="metric">
          <small>現金の差異</small>
          <strong className={`num${c.cash_diff ? ' neg-num' : ''}`}>
            {c.cash_diff === null ? '未入力' : `${c.cash_diff > 0 ? '+' : ''}${yen(c.cash_diff)}`}
          </strong>
        </div>
        <div className="metric">
          <small>収支(自分の分)</small>
          <strong className={`num ${money.profit >= 0 ? 'pos' : 'neg-num'}`}>{money.profit >= 0 ? '+' : ''}{yen(money.profit)}</strong>
        </div>
      </div>
      {stale && (
        <div className="card warn">
          <b>確定したときから集計が変わっています</b>
          <p className="note">
            経費や刷り記録を直した、品目の持ち主を付け替えたなどで、いまの記録から計算し直した値を出しています。
            確定したときは 売上 {yen(c.summary.sales)}・収支 {c.summary.profit >= 0 ? '+' : ''}{yen(c.summary.profit)}
            {c.summary.payouts.length > 0 && `・お支払い ${c.summary.payouts.map((p) => `${p.name} ${yen(p.amount)}`).join('、')}`} でした。
            {payoutChanged && '受託先にすでに精算書を送っていた場合は、下から送り直してください。'}
          </p>
        </div>
      )}
      <h3>残数確認で反映したこと</h3>
      <div className="card">
        {c.summary.fixes.length === 0 && <span className="k">なし</span>}
        {c.summary.fixes.map((f) => (
          <div className="rowx" key={f.item_id}><span>{f.name}</span><span className="k">{HANDLING_LABEL[f.handling]} {f.qty}部</span></div>
        ))}
      </div>
      {money.settlements.length > 0 && <h3>受託分のお支払い</h3>}
      {money.settlements.length > 0 && <div className="card">
        {money.settlements.map((x) => (
          <div key={x.ownerId}>
            <div className="rowx">
              <span>{x.name}</span>
              <span className="rowx-end">
                <b className="num">{yen(x.payout)}</b>
                <button
                  className="sbtn"
                  onClick={async () => {
                    const text = settlementText(data.event.name, x);
                    try {
                      await navigator.clipboard.writeText(text);
                      toast('精算書をコピーしました');
                    } catch {
                      setFallback({ owner: x.ownerId, text });
                    }
                  }}
                >
                  精算書をコピー
                </button>
              </span>
            </div>
            {fallback?.owner === x.ownerId && (
              <textarea className="copyfallback" readOnly value={fallback.text} onFocus={(e) => e.target.select()} autoFocus />
            )}
          </div>
        ))}
      </div>}
      {trackHome && <p className="lead">自分の分の残りは「{data.storages.find((l) => l.id === c.return_location_id)?.name ?? '戻し先'}」に戻しました。</p>}
      <Link className="btn center" to={`/events/${data.event.id}/report`}>このイベントのレポートを見る</Link>
      <Link className="sub-link" to={`/events/${data.event.id}/prepare?tab=expenses`}>あとから分かった経費を入れる・直す</Link>
      <Link className="sub-link" to={`/analysis?tab=event&event=${data.event.id}`}>このイベントの損益分岐のグラフを見る</Link>
      <ReopenCard ctx={ctx} eventId={data.event.id} onReopened={onReopened} />
    </>
  );
}

// 確定のやり直し(F-506)。押し間違えないよう、説明を読んでから2回押して実行する
function ReopenCard({ ctx, eventId, onReopened }: { ctx: Ctx; eventId: string; onReopened: () => void }) {
  const toast = useToast();
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <div className="card reopen">
      <b>確定をやり直す</b>
      <p className="note">
        数え間違いや、記録し忘れた販売に気づいたときに使います。確定で追加した販売・紛失は取り消され、持ち帰り・返却した在庫はイベントに戻ります。
        数えた残数と現金はそのまま残るので、直してから確定し直してください。受託先にすでに精算書を送っていた場合は、確定し直したあとの精算書を送り直してください。
      </p>
      <button
        className={`btn${armed ? ' danger' : ''}`}
        disabled={busy}
        onClick={async () => {
          if (!armed) return setArmed(true);
          setBusy(true);
          try {
            const r = await reopenClosing(db, ctx, eventId);
            toast(`確定を取り消しました(取り消した記録 ${r.voided}件・戻した在庫の動き ${r.reversed}件)`);
            onReopened();
          } catch (e) {
            toast(e instanceof Error ? e.message : String(e));
            setArmed(false);
          } finally {
            setBusy(false);
          }
        }}
      >
        {armed ? 'もう一度押すと、確定を取り消します' : '確定を取り消してやり直す'}
      </button>
      {armed && <button className="link-btn" onClick={() => setArmed(false)}>やめる</button>}
    </div>
  );
}
