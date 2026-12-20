import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeAddon, NativeAddonLoadError } from '../src/loader';
import { loadNativeSharedHelpers, nativeSharedHelpersStatus, assertBrowserCommand, isConcreteAgentProvider } from '../src/shared-helpers';

vi.mock('../src/loader', async importOriginal => {
    const original = await importOriginal<typeof import('../src/loader')>();
    return { ...original, loadNativeAddon: vi.fn(), nativeAddonStatus: () => ({ loaded: true, binaryPath: '/fixture/addon.node' }) };
});
beforeEach(() => vi.mocked(loadNativeAddon).mockReturnValue({}));
describe('shared helper capability loading', () => {
    it('rejects stale binaries without a TypeScript fallback', () => {
        expect(() => loadNativeSharedHelpers()).toThrow(NativeAddonLoadError);
        expect(nativeSharedHelpersStatus().loaded).toBe(false);
        expect(() => assertBrowserCommand({ action: 'tabs' })).toThrow(NativeAddonLoadError);
        expect(() => isConcreteAgentProvider('copilot')).toThrow(NativeAddonLoadError);
    });
});
