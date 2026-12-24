import { putAndQueue, type HaifuDB } from '../db/local';
import type { CashCount, EventItem, EventRow, EventType, Expense, ExpenseCategory, Item, ItemKind, Location, Owner, PriceTier, PrintRun, ProductionCost, SetComponent } from '../db/types';
import { uuidv7 } from '../lib/uuid';
import { assertOpen } from './closing';
import { applyEquipmentIfPossible } from './equipment';
import { MAX_DAYS, addDays, daysOf } from './eventDays';
import { isItemColor } from './colors';
import { NOTE_BRING_CANCEL, NOTE_CONSIGN_FIX, NOTE_DELETE_CONSIGN, NOTE_DELETE_OWN, NOTE_RESTORE, eventItemSummary } from './ledger';
import { moveStock, type Ctx } from './record';
import { locationStock } from './stock';
import { createEvent } from './setup';
import { byName } from '../lib/names';

// 品目・持ち主・刷り記録・イベントの準備(F-101〜108、F-301〜309)。
// 在庫を変えるものは必ず在庫移動として記録し、数そのものは書き換えない

const stamp = () => new Date().toISOString();

export async function saveOwner(
  db: HaifuDB, ctx: Ctx, input: { id?: string; name: string; feeRate: number },
): Promise<Owner> {
  const name = input.name.trim();
  if (!name) throw new Error('持ち主の名前を入れてください');
  if (!(input.feeRate >= 0 && input.feeRate <= 1)) throw new Error('受託手数料は0〜100%で入れてください');
  const cur = input.id ? await db.owners.get(input.id) : undefined;
  const owner: Owner = {
    id: cur?.id ?? uuidv7(), circle_id: ctx.circleId, name, is_self: cur?.is_self ?? false,
    default_fee_rate: input.feeRate, archived_at: cur?.archived_at ?? null, client_updated_at: stamp(),
  };
  await db.transaction('rw', ['owners', 'outbox'], () => putAndQueue(db, 'owners', owner));
  return owner;
}

export interface ItemInput {
  id?: string;
  name: string;
  kind: ItemKind;
  price: number;
  ownerId: string;
  lowThreshold: number;
  printLot?: number | null;
  /** レジで見分けるための色。渡さなければ今の色のまま */
  color?: string | null;
  /** 発行日(YYYY-MM-DD)。渡さなければ今のまま、null か空で消す */
  issuedOn?: string | null;
  /** メモ。渡さなければ今のまま */
  memo?: string | null;
  /** セットの構成。作るときだけ指定できる(構成を変えると過去の在庫の意味が変わるため) */
  components?: { itemId: string; qty: number }[];
}

export async function saveItem(db: HaifuDB, ctx: Ctx, input: ItemInput): Promise<Item> {
  const name = input.name.trim();
  if (!name) throw new Error('品目名を入れてください');
  if (!Number.isInteger(input.price) || input.price < 0) throw new Error('価格は0円以上の整数で入れてください');
  if (!Number.isInteger(input.lowThreshold) || input.lowThreshold < 0) throw new Error('「残りわずか」の部数は0以上で入れてください');
  const cur = input.id ? await db.items.get(input.id) : undefined;
  if (cur && cur.kind !== input.kind) throw new Error('作った後で種類は変えられません');
  if (input.color != null && !isItemColor(input.color)) throw new Error('色が正しくありません');
  if (input.printLot != null && (!Number.isInteger(input.printLot) || input.printLot <= 0)) throw new Error('部数の刻みは1以上の整数で入れてください');
  if (input.issuedOn && !/^\d{4}-\d{2}-\d{2}$/.test(input.issuedOn)) throw new Error('発行日が正しくありません');
  if ((input.memo ?? '').length > 2000) throw new Error('メモは2000文字までにしてください');
  const isNew = !cur;
  if (input.kind === 'set' && isNew) {
    const comps = input.components ?? [];
    if (comps.length < 2) throw new Error('セットには2つ以上の品目を入れてください');
    if (comps.some((c) => !Number.isInteger(c.qty) || c.qty <= 0)) throw new Error('セットの部数が正しくありません');
  }
  const item: Item = {
    id: cur?.id ?? uuidv7(), circle_id: ctx.circleId, owner_id: input.ownerId, kind: input.kind, name,
    price: input.price, print_lot: input.printLot === undefined ? cur?.print_lot ?? null : input.printLot,
    low_threshold: input.lowThreshold,
    color: input.color === undefined ? cur?.color ?? null : input.color,
    cover: cur?.cover ?? null,
    issued_on: input.issuedOn === undefined ? cur?.issued_on ?? null : input.issuedOn || null,
    memo: input.memo === undefined ? cur?.memo ?? null : input.memo?.trim() || null,
    archived_at: cur?.archived_at ?? null, deleted_at: cur?.deleted_at ?? null, client_updated_at: stamp(),
  };
  await db.transaction('rw', ['items', 'set_components', 'outbox'], async () => {
    await putAndQueue(db, 'items', item);
    if (input.kind === 'set' && isNew) {
      for (const c of input.components!) {
        await putAndQueue(db, 'set_components', {
          set_item_id: item.id, component_item_id: c.itemId, circle_id: ctx.circleId, qty: c.qty,
        } satisfies SetComponent);
      }
    }
  });
  return item;
}

export async function setItemArchived(db: HaifuDB, itemId: string, archived: boolean): Promise<void> {
  await db.transaction('rw', ['items', 'outbox'], async () => {
    const cur = await db.items.get(itemId);
    if (!cur) throw new Error('品目が見つかりません');
    await putAndQueue(db, 'items', { ...cur, archived_at: archived ? stamp() : null, client_updated_at: stamp() });
  });
}

/** 刷り記録を追加し、刷った部数を置き場所(ふつうは自宅)に入れる(F-102) */
export async function addPrintRun(
  db: HaifuDB, ctx: Ctx,
  input: {
    itemId: string; qty: number; totalCost: number; printedOn: string | null; printer?: string; toLocationId: string;
    /** 印刷所から会場へ直接届けるイベント(F-302)。入れると toLocationId ではなくイベントに入れ、持ち込みに加える */
    toEventId?: string | null;
  },
): Promise<PrintRun> {
  if (!Number.isInteger(input.qty) || input.qty <= 0) throw new Error('刷った部数を入れてください');
  if (!Number.isInteger(input.totalCost) || input.totalCost < 0) throw new Error('印刷費は0円以上の整数で入れてください');
  const item = await db.items.get(input.itemId);
  if (!item || item.kind === 'set') throw new Error('刷り記録をつけられる品目ではありません');
  return db.transaction('rw', ['print_runs', 'stock_movements', 'locations', 'outbox', 'event_items', 'event_closings', 'transactions'], async () => {
    const last = (await db.print_runs.where('item_id').equals(input.itemId).toArray()).reduce((m, r) => Math.max(m, r.edition), 0);
    const run: PrintRun = {
      id: uuidv7(), circle_id: ctx.circleId, item_id: input.itemId, edition: last + 1,
      printed_on: input.printedOn, qty: input.qty, total_cost: input.totalCost, printer: input.printer?.trim() || null,
      client_updated_at: stamp(),
    };
    const label = `${run.edition === 1 ? '初版' : `第${run.edition}版`}の刷り上がり`;
    if (!input.toEventId) {
      await putAndQueue(db, 'print_runs', run);
      await moveStock(db, ctx, { itemId: input.itemId, qty: input.qty, from: null, to: input.toLocationId, reason: 'print', printRunId: run.id, note: label });
      return run;
    }
    // 直接搬入(F-302): 刷った分をそのままイベントの置き場所に入れ、持ち込みに加える
    await assertOpen(db, input.toEventId);
    const loc = await db.locations.where('event_id').equals(input.toEventId).first();
    if (!loc) throw new Error('イベントの置き場所が見つかりません');
    await putAndQueue(db, 'print_runs', run);
    await moveStock(db, ctx, { itemId: input.itemId, qty: input.qty, from: null, to: loc.id, reason: 'print', printRunId: run.id, note: `${label}(会場に直接搬入)` });
    const prev = await db.event_items.get([input.toEventId, input.itemId]);
    const others = await db.event_items.where('event_id').equals(input.toEventId).toArray();
    const bring = (await preparedQty(db, input.toEventId)).get(input.itemId) ?? input.qty;
    await putAndQueue(db, 'event_items', {
      event_id: input.toEventId, item_id: input.itemId, circle_id: ctx.circleId,
      price_override: prev?.price_override ?? null, planned_qty: bring, suggested_qty: prev?.suggested_qty ?? null,
      sort_order: prev?.sort_order ?? others.reduce((m, e) => Math.max(m, e.sort_order + 1), 0),
      removed_at: null, client_updated_at: stamp(),
    } satisfies EventItem);
    return run;
  });
}

/** 刷り上がりを入れた置き場所。記録がなければ undefined */
export async function printRunLocation(db: HaifuDB, run: Pick<PrintRun, 'id' | 'item_id'>): Promise<Location | undefined> {
  const m = await db.stock_movements.where('item_id').equals(run.item_id)
    .filter((x) => x.print_run_id === run.id && x.reason === 'print').first();
  return m?.to_location_id ? db.locations.get(m.to_location_id) : undefined;
}

/**
 * 刷り記録の入れ間違いを直す(F-102)。部数を直したら、fixStock のとき、刷り上がりを入れた保管場所の在庫も差の分だけ動かす。
 * 会場に直接搬入した分の部数は、持ち込みと終了処理の数に関わるので、ここでは直せない
 */
export async function updatePrintRun(
  db: HaifuDB, ctx: Ctx,
  input: { id: string; qty: number; totalCost: number; printedOn: string | null; printer?: string; fixStock: boolean },
): Promise<PrintRun> {
  if (!Number.isInteger(input.qty) || input.qty <= 0) throw new Error('刷った部数を入れてください');
  if (!Number.isInteger(input.totalCost) || input.totalCost < 0) throw new Error('印刷費は0円以上の整数で入れてください');
  return db.transaction('rw', ['print_runs', 'stock_movements', 'locations', 'outbox'], async () => {
    const cur = await db.print_runs.get(input.id);
    if (!cur) throw new Error('刷り記録が見つかりません');
    const diff = input.qty - cur.qty;
    if (diff !== 0) {
      const loc = await printRunLocation(db, cur);
      if (loc?.kind === 'event') throw new Error('会場に直接搬入した分の部数は、ここでは直せません。イベントの準備で持ち込み数を直してください');
      if (loc && input.fixStock) {
        await moveStock(db, ctx, {
          itemId: cur.item_id, qty: Math.abs(diff), from: diff < 0 ? loc.id : null, to: diff > 0 ? loc.id : null,
          reason: 'adjust', printRunId: cur.id, note: `刷り記録の訂正: ${cur.qty}部から${input.qty}部へ`,
        });
      }
    }
    const next: PrintRun = {
      ...cur, qty: input.qty, total_cost: input.totalCost, printed_on: input.printedOn, printer: input.printer?.trim() || null,
      client_updated_at: stamp(),
    };
    await putAndQueue(db, 'print_runs', next);
    return next;
  });
}

/**
 * 刷り上がりを直接届けられるイベント(F-302)。終了処理をしておらず、最終日が今日より前でないもの。開催日の早い順
 */
export async function deliverableEvents(db: HaifuDB, circleId: string, today: string): Promise<EventRow[]> {
  const [events, closings] = await Promise.all([
    db.events.where('circle_id').equals(circleId).filter((e) => !e.deleted_at).toArray(),
    db.event_closings.toArray(),
  ]);
  const closed = new Set(closings.filter((c) => !c.reopened_at).map((c) => c.event_id));
  return events
    .filter((e) => !closed.has(e.id) && addDays(e.held_on, daysOf(e) - 1) >= today)
    .sort((a, b) => a.held_on.localeCompare(b.held_on));
}

export async function saveEventInfo(
  db: HaifuDB, ctx: Ctx,
  input: {
    id?: string; name: string; heldOn: string; spaceNo?: string; venue?: string; startsAt?: string | null;
    /** 終了時刻(F-301)。渡さなければ今の値のまま */
    endsAt?: string | null;
    /** 種別(F-301)。渡さなければ今の値のまま */
    eventTypeId?: string | null;
    /** 開催日数(Issue #19)。渡さなければ今の値のまま */
    days?: number;
  },
): Promise<EventRow> {
  const name = input.name.trim();
  if (!name) throw new Error('イベント名を入れてください');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.heldOn)) throw new Error('開催日を入れてください');
  if (input.days !== undefined && (!Number.isInteger(input.days) || input.days < 1 || input.days > MAX_DAYS)) {
    throw new Error(`開催日数は1〜${MAX_DAYS}日で入れてください`);
  }
  if (input.startsAt && input.endsAt && Date.parse(input.endsAt) <= Date.parse(input.startsAt)) {
    throw new Error('終了時刻は、開始時刻より後にしてください');
  }
  if (!input.id) {
    const ev = await createEvent(db, ctx, { name, heldOn: input.heldOn, spaceNo: input.spaceNo?.trim() || undefined, startsAt: input.startsAt ?? undefined });
    if (input.venue?.trim() || input.endsAt || input.eventTypeId || (input.days ?? 1) > 1) return saveEventInfo(db, ctx, { ...input, id: ev.id });
    return ev;
  }
  const cur = await db.events.get(input.id);
  if (!cur) throw new Error('イベントが見つかりません');
  const ev: EventRow = {
    ...cur, name, held_on: input.heldOn, space_no: input.spaceNo?.trim() || null, venue: input.venue?.trim() || null,
    starts_at: input.startsAt ?? null,
    ends_at: input.endsAt === undefined ? cur.ends_at : input.endsAt,
    event_type_id: input.eventTypeId === undefined ? cur.event_type_id : input.eventTypeId,
    days: input.days === undefined ? cur.days ?? 1 : input.days,
    client_updated_at: stamp(),
  };
  await db.transaction('rw', ['events', 'locations', 'outbox'], async () => {
    await putAndQueue(db, 'events', ev);
    const loc = await db.locations.where('event_id').equals(ev.id).first();
    if (loc && loc.name !== name) await putAndQueue(db, 'locations', { ...loc, name, client_updated_at: stamp() });
  });
  return ev;
}

/** イベントの種別(しまったものを除く。並び順) */
export async function eventTypes(db: HaifuDB, circleId: string): Promise<EventType[]> {
  return (await db.event_types.where('circle_id').equals(circleId).toArray())
    .filter((t) => !t.archived_at)
    .sort((a, b) => a.sort_order - b.sort_order || byName(a.name, b.name));
}

/** 名前でイベントの種別を探し、なければ作る(F-301)。id を返す */
export async function ensureEventType(db: HaifuDB, ctx: Ctx, name: string): Promise<string> {
  const v = name.trim();
  if (!v) throw new Error('種別の名前を入れてください');
  return db.transaction('rw', ['event_types', 'outbox'], async () => {
    const all = await db.event_types.where('circle_id').equals(ctx.circleId).toArray();
    const same = all.find((t) => t.name === v);
    if (same) {
      if (same.archived_at) await putAndQueue(db, 'event_types', { ...same, archived_at: null, client_updated_at: stamp() });
      return same.id;
    }
    const row: EventType = {
      id: uuidv7(), circle_id: ctx.circleId, name: v, sort_order: all.length, archived_at: null, client_updated_at: stamp(),
    };
    await putAndQueue(db, 'event_types', row);
    return row.id;
  });
}

/**
 * 持ち込みの数として、いまイベントの置き場所に用意されている数。
 * 入った数から、持ち帰り・返却で出た数を引く(販売や見本誌は引かない)
 */
export async function preparedQty(db: HaifuDB, eventId: string): Promise<Map<string, number>> {
  const loc = await db.locations.where('event_id').equals(eventId).first();
  const out = new Map<string, number>();
  if (!loc) return out;
  const voided = new Set((await db.transactions.where('event_id').equals(eventId).toArray()).filter((t) => t.type === 'void').map((t) => t.voids_txn_id));
  for (const m of await db.stock_movements.where('event_id').equals(eventId).toArray()) {
    if (m.transaction_id && voided.has(m.transaction_id)) continue;
    const d = m.to_location_id === loc.id ? m.qty
      : m.from_location_id === loc.id && (m.reason === 'transfer' || m.reason === 'return_to_owner' || m.reason === 'adjust') ? -m.qty
      : 0;
    if (d) out.set(m.item_id, (out.get(m.item_id) ?? 0) + d);
  }
  return out;
}

/** 印刷所から会場へ直接届いた部数(F-302)。品目ごと */
export async function directDelivered(db: HaifuDB, eventId: string): Promise<Map<string, number>> {
  const loc = await db.locations.where('event_id').equals(eventId).first();
  const out = new Map<string, number>();
  if (!loc) return out;
  for (const m of await db.stock_movements.where('event_id').equals(eventId).toArray()) {
    if (m.reason === 'print' && m.to_location_id === loc.id) out.set(m.item_id, (out.get(m.item_id) ?? 0) + m.qty);
  }
  return out;
}

export interface PrepareLine {
  itemId: string;
  /** イベントに出すか(出さないものはレジに並べない) */
  included: boolean;
  /** 持ち込み数(受託品は預かり数)。セットは構成品の数で決まるので無視する */
  bring: number;
  priceOverride: number | null;
  /** レジでの並び順。省略すると渡した順 */
  sortOrder?: number;
  /** そのとき出ていた持ち込み数の目安(Issue #37)。省略すると今の値のまま、null で目安なし */
  suggested?: number | null;
}

/**
 * 持ち込みを反映する(F-302)。いまの数との差だけ在庫を動かす:
 * 自分の品目は保管場所 ⇄ イベント、受託品は預かり(外 → イベント)⇄ 返却(イベント → 外)
 */
export async function prepareEvent(
  db: HaifuDB, ctx: Ctx, eventId: string, lines: PrepareLine[], opts: { storageId: string },
): Promise<{ moved: number }> {
  return db.transaction('rw', ['event_items', 'items', 'owners', 'stock_movements', 'transactions', 'locations', 'event_closings', 'outbox'], async () => {
    await assertOpen(db, eventId);
    const loc = await db.locations.where('event_id').equals(eventId).first();
    if (!loc) throw new Error('イベントの置き場所が見つかりません');
    const current = await preparedQty(db, eventId);
    const owners = new Map((await db.owners.toArray()).map((o) => [o.id, o]));
    let moved = 0;
    for (const [i, l] of lines.entries()) {
      const item = await db.items.get(l.itemId);
      if (!item) continue;
      if (!Number.isInteger(l.bring) || l.bring < 0) throw new Error(`${item.name}の持ち込み数が正しくありません`);
      const prev = await db.event_items.get([eventId, l.itemId]);
      if (l.included || prev) {
        await putAndQueue(db, 'event_items', {
          event_id: eventId, item_id: l.itemId, circle_id: ctx.circleId,
          price_override: l.priceOverride, planned_qty: item.kind === 'set' ? null : l.bring,
          suggested_qty: l.suggested === undefined ? prev?.suggested_qty ?? null : l.suggested,
          sort_order: l.sortOrder ?? i, removed_at: l.included ? null : prev?.removed_at ?? stamp(), client_updated_at: stamp(),
        } satisfies EventItem);
      }
      if (item.kind === 'set') continue;
      const target = l.included ? l.bring : 0;
      const delta = target - (current.get(l.itemId) ?? 0);
      if (delta === 0) continue;
      const own = owners.get(item.owner_id)?.is_self ?? true;
      const qty = Math.abs(delta);
      if (own) {
        await moveStock(db, ctx, delta > 0
          ? { itemId: l.itemId, qty, from: opts.storageId, to: loc.id, reason: 'transfer', note: '持ち込み' }
          : { itemId: l.itemId, qty, from: loc.id, to: opts.storageId, reason: 'transfer', note: NOTE_BRING_CANCEL });
      } else {
        await moveStock(db, ctx, delta > 0
          ? { itemId: l.itemId, qty, from: null, to: loc.id, reason: 'consign_in', note: '受託品の預かり' }
          : { itemId: l.itemId, qty, from: loc.id, to: null, reason: 'return_to_owner', note: NOTE_CONSIGN_FIX });
      }
      moved += qty;
    }
    return { moved };
  });
}

export interface NewItemForEvent {
  name: string;
  kind: 'book' | 'goods';
  price: number;
  /** 既存の持ち主か、新しい受託元 */
  owner: { id: string } | { newName: string; feeRate: number };
  /** 自分の品目のとき、刷った部数と印刷費(任意) */
  print?: { qty: number; totalCost: number } | null;
  /** 持ち込み数(受託品は預かり数) */
  bring: number;
}

/**
 * 準備画面から、新しい品目を作ってそのまま持ち込みに加える。
 * 受託元の追加・品目の登録・刷り記録・持ち込みの反映を1つのトランザクションで行い、途中で失敗したら何も残さない。
 * 並び順はいまの品目の後ろにする
 */
export async function createItemForEvent(
  db: HaifuDB, ctx: Ctx, eventId: string, input: NewItemForEvent, opts: { storageId: string },
): Promise<Item> {
  if (!Number.isInteger(input.bring) || input.bring < 0) throw new Error('持ち込み数は0以上で入れてください');
  return db.transaction('rw', [
    'owners', 'items', 'set_components', 'print_runs', 'stock_movements', 'locations', 'event_items', 'transactions',
    'event_closings', 'outbox',
  ], async () => {
    await assertOpen(db, eventId);
    const ownerId = 'id' in input.owner
      ? input.owner.id
      : (await saveOwner(db, ctx, { name: input.owner.newName, feeRate: input.owner.feeRate })).id;
    const own = (await db.owners.get(ownerId))?.is_self ?? false;
    const item = await saveItem(db, ctx, { name: input.name, kind: input.kind, price: input.price, ownerId, lowThreshold: 3 });
    if (own && input.print && input.print.qty > 0) {
      await addPrintRun(db, ctx, { itemId: item.id, qty: input.print.qty, totalCost: input.print.totalCost, printedOn: null, toLocationId: opts.storageId });
    }
    const last = (await db.event_items.where('event_id').equals(eventId).toArray()).reduce((a, e) => Math.max(a, e.sort_order), -1);
    await prepareEvent(db, ctx, eventId, [{ itemId: item.id, included: true, bring: input.bring, priceOverride: null, sortOrder: last + 1 }], opts);
    return item;
  });
}

/**
 * イベントを削除する(表示から消す。記録は残すので元に戻せる)。
 * 終了処理をしていないイベントに在庫が残っていれば、自分の品目は保管場所へ、受託品は持ち主へ戻す
 */
export async function deleteEvent(db: HaifuDB, ctx: Ctx, eventId: string, opts: { storageId: string }): Promise<{ returned: number }> {
  return db.transaction('rw', [
    'events', 'event_closings', 'locations', 'items', 'owners', 'set_components', 'stock_movements', 'transactions', 'outbox',
  ], async () => {
    const ev = await db.events.get(eventId);
    if (!ev) throw new Error('イベントが見つかりません');
    if (ev.deleted_at) return { returned: 0 };
    let returned = 0;
    const closed = (await db.event_closings.where('event_id').equals(eventId).filter((c) => !c.reopened_at).count()) > 0;
    const loc = await db.locations.where('event_id').equals(eventId).first();
    if (!closed && loc) {
      const items = await db.items.where('circle_id').equals(ctx.circleId).toArray();
      const summary = eventItemSummary({
        eventLocationId: loc.id, items, setComponents: await db.set_components.toArray(),
        movements: await db.stock_movements.where('event_id').equals(eventId).toArray(),
        txns: await db.transactions.where('event_id').equals(eventId).toArray(),
      });
      const owners = new Map((await db.owners.toArray()).map((o) => [o.id, o]));
      for (const item of items.filter((i) => i.kind !== 'set')) {
        const left = summary.get(item.id)?.remaining ?? 0;
        if (left <= 0) continue;
        const own = owners.get(item.owner_id)?.is_self ?? true;
        await moveStock(db, ctx, own
          ? { itemId: item.id, qty: left, from: loc.id, to: opts.storageId, reason: 'transfer', note: NOTE_DELETE_OWN }
          : { itemId: item.id, qty: left, from: loc.id, to: null, reason: 'return_to_owner', note: NOTE_DELETE_CONSIGN });
        returned += left;
      }
    }
    await putAndQueue(db, 'events', { ...ev, deleted_at: stamp(), client_updated_at: stamp() });
    return { returned };
  });
}

/** 削除の記録と、そのときに戻した在庫の記録を結び付ける幅(同じ処理の中で続けて書いている) */
const DELETE_WINDOW_MS = 60_000;

/** 削除したイベントを元に戻す。削除のときに保管場所や持ち主へ戻した在庫も、イベントに戻す */
export async function restoreEvent(db: HaifuDB, ctx: Ctx, eventId: string): Promise<{ returned: number }> {
  return db.transaction('rw', ['events', 'event_closings', 'locations', 'stock_movements', 'outbox'], async () => {
    const ev = await db.events.get(eventId);
    if (!ev) throw new Error('イベントが見つかりません');
    if (!ev.deleted_at) return { returned: 0 };
    let returned = 0;
    const closed = (await db.event_closings.where('event_id').equals(eventId).filter((c) => !c.reopened_at).count()) > 0;
    if (!closed) {
      // 前にも削除して戻したことがあるかもしれないので、今回の削除で動かした分だけを戻す
      const at = Date.parse(ev.deleted_at);
      const moves = await db.stock_movements.where('event_id').equals(eventId)
        .filter((m) => (m.note === NOTE_DELETE_OWN || m.note === NOTE_DELETE_CONSIGN) && Math.abs(Date.parse(m.recorded_at) - at) < DELETE_WINDOW_MS)
        .toArray();
      for (const m of moves) {
        await moveStock(db, ctx, {
          itemId: m.item_id, qty: m.qty, from: m.to_location_id, to: m.from_location_id, note: NOTE_RESTORE,
          reason: m.note === NOTE_DELETE_CONSIGN ? 'consign_in' : 'transfer',
        });
        returned += m.qty;
      }
    }
    await putAndQueue(db, 'events', { ...ev, deleted_at: null, client_updated_at: stamp() });
    return { returned };
  });
}

/**
 * 品目を削除する(表示から消す。記録は残すので元に戻せる)。
 * 終了していないイベントに持ち込み中のものと、削除していないセットの中身になっているものは消せない
 */
export async function deleteItem(db: HaifuDB, itemId: string): Promise<void> {
  await db.transaction('rw', ['items', 'event_items', 'events', 'event_closings', 'set_components', 'outbox'], async () => {
    const item = await db.items.get(itemId);
    if (!item) throw new Error('品目が見つかりません');
    for (const ei of await db.event_items.filter((e) => e.item_id === itemId && !e.removed_at).toArray()) {
      const ev = await db.events.get(ei.event_id);
      if (!ev || ev.deleted_at) continue;
      const closed = (await db.event_closings.where('event_id').equals(ev.id).filter((c) => !c.reopened_at).count()) > 0;
      if (!closed) throw new Error(`「${ev.name}」に持ち込み中です。先にイベントの準備で外してください`);
    }
    for (const c of await db.set_components.filter((x) => x.component_item_id === itemId).toArray()) {
      const set = await db.items.get(c.set_item_id);
      if (set && !set.deleted_at) throw new Error(`セット「${set.name}」の中身です。先にセットを削除してください`);
    }
    await putAndQueue(db, 'items', { ...item, deleted_at: stamp(), client_updated_at: stamp() });
  });
}

export async function restoreItem(db: HaifuDB, itemId: string): Promise<void> {
  await db.transaction('rw', ['items', 'outbox'], async () => {
    const item = await db.items.get(itemId);
    if (!item) throw new Error('品目が見つかりません');
    await putAndQueue(db, 'items', { ...item, deleted_at: null, client_updated_at: stamp() });
  });
}

/** 釣り銭準備金(F-305) */
export async function saveFloat(db: HaifuDB, ctx: Ctx, eventId: string, denomination: number, count: number): Promise<void> {
  await db.transaction('rw', ['cash_counts', 'outbox', 'event_closings'], async () => {
    await assertOpen(db, eventId);
    await putAndQueue(db, 'cash_counts', {
      event_id: eventId, phase: 'float', denomination, circle_id: ctx.circleId,
      count: Math.max(0, Math.floor(count)), client_updated_at: stamp(),
    } satisfies CashCount);
  });
}

export const EXPENSE_LABEL: Record<ExpenseCategory, string> = {
  booth_fee: '出展費', transport: '交通費', lodging: '宿泊費', shipping: '搬入の送料', supplies: '消耗品', other: 'その他',
};

/** 経費(F-309)。金額を0にすると消したものとして扱う(同期で消せないため) */
export async function saveExpense(
  db: HaifuDB, ctx: Ctx,
  input: { id?: string; eventId: string; category: ExpenseCategory; label?: string; planned: number | null; actual: number | null },
): Promise<Expense> {
  for (const v of [input.planned, input.actual]) {
    if (v !== null && (!Number.isInteger(v) || v < 0)) throw new Error('金額は0円以上の整数で入れてください');
  }
  return db.transaction('rw', ['expenses', 'outbox'], async () => {
    // 備品の経費は、金額を直しても備品とのつながりを残す(F-310)
    const before = input.id ? await db.expenses.get(input.id) : undefined;
    const exp: Expense = {
      id: input.id ?? uuidv7(), circle_id: ctx.circleId, event_id: input.eventId, category: input.category,
      label: input.label?.trim() || EXPENSE_LABEL[input.category], planned_amount: input.planned, actual_amount: input.actual,
      equipment_id: before?.equipment_id ?? null, client_updated_at: stamp(),
    };
    await putAndQueue(db, 'expenses', exp);
    return exp;
  });
}

/**
 * 前回のイベントの持ち込み設定を読む(F-303)。画面のフォームに入れるだけで、在庫はまだ動かさない。
 * 持ち込み数は、終了処理で持ち帰った分に左右されないよう、準備で決めた数(planned_qty)を使う
 */
export async function planFromEvent(db: HaifuDB, fromEventId: string): Promise<PrepareLine[]> {
  const eis = (await db.event_items.where('event_id').equals(fromEventId).toArray()).filter((e) => !e.removed_at);
  const items = await db.items.bulkGet(eis.map((e) => e.item_id));
  return eis
    .filter((_, i) => items[i] && !items[i]!.deleted_at && !items[i]!.archived_at)
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((e) => ({ itemId: e.item_id, included: true, bring: e.planned_qty ?? 0, priceOverride: e.price_override, sortOrder: e.sort_order }));
}

/**
 * 前回のイベントの釣り銭準備金と経費(予定額)を写す(F-303)。
 * すでに入れてあるものは上書きしないよう、空のときだけ写す
 */
export async function copyFloatAndExpenses(
  db: HaifuDB, ctx: Ctx, fromEventId: string, toEventId: string,
): Promise<{ float: boolean; expenses: number }> {
  return db.transaction('rw', ['cash_counts', 'expenses', 'equipment', 'events', 'outbox', 'event_closings'], async () => {
    await assertOpen(db, toEventId);
    const [fromCash, toCash, fromExp, toExp] = await Promise.all([
      db.cash_counts.where('event_id').equals(fromEventId).filter((c) => c.phase === 'float' && c.count > 0).toArray(),
      db.cash_counts.where('event_id').equals(toEventId).filter((c) => c.phase === 'float' && c.count > 0).toArray(),
      db.expenses.where('event_id').equals(fromEventId).toArray(),
      db.expenses.where('event_id').equals(toEventId).filter((e) => (e.planned_amount ?? 0) > 0 || (e.actual_amount ?? 0) > 0).toArray(),
    ]);
    let float = false;
    if (toCash.length === 0 && fromCash.length > 0) {
      for (const c of fromCash) {
        await putAndQueue(db, 'cash_counts', {
          event_id: toEventId, phase: 'float', denomination: c.denomination, circle_id: ctx.circleId, count: c.count, client_updated_at: stamp(),
        } satisfies CashCount);
      }
      float = true;
    }
    let expenses = 0;
    if (toExp.length === 0) {
      for (const e of fromExp) {
        const amount = e.actual_amount ?? e.planned_amount ?? 0;
        if (amount <= 0) continue;
        if (e.equipment_id) {
          // 備品は前回と同じ金額ではなく、もう一度按分する。使い切った・しまった備品は写さない
          if (await applyEquipmentIfPossible(db, ctx, toEventId, e.equipment_id)) expenses++;
          continue;
        }
        await putAndQueue(db, 'expenses', {
          id: uuidv7(), circle_id: ctx.circleId, event_id: toEventId, category: e.category, label: e.label,
          planned_amount: amount, actual_amount: null, client_updated_at: stamp(),
        } satisfies Expense);
        expenses++;
      }
    }
    return { float, expenses };
  });
}

/** サークル名を変える(設定画面) */
export async function saveCircleName(db: HaifuDB, ctx: Ctx, name: string): Promise<void> {
  const v = name.trim();
  if (!v) throw new Error('サークル名を入れてください');
  await db.transaction('rw', ['circles', 'outbox'], () =>
    putAndQueue(db, 'circles', { id: ctx.circleId, name: v, client_updated_at: stamp() }));
}

/** 保管場所(自宅など)の名前を変える */
export async function renameLocation(db: HaifuDB, locationId: string, name: string): Promise<void> {
  const v = name.trim();
  if (!v) throw new Error('名前を入れてください');
  await db.transaction('rw', ['locations', 'outbox'], async () => {
    const cur = await db.locations.get(locationId);
    if (!cur) throw new Error('置き場所が見つかりません');
    await putAndQueue(db, 'locations', { ...cur, name: v, client_updated_at: stamp() });
  });
}

/** 表紙画像の data URL の上限(文字数)。サーバーの制約と同じ */
export const MAX_COVER_LENGTH = 200_000;

/** 品目の表紙画像を入れる・消す(F-101、Issue #36)。画像は端末で小さくしてから渡す */
export async function setItemCover(db: HaifuDB, itemId: string, cover: string | null): Promise<void> {
  if (cover !== null) {
    if (!/^data:image\/(webp|jpeg|png);base64,/.test(cover)) throw new Error('画像の形式が正しくありません');
    if (cover.length > MAX_COVER_LENGTH) throw new Error('画像が大きすぎます');
  }
  await db.transaction('rw', ['items', 'outbox'], async () => {
    const cur = await db.items.get(itemId);
    if (!cur) throw new Error('品目が見つかりません');
    await putAndQueue(db, 'items', { ...cur, cover, client_updated_at: stamp() });
  });
}

/** 保管場所を足す(実家・倉庫など。F-201、Issue #30)。同じ名前があれば、それを使う(しまっていれば戻す) */
export async function addStorage(db: HaifuDB, ctx: Ctx, name: string): Promise<Location> {
  const v = name.trim();
  if (!v) throw new Error('保管場所の名前を入れてください');
  return db.transaction('rw', ['locations', 'outbox'], async () => {
    const same = await db.locations.where('circle_id').equals(ctx.circleId).filter((l) => l.kind === 'storage' && l.name === v).first();
    if (same) {
      if (!same.archived_at) throw new Error(`「${v}」はもうあります`);
      const back = { ...same, archived_at: null, client_updated_at: stamp() };
      await putAndQueue(db, 'locations', back);
      return back;
    }
    const loc: Location = {
      id: uuidv7(), circle_id: ctx.circleId, kind: 'storage', name: v, event_id: null, archived_at: null, client_updated_at: stamp(),
    };
    await putAndQueue(db, 'locations', loc);
    return loc;
  });
}

/** 保管場所をしまう・戻す。在庫が残っている場所と、最後の1つはしまえない(Issue #30) */
export async function setStorageArchived(db: HaifuDB, ctx: Ctx, locationId: string, archived: boolean): Promise<void> {
  const cur = await db.locations.get(locationId);
  if (!cur || cur.kind !== 'storage') throw new Error('保管場所が見つかりません');
  if (archived) {
    const others = await db.locations.where('circle_id').equals(ctx.circleId)
      .filter((l) => l.kind === 'storage' && !l.archived_at && l.id !== locationId).count();
    if (others === 0) throw new Error('保管場所が1つだけなので、しまえません');
    const left = [...(await locationStock(db, [locationId])).values()].reduce((a, n) => a + Math.max(n, 0), 0);
    if (left > 0) throw new Error(`「${cur.name}」に在庫が${left}部残っています。先にほかの保管場所へ移してください`);
  }
  await db.transaction('rw', ['locations', 'outbox'], () =>
    putAndQueue(db, 'locations', { ...cur, archived_at: archived ? stamp() : null, client_updated_at: stamp() }));
}

/**
 * 保管場所どうしで在庫を移す(F-202、Issue #30)。移動元の在庫より多くは移せない。
 * 在庫の動きは transfer として記録する(販売ではないので、需要の見込みには入らない)
 */
export async function transferBetweenStorages(
  db: HaifuDB, ctx: Ctx, input: { from: string; to: string; lines: { itemId: string; qty: number }[] },
): Promise<{ moved: number }> {
  return db.transaction('rw', ['locations', 'items', 'stock_movements', 'transactions', 'outbox'], async () => {
    if (input.from === input.to) throw new Error('移す前と後の保管場所が同じです');
    const [from, to] = await Promise.all([db.locations.get(input.from), db.locations.get(input.to)]);
    if (from?.kind !== 'storage' || to?.kind !== 'storage') throw new Error('保管場所が見つかりません');
    const stock = await locationStock(db, [from.id]);
    const lines = input.lines.filter((l) => l.qty > 0);
    for (const l of lines) {
      if (!Number.isInteger(l.qty)) throw new Error('部数は整数で入れてください');
      const have = stock.get(`${l.itemId}|${from.id}`) ?? 0;
      if (l.qty > have) {
        const name = (await db.items.get(l.itemId))?.name ?? '品目';
        throw new Error(`${name}は「${from.name}」に${have}部しかありません`);
      }
    }
    for (const l of lines) {
      await moveStock(db, ctx, { itemId: l.itemId, qty: l.qty, from: from.id, to: to.id, reason: 'transfer', note: `${from.name}から${to.name}へ` });
    }
    return { moved: lines.length };
  });
}

/** 受託元(持ち主)をしまう・戻す。自分はしまえない */
export async function setOwnerArchived(db: HaifuDB, ownerId: string, archived: boolean): Promise<void> {
  await db.transaction('rw', ['owners', 'outbox'], async () => {
    const cur = await db.owners.get(ownerId);
    if (!cur) throw new Error('持ち主が見つかりません');
    if (cur.is_self) throw new Error('自分はしまえません');
    await putAndQueue(db, 'owners', { ...cur, archived_at: archived ? stamp() : null, client_updated_at: stamp() });
  });
}

/** レジのボタンの並び順を保存する(F-401)。渡した順に 0, 1, 2… を振る */
export async function saveSortOrder(db: HaifuDB, eventId: string, itemIds: string[]): Promise<void> {
  await db.transaction('rw', ['event_items', 'outbox', 'event_closings'], async () => {
    await assertOpen(db, eventId);
    for (const [i, itemId] of itemIds.entries()) {
      const cur = await db.event_items.get([eventId, itemId]);
      if (!cur || cur.sort_order === i) continue;
      await putAndQueue(db, 'event_items', { ...cur, sort_order: i, client_updated_at: stamp() });
    }
  });
}

export const STOCKTAKE_REASON = {
  mail_order: '通販で発送', handed: '知人に手渡し', lost: '紛失・破損', found: '数え漏れ・見つかった', other: 'その他',
} as const;
export type StocktakeReason = keyof typeof STOCKTAKE_REASON;

/**
 * 棚卸し(F-204)。数えた実数と今の在庫の差を、理由つきの「調整」として記録する。
 * 通販などアプリの外で減った分はここで合わせる(販売ではないので、需要の予測には入らない)
 */
export async function recordStocktake(
  db: HaifuDB, ctx: Ctx,
  input: { locationId: string; lines: { itemId: string; counted: number; reason: StocktakeReason }[] },
): Promise<{ adjusted: number }> {
  return db.transaction('rw', ['locations', 'items', 'stock_movements', 'transactions', 'outbox'], async () => {
    const loc = await db.locations.get(input.locationId);
    if (!loc || loc.kind !== 'storage') throw new Error('保管場所が見つかりません');
    const stock = await locationStock(db, [loc.id]);
    let adjusted = 0;
    for (const l of input.lines) {
      if (!Number.isInteger(l.counted) || l.counted < 0) throw new Error('数は0以上の整数で入れてください');
      const diff = l.counted - (stock.get(`${l.itemId}|${loc.id}`) ?? 0);
      if (diff === 0) continue;
      await moveStock(db, ctx, {
        itemId: l.itemId, qty: Math.abs(diff), reason: 'adjust',
        from: diff < 0 ? loc.id : null, to: diff > 0 ? loc.id : null,
        note: `棚卸し: ${STOCKTAKE_REASON[l.reason]}`,
      });
      adjusted++;
    }
    return { adjusted };
  });
}

/**
 * 印刷所の価格表の1行を保存する(F-108)。同じ部数の行があれば(消した行も)上書きする。
 * サーバーでは品目と部数の組が1つだけなので、新しい id では作らない
 */
export async function savePriceTier(db: HaifuDB, ctx: Ctx, input: { itemId: string; qty: number; totalCost: number }): Promise<void> {
  if (!Number.isInteger(input.qty) || input.qty <= 0) throw new Error('部数は1以上の整数で入れてください');
  if (!Number.isInteger(input.totalCost) || input.totalCost < 0) throw new Error('金額は0円以上の整数で入れてください');
  await db.transaction('rw', ['print_price_tiers', 'outbox'], async () => {
    const cur = await db.print_price_tiers.where('item_id').equals(input.itemId).filter((t) => t.qty === input.qty).first();
    await putAndQueue(db, 'print_price_tiers', {
      id: cur?.id ?? uuidv7(), circle_id: ctx.circleId, item_id: input.itemId, qty: input.qty, total_cost: input.totalCost,
      deleted_at: null, client_updated_at: stamp(),
    } satisfies PriceTier);
  });
}

export async function deletePriceTier(db: HaifuDB, id: string): Promise<void> {
  await db.transaction('rw', ['print_price_tiers', 'outbox'], async () => {
    const cur = await db.print_price_tiers.get(id);
    if (!cur) throw new Error('価格表の行が見つかりません');
    await putAndQueue(db, 'print_price_tiers', { ...cur, deleted_at: stamp(), client_updated_at: stamp() });
  });
}

export async function priceTiers(db: HaifuDB, itemId: string): Promise<PriceTier[]> {
  return (await db.print_price_tiers.where('item_id').equals(itemId).toArray())
    .filter((t) => !t.deleted_at)
    .sort((a, b) => a.qty - b.qty);
}

/** 品目の制作費の合計(F-107) */
export async function productionCost(db: HaifuDB, itemId: string): Promise<number> {
  return (await db.production_costs.where('item_id').equals(itemId).toArray())
    .reduce((a, c) => a + Number(c.amount ?? 0), 0);
}

/**
 * 品目の制作費を、合計の金額で保存する(F-107)。内訳は持たず、1行目を書き換えて、ほかの行は0円にする。
 * 0円にすれば、なかったことになる
 */
export async function saveProductionCost(db: HaifuDB, ctx: Ctx, itemId: string, amount: number): Promise<void> {
  if (!Number.isInteger(amount) || amount < 0) throw new Error('制作費は0円以上の整数で入れてください');
  await db.transaction('rw', ['production_costs', 'outbox'], async () => {
    const rows = (await db.production_costs.where('item_id').equals(itemId).toArray()) as unknown as ProductionCost[];
    rows.sort((a, b) => a.id.localeCompare(b.id));
    const [first, ...rest] = rows;
    if (!first && amount === 0) return;
    if (!first || first.amount !== amount) {
      await putAndQueue(db, 'production_costs', {
        id: first?.id ?? uuidv7(), circle_id: ctx.circleId, item_id: itemId, label: first?.label ?? '制作費',
        amount, paid_on: first?.paid_on ?? null, client_updated_at: stamp(),
      } satisfies ProductionCost);
    }
    for (const r of rest) {
      if (r.amount !== 0) await putAndQueue(db, 'production_costs', { ...r, amount: 0, client_updated_at: stamp() });
    }
  });
}

/** 印刷所の部数の刻み(F-106)。刷り部数の提案とシミュレーションの丸めに使う。null で指定なし */
export async function setPrintLot(db: HaifuDB, itemId: string, lot: number | null): Promise<void> {
  if (lot !== null && (!Number.isInteger(lot) || lot <= 0)) throw new Error('部数の刻みは1以上の整数で入れてください');
  await db.transaction('rw', ['items', 'outbox'], async () => {
    const cur = await db.items.get(itemId);
    if (!cur) throw new Error('品目が見つかりません');
    await putAndQueue(db, 'items', { ...cur, print_lot: lot, client_updated_at: stamp() });
  });
}
