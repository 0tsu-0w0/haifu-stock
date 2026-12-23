const collator = new Intl.Collator('ja', { numeric: true });

/** 名前の並べ方。数字は数として比べる(「第2巻」を「第10巻」より前に置く) */
export const byName = (a: string, b: string): number => collator.compare(a, b);

/** 全角・半角、大文字・小文字、ひらがな・カタカナの違いをなくす */
const plain = (s: string) => s.normalize('NFKC').toLowerCase()
  .replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

/** 名前の絞り込み。空白で区切った言葉を、すべて含むものだけにする */
export function nameMatches(name: string, query: string): boolean {
  const n = plain(name);
  return plain(query).split(/\s+/).filter(Boolean).every((w) => n.includes(w));
}
