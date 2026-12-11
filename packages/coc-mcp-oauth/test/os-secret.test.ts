import { describe, it, expect } from 'vitest';
import { decodeKeychainValue } from '../src/os-secret';
import { cachedSecretReader } from '../src/secret-cache';

describe('decodeKeychainValue', () => {
    it('decodes hex-printed JSON and leaves plain values alone', () => {
        const json = '{"mcpOAuth":{}}';
        expect(decodeKeychainValue(Buffer.from(json).toString('hex'))).toBe(json);
        expect(decodeKeychainValue(json)).toBe(json);
        expect(decodeKeychainValue('abcd')).toBe('abcd');
    });
});

describe('cachedSecretReader', () => {
    it('reuses a lookup for 10 seconds and forgets on invalidate', () => {
        let now = 0;
        let calls = 0;
        const read = cachedSecretReader(() => `v${++calls}`, () => now);
        expect(read('s', 'a')).toBe('v1');
        expect(read('s', 'a')).toBe('v1');
        now = 10_001;
        expect(read('s', 'a')).toBe('v2');
        read.invalidate();
        expect(read('s', 'a')).toBe('v3');
    });
});
