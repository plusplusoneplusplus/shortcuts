import { describe, it, expect } from 'vitest';
import { normalizeRelativeNotePath } from '@plusplusoneplusplus/coc-native';

describe('normalizeRelativeNotePath', () => {
    it('rejects absolute POSIX paths', () => {
        expect(normalizeRelativeNotePath('/abs/path.md')).toBeNull();
    });

    it('rejects parent-directory traversal', () => {
        expect(normalizeRelativeNotePath('../escape.md')).toBeNull();
        expect(normalizeRelativeNotePath('a/../b.md')).toBeNull();
    });

    it('rejects current-directory segments', () => {
        expect(normalizeRelativeNotePath('./a.md')).toBeNull();
    });
});
