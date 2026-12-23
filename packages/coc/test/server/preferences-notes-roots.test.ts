import { describe, it, expect } from 'vitest';
import { validatePerRepoPreferences } from '../../src/server/preferences-handler';

describe('validatePerRepoPreferences — additionalNotesRoots', () => {
    it('accepts valid roots array', () => {
        const result = validatePerRepoPreferences({ additionalNotesRoots: ['docs/notes', 'wiki'] });
        expect(result.additionalNotesRoots).toEqual(['docs/notes', 'wiki']);
    });

    it('filters out absolute paths', () => {
        const result = validatePerRepoPreferences({ additionalNotesRoots: ['/absolute', 'docs'] });
        expect(result.additionalNotesRoots).toEqual(['docs']);
    });

    it('filters out parent traversal paths', () => {
        const result = validatePerRepoPreferences({ additionalNotesRoots: ['../outside', 'docs'] });
        expect(result.additionalNotesRoots).toEqual(['docs']);
    });

    it('preserves empty array as explicit clear', () => {
        const result = validatePerRepoPreferences({ additionalNotesRoots: [] });
        expect(result.additionalNotesRoots).toEqual([]);
    });
});
