import { getMeta, setMeta, type HaifuDB } from '../db/local';
import { TABLES, outboxKey } from '../db/tables';
import type { GiveawayKind, Item, Movement, MovementReason, Owner } from '../db/types';
import { computeMoney, planCounts } from './closing';
import { GIVE_LABEL } from './history';
import { activeTxnIds, lineAmount } from './ledger';
import { eventReport } from './report';
import { loadEventSnapshot } from './snapshot';
import { EXPENSE_LABEL } from './catalog';
import { storageStock } from './stock';
import { PAYMENT_LABEL, methodOf } from './payment';
import { byName } from '../lib/names';

// バックアップの書き出しと読み込み(F-1002)、CSVの書き出し(F-707)

type Row = Record<string, unknown>;

export interface BackupFile {
  format: 'haifu-stock/backup';
  version: 1;
  circle_id: string;
  circle_name: string;
  exported_at: string;
  tables: Record<string, Row[]>;
}

/** このサークルのデータをすべて書き出す(端末の設定や送信待ちは含めない) */
export async function exportBackup(db: HaifuDB, circleId: string): Promise<BackupFile> {
  const tables: Record<string, Row[]> = {};
  for (const t of TABLES) {
    const rows = (await db.table(t.name).toArray()) as Row[];
    tables[t.name] = rows.filter((r) => (t.name === 'circles' ? r.id === circleId : r.circle_id === circleId));
  }
  const circle = tables.circles[0] as { name?: string } | undefined;
  return {
    format: 'haifu-stock/backup', version: 1, circle_id: circleId, circle_name: circle?.name ?? '',
    exported_at: new Date().toISOString(), tables,
  };
}

/**
 * バックアップを読み込む。端末にない行を足し、マスタは新しいほうを残す(台帳は追記だけなので、ない行を足すだけ)。
 * 足した行は送信待ちに積み、ログインしていればサーバーにも届くようにする。
 * この端末に別のサークルがあるときは、混ざらないよう読み込まない
 */
export async function importBackup(db: HaifuDB, file: BackupFile): Promise<{ added: number; updated: number }> {
  if (file?.format !== 'haifu-stock/backup' || file.version !== 1) throw new Error('このファイルは頒布レジのバックアップではありません');
  const current = await getMeta<string>(db, 'circle_id');
  if (current && current !== file.circle_id) {
    throw new Error(`この端末には別のサークルがあります。「${file.circle_name}」のバックアップは、まだサークルを作っていない端末で読み込んでください`);
  }
  let added = 0;
  let updated = 0;
  await db.transaction('rw', [...TABLES.map((t) => t.name), 'outbox', 'meta'], async () => {
    for (const t of TABLES) {
      // ファイルの中のほかのサークルの行は読み込まない(手で書き換えたファイルなどに備える)
      const rows = (Array.isArray(file.tables?.[t.name]) ? file.tables[t.name] : [])
        .filter((r) => r && typeof r === 'object' && (t.name === 'circles' ? r.id === file.circle_id : r.circle_id === file.circle_id))
        .filter((r) => t.pk.every((k) => typeof r[k] === 'string' || typeof r[k] === 'number'));
      if (rows.length === 0) continue;
      const keys = rows.map((r) => (t.pk.length === 1 ? r[t.pk[0]] : t.pk.map((k) => r[k])));
      const existing = (await db.table(t.name).bulkGet(keys as never[])) as (Row | undefined)[];
      const write: Row[] = [];
      rows.forEach((r, i) => {
        const cur = existing[i];
        if (!cur) {
          write.push(r);
          added++;
        } else if (!t.ledger && String(r.client_updated_at ?? '') > String(cur.client_updated_at ?? '')) {
          write.push(r);
          updated++;
        }
      });
      if (write.length === 0) continue;
      await db.table(t.name).bulkPut(write);
      await db.outbox.bulkAdd(write.map((r) => ({ table: t.name, key: outboxKey(t.name, r), queued_at: new Date().toISOString() })));
    }
    if (!current) {
      await setMeta(db, 'circle_id', file.circle_id);
      await setMeta(db, 'role', 'owner');
    }
  });
  return { added, updated };
}

// ---------------------------------------------------------------------------
// CSV(表計算ソフトで開ける形。Excel で文字化けしないよう、ダウンロード時に BOM を付ける)

export function toCsv(rows: (string | number | null | undefined)[][]): string {
  const cell = (v: string | number | null | undefined) => {
    let s = v === null || v === undefined ? '' : String(v);
    // 表計算ソフトが数式として実行しないよう、= + - @ などで始まる文字列の前に ' を付ける(CSV インジェクション対策)
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(cell).join(',')).join('\r\n');
}

const localTime = (iso: string) => {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

async function lookups(db: HaifuDB, circleId: string) {
  const [items, owners, events, locations] = await Promise.all([
    db.items.where('circle_id').equals(circleId).toArray(),
    db.owners.where('circle_id').equals(circleId).toArray(),
    db.events.where('circle_id').equals(circleId).toArray(),
    db.locations.where('circle_id').equals(circleId).toArray(),
  ]);
  const itemById = new Map(items.map((i) => [i.id, i]));
  const ownerById = new Map(owners.map((o) => [o.id, o]));
  const ownerName = (item?: Item) => {
    const o: Owner | undefined = item && ownerById.get(item.owner_id);
    return o ? (o.is_self ? '自分' : o.name) : '';
  };
  return { itemById, ownerName, eventById: new Map(events.map((e) => [e.id, e])), locById: new Map(locations.map((l) => [l.id, l])) };
}

/** 取引明細: 1行が取引の1品目。取り消した取引も「取り消し済み」として残す。eventId を渡すと、そのイベントの分だけ */
export async function salesCsv(db: HaifuDB, circleId: string, eventId?: string): Promise<string> {
  const { itemById, ownerName, eventById } = await lookups(db, circleId);
  const txns = (eventId ? await db.transactions.where('event_id').equals(eventId).toArray() : await db.transactions.toArray())
    .filter((t) => t.circle_id === circleId);
  const active = activeTxnIds(txns);
  const lines = await db.transaction_lines.where('transaction_id').anyOf(txns.map((t) => t.id)).toArray();
  const txnById = new Map(txns.map((t) => [t.id, t]));
  const out: (string | number | null)[][] = [
    ['日時', 'イベント', '開催日', '種類', '取り消し', '品目', '持ち主', '部数', '単価', '値引き', '金額', '値引きの理由', '支払い方法', '取引ID', '端末'],
  ];
  const sorted = lines
    .map((l) => ({ l, t: txnById.get(l.transaction_id)! }))
    .filter((x) => x.t && x.t.type !== 'void')
    .sort((a, b) => a.t.recorded_at.localeCompare(b.t.recorded_at));
  for (const { l, t } of sorted) {
    const ev = eventById.get(t.event_id);
    const item = itemById.get(l.item_id);
    out.push([
      localTime(t.recorded_at), ev?.name ?? '', ev?.held_on ?? '',
      t.type === 'sale' ? '販売' : GIVE_LABEL[t.giveaway_kind as GiveawayKind] ?? '無償出庫',
      active.has(t.id) ? '' : '取り消し済み',
      item?.name ?? '', ownerName(item), l.qty, l.unit_price, l.discount ?? 0, t.type === 'sale' ? lineAmount(l) : 0,
      t.note ?? '', t.type === 'sale' ? PAYMENT_LABEL[methodOf(t)] : '', t.id, t.device_id,
    ]);
  }
  return toCsv(out);
}

const REASON_LABEL: Record<MovementReason, string> = {
  print: '刷り上がり', transfer: '移動', sale: '販売', giveaway: '無償出庫', consign_in: '受託品の預かり',
  return_to_owner: '持ち主へ返却', adjust: '調整',
};

/** 在庫の履歴: 1行が在庫移動1件(F-205)。eventId を渡すと、そのイベントに出入りした分だけ */
export async function movementsCsv(db: HaifuDB, circleId: string, eventId?: string): Promise<string> {
  const { itemById, ownerName, eventById, locById } = await lookups(db, circleId);
  const txns = (eventId ? await db.transactions.where('event_id').equals(eventId).toArray() : await db.transactions.toArray())
    .filter((t) => t.circle_id === circleId);
  const active = activeTxnIds(txns);
  const moves = (eventId ? await db.stock_movements.where('event_id').equals(eventId).toArray() : await db.stock_movements.toArray())
    .filter((m: Movement) => m.circle_id === circleId)
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  const out: (string | number | null)[][] = [['日時', '品目', '持ち主', '部数', '内容', '移動元', '移動先', 'イベント', 'メモ', '取り消し']];
  for (const m of moves) {
    const item = itemById.get(m.item_id);
    out.push([
      localTime(m.recorded_at), item?.name ?? '', ownerName(item), m.qty, REASON_LABEL[m.reason] ?? m.reason,
      m.from_location_id ? locById.get(m.from_location_id)?.name ?? '' : '(外から)',
      m.to_location_id ? locById.get(m.to_location_id)?.name ?? '' : '(外へ)',
      m.event_id ? eventById.get(m.event_id)?.name ?? '' : '', m.note ?? '',
      m.transaction_id && !active.has(m.transaction_id) ? '取り消し済み' : '',
    ]);
  }
  return toCsv(out);
}

/** 1つのイベントの品目ごとの集計: 1行が1品目(F-702)。最後の行は合計 */
export async function eventItemsCsv(db: HaifuDB, eventId: string): Promise<string> {
  const snap = await loadEventSnapshot(db, eventId);
  if (!snap) throw new Error('イベントが見つかりません');
  const r = eventReport(snap);
  const out: (string | number | null)[][] = [['品目', '持ち主', '持ち込み', '販売', '無償出庫', '残り', '完売した時刻', '消化率(%)', '売上']];
  for (const x of r.rows) {
    out.push([
      x.name, x.ownerName ?? '自分', x.brought, x.sold, x.given, x.remaining,
      x.soldOutAt ? localTime(x.soldOutAt) : '', x.sellThrough === null ? null : Math.round(x.sellThrough * 1000) / 10, x.amount,
    ]);
  }
  out.push(['合計', '', null, r.qty, r.rows.reduce((a, x) => a + x.given, 0), null, '', null, r.amount]);
  return toCsv(out);
}

/**
 * 1つのイベントの収支(F-704): 売上・原価・受託手数料・経費の内訳・収支を、1行ずつ出す。
 * 受託があれば、受託元ごとの精算(売上・手数料・支払う金額)を続けて出す。金額は終了処理・分析の「イベントの損益」と同じ計算
 */
export async function eventMoneyCsv(db: HaifuDB, eventId: string): Promise<string> {
  const snap = await loadEventSnapshot(db, eventId);
  if (!snap) throw new Error('イベントが見つかりません');
  const m = computeMoney(snap, planCounts(snap));
  const out: (string | number | null)[][] = [['区分', '内容', '金額']];
  out.push(['売上', '全体', m.total]);
  if (m.settlements.length > 0) {
    out.push(['売上', '自分の分', m.own]);
    out.push(['売上', '受託の分', m.consigned]);
    out.push(['収入', '受託手数料', m.fee]);
  }
  out.push(['費用', '売れた分の原価(印刷費)', m.cost]);
  for (const e of snap.expenses) {
    const amount = e.actual_amount ?? e.planned_amount ?? 0;
    if (amount > 0) out.push(['経費', e.label ?? '', amount]);
  }
  out.push(['経費', '合計', m.expenses]);
  out.push(['収支', m.settlements.length > 0 ? '自分の分の売上 − 原価 + 受託手数料 − 経費' : '売上 − 原価 − 経費', m.profit]);
  for (const s of m.settlements) {
    out.push(['受託の精算', `${s.name}: 売上(${s.soldQty}部)`, s.amount]);
    out.push(['受託の精算', `${s.name}: 手数料(${Math.round(s.feeRate * 1000) / 10}%)`, s.fee]);
    out.push(['受託の精算', `${s.name}: 支払う金額`, s.payout]);
  }
  return toCsv(out);
}

/** ファイル名に使えない文字を除いたイベント名 */
export const fileSafe = (name: string) => name.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'event';

/** イベント別の集計: 1行が1イベント(削除したイベントは除く) */
export async function eventsCsv(db: HaifuDB, circleId: string): Promise<string> {
  const events = (await db.events.where('circle_id').equals(circleId).toArray())
    .filter((e) => !e.deleted_at)
    .sort((a, b) => a.held_on.localeCompare(b.held_on));
  const out: (string | number | null)[][] = [[
    '開催日', 'イベント', '売上', '販売部数', '取引件数', '客単価', '値引き', '自分の売上', '受託の売上', '経費', '原価', '受託手数料', '収支',
  ]];
  for (const e of events) {
    const snap = await loadEventSnapshot(db, e.id);
    if (!snap) continue;
    const r = eventReport(snap);
    const own = r.rows.filter((x) => !x.ownerName).reduce((a, x) => a + x.amount, 0);
    const expenses = snap.expenses.reduce((a, x) => a + (x.actual_amount ?? x.planned_amount ?? 0), 0);
    // 収支は、終了処理・イベントの収支のCSVと同じ計算(自分の分の売上 − 原価 + 受託手数料 − 経費)
    const m = computeMoney(snap, planCounts(snap));
    out.push([e.held_on, e.name, r.amount, r.qty, r.txnCount, r.perCustomer, r.discount, own, r.amount - own, expenses, m.cost, m.fee, m.profit]);
  }
  return toCsv(out);
}

const KIND_LABEL: Record<string, string> = { book: '本', goods: 'グッズ', set: 'セット' };

/** 品目: 1行が1品目(削除したものは除く)。保管場所の在庫は、保管場所ごとの合計 */
export async function itemsCsv(db: HaifuDB, circleId: string): Promise<string> {
  const { ownerName } = await lookups(db, circleId);
  const items = (await db.items.where('circle_id').equals(circleId).toArray())
    .filter((i) => !i.deleted_at)
    .sort((a, b) => byName(a.name, b.name));
  const stock = await storageStock(db, circleId);
  const atStorage = new Map<string, number>();
  for (const [k, n] of stock) {
    const id = k.slice(0, k.indexOf('|'));
    atStorage.set(id, (atStorage.get(id) ?? 0) + n);
  }
  const runs = (await db.print_runs.toArray()).filter((r) => r.circle_id === circleId);
  const out: (string | number | null)[][] = [['品目', '種別', '持ち主', '価格', '発行日', '刷った部数', '印刷費', '保管場所の在庫', '残りわずかの部数', 'しまった', 'メモ']];
  for (const i of items) {
    const mine = runs.filter((r) => r.item_id === i.id);
    out.push([
      i.name, KIND_LABEL[i.kind] ?? i.kind, ownerName(i), i.price, i.issued_on ?? '',
      mine.reduce((a, r) => a + r.qty, 0), mine.reduce((a, r) => a + r.total_cost, 0),
      i.kind === 'set' ? null : atStorage.get(i.id) ?? 0, i.low_threshold, i.archived_at ? 'しまった' : '', i.memo ?? '',
    ]);
  }
  return toCsv(out);
}

/** 刷り記録: 1行が1回の印刷(F-102) */
export async function printRunsCsv(db: HaifuDB, circleId: string): Promise<string> {
  const { itemById, ownerName } = await lookups(db, circleId);
  const runs = (await db.print_runs.toArray())
    .filter((r) => r.circle_id === circleId)
    .sort((a, b) => (a.printed_on ?? '').localeCompare(b.printed_on ?? '') || a.edition - b.edition);
  const out: (string | number | null)[][] = [['刷った日', '品目', '持ち主', '版', '部数', '印刷費', '1部あたり', '印刷所']];
  for (const r of runs) {
    const item = itemById.get(r.item_id);
    out.push([
      r.printed_on ?? '', item?.name ?? '', ownerName(item), r.edition === 1 ? '初版' : `第${r.edition}版`,
      r.qty, r.total_cost, r.qty ? Math.round(r.total_cost / r.qty) : null, r.printer ?? '',
    ]);
  }
  return toCsv(out);
}

/** 経費: 1行が1件(F-309・F-310)。金額を0にして消したものは除く */
export async function expensesCsv(db: HaifuDB, circleId: string): Promise<string> {
  const { eventById } = await lookups(db, circleId);
  const exps = (await db.expenses.toArray())
    .filter((e) => e.circle_id === circleId && ((e.planned_amount ?? 0) > 0 || (e.actual_amount ?? 0) > 0))
    .map((e) => ({ e, ev: eventById.get(e.event_id) }))
    .filter((x) => x.ev && !x.ev.deleted_at)
    .sort((a, b) => a.ev!.held_on.localeCompare(b.ev!.held_on));
  const out: (string | number | null)[][] = [['開催日', 'イベント', '種類', '内容', '予定額', '実額', '計上する金額', '備品']];
  for (const { e, ev } of exps) {
    out.push([
      ev!.held_on, ev!.name, EXPENSE_LABEL[e.category] ?? e.category, e.label ?? '',
      e.planned_amount, e.actual_amount, e.actual_amount ?? e.planned_amount ?? 0, e.equipment_id ? '備品' : '',
    ]);
  }
  return toCsv(out);
}

/**
 * 全部のCSVを、1つの ZIP にまとめるためのファイルの並び(F-707)。
 * 中身は設定の「データ」の各ボタンで書き出すものと同じ。Excel で文字化けしないよう、それぞれに BOM を付ける
 */
export async function allCsvFiles(db: HaifuDB, circleId: string): Promise<{ name: string; text: string }[]> {
  const make: [string, (db: HaifuDB, circleId: string) => Promise<string>][] = [
    ['取引明細.csv', salesCsv], ['在庫の履歴.csv', movementsCsv], ['イベント別の集計.csv', eventsCsv],
    ['品目.csv', itemsCsv], ['刷り記録.csv', printRunsCsv], ['経費.csv', expensesCsv], ['委託の報告.csv', consignCsv],
  ];
  const out: { name: string; text: string }[] = [];
  const bom = String.fromCharCode(0xfeff);
  for (const [name, fn] of make) out.push({ name, text: bom + (await fn(db, circleId)) });
  return out;
}

/** 委託の報告: 1行が報告の1品目(F-602)。手数料と入金の日は、報告ごとに同じ値が入る */
export async function consignCsv(db: HaifuDB, circleId: string): Promise<string> {
  const { itemById, locById } = await lookups(db, circleId);
  const reports = (await db.consignment_reports.where('circle_id').equals(circleId).toArray())
    .sort((a, b) => a.reported_on.localeCompare(b.reported_on));
  const out: (string | number | null)[][] = [
    ['報告の日', '委託先', '取り消し', '品目', '部数', '売値', '金額', '報告の売上', '報告の手数料', '報告の受け取る金額', '入金の日', 'メモ', '報告ID'],
  ];
  for (const r of reports) {
    for (const l of r.lines) {
      out.push([
        r.reported_on, locById.get(r.location_id)?.name ?? '', r.voided_at ? '取り消し済み' : '',
        itemById.get(l.item_id)?.name ?? '', l.qty, l.unit_price, l.qty * l.unit_price,
        r.sales_amount, r.fee_amount, r.sales_amount - r.fee_amount, r.paid_on ?? '', r.note ?? '', r.id,
      ]);
    }
  }
  return toCsv(out);
}
