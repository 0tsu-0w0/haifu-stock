import { useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { EventNav } from '../components/EventNav';
import { ChartSave } from '../components/ChartSave';
import { PageHeader } from '../components/PageHeader';
import { db } from '../app/db';
import { useCtx } from '../app/useCtx';
import { useDeviceNames } from '../app/useDeviceNames';
import { useToast } from '../components/Toast';
import { deviceLabel, saveDeviceName } from '../domain/devices';
import {
  boughtTogether, dayBreakdown, deviceBreakdown, paymentBreakdown, eventReport, ownerBreakdown, profitTimeline, salesDuration, scopeKey, scopeSnapshot, SLOT_MIN, type ProfitTimeline, type ReportScope, type ReportSlot,
} from '../domain/report';
import { DAY_MS, dayIndexOf, dayLabel, daysOf, eventTime, lastDayOf } from '../domain/eventDays';
import { eventItemsCsv, eventMoneyCsv, fileSafe, movementsCsv, salesCsv } from '../domain/backup';
import { downloadText, fileStamp } from '../lib/download';
import type { EventRow } from '../db/types';
import { hhmm, yen } from '../lib/format';
import { useEventData } from './useEventData';
import { BringReview } from '../components/BringReview';

const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);

// イベント後のレポート(F-701〜703)
export function ReportPage() {
  const { eventId = '' } = useParams();
  const data = useEventData(eventId);
  const ctx = useCtx();
  const names = useDeviceNames(ctx?.circleId);
  const [params, setParams] = useSearchParams();
  // 集計の範囲(F-708)。既定は全体(受託分を含む)
  const consignors = useMemo(() => {
    if (!data) return [];
    const ids = new Set(data.allEventItems.map((e) => data.itemById.get(e.item_id)?.owner_id));
    return data.owners.filter((o) => !o.is_self && ids.has(o.id));
  }, [data]);
  const raw = params.get('scope') ?? 'all';
  const scope: ReportScope = raw === 'all' || raw === 'self' ? raw : consignors.some((o) => o.id === raw) ? { ownerId: raw } : 'all';
  const scoped = useMemo(() => (data ? scopeSnapshot(data, scope) : null), [data, raw, consignors]); // eslint-disable-line react-hooks/exhaustive-deps
  const r = useMemo(() => (scoped ? eventReport(scoped) : null), [scoped]);
  const pt = useMemo(() => (scoped ? profitTimeline(scoped) : null), [scoped]);
  const devices = useMemo(() => (scoped ? deviceBreakdown(scoped) : []), [scoped]);
  const payments = useMemo(() => (scoped ? paymentBreakdown(scoped) : []), [scoped]);
  const together = useMemo(() => (scoped ? boughtTogether(scoped) : null), [scoped]);
  const duration = useMemo(() => (scoped ? salesDuration(scoped) : null), [scoped]);
  // 2日・3日開催(Issue #19): 日ごとの売上と、時間帯のグラフの日の切り替え(未選択は全日程を時刻ごとに合算)
  const [day, setDay] = useState<number | undefined>(undefined);
  const multi = !!data && daysOf(data.event) > 1;
  const byDay = useMemo(() => (scoped && multi ? dayBreakdown(scoped) : []), [scoped, multi]);
  const slotR = useMemo(() => (scoped && multi ? eventReport(scoped, day) : null), [scoped, multi, day]);
  const owners = useMemo(() => (data && consignors.length > 0 ? ownerBreakdown(data) : []), [data, consignors]);
  const isConsignor = typeof scope !== 'string';
  const scopeLabel = scope === 'all' ? '全体(受託分を含む)' : scope === 'self' ? '自分の分だけ' : `受託: ${consignors.find((o) => o.id === scope.ownerId)?.name}`;

  if (data === undefined) return <main className="page" />;
  if (data === null || !r) return <main className="page"><p>イベントが見つかりません。</p><Link to="/">ホームに戻る</Link></main>;

  return (
    <>
      <main className="page">
        <PageHeader title="レポート" sub={`${data.event.name}・${data.event.held_on}${multi ? `〜${lastDayOf(data.event)}` : ''}`} />
        {!data.closing && <p className="note">終了処理の前なので、途中経過です。</p>}
        {consignors.length > 0 && (
          <div className="scope-bar">
            <div className="chips" role="radiogroup" aria-label="集計の範囲">
              {([["all", "全体"], ["self", "自分の分"], ...consignors.map((o) => [o.id, o.name])] as [string, string][]).map(([k, label]) => (
                <button
                  key={k} className="chip" role="radio" aria-checked={scopeKey(scope) === k} aria-pressed={scopeKey(scope) === k}
                  onClick={() => setParams(k === "all" ? {} : { scope: k }, { replace: true })}
                >{label}</button>
              ))}
            </div>
            <p className="note">いまの表示: {scopeLabel}。持ち主は品目のいまの持ち主で数えます。</p>
          </div>
        )}

        <div className="metrics">
          <div className="metric"><small>売上</small><strong className="num">{yen(r.amount)}</strong></div>
          {!isConsignor && pt && (
            <div className="metric">
              <small>収支{pt.fixed === 0 ? '(経費は未入力)' : ''}</small>
              <strong className={`num ${pt.current >= 0 ? 'pos' : 'neg-num'}`}>{pt.current >= 0 ? '+' : ''}{yen(pt.current)}</strong>
            </div>
          )}
        </div>
        <div className={`metrics${isConsignor ? '' : ' three'}`}>
          <div className="metric"><small>販売部数</small><strong className="num">{r.qty}部</strong></div>
          <div className="metric"><small>取引件数</small><strong className="num">{r.txnCount}件</strong></div>
          <div className="metric"><small>客単価</small><strong className="num">{r.perCustomer === null ? '—' : yen(r.perCustomer)}</strong></div>
        </div>
        {r.discount > 0 && <p className="note">値引きの合計 {yen(r.discount)}(売上は値引き後の金額です)</p>}
        {duration && (
          <p className="note">
            販売時間 {Math.floor(duration.minutes / 60)}時間{duration.minutes % 60}分
            {duration.breakMinutes > 0 && `(休憩・離席 ${duration.breakMinutes}分を除く)`}
            {duration.minutes > 0 && `・1時間あたり ${yen(Math.round((r.amount / duration.minutes) * 60))}`}
          </p>
        )}

        {multi && (
          <>
            <h3 className="section">日ごとの売上</h3>
            <div className="card table-scroll">
              <table className="tbl small report-tbl">
                <thead><tr><th>日</th><th>売上</th><th>部数</th><th>取引</th><th>販売時間</th></tr></thead>
                <tbody>
                  {byDay.map((d) => (
                    <tr key={d.day}>
                      <td>{dayLabel(d.day)}</td>
                      <td className="num">{yen(d.amount)}</td>
                      <td className="num">{d.qty}部</td>
                      <td className="num">{d.txns}件</td>
                      <td className="num">{d.minutes === null ? '—' : `${Math.floor(d.minutes / 60)}:${String(d.minutes % 60).padStart(2, '0')}`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        <h3 className="section">時間帯ごとの売上({SLOT_MIN}分ごと)</h3>
        {multi && (
          <div className="chips" role="radiogroup" aria-label="表示する日">
            {[undefined, ...Array.from({ length: daysOf(data.event) }, (_, i) => i)].map((k) => (
              <button key={k ?? 'all'} className="chip" role="radio" aria-checked={day === k} aria-pressed={day === k} onClick={() => setDay(k)}>
                {k === undefined ? '全日程' : dayLabel(k)}
              </button>
            ))}
          </div>
        )}
        {(() => {
          const rs = slotR ?? r;
          // 2日目以降の完売は、グラフでは1日目の同じ時刻の位置に出す
          const soldOuts = !multi ? rs.soldOuts : rs.soldOuts
            .map((x) => ({ ...x, k: dayIndexOf(data.event, Date.parse(x.at)) }))
            .filter((x) => day === undefined || x.k === day)
            .map((x) => ({ name: day === undefined ? `${x.name}(${dayLabel(x.k)})` : x.name, at: new Date(Date.parse(x.at) - x.k * DAY_MS).toISOString() }));
          return rs.slots.length === 0
            ? <div className="card"><p className="note">{day === undefined ? 'まだ販売の記録がありません。' : 'この日の販売の記録はありません。'}</p></div>
            : <SlotChart slots={rs.slots} soldOuts={soldOuts} />;
        })()}
        {r.untimed.qty > 0 && <p className="note">終了処理で足した {r.untimed.qty}部 {yen(r.untimed.amount)} は、売れた時刻が分からないので、このグラフに入れていません。</p>}
        {multi && day === undefined && <p className="note">全日程は、日ごとの売上を同じ時刻ごとに足し合わせています。</p>}

        {scope === "all" && owners.length > 1 && (
          <>
            <h3 className="section">持ち主ごと</h3>
            <div className="card table-scroll">
              <table className="tbl small report-tbl">
                <thead><tr><th>持ち主</th><th>部数</th><th>売上</th><th>手数料</th></tr></thead>
                <tbody>
                  {owners.map((o) => (
                    <tr key={o.ownerId}>
                      <td>{o.isSelf ? o.name : <button className="link-btn" onClick={() => setParams({ scope: o.ownerId }, { replace: true })}>{o.name}</button>}</td>
                      <td className="num">{o.qty}</td>
                      <td className="num">{yen(o.amount)}</td>
                      <td className="num">{o.isSelf ? "—" : yen(o.fee)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="note">受託分の売上は受託元のものです。自分の収入になるのは手数料だけです。</p>
          </>
        )}

        {isConsignor ? null : <>
        <h3 className="section">黒字になった時刻</h3>
        {pt && pt.fixed === 0 ? (
          <div className="card">
            <p className="note">このイベントの経費が未入力です。出展費や交通費を入れると、何時に経費を取り戻したかを出せます。</p>
            <Link className="btn center" to={`/events/${eventId}/prepare?tab=expenses`}>経費を入れる</Link>
          </div>
        ) : pt && pt.points.length > 1 ? (
          <ProfitChart pt={pt} event={data.event} />
        ) : (
          <div className="card"><p className="note">まだ販売の記録がありません。</p></div>
        )}
        {scope === "self" && <p className="note">自分の分だけの収支です(受託手数料を含みません)。</p>}
        </>}

        {scope === 'all' && <BringReview data={data} />}

        <h3 className="section">品目ごと</h3>
        <div className="card table-scroll">
          <table className="tbl small report-tbl">
            <thead>
              <tr><th>品目</th><th>持込</th><th>販売</th><th>無償</th><th>残</th><th>消化率</th><th>完売</th></tr>
            </thead>
            <tbody>
              {r.rows.map((x) => (
                <tr key={x.itemId}>
                  <td>{x.name}{x.ownerName && <span className="ctag">{x.ownerName}</span>}</td>
                  <td className="num">{x.brought ?? '—'}</td>
                  <td className="num">{x.sold}</td>
                  <td className="num">{x.isSet ? '—' : x.given}</td>
                  <td className="num">{x.remaining ?? '—'}</td>
                  <td className="num">{pct(x.sellThrough)}</td>
                  <td className="num">{x.soldOutAt ? eventTime(data.event, x.soldOutAt) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="note">販売の部数には、セットで売れた分も含みます。セットの行は、セットとして売れた数です。消化率は 販売 ÷ 持ち込み です。</p>
        {together && together.pairs.length > 0 && (
          <>
            <h3 className="section">よく一緒に買われた組み合わせ</h3>
            <div className="card table-scroll">
              <table className="tbl small report-tbl">
                <thead><tr><th>組み合わせ</th><th>回数</th><th>割合</th></tr></thead>
                <tbody>
                  {together.pairs.map((x) => (
                    <tr key={x.a + x.b}><td>{x.a} + {x.b}</td><td className="num">{x.count}回</td><td className="num">{pct(x.share)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="note">2品目以上を一緒に買った取引 {together.multiTxns}件のうち、その2つが入っていた割合です。セットを作る参考にしてください。</p>
          </>
        )}
        {devices.length > 0 && (
          <>
            {payments.length > 1 && (
              <>
                <h3 className="section">支払い方法ごと</h3>
                <div className="card table-scroll">
                  <table className="tbl small report-tbl">
                    <thead><tr><th>支払い方法</th><th>件数</th><th>売上</th></tr></thead>
                    <tbody>
                      {payments.map((p) => (
                        <tr key={p.method}><td>{p.label}</td><td className="num">{p.txns}件</td><td className="num">{yen(p.amount)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="note">現金以外で受け取った分は、終了処理の現金の数え合わせに入れていません。</p>
              </>
            )}
            <h3 className="section">記録した端末ごと</h3>
            <div className="card table-scroll">
              <table className="tbl small report-tbl">
                <thead><tr><th>端末</th><th>販売</th><th>部数</th><th>売上</th><th>無償</th><th>取消</th><th>最後</th></tr></thead>
                <tbody>
                  {devices.map((d) => (
                    <tr key={d.deviceId}>
                      <td><DeviceName deviceId={d.deviceId} label={deviceLabel(names, d.deviceId, ctx?.deviceId)} current={names.get(d.deviceId) ?? ''} /></td>
                      <td className="num">{d.sales}件</td>
                      <td className="num">{d.qty}</td>
                      <td className="num">{yen(d.amount)}</td>
                      <td className="num">{d.giveaways}</td>
                      <td className="num">{d.voids}</td>
                      <td className="num">{d.lastAt ? eventTime(data.event, d.lastAt) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="note">取消は、その端末で取り消しを押した件数です(取り消された販売は、販売に数えません)。端末の名前を押すと付け直せます。名前のない端末は、末尾の4文字で見分けます。</p>
          </>
        )}
        <Link className="sub-link" to={`/analysis?tab=event&event=${eventId}`}>このイベントの損益分岐のグラフを見る</Link>

        <h3 className="section">CSVで書き出す</h3>
        <EventCsv circleId={data.event.circle_id} eventId={eventId} eventName={data.event.name} />
      </main>
      <EventNav eventId={eventId} current="report" />
    </>
  );
}

/** このイベントの分だけをCSVに書き出す(F-707) */
function EventCsv({ circleId, eventId, eventName }: { circleId: string; eventId: string; eventName: string }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const save = async (kind: string, make: () => Promise<string>) => {
    setBusy(true);
    try {
      downloadText(`haifu-${fileSafe(eventName)}-${kind}-${fileStamp()}.csv`, await make(), 'text/csv');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card">
      <p className="note">このイベントの分だけを、Excel や Googleスプレッドシートで開ける形で保存します。受託分も含む全体の記録です。全部のイベントをまとめて書き出すときは、設定の「データ」を使います。</p>
      <div className="csv-list">
        <button className="sbtn" disabled={busy} onClick={() => void save('items', () => eventItemsCsv(db, eventId))}>品目ごとの集計</button>
        <button className="sbtn" disabled={busy} onClick={() => void save('money', () => eventMoneyCsv(db, eventId))}>収支</button>
        <button className="sbtn" disabled={busy} onClick={() => void save('sales', () => salesCsv(db, circleId, eventId))}>取引明細</button>
        <button className="sbtn" disabled={busy} onClick={() => void save('stock', () => movementsCsv(db, circleId, eventId))}>在庫の履歴</button>
      </div>
    </div>
  );
}

const W = 340;
const H = 200;
const PAD = { l: 48, r: 8, t: 12, b: 28 };

function niceMax(v: number) {
  if (v <= 0) return 1000;
  const mag = 10 ** Math.floor(Math.log10(v));
  return ([1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= v) ?? v);
}

/** 30分ごとの売上の棒グラフ。完売した時刻を点線で重ねる。棒をなぞる・押すと、その枠の数字を出す */
function SlotChart({ slots, soldOuts }: { slots: ReportSlot[]; soldOuts: { name: string; at: string }[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = niceMax(Math.max(...slots.map((s) => s.amount)));
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;
  const bw = iw / slots.length;
  const t0 = Date.parse(slots[0].start);
  const span = slots.length * SLOT_MIN * 60_000;
  const x = (iso: string) => PAD.l + ((Date.parse(iso) - t0) / span) * iw;
  const y = (v: number) => PAD.t + ih - (v / max) * ih;
  const ticks = [0, max / 2, max];
  const labelEvery = Math.ceil(slots.length / 6);
  const h = hover !== null ? slots[hover] : null;

  return (
    <figure className="chart">
      <figcaption className="chart-head"><span className="chart-title">売上(円)</span><ChartSave name="時間帯ごとの売上" /></figcaption>
      <div className="chart-box">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="30分ごとの売上の棒グラフ" onPointerLeave={() => setHover(null)}>
          {ticks.map((t) => (
            <g key={t}>
              <line className={t === 0 ? 'axis-zero' : 'grid'} x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} />
              <text className="tick" x={PAD.l - 6} y={y(t) + 3} textAnchor="end">{Math.round(t).toLocaleString('ja-JP')}</text>
            </g>
          ))}
          {slots.map((s, i) => {
            const bx = PAD.l + i * bw + 1;
            const w = Math.max(1, bw - 2);
            const top = y(s.amount);
            const r = Math.min(4, w / 2, PAD.t + ih - top);
            return (
              <g key={s.start}>
                {s.amount > 0 && (
                  <path
                    className={`bar${hover === i ? ' on' : ''}`}
                    d={`M${bx},${PAD.t + ih} V${top + r} Q${bx},${top} ${bx + r},${top} H${bx + w - r} Q${bx + w},${top} ${bx + w},${top + r} V${PAD.t + ih} Z`}
                  />
                )}
                {i % labelEvery === 0 && <text className="tick" x={bx + w / 2} y={H - 10} textAnchor="middle">{hhmm(s.start)}</text>}
                <rect x={PAD.l + i * bw} y={PAD.t} width={bw} height={ih} fill="transparent" onPointerEnter={() => setHover(i)} onPointerDown={() => setHover(i)} />
              </g>
            );
          })}
          {soldOuts.map((s) => (
            <line key={s.name + s.at} className="vline" x1={x(s.at)} x2={x(s.at)} y1={PAD.t} y2={PAD.t + ih} />
          ))}
        </svg>
        {h && (
          <div className="chart-tip" style={{ left: `${((PAD.l + (hover! + 0.5) * bw) / W) * 100}%` }}>
            <div><span>{hhmm(h.start)}〜</span></div>
            <div><span>売上</span><b className="num">{yen(h.amount)}</b></div>
            <div><span>部数</span><b className="num">{h.qty}</b></div>
            <div><span>取引</span><b className="num">{h.txns}件</b></div>
          </div>
        )}
      </div>
      {soldOuts.length > 0 && (
        <p className="note sold-outs">点線は完売の時刻: {soldOuts.map((s) => `${s.name} ${hhmm(s.at)}`).join('、')}</p>
      )}
      <details className="slot-table">
        <summary>表で見る</summary>
        <table className="tbl small">
          <thead><tr><th>時刻</th><th>売上</th><th>部数</th><th>取引</th></tr></thead>
          <tbody>
            {slots.map((s) => (
              <tr key={s.start}><td>{hhmm(s.start)}〜</td><td className="num">{yen(s.amount)}</td><td className="num">{s.qty}</td><td className="num">{s.txns}</td></tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

/** 当日の時刻ごとの収支(F-1104)。経費のぶんマイナスから始まり、0 を超えたところが黒字になった時刻 */
function ProfitChart({ pt, event }: { pt: ProfitTimeline; event: EventRow }) {
  const [hover, setHover] = useState<number | null>(null);
  const t0 = Date.parse(pt.points[0].at);
  const t1 = Math.max(Date.parse(pt.points[pt.points.length - 1].at), t0 + 30 * 60_000);
  const lo = Math.min(...pt.points.map((p) => p.value), 0);
  const hi = Math.max(...pt.points.map((p) => p.value), 0);
  // 目盛りは切りのよい数にする(0 は必ず入る)
  const step = niceMax((hi - lo || 1000) / 4);
  const yMin = Math.floor(lo / step) * step;
  const yMax = Math.max(Math.ceil(hi / step) * step, yMin + step);
  const yTicks = Array.from({ length: Math.round((yMax - yMin) / step) + 1 }, (_, i) => yMin + i * step);
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;
  const x = (iso: string) => PAD.l + ((Date.parse(iso) - t0) / (t1 - t0)) * iw;
  const y = (v: number) => PAD.t + ih - ((v - yMin) / (yMax - yMin)) * ih;
  // 販売のたびに階段状に増える
  const d = pt.points.map((p, i) => (i === 0 ? `M${x(p.at)},${y(p.value)}` : `H${x(p.at)} V${y(p.value)}`)).join(' ');
  // 横軸の文字。1日だけなら時刻(重ならない間隔にする)、2日以上なら、その日の最初の販売のところに「2日目」と出す
  const xTicks: { at: string; label: string }[] = [];
  if (daysOf(event) > 1) {
    pt.points.forEach((p) => {
      const label = dayLabel(dayIndexOf(event, Date.parse(p.at)));
      if (!xTicks.some((t) => t.label === label)) xTicks.push({ at: p.at, label });
    });
  } else {
    const every = Math.max(1, Math.ceil((t1 - t0) / 3600_000 / 7)) * 3600_000;
    for (let h = Math.ceil(t0 / 3600_000) * 3600_000; h <= t1; h += every) {
      const at = new Date(h).toISOString();
      xTicks.push({ at, label: hhmm(at) });
    }
  }
  const h = hover !== null ? pt.points[hover] : null;
  const nearest = (clientX: number, rect: DOMRect) => {
    const sx = ((clientX - rect.left) / rect.width) * W;
    let best = 0;
    pt.points.forEach((p, i) => { if (Math.abs(x(p.at) - sx) < Math.abs(x(pt.points[best].at) - sx)) best = i; });
    return best;
  };

  return (
    <>
      <div className="metrics">
        <div className="metric"><small>経費</small><strong className="num">{yen(pt.fixed)}</strong></div>
        <div className="metric">
          <small>{pt.blackAt ? '黒字になった時刻' : '黒字まで'}</small>
          <strong className={`num ${pt.blackAt ? 'pos' : ''}`}>{pt.blackAt ? eventTime(event, pt.blackAt) : `あと${yen(-pt.current)}`}</strong>
        </div>
      </div>
      <figure className="chart">
        <figcaption className="chart-head"><span className="chart-title">収支(円)</span><ChartSave name="時刻ごとの収支" /></figcaption>
        <div className="chart-box">
          <svg
            viewBox={`0 0 ${W} ${H}`} role="img" aria-label="時刻ごとの収支の折れ線グラフ"
            onPointerMove={(e) => setHover(nearest(e.clientX, e.currentTarget.getBoundingClientRect()))}
            onPointerDown={(e) => setHover(nearest(e.clientX, e.currentTarget.getBoundingClientRect()))}
            onPointerLeave={() => setHover(null)}
          >
            {yTicks.map((v) => (
              <g key={v}>
                <line className={v === 0 ? 'axis-zero' : 'grid'} x1={PAD.l} x2={W - PAD.r} y1={y(v)} y2={y(v)} />
                <text className="tick" x={PAD.l - 6} y={y(v) + 3} textAnchor="end">{Math.round(v).toLocaleString('ja-JP')}</text>
              </g>
            ))}
            {xTicks.map((t) => (
              <text key={t.at} className="tick" x={x(t.at)} y={H - 10} textAnchor={W - PAD.r - x(t.at) < 14 ? 'end' : 'middle'}>{t.label}</text>
            ))}
            <path d={d} fill="none" stroke="var(--series-1)" strokeWidth="2" strokeLinejoin="round" />
            {pt.blackAt && (
              <>
                <line className="vline" x1={x(pt.blackAt)} x2={x(pt.blackAt)} y1={PAD.t} y2={PAD.t + ih} />
                <circle className="point" cx={x(pt.blackAt)} cy={y(0)} r="4" />
              </>
            )}
            {h && <circle className="hover-dot" cx={x(h.at)} cy={y(h.value)} r="4" fill="var(--series-1)" />}
          </svg>
          {h && (
            <div className="chart-tip" style={{ left: `${(x(h.at) / W) * 100}%` }}>
              <div><span>{eventTime(event, h.at)}</span></div>
              <div><span>収支</span><b className="num">{h.value >= 0 ? '+' : ''}{yen(h.value)}</b></div>
            </div>
          )}
        </div>
        <p className="note sold-outs">
          {pt.blackAt ? `点線が黒字になった時刻(${eventTime(event, pt.blackAt)})です。` : 'まだ経費を取り戻していません。'}
          収支 = 自分の分の売上 − 原価 + 受託手数料 − 経費。原価は刷り記録の1部あたりの印刷費です。
        </p>
      </figure>
    </>
  );
}

/** 端末の名前。押すとその場で付け直せる(サークル主) */
function DeviceName({ deviceId, label, current }: { deviceId: string; label: string; current: string }) {
  const ctx = useCtx();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [v, setV] = useState(current);
  if (!editing) {
    return <button className="link-btn dev-name" onClick={() => { setV(current); setEditing(true); }}>{label}</button>;
  }
  return (
    <form
      className="dev-edit"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          await saveDeviceName(db, ctx!, deviceId, v);
          setEditing(false);
          toast('端末の名前を保存しました');
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err));
        }
      }}
    >
      <input aria-label="端末の名前" value={v} maxLength={30} autoFocus onChange={(e) => setV(e.target.value)} placeholder="Aさんのスマホ" />
      <button className="sbtn">保存</button>
    </form>
  );
}
