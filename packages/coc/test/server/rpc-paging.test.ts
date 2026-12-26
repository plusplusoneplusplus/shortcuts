import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';

import { offsetOf } from '../../src/server/rpc/paging';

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
});
