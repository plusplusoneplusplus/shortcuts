import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from '../src/loader';
import {
    getSupportedReasoningEfforts, loadNativeSharedModels, nativeSharedModelsStatus,
    resolveReasoningEffort, resolveReasoningSelection,
} from '../src/shared-models';

vi.mock('../src/loader', async importOriginal => {
    const original = await importOriginal<typeof import('../src/loader')>();
    return { ...original, loadNativeAddon: vi.fn(), nativeAddonStatus: vi.fn() };
});

beforeEach(() => {
    vi.mocked(loadNativeAddon).mockReturnValue({});
    vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: true, binaryPath: '/fixture/addon.node' });
});

describe('shared models capability loading', () => {
    it('rejects an old addon without falling back to browser selection', () => {
        expect(() => loadNativeSharedModels()).toThrow(NativeAddonLoadError);
        expect(() => getSupportedReasoningEfforts(undefined)).toThrow(/shared models capability/);
        expect(() => resolveReasoningEffort({})).toThrow(/shared models capability/);
        expect(() => resolveReasoningSelection({ modelId: 'variant-high' })).toThrow(/shared models capability/);
        expect(nativeSharedModelsStatus().loaded).toBe(false);
    });

    it('preserves missing binary errors even for absent model metadata', () => {
        vi.mocked(loadNativeAddon).mockImplementation(() => {
            throw new NativeAddonLoadError('missing fixture binary');
        });
        vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: false, reason: 'missing fixture binary' });
        expect(() => getSupportedReasoningEfforts(undefined)).toThrow(/missing fixture binary/);
        expect(() => resolveReasoningSelection({})).toThrow(/missing fixture binary/);
        expect(nativeSharedModelsStatus().loaded).toBe(false);
    });
});
