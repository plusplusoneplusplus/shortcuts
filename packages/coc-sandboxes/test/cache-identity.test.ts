import { describe, expect, it } from 'vitest';
import { cloneSlug, repoKey } from '../src/manager';
import { parseSandboxRepoUrl } from '../src/repo-url';

describe('sandbox cache identity', () => {
    it('uses the coc-native repo key and clone slug', () => {
        const parsed = parseSandboxRepoUrl('https://GitHub.com/Owner/Storage-XStore.git');
        if (!parsed.ok) throw new Error(parsed.error);

        expect(repoKey(parsed.value)).toBe('github.com/owner/storage-xstore');
        expect(cloneSlug(parsed.value)).toBe('storage-xstore-103a3430.git');
    });
});
