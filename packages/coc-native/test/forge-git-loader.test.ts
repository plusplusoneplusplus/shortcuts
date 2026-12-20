import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from '../src/loader';
import * as native from '../src/forge-git';

vi.mock('../src/loader', async importOriginal => {
    const original = await importOriginal<typeof import('../src/loader')>();
    return { ...original, loadNativeAddon: vi.fn(), nativeAddonStatus: vi.fn() };
});

beforeEach(() => {
    vi.mocked(loadNativeAddon).mockReturnValue({});
    vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: true, binaryPath: '/fixture/addon.node' });
});

describe('forge git capability loading', () => {
    it('rejects an old addon with no TypeScript fallback', () => {
        expect(() => native.forgeGitParseVersion('')).toThrow(/forge git capability/);
        expect(() => native.forgeGitIsValidCommitHash('abcd')).toThrow(/forge git capability/);
        expect(native.nativeForgeGitStatus()).toMatchObject({
            loaded: false, reason: 'Missing forge git capability',
        });
    });

    it('preserves missing binary errors', () => {
        vi.mocked(loadNativeAddon).mockImplementation(() => {
            throw new NativeAddonLoadError('missing fixture binary');
        });
        expect(() => native.forgeGitSplitTokens('')).toThrow(/missing fixture binary/);
    });
});
