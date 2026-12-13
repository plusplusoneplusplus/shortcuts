/**
 * The PTY capability through the real compiled addon: `spawnPty` must behave
 * like the `node-pty` `IPty` the web terminal was written against.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { resetNativeAddonCache } from '../src/loader';
import { loadNativePty, nativePtyStatus, spawnPty } from '../src/pty';
import type { NativePtyExitEvent, NativePtyProcess } from '../src/pty';

resetNativeAddonCache();
// Deliberately unguarded: a missing or stale binary fails the suite.
loadNativePty();

const unix = process.platform !== 'win32';
const live: NativePtyProcess[] = [];

interface Run {
    pty: NativePtyProcess;
    output: () => string;
    exit: Promise<NativePtyExitEvent>;
    waitFor: (needle: string) => Promise<void>;
}

function start(file: string, args: string[], options: Parameters<typeof spawnPty>[2] = {}): Run {
    const pty = spawnPty(file, args, options);
    live.push(pty);
    let output = '';
    const waiters: Array<() => void> = [];
    pty.onData(data => {
        output += data;
        for (const wake of waiters.splice(0)) wake();
    });
    const exit = new Promise<NativePtyExitEvent>(resolve => pty.onExit(resolve));
    const waitFor = async (needle: string) => {
        const deadline = Date.now() + 10_000;
        while (!output.includes(needle)) {
            if (Date.now() > deadline) throw new Error(`timed out waiting for ${JSON.stringify(needle)}; got ${JSON.stringify(output)}`);
            await new Promise<void>(resolve => {
                waiters.push(resolve);
                setTimeout(resolve, 50);
            });
        }
    };
    return { pty, output: () => output, exit, waitFor };
}

afterEach(() => {
    for (const pty of live.splice(0)) {
        try { pty.kill('SIGKILL'); } catch { /* exited */ }
    }
});

describe('native PTY capability', () => {
    it('reports the loaded addon', () => {
        expect(nativePtyStatus().loaded).toBe(true);
    });

    describe.runIf(unix)('on Unix', () => {
        it('streams output and then the exit code, with pid and size', async () => {
            const run = start('sh', ['-c', 'echo hi; exit 3'], { cols: 100, rows: 30 });
            expect(run.pty.pid).toBeGreaterThan(0);
            expect(run.pty.cols).toBe(100);
            expect(run.pty.rows).toBe(30);
            expect(run.pty.process).toBe('sh');
            const exit = await run.exit;
            expect(exit).toEqual({ exitCode: 3, signal: 0 });
            expect(run.output()).toContain('hi');
        });

        it('echoes written input through cat', async () => {
            const run = start('cat', []);
            run.pty.write('hello pty\n');
            await run.waitFor('hello pty\r\nhello pty\r\n');
            run.pty.kill();
            expect((await run.exit).signal).toBe(os.constants.signals.SIGHUP);
            expect(() => run.pty.write('ignored')).not.toThrow();
        });

        it('resizes the terminal the child sees', async () => {
            const run = start('sh', ['-c', 'stty size; read line; stty size']);
            await run.waitFor('24 80');
            run.pty.resize(120, 40);
            expect(run.pty.cols).toBe(120);
            expect(run.pty.rows).toBe(40);
            run.pty.write('\n');
            await run.exit;
            expect(run.output()).toContain('40 120');
            expect(() => run.pty.resize(0, 10)).toThrow('positive cols and rows');
        });

        it('kills with a named signal and ignores kill after exit', async () => {
            const run = start('sh', ['-c', 'echo ready; sleep 30']);
            await run.waitFor('ready');
            run.pty.kill('SIGTERM');
            expect(await run.exit).toEqual({ exitCode: 0, signal: os.constants.signals.SIGTERM });
            expect(() => run.pty.kill()).not.toThrow();
            expect(() => start('cat', []).pty.kill('SIGNOPE')).toThrow('Unknown signal');
        });

        it('fires onExit once and honours dispose', async () => {
            const run = start('sh', ['-c', 'exit 0']);
            const seen: number[] = [];
            const disposed = run.pty.onExit(() => seen.push(1));
            disposed.dispose();
            run.pty.onExit(() => seen.push(2));
            await run.exit;
            await new Promise(resolve => setTimeout(resolve, 100));
            expect(seen).toEqual([2]);
        });

        it('passes env, cwd, TERM and PWD like node-pty', async () => {
            const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pty-')));
            try {
                const run = start('sh', ['-c', 'pwd -P; echo "v=$COC_PTY_TEST t=$TERM p=$PWD"'], {
                    cwd: dir,
                    env: { PATH: process.env.PATH, COC_PTY_TEST: 'π' },
                });
                await run.exit;
                expect(run.output()).toContain(dir);
                expect(run.output()).toContain(`v=π t=xterm-256color p=${dir}`);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        it('never splits multibyte characters across data events', async () => {
            const run = start('sh', ['-c', "i=0; while [ $i -lt 3000 ]; do printf '€😀'; i=$((i+1)); done"]);
            const chunks: string[] = [];
            run.pty.onData(data => chunks.push(data));
            await run.exit;
            expect(chunks.join('')).not.toContain('�');
            expect(run.output().split('€😀').length - 1).toBe(3000);
        });

        it('throws when the program cannot be started', () => {
            expect(() => spawnPty('/definitely/not/a/program', [])).toThrow();
        });
    });

    describe.runIf(!unix)('on Windows', () => {
        it('runs a command through ConPTY and reports its exit code', async () => {
            const run = start('cmd.exe', ['/c', 'echo hi & exit 3']);
            const exit = await run.exit;
            expect(exit.exitCode).toBe(3);
            expect(run.output()).toContain('hi');
        });
    });
});
