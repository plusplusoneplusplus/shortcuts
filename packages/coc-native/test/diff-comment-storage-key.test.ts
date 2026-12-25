/**
 * The record id of a diff's comments (`hashDiffContext`):
 *   - Normal diff:    sha256(repositoryId + oldRef + newRef + filePath)
 *   - Working-tree:   sha256(repositoryId + filePath + 'working-tree')
 */

import { describe, it, expect } from 'vitest';
import { hashDiffContext } from '../src/stored-comments';

// ============================================================================
// Fixture
// ============================================================================

const ctx = {
    repositoryId: 'repo-abc',
    oldRef: 'main',
    newRef: 'feature/x',
    filePath: 'src/foo.ts',
};

// ============================================================================
// Output format
// ============================================================================

describe('hashDiffContext — output format', () => {
    it('returns a 64-char hex string (SHA-256)', () => {
        const key = hashDiffContext(ctx);
        expect(key).toMatch(/^[0-9a-f]{64}$/);
    });
});

// ============================================================================
// Stability
// ============================================================================

describe('hashDiffContext — stability', () => {
    it('is stable for an equal but distinct context object', () => {
        expect(hashDiffContext({ ...ctx })).toBe(hashDiffContext(ctx));
    });
});

// ============================================================================
// Context sensitivity
// ============================================================================

describe('hashDiffContext — context sensitivity', () => {
    it('differs when filePath changes', () => {
        const other = hashDiffContext({ ...ctx, filePath: 'src/bar.ts' });
        expect(hashDiffContext(ctx)).not.toBe(other);
    });

    it('differs when oldRef changes', () => {
        const other = hashDiffContext({ ...ctx, oldRef: 'develop' });
        expect(hashDiffContext(ctx)).not.toBe(other);
    });

    it('differs when newRef changes', () => {
        const other = hashDiffContext({ ...ctx, newRef: 'feature/y' });
        expect(hashDiffContext(ctx)).not.toBe(other);
    });

    it('differs when repositoryId changes', () => {
        const other = hashDiffContext({ ...ctx, repositoryId: 'repo-xyz' });
        expect(hashDiffContext(ctx)).not.toBe(other);
    });
});

// ============================================================================
// Working-tree special case
// ============================================================================

describe('hashDiffContext — working-tree', () => {
    const wtCtx = {
        repositoryId: 'repo-abc',
        oldRef: 'HEAD',          // oldRef is ignored for working-tree
        newRef: 'working-tree',
        filePath: 'src/foo.ts',
    };

    it('returns a 64-char hex string for working-tree context', () => {
        const key = hashDiffContext(wtCtx);
        expect(key).toMatch(/^[0-9a-f]{64}$/);
    });

    it('working-tree key differs from normal-diff key even with same file', () => {
        const normalKey = hashDiffContext(ctx); // same file, different newRef
        const wtKey = hashDiffContext(wtCtx);
        expect(normalKey).not.toBe(wtKey);
    });

    it('working-tree key is stable regardless of oldRef value', () => {
        const wt1 = hashDiffContext({ ...wtCtx, oldRef: 'HEAD' });
        const wt2 = hashDiffContext({ ...wtCtx, oldRef: 'abc123' });
        expect(wt1).toBe(wt2);
    });

    it('working-tree key differs when filePath changes', () => {
        const wt1 = hashDiffContext(wtCtx);
        const wt2 = hashDiffContext({ ...wtCtx, filePath: 'src/bar.ts' });
        expect(wt1).not.toBe(wt2);
    });
});
