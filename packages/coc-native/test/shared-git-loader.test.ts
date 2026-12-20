import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from '../src/loader';
import { loadNativeSharedGit, nativeSharedGitStatus, normalizeRemoteUrl } from '../src/shared-git';

vi.mock('../src/loader', async importOriginal => {
    const original = await importOriginal<typeof import('../src/loader')>();
    return { ...original, loadNativeAddon: vi.fn(), nativeAddonStatus: vi.fn() };
});

beforeEach(() => {
    vi.mocked(loadNativeAddon).mockReturnValue({});
    vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: true, binaryPath: '/fixture/addon.node' });
});

describe('shared Git capability loading', () => {
    it('rejects an addon missing the capability instead of using TS', () => {
        expect(() => loadNativeSharedGit()).toThrow(NativeAddonLoadError);
        expect(nativeSharedGitStatus().loaded).toBe(false);
    });

    it('does not turn missing binaries into empty URLs', () => {
        vi.mocked(loadNativeAddon).mockImplementation(() => {
            throw new NativeAddonLoadError('missing fixture binary');
        });
        vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: false, reason: 'missing fixture binary' });
        expect(() => normalizeRemoteUrl('https://host/repo')).toThrow(/missing fixture binary/);
        expect(nativeSharedGitStatus().loaded).toBe(false);
    });
});
