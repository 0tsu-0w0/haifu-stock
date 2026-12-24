import { useCallback, useRef } from 'react';

/** 前の処理が終わるまで、次を受け付けない。登録のボタンを続けて押したときに、二重に登録しないため */
export function useOnce(): (fn: () => Promise<unknown>) => Promise<void> {
  const running = useRef(false);
  return useCallback(async (fn) => {
    if (running.current) return;
    running.current = true;
    try {
      await fn();
    } finally {
      running.current = false;
    }
  }, []);
}
