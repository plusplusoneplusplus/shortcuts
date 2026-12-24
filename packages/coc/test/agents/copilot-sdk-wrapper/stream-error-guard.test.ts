/**
 * Unit tests for:
 * - isStreamDestroyedError() standalone helper
 * - isConnectionDisposedError() standalone helper
 */

import { describe, it, expect } from 'vitest';
import {
    isStreamDestroyedError,
    isConnectionDisposedError,
} from '../../../src/agents/stream-error-guard';



// ============================================================================
// isStreamDestroyedError
// ============================================================================

describe('isStreamDestroyedError', () => {
    it('detects "stream was destroyed" (lowercase)', () => {
        expect(isStreamDestroyedError('stream was destroyed')).toBe(true);
    });

    it('detects Windows broken-pipe "write EOF" but not other EOF errors', () => {
        expect(isStreamDestroyedError('write EOF')).toBe(true);
        expect(isStreamDestroyedError('Unexpected EOF while parsing')).toBe(false);
    });

    it('returns false for unrelated errors', () => {
        expect(isStreamDestroyedError('some other error')).toBe(false);
        expect(isStreamDestroyedError('Network timeout')).toBe(false);
        expect(isStreamDestroyedError('')).toBe(false);
    });
});

// ============================================================================
// isConnectionDisposedError
// ============================================================================

describe('isConnectionDisposedError', () => {
    it('detects "Connection is disposed"', () => {
        expect(isConnectionDisposedError(new Error('Connection is disposed'))).toBe(true);
    });

    it('detects error with numeric code === 2', () => {
        const err = new Error('some json-rpc error') as Error & { code: number };
        err.code = 2;
        expect(isConnectionDisposedError(err)).toBe(true);
    });

    it('returns false for unrelated Error instances', () => {
        expect(isConnectionDisposedError(new Error('Network failure'))).toBe(false);
        expect(isConnectionDisposedError(new Error('stream was destroyed'))).toBe(false);
    });

    it('returns false for non-Error values', () => {
        expect(isConnectionDisposedError('Connection is disposed')).toBe(false);
        expect(isConnectionDisposedError(null)).toBe(false);
        expect(isConnectionDisposedError(undefined)).toBe(false);
        expect(isConnectionDisposedError(42)).toBe(false);
    });
});
