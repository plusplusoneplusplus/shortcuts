import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from '../src/loader';
import * as native from '../src/forge-skills';

vi.mock('../src/loader', async importOriginal => {
    const original = await importOriginal<typeof import('../src/loader')>();
    return { ...original, loadNativeAddon: vi.fn(), nativeAddonStatus: vi.fn() };
});

beforeEach(() => {
    vi.mocked(loadNativeAddon).mockReturnValue({});
    vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: true, binaryPath: '/fixture/addon.node' });
});

describe('forge skills capability loading', () => {
    it('rejects an old addon with no TypeScript fallback', () => {
        expect(() => native.getBundledSkillsRegistry()).toThrow(/forge skills capability/);
        expect(() => native.parseSkillVersionFromFile('SKILL.md')).toThrow(/forge skills capability/);
        expect(native.nativeForgeSkillsStatus()).toMatchObject({
            loaded: false, reason: 'Missing forge skills capability',
        });
    });

    it('preserves missing binary errors', () => {
        vi.mocked(loadNativeAddon).mockImplementation(() => {
            throw new NativeAddonLoadError('missing fixture binary');
        });
        expect(() => native.extractSkillSection('', 'x')).toThrow(/missing fixture binary/);
    });
});
