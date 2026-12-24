import { describe, expect, it } from 'vitest';
import { freshDb } from '../test/helpers';
import { DEFAULT_FORECAST, decayRates, loadAnalysis, type AnalysisData, type Observation } from './analysis';
import { addPrintRun, deleteEvent, prepareEvent, restoreEvent, saveExpense, saveItem } from './catalog';
import { confirmClosing, currentMoney } from './closing';
import { lastActiveTxn } from './ledger';
import { applyEdit, pruneEdits, type LineEdits, type SavedLine } from './prepareEdits';
import { recordSale, voidTransaction } from './record';
import { createCircle, createEvent } from './setup';
import { loadEventSnapshot } from './snapshot';

const saved = (bring: number, x: Partial<SavedLine> = {}): SavedLine => ({ itemId: 'a', included: true, bring, priceOverride: null, savedOrder: 0, ...x });

describe('準備の画面の、まだ反映していない変更', () => {
  it('変えた項目だけを重ね、ほかの項目はいまの保存済みの値のままにする', () => {
    const edits: LineEdits = new Map([['a', { priceOverride: 500 }]]);
    // 価格だけ変えている間に、ほかの端末で持ち込みが 10 → 30 になった
    expect(applyEdit(saved(30), edits.get('a'))).toEqual({ itemId: 'a', included: true, bring: 30, priceOverride: 500 });
  });
  it('保存済みと同じになった項目は落とす。残る変更があれば残す', () => {
    const edits: LineEdits = new Map([['a', { bring: 20, priceOverride: 500, included: true, sortOrder: 0 }]]);
    expect(pruneEdits(edits, () => saved(20)).get('a')).toEqual({ priceOverride: 500 });
    expect(pruneEdits(edits, () => saved(20, { priceOverride: 500 })).size).toBe(0);
  });
  it('落とすものがなければ同じものを返す(画面を描き直し続けない)', () => {
    const edits: LineEdits = new Map([['a', { bring: 5 }]]);
    expect(pruneEdits(edits, () => saved(20))).toBe(edits);
  });
});

async function setup() {
  const db = freshDb('edits');
  const ctx = await createCircle(db, 'テストサークル');
  const self = (await db.owners.filter((o) => o.is_self).first())!;
  const home = (await db.locations.filter((l) => l.kind === 'storage').first())!;
  const a = await saveItem(db, ctx, { name: '新刊A', kind: 'book', price: 800, ownerId: self.id, lowThreshold: 3 });
  await addPrintRun(db, ctx, { itemId: a.id, qty: 100, totalCost: 0, printedOn: '2026-01-01', toLocationId: home.id });
  const ev = await createEvent(db, ctx, { name: 'イベント', heldOn: '2026-05-01' });
  await prepareEvent(db, ctx, ev.id, [{ itemId: a.id, included: true, bring: 10, priceOverride: null }], { storageId: home.id });
  return { db, ctx, home, a, ev };
}

it('レジの取り消しの対象は、その端末で最後に記録したもの', async () => {
  const { db, ctx, a, ev } = await setup();
  let clock = Date.parse('2026-05-01T02:00:00Z');
  const mine = { ...ctx, now: () => new Date((clock += 1000)) };
  const other = { ...mine, deviceId: crypto.randomUUID() };
  const line = { eventId: ev.id, lines: [{ itemId: a.id, qty: 1 }] };
  const t1 = await recordSale(db, mine, line);
  const t2 = await recordSale(db, other, line);
  const txns = () => db.transactions.where('event_id').equals(ev.id).toArray();
  expect(lastActiveTxn(await txns(), ctx.deviceId)?.id).toBe(t1.id);
  expect(lastActiveTxn(await txns(), other.deviceId)?.id).toBe(t2.id);
  await voidTransaction(db, mine, t1.id);
  expect(lastActiveTxn(await txns(), ctx.deviceId)).toBeUndefined();
});

it('確定したあとに経費を入れても、収支に入る。内容を書ける', async () => {
  const { db, ctx, home, a, ev } = await setup();
  await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a.id, qty: 2 }] });
  await confirmClosing(db, ctx, ev.id, { returnLocationId: home.id });
  const e = await saveExpense(db, ctx, { eventId: ev.id, category: 'transport', label: ' 新幹線 ', planned: 500, actual: null });
  expect(e.label).toBe('新幹線');
  expect(currentMoney((await loadEventSnapshot(db, ev.id))!).profit).toBe(1600 - 500);
});

it('削除したイベントの販売は、累計の販売に入れない。元に戻すと入る', async () => {
  const { db, ctx, home, a, ev } = await setup();
  await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a.id, qty: 3 }] });
  await deleteEvent(db, ctx, ev.id, { storageId: home.id });
  expect((await loadAnalysis(db, ctx.circleId)).soldTotals.get(a.id)).toBeUndefined();
  await restoreEvent(db, ctx, ev.id);
  expect((await loadAnalysis(db, ctx.circleId)).soldTotals.get(a.id)?.qty).toBe(3);
});

it('減衰率は、開催日数の違いをならして比べる', () => {
  const ob = (demand: number, days: number) => ({ demand, days }) as Observation;
  const data = { histories: new Map([['a', { observations: [ob(40, 2), ob(16, 1)] }]]) } as unknown as AnalysisData;
  expect(decayRates(data, DEFAULT_FORECAST).standard).toBeCloseTo(0.8); // 1日あたり 20 → 16
});
