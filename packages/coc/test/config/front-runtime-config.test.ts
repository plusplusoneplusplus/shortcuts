import { beforeEach, describe, expect, it, vi } from 'vitest';

const front = vi.hoisted(() => ({ owner: 'server', call: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    storeOwner: () => front.owner,
    internalChannel: () => ({ call: front.call }),
}));

import { FrontRuntimeConfigService, openRuntimeConfig } from '../../src/config/front-runtime-config';

const snapshot = (revision: number, timeout: number, effects: unknown[] = []) =>
    JSON.stringify({ config: { timeout }, sources: { timeout: 'file' }, revision, effects });

describe('the runtime config while coc-server owns the settings', () => {
    beforeEach(() => {
        front.owner = 'server';
        front.call.mockReset().mockResolvedValue(snapshot(0, 1));
    });
    const open = async () => {
        const service = await openRuntimeConfig({ configPath: '/data/config.yaml' });
        const heard: number[] = [];
        service.onChange(({ revision }) => heard.push(revision));
        return { service, heard };
    };

    it('starts from what coc-server opened', async () => {
        const { service } = await open();
        expect(front.call).toHaveBeenCalledWith('settings', 'open-config', { configPath: '/data/config.yaml', config: undefined });
        expect(service).toBeInstanceOf(FrontRuntimeConfigService);
        expect([service.config.timeout, service.sources.timeout, service.revision, service.configPath]).toEqual([1, 'file', 0, '/data/config.yaml']);
    });

    it('saves through coc-server and tells the listeners once', async () => {
        const { service, heard } = await open();
        const effects = [{ field: 'timeout', runtime: 'live', requiresRestart: false }];
        front.call.mockResolvedValue(snapshot(1, 90, effects));
        expect(await service.updateConfig({ timeout: 90 }, ['model'])).toMatchObject({ config: { timeout: 90 }, revision: 1, effects });
        expect(front.call).toHaveBeenLastCalledWith('settings', 'update-config', { set: { timeout: 90 }, remove: ['model'] });
        service.saved(snapshot(1, 90));
        expect([service.config.timeout, heard]).toEqual([90, [1]]);
    });

    it('takes up a save of coc-server, and never an older one', async () => {
        const { service, heard } = await open();
        service.saved(snapshot(2, 20));
        service.saved(snapshot(1, 10));
        expect([service.config.timeout, service.revision, heard]).toEqual([20, 2, [2]]);
    });

    it('shows the address without a new revision', async () => {
        const { service, heard } = await open();
        front.call.mockResolvedValue(snapshot(0, 2));
        await service.setRuntimeAddress('127.0.0.1', 4000);
        expect([service.config.timeout, heard]).toEqual([2, []]);
    });

    it('fails when coc-server refuses or is gone, and keeps the config', async () => {
        const { service, heard } = await open();
        front.call.mockRejectedValue(new Error('timeout must be a number'));
        await expect(service.updateConfig({ timeout: 'x' })).rejects.toThrow('timeout must be a number');
        expect([service.config.timeout, heard]).toEqual([1, []]);
        await expect(openRuntimeConfig({ configPath: '/data/config.yaml' })).rejects.toThrow();
    });

    it('stays in this server while the settings are its own', async () => {
        front.owner = 'node';
        const service = await openRuntimeConfig({ configPath: '/nowhere/config.yaml' });
        expect(front.call).not.toHaveBeenCalled();
        expect(() => service.saved(snapshot(1, 1))).toThrow('this server owns the settings');
    });
});
