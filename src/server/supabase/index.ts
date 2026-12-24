import type { ServerBackend } from '../types';
import { SupabaseAuthBackend } from './auth';
import { authCodeInUrl, getSupabase, sessionStorageKey, supabaseConfig } from './client';
import { SupabaseRemote } from './remote';
import { readSession, storedSession, toSession } from './session';

// Supabase を同期先にする。Supabase のライブラリを使うのは src/server/supabase の中だけ

/** 設定(VITE_SUPABASE_URL と VITE_SUPABASE_ANON_KEY)がなければ null */
export function createSupabaseServer(): ServerBackend | null {
  if (!supabaseConfig) return null;
  const client = () => getSupabase()!;
  const stored = () => storedSession(localStorage, sessionStorageKey(supabaseConfig!.url));
  let remote: SupabaseRemote | null = null;
  return {
    name: 'Supabase',
    auth: new SupabaseAuthBackend(client, supabaseConfig.url, supabaseConfig.anonKey),
    returnedFromLogin: authCodeInUrl,
    async remote() {
      remote ??= new SupabaseRemote(await client());
      return remote;
    },
    async getSession() {
      return readSession(await (await client()).auth.getSession());
    },
    storedSession: stored,
    onSessionChange(cb) {
      let stop = false;
      let unsubscribe = () => {};
      void client().then((c) => {
        if (stop) return;
        const { data } = c.auth.onAuthStateChange((event, s) => cb(toSession(s) ?? (event === 'SIGNED_OUT' ? null : stored())));
        unsubscribe = () => data.subscription.unsubscribe();
      }, () => {});
      return () => {
        stop = true;
        unsubscribe();
      };
    },
    async signOut() {
      await (await client()).auth.signOut();
    },
  };
}
