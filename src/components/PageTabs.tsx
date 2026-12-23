/** 画面の上に固定するタブ。名前の下に、いまの様子(件数や金額)をひとことで出せる */
export function PageTabs<K extends string>({ tabs, current, onSelect, label }: {
  tabs: [K, string, string?][]; current: K; onSelect: (k: K) => void; label: string;
}) {
  return (
    <div className="prep-tabs" role="tablist" aria-label={label} style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}>
      {tabs.map(([k, name, status]) => (
        <button key={k} type="button" role="tab" aria-selected={current === k} onClick={() => onSelect(k)}>
          <b>{name}</b>{status && <small>{status}</small>}
        </button>
      ))}
    </div>
  );
}
