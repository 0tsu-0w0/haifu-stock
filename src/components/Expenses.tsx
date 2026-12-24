import { useEffect, useState } from 'react';
import { db } from '../app/db';
import type { Expense, ExpenseCategory } from '../db/types';
import { EXPENSE_LABEL, saveExpense } from '../domain/catalog';
import type { Ctx } from '../domain/record';
import { useOnce } from '../lib/once';
import { useToast } from './Toast';

const digits = (v: string) => v.replace(/\D/g, '');
const amountOf = (e: Expense) => e.actual_amount ?? e.planned_amount ?? 0;

/** 経費の1行(F-309)。金額を変えて欄を離れたときだけ保存する。空にすると消す */
export function ExpenseRow({ ctx, expense: e }: { ctx: Ctx; expense: Expense }) {
  const toast = useToast();
  const saved = amountOf(e);
  const [text, setText] = useState(String(saved));
  // ほかの端末で変わった金額も出す
  useEffect(() => setText(String(saved)), [saved]);
  const label = e.label ?? EXPENSE_LABEL[e.category];

  async function save() {
    const v = Number(text || 0);
    if (v === saved) return setText(String(saved));
    try {
      await saveExpense(db, ctx, { id: e.id, eventId: e.event_id, category: e.category, label, planned: v ? e.planned_amount : 0, actual: v });
      toast(v ? `${label}を保存しました` : `${label}を消しました`);
    } catch (err) {
      setText(String(saved));
      toast(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="rowx">
      <span>{label}{e.equipment_id && <small className="k"> 備品</small>}</span>
      <span className="exp-amount">
        <input
          className="price-in" inputMode="numeric" aria-label={`${label}の金額`} value={text}
          onChange={(ev) => setText(digits(ev.target.value))} onBlur={() => void save()}
          onKeyDown={(ev) => { if (ev.key === 'Enter') ev.currentTarget.blur(); }}
        />
        <small className="k">円</small>
      </span>
    </div>
  );
}

/** 経費を足す。内容を書くと、「交通費」が2件あっても見分けられる */
export function ExpenseAdd({ ctx, eventId }: { ctx: Ctx; eventId: string }) {
  const toast = useToast();
  const once = useOnce();
  const [form, setForm] = useState<{ category: ExpenseCategory; label: string; amount: string }>({ category: 'booth_fee', label: '', amount: '' });
  return (
    <form
      className="exp-add"
      onSubmit={async (e) => {
        e.preventDefault();
        const v = Number(form.amount);
        if (!Number.isInteger(v) || v <= 0) return toast('金額を入れてください');
        await once(async () => {
        try {
          await saveExpense(db, ctx, { eventId, category: form.category, label: form.label, planned: v, actual: null });
          setForm({ ...form, label: '', amount: '' });
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err));
        }
        });
      }}
    >
      <select aria-label="経費の種類" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value as ExpenseCategory })}>
        {(Object.keys(EXPENSE_LABEL) as ExpenseCategory[]).map((k) => <option key={k} value={k}>{EXPENSE_LABEL[k]}</option>)}
      </select>
      <input className="price-in" inputMode="numeric" aria-label="金額" placeholder="7000" value={form.amount} onChange={(e) => setForm({ ...form, amount: digits(e.target.value) })} />
      <button className="sbtn">追加</button>
      <input className="exp-label" aria-label="経費の内容" maxLength={50} placeholder="内容(任意。例: 新幹線 往復)" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} />
    </form>
  );
}
