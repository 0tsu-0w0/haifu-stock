import { parseDraft, type CartDraft } from '../domain/cart';

// 途中のカートを、この端末に控える(支払いのアプリに切り替えている間にアプリが閉じられても、消えないように)

const key = (eventId: string) => `register-cart:${eventId}`;

export function readDraft(eventId: string): CartDraft | null {
  try {
    return parseDraft(localStorage.getItem(key(eventId)), Date.now());
  } catch {
    return null;
  }
}

/** 控えられたかを返す */
export function writeDraft(eventId: string, d: CartDraft | null): boolean {
  try {
    if (d) localStorage.setItem(key(eventId), JSON.stringify(d));
    else localStorage.removeItem(key(eventId));
    return true;
  } catch {
    return false;
  }
}
