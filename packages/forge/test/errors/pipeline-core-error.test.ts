/**
 * Tests for PipelineCoreError
 */

import { describe, it, expect } from 'vitest';
import {
    ErrorCode,
    PipelineCoreError,
} from '@plusplusoneplusplus/coc-core/errors';

describe('PipelineCoreError', () => {
    it('should create error with message only', () => {
        const error = new PipelineCoreError('Test error');
        
        expect(error.message).toBe('Test error');
        expect(error.name).toBe('PipelineCoreError');
        expect(error.code).toBe(ErrorCode.UNKNOWN);
        expect(error.cause).toBeUndefined();
        expect(error.meta).toBeUndefined();
    });

    it('should be instance of Error', () => {
        const error = new PipelineCoreError('Test');
        expect(error).toBeInstanceOf(Error);
        expect(error).toBeInstanceOf(PipelineCoreError);
    });

    it('should format detailed string correctly', () => {
        const error = new PipelineCoreError('Test error', {
            code: ErrorCode.TIMEOUT,
            meta: { timeoutMs: 5000 },
        });
        
        const detailed = error.toDetailedString();
        expect(detailed).toContain('[TIMEOUT]');
        expect(detailed).toContain('Test error');
        expect(detailed).toContain('5000');
    });

    it('should serialize to JSON correctly', () => {
        const cause = new Error('Cause');
        const error = new PipelineCoreError('Test', {
            code: ErrorCode.PIPELINE_EXECUTION_FAILED,
            cause,
            meta: { phase: 'reduce' },
        });
        
        const json = error.toJSON();
        expect(json.name).toBe('PipelineCoreError');
        expect(json.code).toBe('PIPELINE_EXECUTION_FAILED');
        expect(json.message).toBe('Test');
        expect(json.meta).toEqual({ phase: 'reduce' });
        expect((json.cause as { message: string }).message).toBe('Cause');
    });
});
