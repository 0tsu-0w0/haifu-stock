// 応答のない通信を打ち切る。会場では、つながっているのに応答が返ってこないことがある。
// 同期は1つずつしか走らないので、打ち切らないと、1つの通信が固まっている間は何も送れない

export const TIMEOUT_MS = 20_000;

/** 決めた時間で打ち切る fetch。本文を受け取っている途中でも打ち切る */
export function fetchWithTimeout(base: typeof fetch, ms = TIMEOUT_MS): typeof fetch {
  return (input, init) => {
    const ctrl = new AbortController();
    const outer = init?.signal;
    if (outer?.aborted) ctrl.abort();
    else outer?.addEventListener('abort', () => ctrl.abort(), { once: true });
    // 終わったあとに打ち切っても何も起きないので、時計は止めない(本文の受け取りも時間に含めるため)
    setTimeout(() => ctrl.abort(), ms);
    return base(input, { ...init, signal: ctrl.signal });
  };
}
