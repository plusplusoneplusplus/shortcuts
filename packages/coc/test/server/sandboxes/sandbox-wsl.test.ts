import { describe, expect, it, vi } from 'vitest';
import type { WslDistro } from '../../../src/agents';
import { WslSandboxLocation, type WslSandboxSettings } from '../../../src/server/sandboxes/sandbox-wsl';

const UBUNTU: WslDistro = { name: 'Ubuntu', home: '/home/dev', arch: 'x64', musl: false, sharesLoopback: false };

describe('WslSandboxLocation', () => {
    const location = (settings: WslSandboxSettings, probe = vi.fn(async () => UBUNTU)) => ({ probe, location: new WslSandboxLocation(() => settings, probe) });

    it('is off, and looks for nothing, until the setting is on', async () => {
        const { probe, location: off } = location({ enabled: false, location: '/srv/sandboxes' });
        await off.prepare();
        expect(off.current()).toBeUndefined();
        expect(probe).not.toHaveBeenCalled();
    });

    it('uses the distribution\'s home, or the location setting when that is a Linux path', async () => {
        const settings: WslSandboxSettings = { enabled: true, distro: 'Ubuntu', location: 'D:\\sandboxes' };
        const { probe, location: found } = location(settings);
        expect(found.current()).toBeUndefined();
        await found.prepare();
        await found.prepare();
        expect(probe).toHaveBeenCalledTimes(1);
        expect(probe).toHaveBeenCalledWith('Ubuntu');
        expect(found.current()).toBe('\\\\wsl.localhost\\Ubuntu\\home\\dev\\.coc\\sandboxes');

        settings.location = '/srv/sandboxes';
        expect(found.current()).toBeUndefined();
        await found.prepare();
        expect(found.current()).toBe('\\\\wsl.localhost\\Ubuntu\\srv\\sandboxes');

        settings.enabled = false;
        expect(found.current()).toBeUndefined();
    });

    it('tries again after a failure', async () => {
        const probe = vi.fn(async () => UBUNTU).mockRejectedValueOnce(new Error('Git is not installed'));
        const { location: retried } = location({ enabled: true }, probe);
        await expect(retried.prepare()).rejects.toThrow('Git is not installed');
        await retried.prepare();
        expect(retried.current()).toContain('Ubuntu');
    });
});
