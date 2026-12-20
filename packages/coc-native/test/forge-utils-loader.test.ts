import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from '../src/loader';
import * as native from '../src/forge-utils';

vi.mock('../src/loader', async importOriginal => {
    const original = await importOriginal<typeof import('../src/loader')>();
    return { ...original, loadNativeAddon: vi.fn(), nativeAddonStatus: vi.fn() };
});

beforeEach(() => {
    vi.mocked(loadNativeAddon).mockReturnValue({});
    vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: true, binaryPath: '/fixture/addon.node' });
});

describe('forge utils capability loading', () => {
    it('rejects an old addon with no TypeScript fallback', () => {
        expect(() => native.compareVersions('1', '2')).toThrow(/forge utils capability/);
        expect(() => native.computeMessagePreview('x')).toThrow(/forge utils capability/);
        expect(() => native.sniffContentExtension('x')).toThrow(/forge utils capability/);
        expect(native.nativeForgeUtilsStatus()).toMatchObject({
            loaded: false, reason: 'Missing forge utils capability',
        });
    });

    it('preserves missing binary errors', () => {
        vi.mocked(loadNativeAddon).mockImplementation(() => {
            throw new NativeAddonLoadError('missing fixture binary');
        });
        expect(() => native.extractJSON('{}')).toThrow(/missing fixture binary/);
    });
});
