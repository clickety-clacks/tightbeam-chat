import { afterEach, describe, expect, it, vi } from 'vitest';
import { newUuid } from '../src/uuid';


describe('newUuid', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the variant and version bits whatever the random bytes', () => {
    vi.stubGlobal('crypto', { getRandomValues: (array: Uint8Array) => { array.fill(0xff); return array; } });
    expect(newUuid()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    vi.stubGlobal('crypto', { getRandomValues: (array: Uint8Array) => { array.fill(0); return array; } });
    expect(newUuid()).toBe('00000000-0000-4000-8000-000000000000');
  });
});
