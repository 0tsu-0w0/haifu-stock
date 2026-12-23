import { PAYMENT_LABEL, methodOf } from './payment';
import { lineAmount } from './ledger';
import type { PaymentMethod, SetComponent, Txn, TxnLine } from '../db/types';

// レジのカート。売れる部数の計算と、途中のカートを端末に控える形(画面が閉じても続きから使えるように)

/** 途中のカートを使い続ける時間。これより古いものは、もう済んだ会計とみなして捨てる */
export const DRAFT_MAX_AGE_MS = 3 * 60 * 60 * 1000;

export interface CartDraft {
  lines: [itemId: string, qty: number][];
  method: PaymentMethod;
  /** 預かり金額 */
  paid: number | 'exact' | null;
  /** 受け取る金額を手で入れていれば、その文字(値引き。F-409) */
  payInput: string;
  reason: string;
  /** 記録を直しているときの、元の取引 */
  replaces: string | null;
  savedAt: number;
}

/** 控えを読む。壊れている・古い・中身がないときは null */
export function parseDraft(raw: string | null, now: number): CartDraft | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as Partial<CartDraft> | null;
    if (!d || typeof d.savedAt !== 'number' || now - d.savedAt > DRAFT_MAX_AGE_MS || !Array.isArray(d.lines)) return null;
    const lines = d.lines.filter((l) => Array.isArray(l) && typeof l[0] === 'string' && Number.isInteger(l[1]) && l[1] > 0);
    if (lines.length === 0) return null;
    return {
      lines,
      method: d.method && d.method in PAYMENT_LABEL ? d.method : 'cash',
      paid: d.paid === 'exact' || (typeof d.paid === 'number' && d.paid > 0) ? d.paid : null,
      payInput: typeof d.payInput === 'string' && /^\d*$/.test(d.payInput) ? d.payInput : '',
      reason: typeof d.reason === 'string' ? d.reason : '',
      replaces: typeof d.replaces === 'string' ? d.replaces : null,
      savedAt: d.savedAt,
    };
  } catch {
    return null;
  }
}

/** 記録済みの販売を、カートに入れ直した形にする(記録を直すとき) */
export function draftFromSale(t: Txn, lines: TxnLine[], now: number): CartDraft {
  const qty = new Map<string, number>();
  for (const l of lines) qty.set(l.item_id, (qty.get(l.item_id) ?? 0) + l.qty);
  const discounted = lines.some((l) => (l.discount ?? 0) > 0);
  return {
    lines: [...qty],
    method: methodOf(t),
    paid: t.paid_amount,
    payInput: discounted ? String(lines.reduce((a, l) => a + lineAmount(l), 0)) : '',
    reason: discounted ? t.note ?? '' : '',
    replaces: t.id,
    savedAt: now,
  };
}

/** セットは構成品に開いて、品目ごとの部数にする */
export function expandSets(lines: Iterable<[string, number]>, setComponents: SetComponent[]): Map<string, number> {
  const out = new Map<string, number>();
  const add = (id: string, q: number) => out.set(id, (out.get(id) ?? 0) + q);
  for (const [id, q] of lines) {
    const comps = setComponents.filter((c) => c.set_item_id === id);
    if (comps.length === 0) add(id, q);
    else for (const c of comps) add(c.component_item_id, c.qty * q);
  }
  return out;
}

/**
 * あと何部売れるか = 残り − カートの分 − 取り置きの分 + 直している記録の分。
 * セットと単品を一緒に入れたときも、構成品の数で数える
 */
export function sellable(itemId: string, a: {
  remaining: (id: string) => number;
  held: Map<string, number>;
  cart: Iterable<[string, number]>;
  /** 直している元の記録の中身。決済すると取り消されるので、その分は売れる */
  replaced?: Iterable<[string, number]>;
  setComponents: SetComponent[];
}): number {
  const used = expandSets(a.cart, a.setComponents);
  const back = expandSets(a.replaced ?? [], a.setComponents);
  const one = (id: string) => a.remaining(id) - (used.get(id) ?? 0) - (a.held.get(id) ?? 0) + (back.get(id) ?? 0);
  const comps = a.setComponents.filter((c) => c.set_item_id === itemId);
  return comps.length ? Math.min(...comps.map((c) => Math.floor(one(c.component_item_id) / c.qty))) : one(itemId);
}
