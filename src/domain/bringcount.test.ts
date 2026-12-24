import { describe, expect, it } from 'vitest';
import { freshDb } from '../test/helpers';
import { eventMoneyCsv } from './backup';
import { addPrintRun, prepareEvent, printRunLocation, saveItem, saveOwner, updatePrintRun } from './catalog';
import { confirmClosing, currentMoney, reopenClosing, saveCountFrom, planCounts } from './closing';
import { recordConsignReport, saveConsignee, sendToConsignee } from './consignOut';
import { recordSale } from './record';
import { eventReport } from './report';
import { createCircle, createEvent } from './setup';
import { deriveEvent, loadEventSnapshot } from './snapshot';
import { storageStock } from './stock';
import { putAndQueue } from '../db/local';
import { yearsWithData } from './yearly';

async function setup() {
  const db = freshDb('bringcount');
  const ctx = await createCircle(db, 'テストサークル');
  const self = (await db.owners.filter((o) => o.is_self).first())!;
  const home = (await db.locations.filter((l) => l.kind === 'storage').first())!;
  const a = await saveItem(db, ctx, { name: '新刊A', kind: 'book', price: 800, ownerId: self.id, lowThreshold: 3 });
  const run = await addPrintRun(db, ctx, { itemId: a.id, qty: 100, totalCost: 30000, printedOn: '2026-01-01', toLocationId: home.id });
  const ev = await createEvent(db, ctx, { name: 'イベント', heldOn: '2026-12-01' });
  const bring = (itemId: string, qty: number, included = true) =>
    prepareEvent(db, ctx, ev.id, [{ itemId, included, bring: qty, priceOverride: null }], { storageId: home.id });
  const snap = async () => (await loadEventSnapshot(db, ev.id))!;
  const at = async (id: string) => deriveEvent(await snap()).summary.get(id)!;
  const homeQty = async () => (await storageStock(db, ctx.circleId)).get(`${a.id}|${home.id}`);
  return { db, ctx, home, a, run, ev, bring, snap, at, homeQty };
}

describe('持ち込みの数え方', () => {
  it('準備で減らした分は持ち込みに数えず、減らした数を売り切れば完売になる', async () => {
    const { db, ctx, a, ev, bring, snap, at } = await setup();
    await bring(a.id, 50);
    await bring(a.id, 30);
    expect(await at(a.id)).toMatchObject({ brought: 30, takenBack: 0, remaining: 30 });
    await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a.id, qty: 30 }] });
    const row = eventReport(await snap()).rows[0];
    expect(row).toMatchObject({ brought: 30, remaining: 0, sellThrough: 1 });
    expect(row.soldOutAt).not.toBeNull();
  });

  it('受託品の預かり数を減らしたとき・持ち込みから外したときも同じ', async () => {
    const { db, ctx, a, bring, at } = await setup();
    const o = await saveOwner(db, ctx, { name: 'サークルB', feeRate: 0.1 });
    const c = await saveItem(db, ctx, { name: '友人の本', kind: 'book', price: 500, ownerId: o.id, lowThreshold: 3 });
    await bring(c.id, 20);
    await bring(c.id, 12);
    expect(await at(c.id)).toMatchObject({ brought: 12, takenBack: 0, remaining: 12 });
    await bring(a.id, 10);
    await bring(a.id, 0, false);
    expect(await at(a.id)).toMatchObject({ brought: 0, remaining: 0 });
  });

  it('終了処理を何度やり直しても、持ち込み・残り・完売が変わらない', async () => {
    const { db, ctx, home, a, ev, bring, snap, at } = await setup();
    await bring(a.id, 50);
    await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a.id, qty: 38 }] });
    // 理論12 → 14部あった(持ち込み数を2部直す)
    await saveCountFrom(db, ctx, ev.id, planCounts(await snap())[0], 14);
    for (let i = 0; i < 2; i++) {
      await confirmClosing(db, ctx, ev.id, { returnLocationId: home.id });
      expect(await at(a.id)).toMatchObject({ brought: 52, sold: 38, takenBack: 14, remaining: 0 });
      expect(eventReport(await snap()).rows[0].remaining).toBe(14);
      await reopenClosing(db, ctx, ev.id);
      expect(await at(a.id)).toMatchObject({ brought: 50, sold: 38, takenBack: 0, remaining: 12 });
    }
  });
});

describe('確定後の収支', () => {
  it('確定のあとに販売の取り消しが届いても、CSVに「販売を追加」の見込みを足さない', async () => {
    const { db, ctx, home, a, ev, bring, snap } = await setup();
    await bring(a.id, 10);
    const t = await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a.id, qty: 10 }] });
    await saveCountFrom(db, ctx, ev.id, planCounts(await snap())[0], 0);
    await confirmClosing(db, ctx, ev.id, { returnLocationId: home.id });
    // ほかの端末で取り消していた記録が、確定のあとに届いた
    await putAndQueue(db, 'transactions', { ...t, id: crypto.randomUUID(), type: 'void', voids_txn_id: t.id });
    expect(currentMoney(await snap()).total).toBe(0);
    expect(await eventMoneyCsv(db, ev.id)).toContain('売上,全体,0');
  });
});

describe('刷り記録を直す(F-102)', () => {
  it('部数を直すと、入れた保管場所の在庫も差の分だけ動く。版はそのまま', async () => {
    const { db, ctx, run, homeQty } = await setup();
    const base = { id: run.id, printedOn: '2026-01-02', printer: ' 印刷所 ' };
    await updatePrintRun(db, ctx, { ...base, qty: 120, totalCost: 33000, fixStock: true });
    expect(await homeQty()).toBe(120);
    await updatePrintRun(db, ctx, { ...base, qty: 90, totalCost: 33000, fixStock: true });
    expect(await homeQty()).toBe(90);
    await updatePrintRun(db, ctx, { ...base, qty: 80, totalCost: 28000, fixStock: false });
    expect(await homeQty()).toBe(90);
    expect(await db.print_runs.get(run.id)).toMatchObject({ edition: 1, qty: 80, total_cost: 28000, printed_on: '2026-01-02', printer: '印刷所' });
  });

  it('直接搬入した分は、印刷費は直せるが部数は直せない。正しくない値は受け付けない', async () => {
    const { db, ctx, home, a, ev, run } = await setup();
    const d = await addPrintRun(db, ctx, { itemId: a.id, qty: 30, totalCost: 100, printedOn: null, toLocationId: home.id, toEventId: ev.id });
    expect((await printRunLocation(db, d))?.kind).toBe('event');
    await updatePrintRun(db, ctx, { id: d.id, qty: 30, totalCost: 12000, printedOn: null, fixStock: true });
    expect((await db.print_runs.get(d.id))!.total_cost).toBe(12000);
    const bad = (x: object) => updatePrintRun(db, ctx, { id: d.id, qty: 30, totalCost: 1, printedOn: null, fixStock: true, ...x });
    await expect(bad({ qty: 40 })).rejects.toThrow('直接搬入');
    await expect(bad({ id: run.id, qty: 0 })).rejects.toThrow('部数');
    await expect(bad({ totalCost: NaN })).rejects.toThrow('印刷費');
    expect((await db.print_runs.get(d.id))!.qty).toBe(30);
  });
});

it('委託の報告しかない年も、年間の集計で選べる', async () => {
  const { db, ctx, home, a } = await setup();
  const shop = await saveConsignee(db, ctx, { name: '書店', feeRate: 0.3 });
  await sendToConsignee(db, ctx, { from: home.id, to: shop.id, lines: [{ itemId: a.id, qty: 5 }] });
  await recordConsignReport(db, ctx, { locationId: shop.id, reportedOn: '2024-05-01', lines: [{ itemId: a.id, qty: 1, unitPrice: 800 }] });
  expect(await yearsWithData(db, ctx.circleId)).toContain(2024);
});
