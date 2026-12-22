/**
 * Tests for CLI logger colors and print helpers.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    setColorEnabled,
    isColorEnabled,
    red,
    green,
    yellow,
    blue,
    cyan,
    gray,
    bold,
    dim,
    magenta,
    printSuccess,
    printError,
    printWarning,
    printInfo,
} from '../src/logger';

describe('Logger', () => {
    // ========================================================================
    // Color Functions
    // ========================================================================

    describe('Color Functions', () => {
        beforeEach(() => {
            setColorEnabled(true);
        });

        afterEach(() => {
            setColorEnabled(true);
        });

        it('should apply ANSI color codes when enabled', () => {
            expect(red('test')).toContain('\x1b[31m');
            expect(red('test')).toContain('test');
            expect(red('test')).toContain('\x1b[0m');
        });

        it('should return plain text when colors are disabled', () => {
            setColorEnabled(false);
            expect(red('test')).toBe('test');
            expect(green('hello')).toBe('hello');
            expect(yellow('warn')).toBe('warn');
            expect(blue('info')).toBe('info');
            expect(cyan('data')).toBe('data');
            expect(gray('dim')).toBe('dim');
            expect(bold('strong')).toBe('strong');
            expect(dim('faded')).toBe('faded');
            expect(magenta('mag')).toBe('mag');
        });

        it('should track color enabled state', () => {
            expect(isColorEnabled()).toBe(true);
            setColorEnabled(false);
            expect(isColorEnabled()).toBe(false);
            setColorEnabled(true);
            expect(isColorEnabled()).toBe(true);
        });
    });

    // ========================================================================
    // Print Helpers
    // ========================================================================

    describe('Print Helpers', () => {
        let stderrSpy: ReturnType<typeof vi.spyOn>;

        beforeEach(() => {
            stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        });

        afterEach(() => {
            stderrSpy.mockRestore();
        });

        it('printSuccess should write to stderr', () => {
            printSuccess('done');
            expect(stderrSpy).toHaveBeenCalled();
            const output = stderrSpy.mock.calls[0][0] as string;
            expect(output).toContain('done');
        });

        it('printError should write to stderr', () => {
            printError('failed');
            expect(stderrSpy).toHaveBeenCalled();
            const output = stderrSpy.mock.calls[0][0] as string;
            expect(output).toContain('failed');
        });

        it('printWarning should write to stderr', () => {
            printWarning('careful');
            expect(stderrSpy).toHaveBeenCalled();
            const output = stderrSpy.mock.calls[0][0] as string;
            expect(output).toContain('careful');
        });

        it('printInfo should write to stderr', () => {
            printInfo('note');
            expect(stderrSpy).toHaveBeenCalled();
            const output = stderrSpy.mock.calls[0][0] as string;
            expect(output).toContain('note');
        });
    });
});
