import { describe, expect, it } from 'vitest';
import type { SetComponent } from '../db/types';
import { eventState, freshDb, itemId } from '../test/helpers';
import { DRAFT_MAX_AGE_MS, draftFromSale, parseDraft, sellable } from './cart';
import { correctSale, recordGiveaway, recordSale, voidTransaction } from './record';
import { handReservation, saveReservation } from './reservations';
import { addSampleData, createCircle } from './setup';

const comps = [
  { set_item_id: 'S', component_item_id: 'A', qty: 1 },
  { set_item_id: 'S', component_item_id: 'B', qty: 2 },
] as SetComponent[];
const stock: Record<string, number> = { A: 5, B: 6 };
const base = { remaining: (id: string) => stock[id] ?? 0, held: new Map<string, number>(), setComponents: comps };

describe('売れる部数', () => {
  it('セットと単品を一緒に入れたら、構成品の数で数える', () => {
    expect(sellable('S', { ...base, cart: [] })).toBe(3);
    expect(sellable('A', { ...base, cart: [['S', 2], ['A', 1]] })).toBe(2);
    expect(sellable('S', { ...base, cart: [['B', 3]] })).toBe(1);
  });
  it('取り置きの分は、構成品でもセットでも売れない', () => {
    const held = new Map([['B', 5]]);
    expect(sellable('B', { ...base, held, cart: [] })).toBe(1);
    expect(sellable('S', { ...base, held, cart: [] })).toBe(0);
  });
  it('直している記録の分は、売れる部数に戻す', () => {
    expect(sellable('A', { ...base, cart: [['A', 6]], replaced: [['A', 2]] })).toBe(1);
  });
});

describe('途中のカートの控え', () => {
  const draft = { lines: [['a', 2]], method: 'qr', paid: null, payInput: '', reason: '', replaces: null, savedAt: 1000 };
  it('読み戻せる。古いもの・空・壊れたものは捨てる', () => {
    expect(parseDraft(JSON.stringify(draft), 2000)).toEqual(draft);
    expect(parseDraft(JSON.stringify(draft), 1001 + DRAFT_MAX_AGE_MS)).toBeNull();
    expect(parseDraft(JSON.stringify({ ...draft, lines: [['a', 0], ['b', 1.5], 3] }), 2000)).toBeNull();
    expect(parseDraft('{', 2000)).toBeNull();
    expect(parseDraft('null', 2000)).toBeNull();
    expect(parseDraft(null, 2000)).toBeNull();
  });
  it('知らない支払い方法や金額は、既定に戻す', () => {
    expect(parseDraft(JSON.stringify({ ...draft, method: 'x', paid: 'y', payInput: '-1' }), 2000)).toMatchObject({ method: 'cash', paid: null, payInput: '' });
  });
});

describe('記録を直す', () => {
  async function setup() {
    const db = freshDb('correct');
    const ctx = await createCircle(db, 'テスト');
    const ev = await addSampleData(db, ctx);
    return { db, ctx, ev, a: await itemId(db, '新刊A'), b: await itemId(db, '既刊B') };
  }

  it('元の記録を取り消し、元の時刻で新しく記録する', async () => {
    const { db, ctx, ev, a, b } = await setup();
    const at = '2026-11-01T02:00:00.000Z';
    const t = await recordSale(db, { ...ctx, now: () => new Date(at) }, { eventId: ev.id, lines: [{ itemId: a, qty: 2 }] });
    const n = await correctSale(db, ctx, t.id, { eventId: ev.id, lines: [{ itemId: a, qty: 1 }, { itemId: b, qty: 1 }], paymentMethod: 'qr' });
    expect(n).toMatchObject({ recorded_at: at, payment_method: 'qr' });
    const s = await eventState(db, ev.id);
    expect(s.byName('新刊A').remaining).toBe(29);
    expect(s.totals.count).toBe(2);
    expect(s.totals.cash).toBe(0);
    await expect(correctSale(db, ctx, t.id, { eventId: ev.id, lines: [{ itemId: a, qty: 1 }] })).rejects.toThrow('すでに取り消されています');
  });

  it('途中で価格を変えていても、元の記録にあった品目は売ったときの価格のまま', async () => {
    const { db, ctx, ev, a } = await setup();
    const t = await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a, qty: 1 }] });
    await db.items.update(a, { price: 999 });
    await db.event_items.update([ev.id, a], { price_override: null });
    await correctSale(db, ctx, t.id, { eventId: ev.id, lines: [{ itemId: a, qty: 2 }] });
    expect((await eventState(db, ev.id)).totals.amount).toBe(1600);
  });

  it('新しい記録に失敗したら、元の記録は取り消されない', async () => {
    const { db, ctx, ev, a } = await setup();
    const t = await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a, qty: 1 }] });
    await expect(correctSale(db, ctx, t.id, { eventId: ev.id, lines: [{ itemId: a, qty: 1 }], discount: 9999 })).rejects.toThrow('値引き');
    const s = await eventState(db, ev.id);
    expect(s.txns).toHaveLength(1);
    expect(s.totals.amount).toBe(800);
  });

  it('見本誌・取り置きを渡した記録・確定後の記録は直せない', async () => {
    const { db, ctx, ev, a } = await setup();
    const lines = [{ itemId: a, qty: 1 }];
    const g = await recordGiveaway(db, ctx, { eventId: ev.id, itemId: a, qty: 1, kind: 'sample' });
    await expect(correctSale(db, ctx, g.id, { eventId: ev.id, lines })).rejects.toThrow('直せる販売');
    const r = await saveReservation(db, ctx, { eventId: ev.id, itemId: a, qty: 1, name: 'Xさん' });
    const h = await handReservation(db, ctx, r.id);
    await expect(correctSale(db, ctx, h.id, { eventId: ev.id, lines })).rejects.toThrow('取り置き');
    await voidTransaction(db, ctx, h.id);
    const t = await recordSale(db, ctx, { eventId: ev.id, lines });
    await db.event_closings.add({ id: 'c', circle_id: ctx.circleId, event_id: ev.id, reopened_at: null } as never);
    await expect(correctSale(db, ctx, t.id, { eventId: ev.id, lines })).rejects.toThrow('確定済み');
  });

  it('記録済みの販売をカートの形に戻す', async () => {
    const { db, ctx, ev, a, b } = await setup();
    const t = await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a, qty: 2 }, { itemId: b, qty: 1 }], discount: 100, note: '友人', paidAmount: 5000 });
    const lines = await db.transaction_lines.where('transaction_id').equals(t.id).toArray();
    const total = (await eventState(db, ev.id)).totals.amount;
    const d = draftFromSale(t, lines, 1);
    expect(new Map(d.lines)).toEqual(new Map([[a, 2], [b, 1]]));
    expect(d).toMatchObject({ paid: 5000, payInput: String(total), reason: '友人', replaces: t.id, method: 'cash' });
  });
});
