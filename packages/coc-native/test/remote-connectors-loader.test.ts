import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from '../src/loader';
import * as native from '../src/remote-connectors';

vi.mock('../src/loader', async importOriginal => {
    const original = await importOriginal<typeof import('../src/loader')>();
    return { ...original, loadNativeAddon: vi.fn(), nativeAddonStatus: vi.fn() };
});

beforeEach(() => {
    vi.mocked(loadNativeAddon).mockReturnValue({});
    vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: true, binaryPath: '/fixture/addon.node' });
});

describe('remote connectors capability loading', () => {
    it('rejects an old addon with no TypeScript fallback', () => {
        expect(() => native.createSshConnectorCore({})).toThrow(/remote connectors capability/);
        expect(() => native.createDevTunnelConnectorCore()).toThrow(/remote connectors capability/);
        expect(native.nativeRemoteConnectorsStatus()).toMatchObject({
            loaded: false, reason: 'Missing remote connectors capability',
        });
    });

    it('preserves missing binary errors', () => {
        vi.mocked(loadNativeAddon).mockImplementation(() => {
            throw new NativeAddonLoadError('missing fixture binary');
        });
        expect(() => native.createConnectorHealthWait('SSH tunnel', 1, 1, 0)).toThrow(/missing fixture binary/);
    });
});
