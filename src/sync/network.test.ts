import { describe, expect, it } from 'vitest';
import { confirmClosing } from '../domain/closing';
import { recordSale } from '../domain/record';
import { handReservation, saveReservation } from '../domain/reservations';
import { addSampleData, createCircle } from '../domain/setup';
import { eventState, freshDb, itemId } from '../test/helpers';
import { NetworkError, syncOnce, type Row } from './engine';
import { exportLedger, importLedger } from './file';
import { MemoryRemote } from './memoryRemote';

/** 決めた回数だけ通ったあと、応答がなくなるサーバー */
class DroppingRemote extends MemoryRemote {
  left = Infinity;
  calls = 0;
  sizes: number[] = [];
  private hit() {
    this.calls++;
    if (this.left-- <= 0) throw new NetworkError();
  }
  async push(table: string, rows: Row[]) { this.hit(); this.sizes.push(rows.length); return super.push(table, rows); }
  async pull(table: string, since: number, limit: number) { this.hit(); return super.pull(table, since, limit); }
  async heads() { this.hit(); return super.heads(); }
}

async function setup() {
  const remote = new DroppingRemote();
  const db = freshDb('network');
  const ctx = await createCircle(db, 'テスト');
  const ev = await addSampleData(db, ctx);
  await syncOnce(db, remote);
  return { remote, db, ctx, ev, a: await itemId(db, '新刊A') };
}

describe('電波が弱いとき', () => {
  it('届かなかったら、ほかの表を試さずにすぐやめる。つながれば続きから送る', async () => {
    const { remote, db, ctx, ev, a } = await setup();
    await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a, qty: 1 }] });
    remote.calls = 0;
    remote.left = 1; // 取引だけ届いて、明細で切れる
    await expect(syncOnce(db, remote)).rejects.toBeInstanceOf(NetworkError);
    expect(remote.calls).toBe(2);
    expect(await db.outbox.where('table').equals('transactions').count()).toBe(0);
    expect(await db.outbox.where('table').equals('transaction_lines').count()).toBe(1);
    remote.left = Infinity;
    await syncOnce(db, remote);
    expect(await db.outbox.count()).toBe(0);
  });

  it('受け取りの最初で切れても、すぐやめる', async () => {
    const { remote, db } = await setup();
    remote.calls = 0;
    remote.left = 0;
    await expect(syncOnce(db, remote)).rejects.toBeInstanceOf(NetworkError);
    expect(remote.calls).toBe(1);
  });

  it('たまった記録は200行ずつ送り、途中で切れても送れた分は残る', async () => {
    const { remote, db, ctx, ev, a } = await setup();
    const sale = await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a, qty: 1 }] });
    const more = Array.from({ length: 449 }, (_, i) => ({ ...sale, id: `t-${String(i).padStart(4, '0')}` }));
    await db.transactions.bulkAdd(more);
    await db.outbox.bulkAdd(more.map((t) => ({ table: 'transactions', key: JSON.stringify([t.id]), queued_at: t.recorded_at })));
    remote.sizes = [];
    remote.left = 2;
    await expect(syncOnce(db, remote)).rejects.toBeInstanceOf(NetworkError);
    expect(remote.sizes).toEqual([200, 200]);
    expect(await db.outbox.where('table').equals('transactions').count()).toBe(50);
  });
});

describe('ファイルでの受け渡し', () => {
  it('渡した取り置きも届き、取り置きの部数が残らない。古いファイルで巻き戻らない', async () => {
    const { remote, db, ctx, ev, a } = await setup();
    const r = await saveReservation(db, ctx, { eventId: ev.id, itemId: a, qty: 2, name: 'Xさん' });
    await syncOnce(db, remote);
    const other = freshDb('network-b');
    await other.meta.put({ key: 'circle_id', value: ctx.circleId });
    await syncOnce(other, remote);
    const before = JSON.parse(JSON.stringify(await exportLedger(db, ev.id, ctx.deviceId)));
    await new Promise((ok) => setTimeout(ok, 5));
    await handReservation(db, ctx, r.id);
    const after = JSON.parse(JSON.stringify(await exportLedger(db, ev.id, ctx.deviceId)));
    await importLedger(other, after);
    expect((await other.reservations.get(r.id))!.status).toBe('handed');
    expect((await eventState(other, ev.id)).byName('新刊A').sold).toBe(2);
    expect(await importLedger(other, before)).toBe(0);
    expect((await other.reservations.get(r.id))!.status).toBe('handed');
  });

  it('前の版のファイルも読める。確定済みのイベントには取り込まない', async () => {
    const { db, ctx, ev, a } = await setup();
    await recordSale(db, ctx, { eventId: ev.id, lines: [{ itemId: a, qty: 1 }] });
    const { reservations: _r, event_breaks: _b, ...old } = await exportLedger(db, ev.id, ctx.deviceId);
    expect(await importLedger(db, old)).toBe(0);
    const home = (await db.locations.filter((l) => l.kind === 'storage').first())!;
    await confirmClosing(db, ctx, ev.id, { returnLocationId: home.id });
    await expect(importLedger(db, old)).rejects.toThrow('確定済み');
  });
});
