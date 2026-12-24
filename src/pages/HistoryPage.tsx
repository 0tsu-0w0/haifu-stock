import { Fragment, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { readDraft, writeDraft } from '../app/cartDraft';
import { db } from '../app/db';
import { useCtx } from '../app/useCtx';
import { useDeviceNames } from '../app/useDeviceNames';
import { EventNav } from '../components/EventNav';
import { useToast } from '../components/Toast';
import { draftFromSale } from '../domain/cart';
import { deviceLabel } from '../domain/devices';
import { dayIndexOf, dayLabel, daysOf } from '../domain/eventDays';
import { filterHistory, historyRows, type HistoryFilter, type HistoryRow } from '../domain/history';
import { PAYMENT_LABEL, methodOf } from '../domain/payment';
import { voidTransaction } from '../domain/record';
import { hhmm, yen } from '../lib/format';
import { useEventData } from './useEventData';

const FILTERS: [HistoryFilter, string][] = [['all', 'すべて'], ['sale', '販売'], ['giveaway', '見本誌など'], ['voided', '取り消し済み']];

// レジの履歴(F-404、F-1008)。どの端末の記録でも、ここから取り消せる。
// 取り消しても記録は消えず、「取り消し済み」として残る。
// 部数や支払い方法の間違いは「中身を直す」でレジのカートに戻し、記録し直す
export function HistoryPage() {
  const { eventId = '' } = useParams();
  const ctx = useCtx();
  const names = useDeviceNames(ctx?.circleId);
  const data = useEventData(eventId);
  const toast = useToast();
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const navigate = useNavigate();
  const [open, setOpen] = useState<string | null>(null);

  const rows = useMemo(() => (data ? historyRows(data.txns, data.linesByTxn, data.itemById) : []), [data]);
  const shown = useMemo(() => filterHistory(rows, filter), [rows, filter]);

  if (data === undefined || ctx === undefined) return <main className="page" />;
  if (data === null || ctx === null) {
    return (
      <main className="page">
        <p>イベントが見つかりません。</p>
        <Link to="/">ホームに戻る</Link>
      </main>
    );
  }

  const locked = !!data.closing;
  const active = rows.filter((r) => !r.voided);
  const sales = active.filter((r) => r.kind === 'sale');
  // 2日以上のイベントでは、日の変わり目に見出しを出す
  const dayOf = (r: HistoryRow | undefined) => (r && daysOf(data.event) > 1 ? dayIndexOf(data.event, Date.parse(r.txn.recorded_at)) : null);
  const labelOf = (id: string) => deviceLabel(names, id, ctx.deviceId);

  async function undo(r: HistoryRow) {
    setOpen(null);
    try {
      await voidTransaction(db, ctx!, r.txn.id);
      toast(`取り消し: ${r.label}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }

  // 取り置きを渡した記録は、取り消すと取り置き中に戻る(直すと、取り置きとのつながりが切れる)
  const handed = new Set(data.reservations.map((r) => r.transaction_id));
  const canFix = (r: HistoryRow) => r.kind === 'sale' && r.txn.source === 'register' && !handed.has(r.txn.id);

  function fix(r: HistoryRow) {
    if (readDraft(eventId)) return toast('レジに途中のカートがあります。先に決済するか、空にしてください');
    if (!writeDraft(eventId, draftFromSale(r.txn, data!.linesByTxn.get(r.txn.id) ?? [], Date.now()))) {
      return toast('この端末では直せません。取り消してから、レジで記録し直してください');
    }
    navigate(`/events/${eventId}/register`, { replace: true });
  }

  return (
    <div className="closing">
      <header className="c-top">
        <div className="c-title">
          <b>記録の履歴</b>
          <span>{data.event.name}</span>
        </div>
      </header>

      <main className="c-body">
        <div className="metrics">
          <div className="metric"><small>販売</small><strong className="num">{sales.length}件 {yen(sales.reduce((a, r) => a + r.amount, 0))}</strong></div>
          <div className="metric"><small>取り消し済み</small><strong className="num">{rows.length - active.length}件</strong></div>
        </div>
        {locked && <p className="note">終了処理を確定済みのため、取り消しはできません。</p>}

        <div className="chips" role="group" aria-label="表示する記録">
          {FILTERS.map(([k, label]) => (
            <button key={k} className="chip" aria-pressed={filter === k} onClick={() => { setFilter(k); setOpen(null); }}>
              {label}
            </button>
          ))}
        </div>

        {shown.length === 0 && <p className="note">該当する記録はありません。</p>}
        <ul className={`hist${locked ? ' locked' : ''}`}>
          {shown.map((r, i) => (
            <Fragment key={r.txn.id}>
            {dayOf(r) !== null && dayOf(r) !== dayOf(shown[i - 1]) && <li className="hist-day"><b>{dayLabel(dayOf(r)!)}</b></li>}
            <li className={`hr${r.voided ? ' void' : ''}`}>
              <time className="num">{hhmm(r.txn.recorded_at)}</time>
              <span className="what">
                <span className="label">{r.label}</span>
                <small>
                  {labelOf(r.txn.device_id)}
                  {r.kind === 'sale' && methodOf(r.txn) !== 'cash' && `・${PAYMENT_LABEL[methodOf(r.txn)]}`}
                  {r.discount > 0 && `・値引き ${yen(r.discount)}${r.txn.note ? `(${r.txn.note})` : ''}`}
                  {r.txn.paid_amount !== null && `・預かり ${yen(r.txn.paid_amount)}`}
                  {r.txn.zero_stock_override && '・残数0で記録'}
                  {r.txn.source === 'closing' && '・終了処理で追加'}
                  {r.voided && `・${hhmm(r.voided.recorded_at)} に取り消し`}
                </small>
              </span>
              <span className="amt num">{r.kind === 'sale' ? yen(r.amount) : '—'}</span>
              {!r.voided && !locked && (
                <button
                  className="undo"
                  aria-expanded={open === r.txn.id}
                  onClick={() => setOpen((o) => (o === r.txn.id ? null : r.txn.id))}
                  aria-label={`${r.label} の記録を${canFix(r) ? '直す・取り消す' : '取り消す'}`}
                >
                  {open === r.txn.id ? '閉じる' : canFix(r) ? '直す・取消' : '取り消し'}
                </button>
              )}
              {!r.voided && !locked && open === r.txn.id && (
                <div className="hr-acts">
                  {canFix(r) && <button className="sbtn" onClick={() => fix(r)}>中身を直す</button>}
                  <button className="sbtn danger" onClick={() => void undo(r)}>この記録を取り消す</button>
                </div>
              )}
            </li>
            </Fragment>
          ))}
        </ul>
      </main>
      <EventNav eventId={eventId} current="history" />
    </div>
  );
}
