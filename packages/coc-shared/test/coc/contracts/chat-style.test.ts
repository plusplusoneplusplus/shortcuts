import { describe, it, expect } from 'vitest';
import {
    CHAT_STYLES,
    isChatStyle,
} from '../../../src/coc/contracts/common';

describe('ChatStyle wire contract', () => {
    it('lists the five stable values with Default first', () => {
        expect(CHAT_STYLES).toEqual(['default', 'human', 'direct', 'terse', 'structured']);
    });

    describe('isChatStyle', () => {
        it('accepts every stable value', () => {
            for (const style of CHAT_STYLES) {
                expect(isChatStyle(style)).toBe(true);
            }
        });

        it('rejects unknown strings and non-strings', () => {
            const rejected: unknown[] = ['', 'Human', 'HUMAN', 'concise', 'none', 'analytical', undefined, null, 0, 1, {}, [], true];
            for (const value of rejected) {
                expect(isChatStyle(value)).toBe(false);
            }
        });
    });
});
