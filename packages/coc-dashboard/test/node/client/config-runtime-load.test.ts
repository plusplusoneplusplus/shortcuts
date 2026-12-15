/**
 * @vitest-environment jsdom
 *
 * Tests for SPA client runtime config loading (loadRuntimeConfig).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

describe('loadRuntimeConfig', () => {
    let loadRuntimeConfig: () => Promise<void>;
    let isRalphEnabled: () => boolean;
    let isDreamsEnabled: () => boolean;
    let isKustoEnabled: () => boolean;
    let isCommitChatLensEnabled: () => boolean;
    let getHostname: () => string | undefined;
    let getPrewarmDebounceMs: () => number;
    let getWarmClientTtlMs: () => number;
    let _resetRuntimeConfig: () => void;

    beforeEach(async () => {
        vi.resetModules();
        const mod = await import('../../../src/react/utils/config');
        loadRuntimeConfig = mod.loadRuntimeConfig;
        isRalphEnabled = mod.isRalphEnabled;
        isDreamsEnabled = mod.isDreamsEnabled;
        isKustoEnabled = mod.isKustoEnabled;
        isCommitChatLensEnabled = mod.isCommitChatLensEnabled;
        getHostname = mod.getHostname;
        getPrewarmDebounceMs = mod.getPrewarmDebounceMs;
        getWarmClientTtlMs = mod.getWarmClientTtlMs;
        _resetRuntimeConfig = mod._resetRuntimeConfig;
        delete (window as any).__DASHBOARD_CONFIG__;
    });

    afterEach(() => {
        _resetRuntimeConfig();
        delete (window as any).__DASHBOARD_CONFIG__;
        vi.restoreAllMocks();
    });

    it('updates feature flags from API response', async () => {
        (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws', ralphEnabled: false };
        expect(isRalphEnabled()).toBe(false);
        expect(isDreamsEnabled()).toBe(false);
        expect(isKustoEnabled()).toBe(false);
        expect(isCommitChatLensEnabled()).toBe(false);

        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                revision: 1,
                features: {
                    terminalEnabled: true,
                    myWorkEnabled: false,
                    pullRequestsEnabled: false,
                    serversEnabled: false,
                    ralphEnabled: true,
                    vimNavigationEnabled: false,
                    cronEnabled: false,
                    dreamsEnabled: true,
                    kustoEnabled: true,
                    excalidrawEnabled: false,
                    mcpOauthEnabled: false,
                    commitChatLensEnabled: true,
                },
                hostname: 'test-host',
                bindAddress: '127.0.0.1',
            }),
        } as Response);

        await loadRuntimeConfig();
        expect(isRalphEnabled()).toBe(true);
        expect(isDreamsEnabled()).toBe(true);
        expect(isKustoEnabled()).toBe(true);
        expect(isCommitChatLensEnabled()).toBe(true);
    });

    it('reads prewarmDebounceMs from the runtime config API response', async () => {
        (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws' };
        // Falls back to the 500ms default before any config is loaded.
        expect(getPrewarmDebounceMs()).toBe(500);

        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                revision: 1,
                features: { ralphEnabled: false, prewarmDebounceMs: 900 },
            }),
        } as Response);

        await loadRuntimeConfig();
        expect(getPrewarmDebounceMs()).toBe(900);
    });

    it('falls back to the 500ms default when prewarmDebounceMs is absent or invalid', async () => {
        (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws' };

        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                revision: 1,
                features: { ralphEnabled: false, prewarmDebounceMs: -5 },
            }),
        } as Response);

        await loadRuntimeConfig();
        expect(getPrewarmDebounceMs()).toBe(500);
    });

    it('honors prewarmDebounceMs = 0 (no debounce) from the runtime config', async () => {
        (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws' };

        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                revision: 1,
                features: { ralphEnabled: false, prewarmDebounceMs: 0 },
            }),
        } as Response);

        await loadRuntimeConfig();
        expect(getPrewarmDebounceMs()).toBe(0);
    });

    it('reads warmClientTtlMs from the runtime config API response', async () => {
        (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws' };
        // Falls back to the 300000ms default before any config is loaded.
        expect(getWarmClientTtlMs()).toBe(300000);

        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                revision: 1,
                features: { ralphEnabled: false, warmClientTtlMs: 120000 },
            }),
        } as Response);

        await loadRuntimeConfig();
        expect(getWarmClientTtlMs()).toBe(120000);
    });

    it('falls back to the 300000ms default when warmClientTtlMs is absent or invalid', async () => {
        (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws' };

        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                revision: 1,
                features: { ralphEnabled: false, warmClientTtlMs: -5 },
            }),
        } as Response);

        await loadRuntimeConfig();
        expect(getWarmClientTtlMs()).toBe(300000);
    });

    it('honors warmClientTtlMs = 0 (warming disabled) from the runtime config', async () => {
        (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws' };

        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                revision: 1,
                features: { ralphEnabled: false, warmClientTtlMs: 0 },
            }),
        } as Response);

        await loadRuntimeConfig();
        expect(getWarmClientTtlMs()).toBe(0);
    });

    it('falls back to bootstrap config on fetch failure', async () => {
        (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws', ralphEnabled: false };

        vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network error'));

        await loadRuntimeConfig();
        expect(isRalphEnabled()).toBe(false);
    });

    it('falls back to bootstrap config on non-ok response', async () => {
        (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws', ralphEnabled: true };

        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
            ok: false,
            status: 500,
        } as Response);

        await loadRuntimeConfig();
        expect(isRalphEnabled()).toBe(true);
    });

    it('deduplicates concurrent calls', async () => {
        (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws' };

        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                revision: 1,
                features: {
                    terminalEnabled: true,
                    myWorkEnabled: false,
                    pullRequestsEnabled: false,
                    serversEnabled: false,
                    ralphEnabled: false,
                    vimNavigationEnabled: false,
                    cronEnabled: false,
                    excalidrawEnabled: false,
                    mcpOauthEnabled: false,
                },
            }),
        } as Response);

        await Promise.all([loadRuntimeConfig(), loadRuntimeConfig()]);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('preserves bootstrap fields the runtime response omits, like hostname', async () => {
        (window as any).__DASHBOARD_CONFIG__ = {
            apiBasePath: '/api',
            wsPath: '/ws',
            hostname: 'bootstrap-host',
        };

        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                revision: 1,
                features: {
                    terminalEnabled: true,
                    myWorkEnabled: false,
                    pullRequestsEnabled: false,
                    serversEnabled: false,
                    ralphEnabled: false,
                    vimNavigationEnabled: false,
                    cronEnabled: false,
                    excalidrawEnabled: false,
                    mcpOauthEnabled: false,
                },
            }),
        } as Response);

        await loadRuntimeConfig();
        expect(getHostname()).toBe('bootstrap-host');
    });

});
