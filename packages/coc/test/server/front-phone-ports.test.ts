import { describe, expect, it, vi } from 'vitest';
import { InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { frontPhonePorts, openFrontPhonePorts } from '../../src/server/front-phone-ports';

const OPTIONS = { dataDir: '/data', host: '127.0.0.1', port: 4000, tunnelPort: true };

describe('phone ports that coc-server owns', () => {
    it('asks coc-server for every port', async () => {
        const answers: Record<string, unknown> = { tailnet: { address: '100.64.0.2', port: 4001 }, pairing: 5001, tunnel: 4002 };
        const call = vi.fn(async (_store: string, op: string) => (answers[op] ?? null) as never);
        const ports = frontPhonePorts(() => ({ call }));
        expect(await ports.tailnet.ensureListening()).toEqual({ address: '100.64.0.2', port: 4001 });
        expect(await ports.pairingPort.ensure()).toBe(5001);
        expect(await ports.tunnelPhonePort.ensure()).toBe(4002);
        await ports.pairingPort.close();
        expect(call.mock.calls).toEqual([['phone_ports', 'tailnet'], ['phone_ports', 'pairing'], ['phone_ports', 'tunnel'], ['phone_ports', 'close-pairing']]);
    });

    it('fails the start without coc-server', async () => {
        await expect(openFrontPhonePorts(OPTIONS, new InternalChannelClient(undefined))).rejects.toMatchObject({ code: 'unavailable' });
    });
});
