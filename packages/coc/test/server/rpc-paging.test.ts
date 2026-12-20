import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';

import { checkUpdateMask, offsetOf, slicePage } from '../../src/server/rpc/paging';

function codeOf(run: () => unknown): Code | undefined {
    try {
        run();
        return undefined;
    } catch (error) {
        return error instanceof ConnectError ? error.code : undefined;
    }
}

describe('rpc paging (Verus-proved rules from coc-native)', () => {
    it('reads offset page tokens and refuses bad ones', () => {
        expect(offsetOf('')).toBe(0);
        expect(offsetOf('25')).toBe(25);
        for (const bad of ['-5', '5x', 'abc', ' 1']) {
            expect(codeOf(() => offsetOf(bad)), bad).toBe(Code.InvalidArgument);
        }
    });

    it('slices pages that cover the list once', () => {
        const items = ['a', 'b', 'c', 'd', 'e'];
        expect(slicePage(items, '', 2)).toEqual({ items: ['a', 'b'], nextPageToken: '2' });
        expect(slicePage(items, '4', 2)).toEqual({ items: ['e'], nextPageToken: '' });
        expect(slicePage(items, '9', 2)).toEqual({ items: [], nextPageToken: '' });
        expect(slicePage(items, '', 0)).toEqual({ items: ['a'], nextPageToken: '1' });
    });

    it('accepts update masks naming only updatable fields', () => {
        expect(checkUpdateMask(['name'], ['name', 'color'])).toEqual(['name']);
        expect(checkUpdateMask(['a', 'b'], new Set(['a', 'b']))).toEqual(['a', 'b']);
        expect(checkUpdateMask(['x.y'], p => p.startsWith('x.'))).toEqual(['x.y']);
        expect(() => checkUpdateMask([], ['name'])).toThrow("can't update nothing");
        expect(() => checkUpdateMask(undefined, ['name'])).toThrow("can't update nothing");
        expect(() => checkUpdateMask(['name', 'bad', 'worse'], ['name'])).toThrow("can't update bad, worse");
    });
});
