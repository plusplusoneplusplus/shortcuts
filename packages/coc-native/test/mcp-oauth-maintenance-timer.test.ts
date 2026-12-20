import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ pass: vi.fn() }));
vi.mock('../src/loader', () => {
    class Store { getAuthInfo() {} }
    class Manager { getPending() {} }
    return {
        loadNativeAddon: () => ({
            readOsSecret() {}, decodeKeychainValue() {}, mcpServerStoreKey() {},
            readCopilotMcpServerAuth() {}, clearCopilotMcpServerAuth() {},
            runMcpOauthMaintenancePass: mocks.pass,
            aadTokenEndpoint() {}, composeRefreshScope() {}, sanitizeRequestScope() {},
            McpOauthManager: Manager, ClaudeMcpOAuthStore: Store, CodexMcpOAuthStore: Store,
        }),
    };
});

import { createCopilotMcpOAuthStore, runMcpOauthMaintenancePass, startMcpOauthMaintenanceTimer } from '../src/mcp-oauth';

const empty = {
    dedup: { groups: 0, duplicatesRemoved: 0 },
    refresh: { attempted: 0, succeeded: 0, invalidated: 0, transientFailures: 0 },
};

beforeEach(() => {
    vi.useFakeTimers();
    mocks.pass.mockReset().mockResolvedValue(empty);
});
afterEach(() => { vi.useRealTimers(); });

describe('MCP OAuth maintenance timer', () => {
    it('runs on startup and every five minutes, then stops', async () => {
        const timer = startMcpOauthMaintenanceTimer();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.pass).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(299_999);
        expect(mocks.pass).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(mocks.pass).toHaveBeenCalledTimes(2);
        timer.stop();
        timer.stop();
        await vi.advanceTimersByTimeAsync(300_000);
        expect(mocks.pass).toHaveBeenCalledTimes(2);
    });

    it('clamps short intervals to one minute', async () => {
        const timer = startMcpOauthMaintenanceTimer({ intervalMs: 1, runOnStart: false });
        await vi.advanceTimersByTimeAsync(59_999);
        expect(mocks.pass).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(mocks.pass).toHaveBeenCalledTimes(1);
        timer.stop();
    });

    it('skips overlapping passes until the first settles', async () => {
        let finish!: (value: typeof empty) => void;
        mocks.pass.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        const timer = startMcpOauthMaintenanceTimer({ runOnStart: false });
        const first = timer.runNow();
        expect(await timer.runNow()).toEqual(empty);
        await vi.advanceTimersByTimeAsync(300_000);
        expect(mocks.pass).toHaveBeenCalledTimes(1);
        finish(empty);
        await first;
        await timer.runNow();
        expect(mocks.pass).toHaveBeenCalledTimes(2);
        timer.stop();
    });

    it('passes store skip URLs to native maintenance', async () => {
        const store = createCopilotMcpOAuthStore({ homeDir: '/fixture', now: () => 123 });
        await store.maintain!({ skipServerUrls: ['https://skip', undefined] });
        expect(mocks.pass).toHaveBeenCalledWith(
            expect.stringContaining('mcp-oauth-config'), 123, 600, ['https://skip'],
        );
    });

    it('logs only safe counts, never credentials', async () => {
        const info = vi.fn();
        mocks.pass.mockResolvedValue({
            dedup: { groups: 1, duplicatesRemoved: 1 },
            refresh: { attempted: 1, succeeded: 1, invalidated: 0, transientFailures: 0 },
            accessToken: 'secret-access',
            refreshToken: 'secret-refresh',
        });
        await runMcpOauthMaintenancePass({ logger: { info } });
        expect(info).toHaveBeenCalledOnce();
        expect(info.mock.calls.flat().join(' ')).toContain('refresh.succeeded=1');
        expect(info.mock.calls.flat().join(' ')).not.toMatch(/access.token|refresh.token/i);
        expect(info.mock.calls.flat().join(' ')).not.toContain('secret-access');
        expect(info.mock.calls.flat().join(' ')).not.toContain('secret-refresh');
    });
});
