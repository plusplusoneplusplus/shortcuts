/**
 * The real process path, end to end, against a fake `devtunnel` (a shell
 * script on POSIX, a `.cmd` on Windows) in a temp directory put on `PATH`:
 * the default CLI runner, the reconcile through it, and the host manager
 * supervising a real `devtunnel host` child (Online, unexpected exit →
 * reconnect, Stop → the whole tree is reaped). The real Dev Tunnels service is
 * never called.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import childProcess from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    defaultDevTunnelCliRunner,
    ensureDevTunnelHttpBinding,
    readDevTunnelHttpPort,
    resolveDevTunnelCliPath,
} from '../../src/devtunnel/cli';
import { createDevTunnelHostManager, defaultDevTunnelHostSpawner, DevTunnelHostState } from '../../src/devtunnel/host';

const windows = process.platform === 'win32';
const URL = 'https://k0n84s8w-4000.usw2.devtunnels.ms';

// `host crash` exits at once; `host <id>` prints its URL then waits, with a
// grandchild holding the pipes so a non-tree kill would leave the exit hanging.
const SH = `#!/bin/sh
case "$1" in
  create) echo "Tunnel already exists: $2" >&2; exit 1 ;;
  port)
    case "$2" in
      list) if [ -f "$FAKE_DT_STATE" ]; then printf 'Port Number  Protocol\\n%s  http\\n' "$(cat "$FAKE_DT_STATE")"; else echo "Found 0 tunnel ports."; fi ;;
      delete) rm -f "$FAKE_DT_STATE" ;;
      create) echo "$5" > "$FAKE_DT_STATE"; echo "Created tunnel port: $5 http" ;;
    esac ;;
  slow) sleep 30 & wait ;;
  host)
    if [ "$2" = "crash" ]; then echo "fatal: boom" >&2; exit 3; fi
    echo "Hosting port: 4000"
    echo "Connect via browser: https://k0n84s8w.usw2.devtunnels.ms:4000, ${URL}"
    echo $$ > "$FAKE_DT_STATE.host"
    sleep 60 & echo $! > "$FAKE_DT_STATE.sleep"; wait ;;
esac
`;

const CMD = [
    '@echo off',
    'if "%1"=="create" (echo Tunnel already exists: %2 1>&2& exit /b 1)',
    'if "%1"=="port" goto port',
    'if "%1"=="slow" (ping -n 31 127.0.0.1 >nul& exit /b 0)',
    'if "%1"=="host" goto host',
    'exit /b 0',
    ':port',
    'if "%2"=="list" (if exist "%FAKE_DT_STATE%" (echo Port Number  Protocol& for /f "usebackq" %%p in ("%FAKE_DT_STATE%") do echo %%p  http) else (echo Found 0 tunnel ports.))',
    'if "%2"=="delete" del "%FAKE_DT_STATE%"',
    'if "%2"=="create" ((echo %5)>"%FAKE_DT_STATE%"& echo Created tunnel port: %5 http)',
    'exit /b 0',
    ':host',
    'if "%2"=="crash" (echo fatal: boom 1>&2& exit /b 3)',
    'echo Hosting port: 4000',
    `echo Connect via browser: https://k0n84s8w.usw2.devtunnels.ms:4000, ${URL}`,
    'ping -n 61 127.0.0.1 >nul',
    '',
].join('\r\n');

let dir = '';
let cli = '';
let prevState: string | undefined;

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-devtunnel-'));
    cli = path.join(dir, windows ? 'devtunnel.cmd' : 'devtunnel');
    fs.writeFileSync(cli, windows ? CMD : SH, { mode: 0o755 });
    prevState = process.env.FAKE_DT_STATE;
    process.env.FAKE_DT_STATE = path.join(dir, 'port');
});

afterAll(() => {
    if (prevState === undefined) {
        delete process.env.FAKE_DT_STATE;
    } else {
        process.env.FAKE_DT_STATE = prevState;
    }
    fs.rmSync(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        // CI's PID 1 can leave killed orphans as zombies; kill(0) still succeeds.
        const state = childProcess.execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
        return state.length > 0 && !state.startsWith('Z');
    } catch {
        return false;
    }
}

async function waitFor(check: () => boolean, ms = 15_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!check()) {
        if (Date.now() > deadline) {
            throw new Error('timed out waiting');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

describe('fake devtunnel on PATH', () => {
    it.skipIf(windows)('is resolved from PATH (Windows resolves only devtunnel.exe)', () => {
        expect(resolveDevTunnelCliPath({ env: { PATH: `/nonexistent:${dir}` }, homeDir: '/nonexistent' })).toBe(cli);
    });

    it('runs management commands and reconciles the HTTP binding through them', async () => {
        const created = await defaultDevTunnelCliRunner(cli, ['create', 'box-coc']);
        expect(created.exitCode).toBe(1);
        expect(created.stderr).toMatch(/already exists/);

        expect(await ensureDevTunnelHttpBinding({ tunnelId: 'box-coc', port: 4000, cliPath: cli })).toEqual({ ok: true, port: 4000 });
        expect(await readDevTunnelHttpPort({ tunnelId: 'box-coc', cliPath: cli })).toBe(4000);
        expect(await ensureDevTunnelHttpBinding({ tunnelId: 'box-coc', port: 5000, cliPath: cli })).toEqual({ ok: true, port: 5000 });
        expect(await readDevTunnelHttpPort({ tunnelId: 'box-coc', cliPath: cli })).toBe(5000);
    });

    it('kills a hung management call at the timeout', async () => {
        const prev = process.env.COC_DEVTUNNEL_CLI_TIMEOUT_SEC;
        process.env.COC_DEVTUNNEL_CLI_TIMEOUT_SEC = '1';
        try {
            const started = Date.now();
            const result = await defaultDevTunnelCliRunner(cli, ['slow']);
            expect(Date.now() - started).toBeLessThan(10_000);
            expect(result.exitCode).toBe(-1);
            expect(result.stderr).toMatch(/devtunnel slow timed out after 1s$/);
        } finally {
            if (prev === undefined) {
                delete process.env.COC_DEVTUNNEL_CLI_TIMEOUT_SEC;
            } else {
                process.env.COC_DEVTUNNEL_CLI_TIMEOUT_SEC = prev;
            }
        }
    });
});

describe('DevTunnelHostManager supervising a real host child', () => {
    it('counts a killed zombie as dead without treating a running grandchild as dead', () => {
        const ps = vi.spyOn(childProcess, 'execFileSync').mockReturnValue('Z+\n');
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        try {
            expect(alive(4321)).toBe(false);
            ps.mockReturnValue('S+\n');
            expect(alive(4321)).toBe(true);
        } finally {
            ps.mockRestore();
            kill.mockRestore();
        }
    });

    it('goes Online from the child output, and Stop terminates the whole tree', async () => {
        const states: DevTunnelHostState[] = [];
        const manager = createDevTunnelHostManager({
            ensureBinding: async ({ port }) => ({ ok: true, port }),
            resolveCliPath: () => cli,
            urlTimeoutMs: 20_000,
            onStateChange: (s) => states.push(s),
            log: () => {},
        });
        const online = await manager.start({ tunnelId: 'box-coc', port: 4000 });
        expect(online).toEqual({ status: 'online', publicUrl: URL });

        let sleeper = 0;
        if (!windows) {
            // The shell's `>` creates the file before `echo` writes the pid.
            const sleepFile = `${process.env.FAKE_DT_STATE}.sleep`;
            const readSleeper = () => (fs.existsSync(sleepFile) ? Number(fs.readFileSync(sleepFile, 'utf8')) : 0);
            await waitFor(() => readSleeper() > 0);
            sleeper = readSleeper();
            expect(alive(sleeper)).toBe(true);
        }
        expect((await manager.stop()).status).toBe('off');
        if (!windows) {
            // The grandchild went with the group.
            await waitFor(() => !alive(sleeper));
        }
        expect(states.map((s) => s.status)).toEqual(['starting', 'online', 'off']);
    });

    it('fails an attempt whose child dies before publishing a URL, then reconnects', async () => {
        const timers: Array<{ fn: () => void; ms: number }> = [];
        const manager = createDevTunnelHostManager({
            ensureBinding: async ({ port }) => ({ ok: true, port }),
            resolveCliPath: () => cli,
            urlTimeoutMs: 20_000,
            setTimer: (fn, ms) => {
                timers.push({ fn, ms });
                return setTimeout(() => {}, 0);
            },
            clearTimer: () => {},
            random: () => 0.5,
            log: () => {},
        });
        const failed = await manager.start({ tunnelId: 'crash', port: 4000 });
        expect(failed.status).toBe('failed');
        expect(failed.error?.category).toBe('unexpected-exit');
        expect(failed.error?.detail).toMatch(/fatal: boom/);
        // The enabled tunnel keeps retrying with backoff (2s first).
        expect(timers.some((t) => t.ms === 2_000)).toBe(true);
        manager.dispose();
    });

    it('delivers output and exit to listeners registered after the spawn', async () => {
        const child = defaultDevTunnelHostSpawner(cli, 'crash');
        expect(child.pid).toBeGreaterThan(0);
        await new Promise((resolve) => setTimeout(resolve, 500));
        let output = '';
        child.onOutput((chunk) => { output += chunk; });
        const exit = await new Promise<[number | null, string | null]>((resolve) => child.onExit((code, signal) => resolve([code, signal])));
        expect(output).toMatch(/fatal: boom/);
        expect(exit).toEqual([3, null]);
    });
});
