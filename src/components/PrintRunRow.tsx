import { useLiveQuery } from 'dexie-react-hooks';
import { useState } from 'react';
import { db } from '../app/db';
import type { PrintRun } from '../db/types';
import { printRunLocation, updatePrintRun } from '../domain/catalog';
import type { Ctx } from '../domain/record';
import { yen } from '../lib/format';
import { useToast } from './Toast';

/** 刷り記録の1行(F-102)。入れ間違えた部数・印刷費・日付・印刷所を、その場で直せる */
export function PrintRunRow({ ctx, run }: { ctx: Ctx; run: PrintRun }) {
  const toast = useToast();
  const loc = useLiveQuery(async () => (await printRunLocation(db, run)) ?? null, [run.id]);
  const [form, setForm] = useState<{ qty: string; cost: string; date: string; printer: string } | null>(null);
  const [fixStock, setFixStock] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const label = run.edition === 1 ? '初版' : `第${run.edition}版`;
  const direct = loc?.kind === 'event';
  const diff = form && form.qty !== '' ? Number(form.qty) - run.qty : 0;
  const digits = (s: string) => s.replace(/\D/g, '');

  function toggle() {
    setError('');
    setFixStock(true);
    setForm(form ? null : { qty: String(run.qty), cost: String(run.total_cost), date: run.printed_on ?? '', printer: run.printer ?? '' });
  }

  async function save() {
    if (!form) return;
    setError('');
    setBusy(true);
    try {
      await updatePrintRun(db, ctx, {
        id: run.id, qty: Number(form.qty || NaN), totalCost: Number(form.cost || NaN),
        printedOn: form.date || null, printer: form.printer, fixStock,
      });
      setForm(null);
      toast(`${label}の刷り記録を直しました`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stock-row">
      <div className="rowx">
        <span>
          {label}{run.printed_on ? `・${run.printed_on}` : ''}{run.printer ? `・${run.printer}` : ''}
          <br /><span className="k num">{run.qty}部 {yen(run.total_cost)}</span>
        </span>
        <button className="sbtn" aria-expanded={!!form} aria-label={form ? undefined : `${label}の刷り記録を直す`} onClick={toggle}>{form ? 'やめる' : '直す'}</button>
      </div>
      {form && (
        <form className="subform form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <div className="two">
            <span>
              <label htmlFor={`rq-${run.id}`}>刷った部数</label>
              <input id={`rq-${run.id}`} inputMode="numeric" disabled={direct} value={form.qty} onChange={(e) => setForm({ ...form, qty: digits(e.target.value) })} />
            </span>
            <span>
              <label htmlFor={`rc-${run.id}`}>印刷費(円)</label>
              <input id={`rc-${run.id}`} inputMode="numeric" value={form.cost} onChange={(e) => setForm({ ...form, cost: digits(e.target.value) })} />
            </span>
          </div>
          <div className="two">
            <span>
              <label htmlFor={`rd-${run.id}`}>刷った日</label>
              <input id={`rd-${run.id}`} type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
            </span>
            <span>
              <label htmlFor={`rp-${run.id}`}>印刷所</label>
              <input id={`rp-${run.id}`} value={form.printer} onChange={(e) => setForm({ ...form, printer: e.target.value })} placeholder="任意" />
            </span>
          </div>
          {direct && <p className="note">会場に直接搬入した分なので、部数はここでは直せません。持ち込んだ数は、イベントの準備か終了処理で直してください。</p>}
          {diff !== 0 && loc && !direct && (
            <label className="check">
              <input type="checkbox" checked={fixStock} onChange={(e) => setFixStock(e.target.checked)} />
              <span>{loc.name}の在庫も{Math.abs(diff)}部{diff > 0 ? '増やす' : '減らす'}<small className="k">(もう「手元の在庫」で直してあれば、外してください)</small></span>
            </label>
          )}
          <p className="note">印刷費や部数を直すと、これまでのイベントの原価と収支も計算し直します。</p>
          {error && <p className="error">{error}</p>}
          <button className="btn primary" disabled={busy}>この内容に直す</button>
        </form>
      )}
    </div>
  );
}
