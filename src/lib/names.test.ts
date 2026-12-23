import { describe, expect, it } from 'vitest';
import { byName, nameMatches } from './names';

describe('名前の並べ方と絞り込み', () => {
  it('数字は数として並べる', () => {
    expect(['本 第10巻', '本 第2巻', '本 第1巻'].sort(byName)).toEqual(['本 第1巻', '本 第2巻', '本 第10巻']);
  });

  it('全角・半角、大文字・小文字、かなの違いを気にせず、言葉をすべて含むものだけにする', () => {
    expect(nameMatches('アクスタ(大)', 'あくすた')).toBe(true);
    expect(nameMatches('ＡＢＣ総集編 2', 'abc 2')).toBe(true);
    expect(nameMatches('夜行列車の記録', '夜行 続')).toBe(false);
    expect(nameMatches('夜行列車の記録', '  ')).toBe(true);
  });
});
