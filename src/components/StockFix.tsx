import { useState } from 'react';
import { db } from '../app/db';
import type { Location } from '../db/types';
import { STOCKTAKE_REASON, recordStocktake, type StocktakeReason } from '../domain/catalog';
import type { Ctx } from '../domain/record';
import { NumberField } from './NumberField';
import { useToast } from './Toast';

/**
 * 品目の「手元の在庫」(F-204)。保管場所ごとの記録上の数を出し、実際の数に直せる。
 * 再版の目安がこの数を使うので、「家の在庫を数える」がオフでも出す。差は理由つきの「調整」として残す
 */
export function StockFix({ ctx, itemId, itemName, rows }: { ctx: Ctx; itemId: string; itemName: string; rows: { loc: Location; qty: number }[] }) {
  const toast = useToast();
  const [fixing, setFixing] = useState<string | null>(null);
  const [counted, setCounted] = useState(0);
  const [reason, setReason] = useState<StocktakeReason | null>(null);
  const [busy, setBusy] = useState(false);

  const open = (r: { loc: Location; qty: number }) => {
    setFixing(r.loc.id);
    setCounted(Math.max(r.qty, 0));
    setReason(null);
  };
  async function save(locationId: string, picked: StocktakeReason) {
    setBusy(true);
    try {
      await recordStocktake(db, ctx, { locationId, lines: [{ itemId, counted, reason: picked }] });
      toast(`${itemName}の在庫を${counted}部に直しました`);
      setFixing(null);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card">
      {rows.map((r) => {
        const diff = counted - r.qty;
        const picked = reason ?? (diff < 0 ? 'mail_order' : 'found');
        return (
          <div key={r.loc.id} className="stock-row">
            <div className="rowx">
              <span>{r.loc.name}</span>
              <span className="rowx-end">
                <b className={`num${r.qty < 0 ? ' neg-num' : ''}`}>{r.qty}部</b>
                {fixing === r.loc.id
                  ? <button className="sbtn" onClick={() => setFixing(null)}>やめる</button>
                  : <button className="sbtn" aria-label={`${r.loc.name}の在庫を直す`} onClick={() => open(r)}>直す</button>}
              </span>
            </div>
            {r.qty < 0 && fixing !== r.loc.id && <p className="msg">刷り記録より多く持ち込んだため、マイナスになっています。刷り記録を足すか、実際の数に直してください。</p>}
            {fixing === r.loc.id && (
              <div className="subform">
                <div className="rowx">
                  <label htmlFor={`fix-${r.loc.id}`}>実際の数</label>
                  <NumberField id={`fix-${r.loc.id}`} label={`${r.loc.name}にある実際の数`} value={counted} onCommit={setCounted} />
                </div>
                {diff !== 0 && (
                  <div className="rowx">
                    <label htmlFor={`why-${r.loc.id}`}>理由 <b className={`num ${diff < 0 ? 'neg-num' : 'pos'}`}>{diff > 0 ? `+${diff}` : `−${-diff}`}部</b></label>
                    <select id={`why-${r.loc.id}`} value={picked} onChange={(e) => setReason(e.target.value as StocktakeReason)}>
                      {(Object.keys(STOCKTAKE_REASON) as StocktakeReason[]).map((k) => <option key={k} value={k}>{STOCKTAKE_REASON[k]}</option>)}
                    </select>
                  </div>
                )}
                <button className="btn primary" disabled={busy || diff === 0} onClick={() => void save(r.loc.id, picked)}>
                  {diff === 0 ? '記録と同じ数です' : `${counted}部に直す`}
                </button>
              </div>
            )}
          </div>
        );
      })}
      <p className="note">通販で送った分や手渡しした分など、アプリの外で減ったときに直します。再版の目安は、この数を引いて計算します。イベントに持ち込んだ分と委託先にある分は入りません。</p>
    </div>
  );
}
