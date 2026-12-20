import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeAddon, NativeAddonLoadError } from '../src/loader';
import { loadNativeRuntime, nativeRuntimeStatus, getTaskDef, readPendingRestartResume } from '../src/shared-runtime';

vi.mock('../src/loader', async importOriginal => {
    const original = await importOriginal<typeof import('../src/loader')>();
    return { ...original, loadNativeAddon: vi.fn(), nativeAddonStatus: () => ({ loaded: true, binaryPath: '/fixture/addon.node' }) };
});
beforeEach(() => vi.mocked(loadNativeAddon).mockReturnValue({}));
describe('runtime capability loading', () => {
    it('fails stale binaries instead of returning absent tasks or resumes', () => {
        expect(() => loadNativeRuntime()).toThrow(NativeAddonLoadError);
        expect(nativeRuntimeStatus().loaded).toBe(false);
        expect(() => getTaskDef('chat')).toThrow(NativeAddonLoadError);
        expect(() => readPendingRestartResume({}, 'failed')).toThrow(NativeAddonLoadError);
    });
});
