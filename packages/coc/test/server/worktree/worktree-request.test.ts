/**
 * Unit tests for the worktree execution request parser/validator (AC-01).
 */

import { describe, it, expect } from 'vitest';
import { parseWorktreeExecutionRequest } from '../../../src/server/worktree/worktree-request';

describe('parseWorktreeExecutionRequest', () => {
    // ── omitted / opted-out → no request, no error ─────────────────────────
    it('treats an absent worktree field as no request', () => {
        expect(parseWorktreeExecutionRequest(undefined)).toEqual({ ok: true, value: undefined });
    });

    it('treats { enabled: false } as opted out (no request)', () => {
        expect(parseWorktreeExecutionRequest({ enabled: false })).toEqual({ ok: true, value: undefined });
    });

    // ── enabled requests ───────────────────────────────────────────────────

    it('accepts a plausible baseRef and trims it', () => {
        expect(parseWorktreeExecutionRequest({ enabled: true, baseRef: '  feature/x  ' })).toEqual({
            ok: true,
            value: { enabled: true, baseRef: 'feature/x' },
        });
    });

    // ── malformed → error ────────────────────────────────────────────────────
    it('rejects a baseRef that starts with "-" (flag injection guard)', () => {
        const result = parseWorktreeExecutionRequest({ enabled: true, baseRef: '--upload-pack=evil' });
        expect(result.ok).toBe(false);
        expect((result as { error: string }).error).toMatch(/must not start with/i);
    });
});
