/** Which commands go to coc-server, and how its exit comes back. */
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { runRustCli, rustCliArgs, usesRustCli } from '../../src/commands/rust-cli';

const argv = (...words: string[]) => ['node', 'coc', ...words];
const on = { COC_CLI_OWNER: 'server' };

function child() {
    const process = Object.assign(new EventEmitter(), { kill: vi.fn() });
    return process as unknown as ChildProcess & { kill: ReturnType<typeof vi.fn> };
}

describe('usesRustCli', () => {
    it('sends every command but serve, which has its own launcher, and only when switched on', () => {
        for (const words of [['skills', 'list'], ['queue', 'list'], ['admin', 'wipe-data'], ['git-credential', 'get'], ['--help'], []]) {
            expect(usesRustCli(argv(...words), on)).toBe(true);
            expect(usesRustCli(argv(...words), {})).toBe(false);
            expect(usesRustCli(argv(...words), { COC_CLI_OWNER: 'node' })).toBe(false);
        }
        expect(usesRustCli(argv('serve', '--port', '1'), on)).toBe(false);
    });

    it('sends admin move-db always: Node has no Postgres', () => {
        expect(usesRustCli(argv('admin', 'move-db', '--back'), {})).toBe(true);
        expect(usesRustCli(argv('admin', 'compact-db'), {})).toBe(false);
    });
});

describe('rustCliArgs', () => {
    it('names the place first and keeps the words as they are', () => {
        expect(rustCliArgs(['skills', '--', '-x'], { bundledSkills: '/b', version: '1.2', stdoutColumns: 90 })).toEqual([
            'coc', '--bundled-skills', '/b', '--coc-version', '1.2', '--stdout-columns', '90', '--', 'skills', '--', '-x',
        ]);
    });
});

describe('runRustCli', () => {
    const env = { ...on, COC_SERVER_BIN: process.execPath };

    it('answers the exit code of coc-server', async () => {
        const started = child();
        const start = vi.fn(() => started);
        const ended = runRustCli({ argv: argv('skills', 'list'), env, start });
        started.emit('exit', 3, null);
        expect(await ended).toBe(3);
        const [binary, args] = start.mock.calls[0] as unknown as [string, string[]];
        expect(binary).toBe(process.execPath);
        expect(fs.existsSync(path.join(args[args.indexOf('--bundled-skills') + 1], 'delegate', 'SKILL.md'))).toBe(true);
        expect(args.slice(args.indexOf('--'))).toEqual(['--', 'skills', 'list']);
    });

    it.skipIf(process.platform === 'win32')('passes on a request to stop, and answers it as a shell does', async () => {
        const started = child();
        const ended = runRustCli({ argv: argv('skills', 'list'), env, start: () => started });
        process.emit('SIGTERM');
        expect(started.kill).toHaveBeenCalledWith('SIGTERM');
        started.emit('exit', null, 'SIGTERM');
        expect(await ended).toBe(143);
    });

    it('fails instead of running the command in Node when coc-server is missing or broken', async () => {
        const log = vi.fn();
        const missing = { ...on, COC_SERVER_BIN: path.join(os.tmpdir(), 'no-such-coc-server') };
        expect(await runRustCli({ argv: argv('skills', 'list'), env: missing, log })).toBe(1);
        expect(log.mock.calls[0][0]).toContain('no coc-server binary was found');
        const started = child();
        const ended = runRustCli({ argv: argv('skills', 'list'), env, start: () => started, log });
        started.emit('error', new Error('bad CPU type'));
        expect(await ended).toBe(1);
        expect(log.mock.calls[1][0]).toContain('bad CPU type');
    });
});
