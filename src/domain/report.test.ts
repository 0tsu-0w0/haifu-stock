import { describe, expect, it } from 'vitest';
import { getMeta } from '../db/local';
import { freshDb } from '../test/helpers';
import {
  allCsvFiles, eventItemsCsv, eventMoneyCsv, eventsCsv, expensesCsv, exportBackup, fileSafe, importBackup, itemsCsv, movementsCsv, printRunsCsv, salesCsv, toCsv,
} from './backup';
import { addPrintRun, prepareEvent, recordStocktake, saveEventInfo, saveExpense, saveItem, saveOwner, saveSortOrder } from './catalog';
import { computeMoney, planCounts } from './closing';
import { stockByLocation } from './ledger';
import { recordGiveaway, recordSale, voidTransaction, type Ctx } from './record';
import { eventReport } from './report';
import { createCircle, createEvent } from './setup';
import { loadEventSnapshot } from './snapshot';

const at = (hhmm: string) => () => new Date(`2026-05-01T${hhmm}:00+09:00`);

async function setup() {
  const db = freshDb('report');
  const ctx = await createCircle(db, 'テスト');
  const self = (await db.owners.filter((o) => o.is_self).first())!;
  const home = (await db.locations.filter((l) => l.kind === 'storage').first())!;
  const a = await saveItem(db, ctx, { name: '新刊A', kind: 'book', price: 800, ownerId: self.id, lowThreshold: 3 });
  const b = await saveItem(db, ctx, { name: '既刊B', kind: 'book', price: 500, ownerId: self.id, lowThreshold: 3 });
  const friend = await saveOwner(db, ctx, { name: 'サークルB', feeRate: 0 });
  const fb = await saveItem(db, ctx, { name: '友人の本, "特装"', kind: 'book', price: 600, ownerId: friend.id, lowThreshold: 3 });
  await addPrintRun(db, ctx, { itemId: a.id, qty: 30, totalCost: 30000, printedOn: null, toLocationId: home.id });
  await addPrintRun(db, ctx, { itemId: b.id, qty: 20, totalCost: 10000, printedOn: null, toLocationId: home.id });
  const ev = await saveEventInfo(db, ctx, { name: 'コミティア', heldOn: '2026-05-01', startsAt: '2026-05-01T11:00:00+09:00' });
  await prepareEvent(db, ctx, ev.id, [
    { itemId: a.id, included: true, bring: 3, priceOverride: null },
    { itemId: b.id, included: true, bring: 10, priceOverride: null },
    { itemId: fb.id, included: true, bring: 5, priceOverride: null },
  ], { storageId: home.id });
  return { db, ctx, home, a, b, fb, ev };
}

describe('イベントのレポート(F-701〜703)', () => {
  it('売上・取引件数・客単価、品目ごとの消化率と完売時刻、30分ごとの売れ方を出す', async () => {
    const { db, ctx, a, b, fb, ev } = await setup();
    const c = (t: string): Ctx => ({ ...ctx, now: at(t) });
    await recordSale(db, c('11:05'), { eventId: ev.id, lines: [{ itemId: a.id, qty: 2 }, { itemId: b.id, qty: 1 }] });
    await recordSale(db, c('11:20'), { eventId: ev.id, lines: [{ itemId: fb.id, qty: 1 }] });
    await recordSale(db, c('12:10'), { eventId: ev.id, lines: [{ itemId: a.id, qty: 1 }], discount: 100 });
    const voided = await recordSale(db, c('12:15'), { eventId: ev.id, lines: [{ itemId: b.id, qty: 1 }] });
    await voidTransaction(db, c('12:16'), voided.id);
    await recordGiveaway(db, c('12:20'), { eventId: ev.id, itemId: b.id, qty: 1, kind: 'sample' });

    const r = eventReport((await loadEventSnapshot(db, ev.id))!);
    expect(r.amount).toBe(1600 + 500 + 600 + 700);
    expect(r.qty).toBe(5);
    expect(r.txnCount).toBe(3);
    expect(r.perCustomer).toBe(Math.round(3400 / 3));
    expect(r.discount).toBe(100);

    const rowA = r.rows.find((x) => x.itemId === a.id)!;
    expect([rowA.brought, rowA.sold, rowA.remaining, rowA.sellThrough]).toEqual([3, 3, 0, 1]);
    expect(rowA.soldOutAt).toBe(at('12:10')().toISOString());
    const rowB = r.rows.find((x) => x.itemId === b.id)!;
    expect([rowB.sold, rowB.given, rowB.remaining]).toEqual([1, 1, 8]);
    expect(r.rows.find((x) => x.itemId === fb.id)!.ownerName).toBe('サークルB');
    expect(r.soldOuts.map((s) => s.name)).toEqual(['新刊A']);

    // 11:00 から 30分ごと: 11:00 / 11:30 / 12:00
    expect(r.slots.map((s) => [s.amount, s.txns])).toEqual([[2700, 2], [0, 0], [700, 1]]);
    expect(r.slots[0].start).toBe(new Date('2026-05-01T11:00:00+09:00').toISOString());
  });
});

describe('棚卸しと並び順', () => {
  it('数えた実数との差を理由つきの調整として記録し、在庫を実数に合わせる', async () => {
    const { db, ctx, home, a, b } = await setup();
    // 自宅: 新刊A 27部、既刊B 10部。通販で新刊Aを2部発送、既刊Bは1部見つかった
    const r = await recordStocktake(db, ctx, {
      locationId: home.id,
      lines: [{ itemId: a.id, counted: 25, reason: 'mail_order' }, { itemId: b.id, counted: 11, reason: 'found' }],
    });
    expect(r.adjusted).toBe(2);
    const stock = stockByLocation(await db.stock_movements.toArray(), await db.transactions.toArray());
    expect(stock.get(`${a.id}|${home.id}`)).toBe(25);
    expect(stock.get(`${b.id}|${home.id}`)).toBe(11);
    const notes = (await db.stock_movements.filter((m) => m.reason === 'adjust').toArray()).map((m) => m.note);
    expect(notes.sort()).toEqual(['棚卸し: 数え漏れ・見つかった', '棚卸し: 通販で発送']);
    // 同じ数でもう一度記録しても、差がないので何も書かない
    expect((await recordStocktake(db, ctx, { locationId: home.id, lines: [{ itemId: a.id, counted: 25, reason: 'other' }] })).adjusted).toBe(0);
  });

  it('レジの並び順を保存する', async () => {
    const { db, a, b, fb, ev } = await setup();
    await saveSortOrder(db, ev.id, [fb.id, a.id, b.id]);
    const snap = (await loadEventSnapshot(db, ev.id))!;
    expect(snap.eventItems.map((e) => e.item_id)).toEqual([fb.id, a.id, b.id]);
  });
});

describe('バックアップとCSV(F-1002、F-707)', () => {
  it('書き出したバックアップを、まだサークルのない端末に読み込むと同じ集計になる。2回読み込んでも増えない', async () => {
    const { db, ctx, a, ev } = await setup();
    await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a.id, qty: 2 }] });
    const file = JSON.parse(JSON.stringify(await exportBackup(db, ctx.circleId)));

    const other = freshDb('restore');
    const first = await importBackup(other, file);
    expect(first.added).toBeGreaterThan(10);
    expect(await getMeta(other, 'circle_id')).toBe(ctx.circleId);
    const before = eventReport((await loadEventSnapshot(db, ev.id))!);
    const after = eventReport((await loadEventSnapshot(other, ev.id))!);
    expect(after.amount).toBe(before.amount);
    expect(await other.outbox.count()).toBe(first.added);
    expect(await importBackup(other, file)).toEqual({ added: 0, updated: 0 });

    // 別のサークルがある端末には読み込まない
    const third = freshDb('other-circle');
    await createCircle(third, '別のサークル');
    await expect(importBackup(third, file)).rejects.toThrow('別のサークルがあります');
  });

  it('CSVは区切り文字や引用符を含む値を正しく囲み、取引明細・在庫の履歴・イベント別の集計を出す', async () => {
    expect(toCsv([['a,b', 'say "hi"', 3, null]])).toBe('"a,b","say ""hi""",3,');
    const { db, ctx, a, fb, ev } = await setup();
    await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a.id, qty: 1 }, { itemId: fb.id, qty: 1 }], discount: 140, note: 'まとめ買い' });
    const sales = (await salesCsv(db, ctx.circleId)).split('\r\n');
    expect(sales[0].startsWith('日時,イベント')).toBe(true);
    expect(sales).toHaveLength(3);
    expect(sales.some((l) => l.includes('"友人の本, ""特装"""') && l.includes('サークルB') && l.includes('まとめ買い'))).toBe(true);
    expect((await movementsCsv(db, ctx.circleId)).split('\r\n').length).toBeGreaterThan(4);
    const evs = (await eventsCsv(db, ctx.circleId)).split('\r\n');
    expect(evs[1].split(',').slice(0, 4)).toEqual(['2026-05-01', 'コミティア', '1260', '2']);
    // 原価・受託手数料・収支は、終了処理と同じ計算
    expect(evs[0].endsWith(',経費,原価,受託手数料,収支')).toBe(true);
    const snap = (await loadEventSnapshot(db, ev.id))!;
    const m = computeMoney(snap, planCounts(snap));
    expect(evs[1].split(',').slice(-3)).toEqual([String(m.cost), String(m.fee), String(m.profit)]);
  });

  it('イベントごとに、品目ごとの集計・取引明細・在庫の履歴をCSVに書き出す', async () => {
    const { db, ctx, a, fb, ev } = await setup();
    await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a.id, qty: 2 }, { itemId: fb.id, qty: 1 }] });
    // 別のイベントの記録は入らない
    const other = await createEvent(db, ctx, { name: '別のイベント', heldOn: '2026-06-01' });
    const home = (await db.locations.filter((l) => l.kind === 'storage').first())!;
    await prepareEvent(db, ctx, other.id, [{ itemId: a.id, included: true, bring: 3, priceOverride: null }], { storageId: home.id });
    await recordSale(db, ctx, { eventId: other.id, lines: [{ itemId: a.id, qty: 1 }] });

    const items = (await eventItemsCsv(db, ev.id)).split('\r\n');
    expect(items[0]).toBe('品目,持ち主,持ち込み,販売,無償出庫,残り,完売した時刻,消化率(%),売上');
    const rowA = items.find((l) => l.startsWith(`${a.name},自分,`))!.split(',');
    expect(rowA[3]).toBe('2');
    expect(items[items.length - 1].startsWith('合計,,,3,')).toBe(true);

    const all = (await salesCsv(db, ctx.circleId)).split('\r\n');
    const mine = (await salesCsv(db, ctx.circleId, ev.id)).split('\r\n');
    expect(all).toHaveLength(4);
    expect(mine).toHaveLength(3);
    expect(mine.slice(1).every((l) => l.includes('コミティア'))).toBe(true);

    const moves = (await movementsCsv(db, ctx.circleId, ev.id)).split('\r\n');
    expect(moves.length).toBeGreaterThan(2);
    expect(moves.slice(1).every((l) => !l.includes('別のイベント'))).toBe(true);
    expect(moves.length).toBeLessThan((await movementsCsv(db, ctx.circleId)).split('\r\n').length);

    expect(fileSafe('コミティア 150/秋: "特別"')).toBe('コミティア_150_秋_特別');

    // 全部まとめて: 7つのCSV。どれも BOM 付きで、見出しから始まる
    const bundle = await allCsvFiles(db, ctx.circleId);
    expect(bundle.map((f) => f.name)).toEqual(['取引明細.csv', '在庫の履歴.csv', 'イベント別の集計.csv', '品目.csv', '刷り記録.csv', '経費.csv', '委託の報告.csv']);
    expect(bundle.every((f) => f.text.charCodeAt(0) === 0xfeff)).toBe(true);
    const itemRows = (await itemsCsv(db, ctx.circleId)).split('\r\n');
    expect(itemRows[0].startsWith('品目,種別,持ち主,価格')).toBe(true);
    expect(itemRows.some((l) => l.startsWith(`${a.name},本,自分,`))).toBe(true);
    expect(itemRows.some((l) => l.includes('サークルB'))).toBe(true);
    const runs = (await printRunsCsv(db, ctx.circleId)).split('\r\n');
    expect(runs[0]).toBe('刷った日,品目,持ち主,版,部数,印刷費,1部あたり,印刷所');
    expect(runs.length).toBeGreaterThan(1);

    // 収支: 経費の内訳と収支、受託元ごとの精算が出る。金額は終了処理と同じ計算
    await saveExpense(db, ctx, { eventId: ev.id, category: 'booth_fee', planned: 7000, actual: null });
    const snap = (await loadEventSnapshot(db, ev.id))!;
    const m = computeMoney(snap, planCounts(snap));
    const money = (await eventMoneyCsv(db, ev.id)).split('\r\n');
    expect(money[0]).toBe('区分,内容,金額');
    expect(money).toContain(`売上,全体,${m.total}`);
    expect(money).toContain('経費,出展費,7000');
    expect(money).toContain('経費,合計,7000');
    expect(money.find((l) => l.startsWith('収支,'))!.endsWith(`,${m.profit}`)).toBe(true);
    expect(money.some((l) => l.startsWith('受託の精算,サークルB: 支払う金額,'))).toBe(true);
    const exps = (await expensesCsv(db, ctx.circleId)).split('\r\n');
    expect(exps).toEqual(['開催日,イベント,種類,内容,予定額,実額,計上する金額,備品', '2026-05-01,コミティア,出展費,出展費,7000,,7000,']);
  });
});
