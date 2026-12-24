import { describe, expect, it } from 'vitest';
import { joinWithInvite, type AuthBackend } from '../auth/account';
import { getMeta, setMeta } from '../db/local';
import { recordSale, voidTransaction, type Ctx } from '../domain/record';
import { addSampleData, createCircle, deviceId, userId } from '../domain/setup';
import { freshDb, itemId } from '../test/helpers';
import { syncOnce, type Row } from './engine';
import { MemoryRemote } from './memoryRemote';

const sqlError = (code: string, message: string) => Object.assign(new Error(message), { code });

/** 本物のサーバーのように、まとめて送った中に断る行が1つでもあれば全部を断る。行ごとに見えるかも決められる */
class StrictRemote extends MemoryRemote {
  closed = new Set<string>();
  visible: (table: string, r: Row) => boolean = () => true;
  pushes = 0;
  /** この回数だけ送ったら、通信が切れる */
  dropAfter = Infinity;
  async push(table: string, rows: Row[]) {
    if (++this.pushes > this.dropAfter) throw new Error('Failed to fetch');
    if (table === 'transactions' && rows.some((r) => this.closed.has(String(r.event_id)))) throw sqlError('P0002', 'このイベントは終了処理を確定済みです');
    if (table === 'transaction_lines') {
      const known = new Set((await super.pull('transactions', 0, 9999)).map((t) => t.id));
      if (rows.some((r) => !known.has(r.transaction_id))) throw sqlError('42501', 'new row violates row-level security policy');
    }
    return super.push(table, rows);
  }
  async pull(table: string, since: number, limit: number) {
    return (await super.pull(table, since, 9999)).filter((r) => this.visible(table, r)).slice(0, limit);
  }
}

async function setup() {
  const remote = new StrictRemote();
  const db = freshDb('reject');
  const ctx = await createCircle(db, 'テスト');
  const old = await addSampleData(db, ctx);
  const next = await addSampleData(db, ctx);
  await syncOnce(db, remote);
  return { remote, db, ctx, old, next, a: await itemId(db, '新刊A') };
}

describe('サーバーに断られる記録があるとき', () => {
  it('断られた販売だけを残し、ほかの販売は送る。受け付けられるようになったら送られる', async () => {
    const { remote, db, ctx, old, next, a } = await setup();
    const sell = (eventId: string) => recordSale(db, ctx, { eventId, lines: [{ itemId: a, qty: 1 }] });
    remote.closed.add(old.id);
    for (let i = 0; i < 5; i++) await sell(next.id);
    const late = await sell(old.id);
    await voidTransaction(db, ctx, late.id);
    for (let i = 0; i < 5; i++) await sell(next.id);

    const r = await syncOnce(db, remote);
    expect(remote.count('transactions')).toBe(10);
    expect(remote.count('transaction_lines')).toBe(10);
    expect(r.failed.map((f) => [f.table, f.rejected])).toEqual([['transactions', 2], ['transaction_lines', 1]]);
    expect(r.failed[0].message).toContain('確定済み');

    // 次からは、断られた行を探し直さずに、新しい販売を1回で送る
    await sell(next.id);
    await syncOnce(db, remote);
    expect(remote.count('transactions')).toBe(11);

    remote.closed.clear();
    expect((await syncOnce(db, remote)).failed).toEqual([]);
    expect(remote.count('transactions')).toBe(13);
    expect(await db.outbox.count()).toBe(0);
    expect(await getMeta(db, 'push_rejected:transactions')).toEqual([]);
  });

  it('断られる記録が多くても、送信の回数には上限があり、少しずつ全部届く', async () => {
    const { remote, db, ctx, old, next, a } = await setup();
    remote.closed.add(old.id);
    for (let i = 0; i < 60; i++) await recordSale(db, ctx, { eventId: i % 2 ? next.id : old.id, lines: [{ itemId: a, qty: 1 }] });
    remote.pushes = 0;
    await syncOnce(db, remote);
    expect(remote.pushes).toBeLessThan(170);
    for (let i = 0; i < 4; i++) await syncOnce(db, remote);
    expect(remote.count('transactions')).toBe(30);
    expect(remote.count('transaction_lines')).toBe(30);
  });

  it('分けて送っている途中で通信が切れても、送れた分だけを送信待ちから消す', async () => {
    const { remote, db, ctx, old, next, a } = await setup();
    remote.closed.add(old.id);
    for (let i = 0; i < 4; i++) await recordSale(db, ctx, { eventId: next.id, lines: [{ itemId: a, qty: 1 }] });
    await recordSale(db, ctx, { eventId: old.id, lines: [{ itemId: a, qty: 1 }] });
    remote.dropAfter = remote.pushes + 2; // 全部(断られる)→ 前半(送れる)→ 切れる
    await syncOnce(db, remote);
    expect(await db.outbox.where('table').equals('transactions').count()).toBe(5 - remote.count('transactions'));
    expect(remote.count('transactions')).toBeGreaterThan(0);
  });
});

describe('あとから見えるようになった行', () => {
  /** 売り子に見えるのは、参加したイベントと、そのイベントに出ている品目だけ */
  async function staffSetup() {
    const s = await setup();
    const joined = new Set([s.next.id]);
    s.remote.visible = (table, r) => {
      if (table === 'events') return joined.has(String(r.id));
      if (table === 'event_items' || table === 'locations') return joined.has(String(r.event_id));
      if (table !== 'items') return true;
      return [...s.remote.tables.get('event_items')!.values()].some((e) => e.item_id === r.id && joined.has(String(e.event_id)));
    };
    const staff = freshDb('staff');
    await setMeta(staff, 'circle_id', s.ctx.circleId);
    const staffCtx: Ctx = { circleId: s.ctx.circleId, deviceId: await deviceId(staff), userId: await userId(staff) };
    await syncOnce(staff, s.remote);
    return { ...s, joined, staff, staffCtx };
  }

  it('前からある品目がイベントに足されたら、売り子の端末にも品目が届く', async () => {
    const { remote, db, old, next, staff } = await staffSetup();
    const mine = (await db.event_items.where('event_id').equals(old.id).toArray())[0];
    expect(await staff.items.get(mine.item_id)).toBeUndefined();
    await remote.push('event_items', [{ ...mine, event_id: next.id, client_updated_at: new Date().toISOString() }]);
    await syncOnce(staff, remote);
    expect(await staff.items.get(mine.item_id)).toBeDefined();
  });

  it('同じ端末で別のイベントに招待されたら、前からあるそのイベントも届く', async () => {
    const { remote, old, joined, staff, ctx } = await staffSetup();
    joined.add(old.id);
    await syncOnce(staff, remote);
    expect(await staff.events.get(old.id)).toBeUndefined(); // 続きからでは届かない
    const backend = {
      currentUserId: async () => 'anon', redeemInvite: async () => old.id, eventCircle: async () => ctx.circleId,
    } as unknown as AuthBackend;
    await joinWithInvite(staff, backend, 'token');
    await syncOnce(staff, remote);
    expect(await staff.events.get(old.id)).toBeDefined();
  });

  it('前の版で受け取り損ねた行は、更新したあとの最初の同期で取り直す', async () => {
    const { remote, db } = await setup();
    const id = await itemId(db, '新刊A');
    await db.items.delete(id);
    await syncOnce(db, remote);
    expect(await db.items.get(id)).toBeUndefined();
    await db.meta.delete('cursor_epoch');
    await syncOnce(db, remote);
    expect(await db.items.get(id)).toBeDefined();
  });
});
