import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';

interface ToastAction { label: string; run: () => void }
type Show = (message: string, action?: ToastAction) => void;

const Ctx = createContext<Show>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<{ message: string; action?: ToastAction; key: number } | null>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // 先に薄くして隠し、見えなくなってから中身を消す(同時に消すと、文字のない帯が一瞬見えるため)
  const close = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(false);
    timer.current = setTimeout(() => setToast(null), 250);
  }, []);

  const show = useCallback<Show>((message, action) => {
    clearTimeout(timer.current);
    setToast({ message, action, key: Date.now() });
    setOpen(true);
    timer.current = setTimeout(close, action ? 3500 : 2200);
  }, [close]);

  return (
    <Ctx.Provider value={show}>
      {children}
      <div className={`toast${open ? ' show' : ''}`} role="status" aria-live="polite">
        <span>{toast?.message}</span>
        {toast?.action && (
          <button
            onClick={() => {
              // 実行した先が次の知らせを出すことがあるので、先に閉じる
              close();
              toast.action!.run();
            }}
          >
            {toast.action.label}
          </button>
        )}
      </div>
    </Ctx.Provider>
  );
}

export const useToast = () => useContext(Ctx);
