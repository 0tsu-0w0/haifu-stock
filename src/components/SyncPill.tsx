import { useSync } from '../app/SyncProvider';
import { useToast } from './Toast';

// 画面上部の同期の状態(F-1007)
export function SyncPill() {
  const { state, pending, stuck, syncNow } = useSync();
  const toast = useToast();

  let label: string;
  let tone: 'ok' | 'wait' | 'muted';
  // 送れずに失敗が続いているときは、未送信の件数より先にエラーを出す(押すと理由が出る)
  if (state.kind === 'error') {
    label = pending > 0 ? `同期エラー・未送信 ${pending}件` : '同期エラー';
    tone = 'wait';
  } else if (state.kind === 'partial') {
    // 一部の表だけ同期できなかった。ほかの記録(販売など)は送れている
    label = stuck > 0 ? `一部送れていません ${stuck}件` : '一部受け取れていません';
    tone = 'wait';
  } else if (state.kind === 'local' || state.kind === 'signed-out') {
    // ログインしていない(端末の中だけで使っている)ときは、送る先がないので件数は出さない
    label = '端末に保存';
    tone = 'muted';
  } else if (state.kind === 'offline') {
    label = pending > 0 ? `通信待ち・未送信 ${pending}件` : '通信待ち';
    tone = 'wait';
  } else if (state.kind === 'syncing') {
    label = pending > 0 ? `送信中 ${pending}件` : '同期中';
    tone = 'muted';
  } else if (pending > 0) {
    label = `未送信 ${pending}件`;
    tone = 'wait';
  } else {
    // 最後に同期した時刻を出す(F-408)。今日なら時刻、前の日なら日付
    const at = state.kind === 'idle' && state.lastSyncedAt ? new Date(state.lastSyncedAt) : null;
    const hm = at ? `${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}` : '';
    label = !at ? '同期済み' : at.toDateString() === new Date().toDateString() ? `同期済み ${hm}` : `同期済み ${at.getMonth() + 1}/${at.getDate()}`;
    tone = 'ok';
  }

  return (
    <button className={`pill ${tone}`} onClick={async () => toast(await syncNow())} aria-label={`同期の状態: ${label}。押すと同期します`}>
      <span className="dot" />
      {label}
    </button>
  );
}
