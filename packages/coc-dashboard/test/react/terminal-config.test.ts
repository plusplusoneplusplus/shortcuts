/** Tests for the isTerminalEnabled() config utility. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

// ── isTerminalEnabled ───────────────────────────────────────────────────────

describe('isTerminalEnabled', () => {
    let originalConfig: any;

    beforeEach(() => {
        originalConfig = (globalThis as any).__DASHBOARD_CONFIG__;
    });

    afterEach(() => {
        if (originalConfig !== undefined) {
            (globalThis as any).__DASHBOARD_CONFIG__ = originalConfig;
        } else {
            delete (globalThis as any).__DASHBOARD_CONFIG__;
        }
    });

    it('returns true when config has terminalEnabled: true', async () => {
        (globalThis as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws', terminalEnabled: true };
        // Dynamic import to pick up the global
        const { isTerminalEnabled } = await import('../../src/react/utils/config');
        expect(isTerminalEnabled()).toBe(true);
    });

    it('returns false when config has terminalEnabled: false', async () => {
        (globalThis as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws', terminalEnabled: false };
        const { isTerminalEnabled } = await import('../../src/react/utils/config');
        expect(isTerminalEnabled()).toBe(false);
    });

    it('returns true when terminalEnabled is missing', async () => {
        (globalThis as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws' };
        const { isTerminalEnabled } = await import('../../src/react/utils/config');
        expect(isTerminalEnabled()).toBe(true);
    });
});
