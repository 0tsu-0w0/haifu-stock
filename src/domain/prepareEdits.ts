import type { PrepareLine } from './catalog';

// 準備の画面で、まだ反映していない変更。品目ごとに「変えた項目だけ」を持つ。
// 画面を開いたときの値を全部持つと、開いている間にほかの端末で変わった数を、古い数で上書きしてしまうため

export type LineEdit = Partial<Omit<PrepareLine, 'itemId'>>;
export type LineEdits = Map<string, LineEdit>;

export interface SavedLine extends PrepareLine {
  /** レジでの並び順。まだイベントに入れていなければ undefined */
  savedOrder?: number;
}

/** 保存済みの状態に、変えた項目を重ねる */
export const applyEdit = (saved: PrepareLine, edit: LineEdit | undefined): PrepareLine =>
  ({ itemId: saved.itemId, included: saved.included, bring: saved.bring, priceOverride: saved.priceOverride, ...edit });

/** 保存済みの状態と同じになった項目を落とす(反映し終えたもの・元に戻したもの)。変わらなければ同じ Map を返す */
export function pruneEdits(edits: LineEdits, savedOf: (itemId: string) => SavedLine): LineEdits {
  let changed = false;
  const out: LineEdits = new Map();
  for (const [id, e] of edits) {
    const s = savedOf(id);
    const same: Record<keyof LineEdit, boolean> = {
      included: e.included === s.included, bring: e.bring === s.bring,
      priceOverride: (e.priceOverride ?? null) === (s.priceOverride ?? null),
      sortOrder: e.sortOrder === s.savedOrder, suggested: true,
    };
    const kept = Object.fromEntries(Object.entries(e).filter(([k]) => !same[k as keyof LineEdit])) as LineEdit;
    if (Object.keys(kept).length !== Object.keys(e).length) changed = true;
    if (Object.keys(kept).length > 0) out.set(id, kept);
    else changed = true;
  }
  return changed ? out : edits;
}
