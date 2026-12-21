import { describe, expect, it } from 'vitest';
import { parseSandboxRepoLimits as parseRepoLimits } from '../src/sandbox-manager';

describe('sandbox repo quota configuration', () => {
    it('normalizes URL and host/path entries to the same repo key', () => {
        expect(parseRepoLimits([
            '# comment',
            'github.com/acme/app = 2',
            'https://GitHub.com/acme/app.git = 4',
            'bad',
            'not-a-repo = 7',
        ].join('\n'))).toEqual(new Map([['github.com/acme/app', 4]]));
    });
});
