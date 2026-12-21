import { describe, expect, it } from 'vitest';
import { sandboxParseRepoUrl } from '../src/sandbox-repo-url';

describe('native sandbox repo URL parser', () => {
    it('returns parsed identity and canonical Azure DevOps clone URL', () => {
        expect(sandboxParseRepoUrl('https://dev.azure.com/org/proj/_git/_full/repo.git')).toEqual({
            ok: true,
            value: {
                url: 'https://dev.azure.com/org/proj/_git/repo.git',
                host: 'dev.azure.com',
                segments: ['org', 'proj', '_git', 'repo'],
                name: 'repo',
            },
        });
    });

    it('rejects non-string input before crossing the native boundary', () => {
        expect(sandboxParseRepoUrl(undefined)).toEqual({ ok: false, error: 'repo url is required' });
        expect(sandboxParseRepoUrl(null)).toEqual({ ok: false, error: 'repo url is required' });
    });
});
