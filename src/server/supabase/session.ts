import type { Session } from '@supabase/supabase-js';
import { NetworkError } from '../../sync/engine';
import type { AuthSession } from '../types';
import { PAUSED_MESSAGE, PAUSED_STATUS } from './remote';

// ログインの期限(1時間)が切れたあと、電波がなくて更新できないだけのときも、ライブラリは「ログインなし」を返す。
// そのまま受け取ると、会場でアプリを開いたときにログアウトしたように見えるので、見分ける

export const toSession = (s: Pick<Session, 'user'> | null): AuthSession | null =>
  s ? { userId: s.user.id, email: s.user.email ?? null, anonymous: !!s.user.is_anonymous } : null;

/** 端末に残っているログインの記録(期限切れのものも)。ログアウトすると、ライブラリが消す */
export function storedSession(storage: Pick<Storage, 'getItem'>, key: string): AuthSession | null {
  try {
    const s = JSON.parse(storage.getItem(key) ?? 'null') as Session | null;
    return s?.user?.id && s.refresh_token ? toSession(s) : null;
  } catch {
    return null;
  }
}

/** getSession の結果。更新できなかっただけなら、ログインなしとはせずに NetworkError を投げる */
export function readSession(res: { data: { session: Session | null }; error: { name?: string; status?: number } | null }): AuthSession | null {
  if (!res.data.session && res.error) {
    if (res.error.status === PAUSED_STATUS) throw new Error(PAUSED_MESSAGE);
    if (res.error.name === 'AuthRetryableFetchError') throw new NetworkError();
  }
  return toSession(res.data.session);
}
