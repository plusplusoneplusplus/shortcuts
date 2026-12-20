import { describe, expect, it } from 'vitest';
import { sandboxCloneSlug, sandboxRepoKey } from '../src/sandbox-cache';

describe('native sandbox cache identity', () => {
    it('uses the normalized host and path as the shared repo key', () => {
        expect(sandboxRepoKey('GitHub.COM', ['Owner', 'Storage-XStore']))
            .toBe('github.com/owner/storage-xstore');
    });

    it('keeps clone slugs stable, safe, and bounded', () => {
        const key = 'github.com/owner/storage-xstore';
        expect(sandboxCloneSlug('Storage-XStore', key)).toBe('storage-xstore-103a3430.git');
        expect(sandboxCloneSlug('Böök / Repo', 'x')).toBe('b-k-repo-2d711642.git');
        expect(sandboxCloneSlug('***', 'x')).toBe('repo-2d711642.git');
        expect(sandboxCloneSlug('a'.repeat(45), 'x')).toBe(`${'a'.repeat(40)}-2d711642.git`);
    });
});
