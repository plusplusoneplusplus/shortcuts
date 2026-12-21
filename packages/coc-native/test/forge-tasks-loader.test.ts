import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from '../src/loader';
import * as native from '../src/forge-tasks';

vi.mock('../src/loader', async importOriginal => {
    const original = await importOriginal<typeof import('../src/loader')>();
    return { ...original, loadNativeAddon: vi.fn(), nativeAddonStatus: vi.fn() };
});

beforeEach(() => {
    vi.mocked(loadNativeAddon).mockReturnValue({});
    vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: true, binaryPath: '/fixture/addon.node' });
});

describe('forge tasks capability loading', () => {
    it('rejects an old addon with no TypeScript fallback', () => {
        expect(() => native.buildCreateTaskPrompt('d', '/t')).toThrow(/forge tasks capability/);
        expect(() => native.applyDeepModePrefix('x')).toThrow(/forge tasks capability/);
        expect(native.nativeForgeTasksStatus()).toMatchObject({
            loaded: false, reason: 'Missing forge tasks capability',
        });
    });

    it('preserves missing binary errors', () => {
        vi.mocked(loadNativeAddon).mockImplementation(() => {
            throw new NativeAddonLoadError('missing fixture binary');
        });
        expect(() => native.buildAutoFolderLocationBlock('/t', [])).toThrow(/missing fixture binary/);
    });
});
