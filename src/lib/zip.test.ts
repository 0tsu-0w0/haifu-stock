import { describe, expect, it } from 'vitest';
import { crc32, makeZip } from './zip';

/** 中央ディレクトリから、名前と中身を読み戻す(ZIP の仕様どおりに書けているかを確かめる) */
function readZip(zip: Uint8Array) {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = zip.length - 22;
  expect(v.getUint32(end, true)).toBe(0x06054b50);
  const count = v.getUint16(end + 10, true);
  let p = v.getUint32(end + 16, true);
  const dec = new TextDecoder();
  const out: { name: string; data: Uint8Array; crc: number; flags: number }[] = [];
  for (let i = 0; i < count; i++) {
    expect(v.getUint32(p, true)).toBe(0x02014b50);
    const flags = v.getUint16(p + 8, true);
    const crc = v.getUint32(p + 16, true);
    const size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(zip.subarray(p + 46, p + 46 + nameLen));
    expect(v.getUint32(local, true)).toBe(0x04034b50);
    const localNameLen = v.getUint16(local + 26, true);
    const start = local + 30 + localNameLen + v.getUint16(local + 28, true);
    out.push({ name, data: zip.subarray(start, start + size), crc, flags });
    p += 46 + nameLen;
  }
  return out;
}

describe('ZIP にまとめる', () => {
  it('CRC-32 は標準の値', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it('日本語のファイル名と中身を、そのまま読み戻せる', () => {
    const enc = new TextEncoder();
    const files = [
      { name: 'haifu/取引明細.csv', data: enc.encode('﻿日時,品目\r\n2026-11-18,新刊A') },
      { name: 'haifu/空.csv', data: new Uint8Array() },
    ];
    const back = readZip(makeZip(files));
    expect(back.map((f) => f.name)).toEqual(files.map((f) => f.name));
    back.forEach((f, i) => {
      expect([...f.data]).toEqual([...files[i].data]);
      expect(f.crc).toBe(crc32(files[i].data));
      expect(f.flags & 0x0800).toBe(0x0800);
    });
  });
});
