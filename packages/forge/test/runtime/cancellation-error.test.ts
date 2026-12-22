import { describe, it, expect } from 'vitest';
import { CancellationError } from '../../src/runtime/cancellation-error';
import {
    CancellationError as RuntimeCancellationError,
    isCancellationError,
} from '@plusplusoneplusplus/coc-core/runtime/cancellation';
import { CancellationError as ForgeCancellationError } from '../../src';

describe('runtime/cancellation-error', () => {
    it('forge exports the same CancellationError class', () => {
        expect(ForgeCancellationError).toBe(CancellationError);
    });

    it('extends the runtime CancellationError', () => {
        const err = new CancellationError();
        expect(err).toBeInstanceOf(RuntimeCancellationError);
        expect(err.name).toBe('CancellationError');
        expect(err.message).toBe('Operation cancelled');
    });

    it('isCancellationError() recognizes it', () => {
        expect(isCancellationError(new CancellationError())).toBe(true);
    });
});
