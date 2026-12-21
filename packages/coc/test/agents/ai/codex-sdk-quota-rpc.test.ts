/**
 * Codex SDK Service — Account quota JSON-RPC tests.
 *
 * Regression coverage for the `@openai/codex` ≥ 0.133.0 change that turned
 * `codex app-server` into a subcommand group: the quota query starts the
 * app-server directly with `--listen stdio://` (in coc-native, Rust) and never
 * runs `app-server daemon start`. The exchange runs against coc-native's fake
 * app-server (`rust/core/tests/fixtures/codex_client/fake-app-server.mjs`).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CodexSDKService } from '../../../src/agents/codex-sdk-service';
import { execFileAsync } from '@plusplusoneplusplus/coc-core/platform';
import { resolveCodexExecutablePath } from '../../../src/agents/codex-exec-path';

vi.mock('@plusplusoneplusplus/coc-core/platform', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-core/platform')>(),
    execFileAsync: vi.fn()
}));

vi.mock('../../../src/agents/codex-exec-path', () => ({
    resolveCodexExecutablePath: vi.fn(),
}));

const mockExecFileAsync = vi.mocked(execFileAsync);
const mockResolveCodexExec = vi.mocked(resolveCodexExecutablePath);

const FAKE = path.resolve(__dirname, '../../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');

const RATE_LIMITS_RESULT = {
    rateLimits: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1700000000 },
        secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1700500000 },
        credits: { hasCredits: false, unlimited: false, balance: '0' },
        planType: 'plus',
        rateLimitReachedType: null,
    },
};

let logFile = '';
const ENV_KEYS = ['FAKE_RPC', 'FAKE_RATE_LIMITS', 'FAKE_CODEX_LOG'] as const;

/** A service whose Codex is the fake app-server. */
function fakeService(mode?: string): CodexSDKService {
    if (mode) process.env.FAKE_RPC = mode;
    process.env.FAKE_RATE_LIMITS = JSON.stringify(RATE_LIMITS_RESULT);
    process.env.FAKE_CODEX_LOG = logFile;
    const svc = new CodexSDKService();
    vi.spyOn(svc as unknown as { resolveCodexSpawn(): unknown }, 'resolveCodexSpawn')
        .mockReturnValue({ command: process.execPath, prefixArgs: [FAKE] });
    return svc;
}

function logLines(): string[] {
    return fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n') : [];
}

describe('CodexSDKService.getAccountQuota — app-server stdio RPC', () => {
    beforeEach(() => {
        logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-quota-')), 'log.txt');
        mockExecFileAsync.mockReset();
        mockExecFileAsync.mockResolvedValue({ stdout: '', stderr: '' });
        mockResolveCodexExec.mockReset();
        mockResolveCodexExec.mockReturnValue(undefined);
    });

    afterEach(() => {
        for (const key of ENV_KEYS) delete process.env[key];
        vi.restoreAllMocks();
    });

    it('starts the app-server over stdio and returns mapped quota without daemon start', async () => {
        const svc = fakeService();
        const result = await svc.getAccountQuota();
        // Regression: no `app-server daemon start`.
        expect(mockExecFileAsync).not.toHaveBeenCalled();
        expect(Object.keys(result.quotaSnapshots).sort()).toEqual(['five_hour', 'seven_day']);
        expect(result.quotaSnapshots['five_hour'].usedRequests).toBe(10);
        // One process; initialize, initialized, then the read.
        expect(logLines()).toEqual(['spawn', 'initialize', 'initialized', 'account/rateLimits/read']);
        svc.dispose();
    });

    it('keeps the quota RPC bounded to 10 seconds', async () => {
        const svc = fakeService('hang');
        const started = Date.now();
        await expect(svc.getAccountQuota()).rejects.toThrow('Codex app-server stdio RPC timed out');
        expect(Date.now() - started).toBeGreaterThanOrEqual(9_000);
        svc.dispose();
    }, 30_000);

    it('rejects with the RPC error message', async () => {
        const svc = fakeService('error');
        await expect(svc.getAccountQuota()).rejects.toThrow('rate limits unavailable');
        svc.dispose();
    });

    it('includes captured stderr and exit code when the app-server exits early', async () => {
        // Regression: stderr is kept so a packaged-desktop launch failure
        // surfaces its real reason instead of a bare message.
        const svc = fakeService('exit');
        await expect(svc.getAccountQuota()).rejects.toThrow(
            'Codex app-server stdio exited before returning rate limits (exit code 2): not signed in',
        );
        svc.dispose();
    });

    it('rejects with the spawn error when codex cannot start', async () => {
        const svc = new CodexSDKService();
        vi.spyOn(svc as unknown as { resolveCodexSpawn(): unknown }, 'resolveCodexSpawn')
            .mockReturnValue({ command: 'coc-no-such-codex-binary', prefixArgs: [] });
        await expect(svc.getAccountQuota()).rejects.toThrow(/coc-no-such-codex-binary/);
        svc.dispose();
    });

    it('launches the unpacked native codex binary directly when available (packaged desktop)', () => {
        // Regression: never the `@openai/codex/bin/codex.js` launcher via
        // `process.execPath` (Electron in packaged builds; inside `app.asar`).
        mockResolveCodexExec.mockReturnValue('/app/app.asar.unpacked/vendor/aarch64-apple-darwin/bin/codex');
        const svc = new CodexSDKService();
        expect((svc as unknown as { resolveCodexSpawn(): unknown }).resolveCodexSpawn()).toEqual({
            command: '/app/app.asar.unpacked/vendor/aarch64-apple-darwin/bin/codex',
            prefixArgs: [],
        });
        svc.dispose();
    });

    it('falls back to <node> codex.js when no native binary resolves (dev / global install)', () => {
        const svc = new CodexSDKService();
        const spawn = (svc as unknown as { resolveCodexSpawn(): { command: string; prefixArgs: string[] } }).resolveCodexSpawn();
        expect(spawn.command).toBe(process.execPath);
        expect(spawn.prefixArgs).toHaveLength(1);
        expect(spawn.prefixArgs[0]).toMatch(/codex\.js$/);
        svc.dispose();
    });
});
