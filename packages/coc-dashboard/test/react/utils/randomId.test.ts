import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomId } from '../../../src/react/utils/randomId';

afterEach(() => vi.unstubAllGlobals());

describe('randomId', () => {
    it('uses the platform UUID generator when available', () => {
        const randomUUID = vi.fn(() => 'platform-id');
        vi.stubGlobal('crypto', { randomUUID });
        expect(randomId()).toBe('platform-id');
        expect(randomUUID).toHaveBeenCalledOnce();
    });

    it('uses secure random bytes and sets the UUID v4 and variant bits without randomUUID', () => {
        const getRandomValues = vi.fn((bytes: Uint8Array) => {
            bytes.fill(0xff);
            return bytes;
        });
        vi.stubGlobal('crypto', { getRandomValues });
        expect(randomId()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
        expect(getRandomValues).toHaveBeenCalledOnce();
        expect(getRandomValues.mock.calls[0][0]).toHaveLength(16);
    });
});
