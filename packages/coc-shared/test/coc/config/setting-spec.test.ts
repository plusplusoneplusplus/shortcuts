import { describe, it, expect } from 'vitest';
import { enumOf, num } from '../../../src/coc/config/setting-spec';

describe('leaf helpers', () => {
    it('enumOf only sets nullable/message when given', () => {
        expect(enumOf({ values: ['a', 'b'], default: 'a' }).value).toEqual({ kind: 'enum', values: ['a', 'b'] });
        expect(enumOf({ values: ['a'], default: undefined, nullable: true, message: 'm' }).value)
            .toEqual({ kind: 'enum', values: ['a'], nullable: true, message: 'm' });
    });

    it('num moves numeric constraints into the value spec and keeps the other flags', () => {
        const leaf = num({ integer: true, gt: 0, max: 9, default: 3, sourceTracked: false });
        expect(leaf.value).toEqual({ kind: 'number', integer: true, gt: 0, max: 9 });
        expect(leaf.default).toBe(3);
        expect(leaf.sourceTracked).toBe(false);
        expect('integer' in leaf).toBe(false);
    });
});
