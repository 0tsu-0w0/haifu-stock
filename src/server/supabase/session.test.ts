import { createClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { NetworkError } from '../../sync/engine';
import { sessionStorageKey } from './client';
import { SupabaseRemote } from './remote';
import { readSession, storedSession } from './session';
import { fetchWithTimeout } from './timeout';

const URL_ = 'https://abc.supabase.co';

/** 期限の切れたログインが残っている端末。本物のライブラリに、応答を返さない通信をつなぐ */
function device(fetchImpl: typeof fetch) {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
  storage.setItem(sessionStorageKey(URL_), JSON.stringify({
    access_token: 'x.y.z', refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: 1000,
    user: { id: 'u1', email: null, is_anonymous: true, app_metadata: {}, user_metadata: {}, aud: '', created_at: '' },
  }));
  const client = createClient(URL_, 'anon', { auth: { storage, autoRefreshToken: false, detectSessionInUrl: false }, global: { fetch: fetchImpl } });
  return { client, stored: () => storedSession(storage, sessionStorageKey(URL_)) };
}

/** 打ち切られるまで応答しない通信 */
const hang: typeof fetch = (_i, init) => new Promise((_ok, ng) => {
  init!.signal!.addEventListener('abort', () => ng(new DOMException('aborted', 'AbortError')));
});

describe('応答のない通信', () => {
  it('決めた時間で打ち切り、通信できないこととして扱う', async () => {
    const client = createClient(URL_, 'anon', { global: { fetch: fetchWithTimeout(hang, 30) }, auth: { persistSession: false } });
    const remote = new SupabaseRemote(client);
    await expect(remote.pull('items', 0, 10)).rejects.toBeInstanceOf(NetworkError);
    await expect(remote.push('items', [{ id: 'x' }])).rejects.toBeInstanceOf(NetworkError);
    await expect(remote.heads()).rejects.toBeInstanceOf(NetworkError);
  });
});

describe('ログインの期限が切れたとき', () => {
  it('電波がなくて更新できないだけなら、ログインなしにしない', async () => {
    const down: typeof fetch = () => Promise.reject(new TypeError('Failed to fetch'));
    const { client, stored } = device(down);
    // ライブラリは30秒ほど繰り返し試すので、時計を進める
    vi.useFakeTimers();
    const pending = client.auth.getSession();
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    const res = await pending;
    expect(() => readSession(res)).toThrow(NetworkError);
    expect(stored()).toEqual({ userId: 'u1', email: null, anonymous: true });
  });

  it('サーバーがログインを無効と答えたら、ログインなしにする', async () => {
    const denied: typeof fetch = async () => new Response(JSON.stringify({ code: 'refresh_token_not_found', message: 'Invalid Refresh Token' }), { status: 400, headers: { 'content-type': 'application/json' } });
    const { client, stored } = device(denied);
    expect(readSession(await client.auth.getSession())).toBeNull();
    expect(stored()).toBeNull();
  });
});
