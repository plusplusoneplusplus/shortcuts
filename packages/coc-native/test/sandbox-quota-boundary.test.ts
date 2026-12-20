import { describe, expect, it } from 'vitest';
import { sandboxRepoLimits } from '../src/sandbox-quota';

describe('native sandbox quota parsing', () => {
    it('parses valid quota entries and ignores malformed lines', () => {
        expect(sandboxRepoLimits('# comment\n github.com/acme/app = 3\nbad\nrepo=three\nrepo=4x\n'))
            .toEqual([{ target: 'github.com/acme/app', limit: 3 }]);
    });

    it('keeps the first key position and the last value for duplicate targets', () => {
        expect(sandboxRepoLimits('github.com/acme/app=2\nhttps://example.test/lib=4\ngithub.com/acme/app=7'))
            .toEqual([
                { target: 'github.com/acme/app', limit: 7 },
                { target: 'https://example.test/lib', limit: 4 },
            ]);
    });
});
