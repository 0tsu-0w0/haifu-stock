import { useEffect, useRef, useState } from 'react';

/** 続けて押したとみなす間隔。保存に時間がかかっても、この間は押した数を数え続ける */
const PENDING_MS = 800;

// −/+ と直接入力ができる数値欄。入力のたびに onCommit を呼ぶ(保存は呼び出し側)。max を渡すと、それより多くは入らない
export function NumberField(props: { id: string; label: string; value: number; onCommit: (v: number) => void; big?: boolean; max?: number }) {
  const { id, label, value, onCommit, max = Infinity } = props;
  const [text, setText] = useState(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setText(String(value));
  }, [value, focused]);

  // 保存が終わって value が変わる前に続けて押しても、押した回数だけ増減させる
  const pending = useRef<{ v: number; at: number } | null>(null);
  const step = (d: number) => {
    const p = pending.current;
    commit((p && Date.now() - p.at < PENDING_MS ? p.v : value) + d);
  };

  const commit = (v: number) => {
    const n = Math.min(Math.max(0, max), Math.max(0, Math.floor(Number.isFinite(v) ? v : 0)));
    pending.current = { v: n, at: Date.now() };
    setText(String(n));
    onCommit(n);
  };

  return (
    <span className={`qty${props.big ? '' : ' small'}`}>
      <button type="button" aria-label={`${label}を1減らす`} onClick={() => step(-1)}>−</button>
      <input
        id={id}
        type="number"
        inputMode="numeric"
        min={0}
        aria-label={label}
        value={text}
        onFocus={(e) => {
          setFocused(true);
          e.target.select();
        }}
        onBlur={() => {
          setFocused(false);
          setText(String(value));
        }}
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value !== '') commit(parseInt(e.target.value, 10));
        }}
      />
      <button type="button" aria-label={`${label}を1増やす`} onClick={() => step(1)}>+</button>
    </span>
  );
}
