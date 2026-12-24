import Dexie, { type Table } from 'dexie';
import type {
  CashCount, Circle, ClosingCount, ConsignmentReport, ConsignmentSettlement, Device, DeviceSync, Equipment, EventBreak, EventClosing, EventItem, EventRow, EventType, Expense,
  Item, Location, LooseRow, MetaEntry,
  Movement, OutboxEntry, Owner, PriceTier, PrintRun, Reservation, SetComponent, Txn, TxnLine,
} from './types';
import { dexieStores, outboxKey } from './tables';

// 端末の中のデータベース。アプリは常にここを正として動き、サーバーは端末どうしの中継に使う
export class HaifuDB extends Dexie {
  circles!: Table<Circle, string>;
  event_types!: Table<EventType, string>;
  owners!: Table<Owner, string>;
  devices!: Table<Device, string>;
  device_syncs!: Table<DeviceSync, string>;
  items!: Table<Item, string>;
  set_components!: Table<SetComponent, [string, string]>;
  print_runs!: Table<PrintRun, string>;
  production_costs!: Table<LooseRow, string>;
  print_price_tiers!: Table<PriceTier, string>;
  events!: Table<EventRow, string>;
  locations!: Table<Location, string>;
  event_items!: Table<EventItem, [string, string]>;
  reservations!: Table<Reservation, string>;
  event_breaks!: Table<EventBreak, string>;
  equipment!: Table<Equipment, string>;
  expenses!: Table<Expense, string>;
  cash_counts!: Table<CashCount, [string, string, number]>;
  transactions!: Table<Txn, string>;
  transaction_lines!: Table<TxnLine, string>;
  stock_movements!: Table<Movement, string>;
  closing_counts!: Table<ClosingCount, [string, string]>;
  event_closings!: Table<EventClosing, string>;
  consignment_settlements!: Table<ConsignmentSettlement, string>;
  consignment_reports!: Table<ConsignmentReport, string>;
  outbox!: Table<OutboxEntry, number>;
  meta!: Table<MetaEntry, string>;

  constructor(name = 'haifu-stock') {
    super(name);
    // 2: 端末の名前(devices)を追加 / 3: 取り置き(reservations)を追加 / 4: 使っていなかった event_devices を消す
    // 5: 在庫の動きに置き場所の索引を足す(保管場所の在庫を、関係する行だけ読んで出すため)
    // 6: 委託先からの報告(consignment_reports)を追加 / 7: 端末ごとの最後の同期(device_syncs)を追加
    // 8: 備品(equipment)と、経費から備品を引く索引を追加
    this.version(8).stores({ ...dexieStores(), event_devices: null });
  }
}

/**
 * 行を保存し、送信待ちに積む。呼び出し側の Dexie トランザクションに outbox を含めること。
 * 同じ行を何度保存しても、送るときは最新の内容が1回送られる
 */
export async function putAndQueue<T extends object>(db: HaifuDB, table: string, row: T): Promise<void> {
  await db.table(table).put(row);
  await db.outbox.add({
    table,
    key: outboxKey(table, row as Record<string, unknown>),
    queued_at: new Date().toISOString(),
  });
}

/** 受け取り位置を最初に戻す(次の同期で、見える行をすべて受け取り直す)。表を渡すと、その表だけ */
export async function resetCursors(db: HaifuDB, tables?: string[]): Promise<void> {
  if (tables) await db.meta.bulkDelete(tables.map((t) => `cursor:${t}`));
  else await db.meta.where('key').startsWith('cursor:').delete();
}

export async function getMeta<T>(db: HaifuDB, key: string): Promise<T | undefined> {
  return (await db.meta.get(key))?.value as T | undefined;
}

export async function setMeta(db: HaifuDB, key: string, value: unknown): Promise<void> {
  await db.meta.put({ key, value });
}
