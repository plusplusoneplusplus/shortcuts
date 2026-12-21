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
