/** While coc-server owns the sandboxes it does their regular checks, and this server asks it for them. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<typeof import('@plusplusoneplusplus/coc-native')>(),
    storeOwner: () => 'server',
}));

import { openSandboxManager } from '../../../src/server/sandboxes/native-sandbox-manager';
import type { SandboxManagerOptions } from '../../../src/server/sandboxes/sandbox-manager';

describe('sandbox checks of coc-server', () => {
    it('are asked over the channel, and read pull requests without this server', async () => {
        const warnings = { enabled: true, hostName: 'box', minFreeBytes: 1, maxSandboxBytes: 2, lowFree: false, largest: [] };
        const call = vi.fn(async (_area: string, op: string) => op === 'disk-warnings' ? warnings : ['sb1']);
        const options = {
            dataDir: '/data', records: { list: () => [], get: () => undefined }, activity: {},
            maxSandboxes: () => 1, branchMerged: async () => true,
        } as unknown as SandboxManagerOptions;
        const { checks, engineHost } = openSandboxManager(options, { call } as never);
        expect(await checks!.diskWarnings(5)).toEqual(warnings);
        expect(call).toHaveBeenLastCalledWith('sandboxes', 'disk-warnings', { freeBytes: 5 });
        expect(await checks!.releaseFinished()).toEqual(['sb1']);
        expect(call).toHaveBeenLastCalledWith('sandboxes', 'release-finished', {}, expect.any(Number));
        expect(engineHost).not.toHaveProperty('branchMerged');
        expect(engineHost).toHaveProperty('freeBytes');
    });
});
