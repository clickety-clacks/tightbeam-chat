import { describe, expect, it } from 'vitest';
import { isPaddedBase64 } from '../src/base64';

// The pattern Chat used before: a repeated group, which exhausts the call stack on long text.
const previous = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

describe('padded base64 check', () => {
  it('agrees with the previous pattern on short text', () => {
    for (const text of ['', 'iVBORw0KGgo=', 'aGVsbG8=', 'QUJD', 'QQ==', 'Q===', 'QQ=A', '=QQQ', 'QUJ', 'QU JD',
      'data:image/png;base64,iVBORw0KGgo=', '%%%%', 'ab+/', 'ab-_', 'QUJDRA==', 'QUJDREU=', 'QUJDREVG']) {
      expect(isPaddedBase64(text), text).toBe(previous.test(text));
    }
  });

  it('accepts a camera-sized photo, where the previous pattern gave out', () => {
    const photo = 'QUJD'.repeat(4_000_000);
    expect(() => previous.test(photo)).toThrow(RangeError);
    expect(isPaddedBase64(photo)).toBe(true);
    expect(isPaddedBase64(`${photo.slice(0, -4)}QQ==`)).toBe(true);
    expect(isPaddedBase64(`${photo.slice(0, -4)}Q%==`)).toBe(false);
  });
});
