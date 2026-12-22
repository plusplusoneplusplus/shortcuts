/**
 * Path Traversal Prevention Tests (Section 9)
 *
 * Unit tests for `isWithinDirectory` from @plusplusoneplusplus/coc-native.
 */

import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { isWithinDirectory } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Unit tests: isWithinDirectory
// ============================================================================

describe('isWithinDirectory', () => {
    it('returns true when target is inside base directory', () => {
        const sep = path.sep;
        const base = path.join('/site', 'out');
        const target = path.join('/site', 'out', 'valid', 'file.html');
        expect(isWithinDirectory(target, base)).toBe(true);
    });

    it('returns false for directory traversal via ..', () => {
        // Resolves to /etc/passwd or similar, outside /site/out
        const base = path.join('/site', 'out');
        const target = path.resolve(base, '..', '..', '..', 'etc', 'passwd');
        expect(isWithinDirectory(target, base)).toBe(false);
    });

    it('returns true when target equals base (the directory itself)', () => {
        const base = path.join('/site', 'out');
        expect(isWithinDirectory(base, base)).toBe(true);
    });

    it('returns false for paths that share a prefix but are not children', () => {
        // /site/outmore/file should NOT be considered inside /site/out
        const base = path.join('/site', 'out');
        const target = path.join('/site', 'outmore', 'file');
        expect(isWithinDirectory(target, base)).toBe(false);
    });

    it('returns false when target is a sibling directory', () => {
        const base = path.join('/site', 'out');
        const target = path.join('/site', 'other');
        expect(isWithinDirectory(target, base)).toBe(false);
    });

    it('returns false when target is parent of base', () => {
        const base = path.join('/site', 'out');
        const target = path.join('/site');
        expect(isWithinDirectory(target, base)).toBe(false);
    });

    it('returns true for deep nested path', () => {
        const base = path.join('/site', 'out');
        const target = path.join('/site', 'out', 'a', 'b', 'c', 'deep.html');
        expect(isWithinDirectory(target, base)).toBe(true);
    });

    // Cross-platform: test with actual path.resolve behavior
    it('resolves relative base before comparing', () => {
        const cwd = process.cwd();
        const base = 'some-relative-dir';
        const resolvedBase = path.resolve(cwd, base);
        const target = path.join(resolvedBase, 'file.txt');
        expect(isWithinDirectory(target, base)).toBe(true);
    });
});
