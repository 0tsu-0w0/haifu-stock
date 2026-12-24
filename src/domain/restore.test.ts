import { describe, expect, it } from 'vitest';
import { eventState, freshDb } from '../test/helpers';
import { addPrintRun, addStorage, deleteEvent, prepareEvent, preparedQty, recordStocktake, restoreEvent, saveItem, saveOwner, transferBetweenStorages } from './catalog';
import { consigneeState, returnFromConsignee, saveConsignee, sendToConsignee } from './consignOut';
import { recordSale } from './record';
import { createCircle, createEvent } from './setup';
import { storageStock } from './stock';

async function setup() {
  const db = freshDb('restore');
  const ctx = await createCircle(db, 'テストサークル');
  const self = (await db.owners.filter((o) => o.is_self).first())!;
  const home = (await db.locations.filter((l) => l.kind === 'storage').first())!;
  const friend = await saveOwner(db, ctx, { name: 'サークルB', feeRate: 0 });
  const item = (name: string, ownerId = self.id) => saveItem(db, ctx, { name, kind: 'book', price: 500, ownerId, lowThreshold: 3 });
  const a = await item('新刊A');
  const f = await item('友人の本', friend.id);
  await addPrintRun(db, ctx, { itemId: a.id, qty: 50, totalCost: 0, printedOn: null, toLocationId: home.id });
  const stock = async () => (await storageStock(db, ctx.circleId)).get(`${a.id}|${home.id}`) ?? 0;
  return { db, ctx, home, a, f, stock };
}

describe('削除したイベントを元に戻す', () => {
  it('戻した在庫もイベントに戻り、何度くり返しても持ち込みを二重に数えない', async () => {
    const { db, ctx, home, a, f, stock } = await setup();
    const ev = await createEvent(db, ctx, { name: 'イベント', heldOn: '2026-05-01' });
    await prepareEvent(db, ctx, ev.id, [
      { itemId: a.id, included: true, bring: 30, priceOverride: null }, { itemId: f.id, included: true, bring: 10, priceOverride: null },
    ], { storageId: home.id });
    await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a.id, qty: 4 }] });
    for (let i = 0; i < 2; i++) {
      await deleteEvent(db, ctx, ev.id, { storageId: home.id });
      expect(await stock()).toBe(46);
      // 1回目の削除の記録が、2回目の時刻の幅に入らないようにずらす
      const back = new Date(Date.now() - (2 - i) * 3600_000).toISOString();
      await db.stock_movements.filter((m) => m.note?.startsWith('削除したイベント') === true && Date.parse(m.recorded_at) > Date.now() - 60_000)
        .modify({ recorded_at: back });
      await db.events.update(ev.id, { deleted_at: back });
      expect(await restoreEvent(db, ctx, ev.id)).toEqual({ returned: 36 });
      expect(await stock()).toBe(20);
    }
    const s = await eventState(db, ev.id);
    expect(s.byName('新刊A')).toMatchObject({ brought: 30, sold: 4, takenBack: 0, remaining: 26 });
    expect(s.byName('友人の本')).toMatchObject({ brought: 10, takenBack: 0, remaining: 10 });
    expect((await preparedQty(db, ev.id)).get(a.id)).toBe(30);
    expect(await restoreEvent(db, ctx, ev.id)).toEqual({ returned: 0 });
  });
});

describe('複数の品目の在庫を動かす途中で失敗したら、何も残さない', () => {
  const bad = (id: string) => [{ itemId: id, qty: 5 }, { itemId: id, qty: 0.5 }];
  it('委託・移動・訂正', async () => {
    const { db, ctx, home, a, stock } = await setup();
    const shop = await saveConsignee(db, ctx, { name: '書店', feeRate: 0.3 });
    await addStorage(db, ctx, '実家');
    const other = (await db.locations.filter((l) => l.name === '実家').first())!;
    const n = () => db.stock_movements.count();
    const before = await n();
    // 2件目の書き込みで失敗させる
    let count = 0;
    const fail = () => { if (++count === 2) throw new Error('書けない'); };
    db.stock_movements.hook('creating', fail);
    const two = [{ itemId: a.id, qty: 5 }, { itemId: a.id, qty: 3 }];
    await expect(sendToConsignee(db, ctx, { to: shop.id, from: home.id, lines: two })).rejects.toThrow();
    count = 0;
    await expect(transferBetweenStorages(db, ctx, { from: home.id, to: other.id, lines: two })).rejects.toThrow();
    count = 0;
    await expect(recordStocktake(db, ctx, { locationId: home.id, lines: [{ itemId: a.id, counted: 1, reason: 'lost' }, { itemId: a.id, counted: 2, reason: 'lost' }] })).rejects.toThrow();
    db.stock_movements.hook('creating').unsubscribe(fail);
    expect(await n()).toBe(before);
    expect(await stock()).toBe(50);
    await expect(sendToConsignee(db, ctx, { to: shop.id, from: home.id, lines: bad(a.id) })).rejects.toThrow('整数');
    await sendToConsignee(db, ctx, { to: shop.id, from: home.id, lines: two });
    await returnFromConsignee(db, ctx, { from: shop.id, to: home.id, lines: [{ itemId: a.id, qty: 2 }] });
    expect((await consigneeState(db, ctx.circleId)).get(shop.id)?.left).toBe(6);
  });
});
