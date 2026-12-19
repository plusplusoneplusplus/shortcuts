/**
 * Tests for createCLIPinoLogger and pinoAdapterForPipelineCore.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createCLIPinoLogger, pinoAdapterForPipelineCore } from '../src/pino-setup';
import type { ResolvedLoggingConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { setColorEnabled } from '../src/logger';

function makeResolved(overrides: Partial<ResolvedLoggingConfig> = {}): ResolvedLoggingConfig {
    return { level: 'info', pretty: false, stores: {}, ...overrides };
}

/** Poll until a log file contains the text (file streams write asynchronously). */
async function waitForFile(file: string, text: string, timeoutMs = 10000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text)) {
            return;
        }
        await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
    }
    throw new Error(`${file} never contained ${JSON.stringify(text)}`);
}

describe('pino-setup', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pino-test-'));
        setColorEnabled(false);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        setColorEnabled(true);
    });

    // ========================================================================
    // createCLIPinoLogger — level resolution
    // ========================================================================

    describe('level resolution', () => {
        it('defaults to info level', () => {
            const { root } = createCLIPinoLogger(makeResolved());
            expect(root.level).toBe('info');
        });

        it('debug level is respected', () => {
            const { root } = createCLIPinoLogger(makeResolved({ level: 'debug' }));
            expect(root.level).toBe('debug');
        });

        it('explicit level option is respected', () => {
            const { root } = createCLIPinoLogger(makeResolved({ level: 'warn' }));
            expect(root.level).toBe('warn');
        });

        it('trace level is accepted', () => {
            const { root } = createCLIPinoLogger(makeResolved({ level: 'trace' }));
            expect(root.level).toBe('trace');
        });

        it('error level is accepted', () => {
            const { root } = createCLIPinoLogger(makeResolved({ level: 'error' }));
            expect(root.level).toBe('error');
        });
    });

    // ========================================================================
    // createCLIPinoLogger — child loggers
    // ========================================================================

    describe('child loggers', () => {
        it('returns root, ai, and coc loggers', () => {
            const loggers = createCLIPinoLogger(makeResolved());
            expect(loggers.root).toBeDefined();
            expect(loggers.ai).toBeDefined();
            expect(loggers.coc).toBeDefined();
        });

        it('ai logger has store: ai-service binding', () => {
            const { ai } = createCLIPinoLogger(makeResolved());
            const bindings = (ai as { bindings?: () => Record<string, unknown> }).bindings?.();
            if (bindings) {
                expect(bindings.store).toBe('ai-service');
            } else {
                expect(ai.level).toBe('info');
            }
        });

        it('coc logger has store: coc-service binding', () => {
            const { coc } = createCLIPinoLogger(makeResolved());
            const bindings = (coc as { bindings?: () => Record<string, unknown> }).bindings?.();
            if (bindings) {
                expect(bindings.store).toBe('coc-service');
            } else {
                expect(coc.level).toBe('info');
            }
        });

        it('per-store level override is applied to ai child logger', () => {
            const { root, ai } = createCLIPinoLogger(makeResolved({
                level: 'info',
                stores: { 'ai-service': { level: 'debug' } },
            }));
            expect(root.level).toBe('info');
            expect(ai.level).toBe('debug');
        });

        it('per-store level override is applied to coc child logger', () => {
            const { root, coc } = createCLIPinoLogger(makeResolved({
                level: 'warn',
                stores: { 'coc-service': { level: 'error' } },
            }));
            expect(root.level).toBe('warn');
            expect(coc.level).toBe('error');
        });

        it('child loggers inherit root level when no store override', () => {
            const { root, ai, coc } = createCLIPinoLogger(makeResolved({ level: 'warn' }));
            expect(ai.level).toBe(root.level);
            expect(coc.level).toBe(root.level);
        });
    });

    // ========================================================================
    // createCLIPinoLogger — file logging
    // ========================================================================

    describe('file logging', () => {
        it('creates log files on write when dir is set', async () => {
            const logDir = path.join(tmpDir, 'logs');
            const { ai, coc } = createCLIPinoLogger(makeResolved({ level: 'trace', dir: logDir }));

            ai.info({ category: 'test' }, 'ai message');
            coc.info({ category: 'test' }, 'coc message');

            await new Promise<void>((resolve) => {
                ai.flush(() => setTimeout(resolve, 100));
            });

            const aiFile = path.join(logDir, 'ai-service.ndjson');
            const cocFile = path.join(logDir, 'coc-service.ndjson');
            expect(fs.existsSync(aiFile)).toBe(true);
            expect(fs.existsSync(cocFile)).toBe(true);
        });

        it('creates dir if it does not exist', async () => {
            const logDir = path.join(tmpDir, 'nested', 'logs');
            const { ai } = createCLIPinoLogger(makeResolved({ level: 'trace', dir: logDir }));
            ai.info({ category: 'test' }, 'msg');

            await new Promise<void>((resolve) => {
                ai.flush(() => setTimeout(resolve, 100));
            });

            expect(fs.existsSync(path.join(logDir, 'ai-service.ndjson'))).toBe(true);
        });

        it('does not create log files when dir is not set', () => {
            const { root } = createCLIPinoLogger(makeResolved());
            expect(root).toBeDefined();
            const files = fs.readdirSync(tmpDir);
            expect(files.filter(f => f.endsWith('.ndjson'))).toHaveLength(0);
        });

        it('writes each store only to its own file, with a single store key', async () => {
            const logDir = path.join(tmpDir, 'routed-logs');
            const { root, ai, coc } = createCLIPinoLogger(makeResolved({ level: 'trace', dir: logDir }));
            const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
            try {
                ai.info({ category: 'test' }, 'ai only message');
                coc.info({ category: 'test' }, 'coc only message');
                coc.child({ component: 'http' }).warn('coc child message');
                const aiFile = path.join(logDir, 'ai-service.ndjson');
                const cocFile = path.join(logDir, 'coc-service.ndjson');
                await waitForFile(aiFile, 'ai only message');
                await waitForFile(cocFile, 'coc child message');
                await new Promise<void>((resolve) => { ai.flush(() => root.flush(() => resolve())); });

                const aiLines = fs.readFileSync(aiFile, 'utf8').trim().split('\n');
                const cocLines = fs.readFileSync(cocFile, 'utf8').trim().split('\n');
                expect(aiLines.map(l => JSON.parse(l).msg)).toEqual(['ai only message']);
                expect(cocLines.map(l => JSON.parse(l).msg)).toEqual(['coc only message', 'coc child message']);
                for (const line of [...aiLines, ...cocLines]) {
                    expect(line.match(/"store":/g)).toHaveLength(1);
                }
                expect(JSON.parse(aiLines[0]).store).toBe('ai-service');
                expect(cocLines.every(l => JSON.parse(l).store === 'coc-service')).toBe(true);
            } finally {
                stderrSpy.mockRestore();
            }
        });

        it('per-store levels gate what reaches each file', async () => {
            const logDir = path.join(tmpDir, 'level-logs');
            const { ai, coc } = createCLIPinoLogger(makeResolved({
                level: 'info',
                dir: logDir,
                stores: { 'ai-service': { level: 'debug' }, 'coc-service': { level: 'warn' } },
            }));
            const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
            try {
                ai.debug('ai debug kept');
                coc.info('coc info dropped');
                coc.warn('coc warn kept');
                await waitForFile(path.join(logDir, 'ai-service.ndjson'), 'ai debug kept');
                await waitForFile(path.join(logDir, 'coc-service.ndjson'), 'coc warn kept');
                expect(fs.readFileSync(path.join(logDir, 'coc-service.ndjson'), 'utf8')).not.toContain('coc info dropped');
            } finally {
                stderrSpy.mockRestore();
            }
        });

        it('skips ai-service file when stores["ai-service"].file is false', async () => {
            const logDir = path.join(tmpDir, 'partial-logs');
            const { ai, coc } = createCLIPinoLogger(makeResolved({
                level: 'trace',
                dir: logDir,
                stores: { 'ai-service': { file: false } },
            }));

            ai.info({}, 'ai message');
            coc.info({}, 'coc message');
            await new Promise<void>((resolve) => { ai.flush(() => setTimeout(resolve, 100)); });

            expect(fs.existsSync(path.join(logDir, 'ai-service.ndjson'))).toBe(false);
            expect(fs.existsSync(path.join(logDir, 'coc-service.ndjson'))).toBe(true);
        });
    });

    // ========================================================================
    // pinoAdapterForPipelineCore
    // ========================================================================

    describe('pinoAdapterForPipelineCore', () => {
        it('returns a Logger with all pipeline-core methods', () => {
            const { ai } = createCLIPinoLogger(makeResolved());
            const adapter = pinoAdapterForPipelineCore(ai);
            expect(typeof adapter.debug).toBe('function');
            expect(typeof adapter.info).toBe('function');
            expect(typeof adapter.warn).toBe('function');
            expect(typeof adapter.error).toBe('function');
        });

        it('adapter.info does not throw', () => {
            const { ai } = createCLIPinoLogger(makeResolved({ level: 'silent' }));
            const adapter = pinoAdapterForPipelineCore(ai);
            expect(() => adapter.info('category', 'message')).not.toThrow();
        });

        it('adapter.debug does not throw', () => {
            const { ai } = createCLIPinoLogger(makeResolved({ level: 'silent' }));
            const adapter = pinoAdapterForPipelineCore(ai);
            expect(() => adapter.debug('category', 'debug message')).not.toThrow();
        });

        it('adapter.warn does not throw', () => {
            const { ai } = createCLIPinoLogger(makeResolved({ level: 'silent' }));
            const adapter = pinoAdapterForPipelineCore(ai);
            expect(() => adapter.warn('category', 'warning')).not.toThrow();
        });

        it('adapter.error with Error object does not throw', () => {
            const { ai } = createCLIPinoLogger(makeResolved({ level: 'silent' }));
            const adapter = pinoAdapterForPipelineCore(ai);
            expect(() => adapter.error('category', 'error message', new Error('test'))).not.toThrow();
        });
    });

    // ========================================================================
    // pretty mode
    // ========================================================================

    describe('pretty mode', () => {
        it('pretty: false creates a plain logger', () => {
            const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
            try {
                const { root } = createCLIPinoLogger(makeResolved({ pretty: false, level: 'info' }));
                expect(root.level).toBe('info');
            } finally {
                stderrSpy.mockRestore();
            }
        });

        it('pretty: auto resolves based on TTY detection', () => {
            const { root } = createCLIPinoLogger(makeResolved({ pretty: 'auto' }));
            expect(root.level).toBe('info');
        });

        /**
         * Regression: pretty mode loads pino-pretty in a worker thread, and the
         * plain `pretty: false` tests above never boot one. A pino-pretty whose
         * own dependency tree cannot be resolved from this package fails inside
         * that worker, which surfaces as an `error` event on the ThreadStream
         * rather than a throw from createCLIPinoLogger — killing the forked
         * desktop server before it ever listened. Writing through a booted
         * transport is the only assertion that covers it.
         */
        it('pretty transport boots and still writes the .ndjson files', async () => {
            const logDir = path.join(tmpDir, 'pretty-logs');
            const { ai, coc } = createCLIPinoLogger(makeResolved({
                level: 'trace',
                pretty: true,
                dir: logDir,
            }));

            ai.info({ category: 'test' }, 'ai pretty message');
            coc.info({ category: 'test' }, 'coc pretty message');

            await new Promise<void>((resolve) => { ai.flush(() => resolve()); });

            // The worker booted: it routed records to the file targets that ride
            // on the same multi-target transport as pino-pretty. pino-pretty runs
            // in a worker thread whose file writes land asynchronously, so poll for
            // the record to appear instead of waiting a fixed delay — the write can
            // lag well past a few hundred ms on a loaded CI runner (the old 300ms
            // sleep flaked on macOS).
            const aiFile = path.join(logDir, 'ai-service.ndjson');
            const deadline = Date.now() + 10000;
            while (Date.now() < deadline) {
                if (fs.existsSync(aiFile) && fs.readFileSync(aiFile, 'utf8').includes('ai pretty message')) {
                    break;
                }
                await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
            }

            expect(fs.existsSync(aiFile)).toBe(true);
            expect(fs.readFileSync(aiFile, 'utf8')).toContain('ai pretty message');
            // Pretty mode routes per store too.
            const cocFile = path.join(logDir, 'coc-service.ndjson');
            await waitForFile(cocFile, 'coc pretty message');
            expect(fs.readFileSync(aiFile, 'utf8')).not.toContain('coc pretty message');
            expect(fs.readFileSync(cocFile, 'utf8')).not.toContain('ai pretty message');
        }, 15000);

        it('pretty-only mode (no log dir) builds a logger that logs without throwing', () => {
            const { root, ai } = createCLIPinoLogger(makeResolved({ pretty: true, level: 'info' }));
            expect(root.level).toBe('info');
            expect(() => ai.info({ category: 'test' }, 'pretty only')).not.toThrow();
        });
    });
});
