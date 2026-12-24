import { describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code } from '@connectrpc/connect';
import { CreateDeviceRequestSchema, RenewTunnelAccessRequestSchema } from '@plusplusoneplusplus/coc-api';
import { InternalChannelError, PairingError } from '@plusplusoneplusplus/coc-native';
import { createFrontPairings } from '../../src/server/rpc/front-pairings';

const OPTIONS = { dataDir: '/data', authorizedKeysPath: '/home/.ssh/authorized_keys', hostKeyDir: '/etc/ssh', windowMs: 5 };

describe('phone pairings that coc-server owns', () => {
    it('opens the store at once, then hands calls and refusals on', async () => {
        const answers: Record<string, unknown> = {
            'has-open-windows': { value: false },
            'remove': { error: { kind: 'NotFound', message: 'no such phone' } },
        };
        const call = vi.fn(async (_store: string, op: string) => (answers[op] ?? null) as never);
        const pairings = createFrontPairings(OPTIONS, { call });
        expect(call.mock.calls).toEqual([['pairings', 'open', OPTIONS]]);
        expect(await pairings.hasOpenWindows()).toBe(false);
        const refused = await Promise.resolve(pairings.remove('dev-1')).catch(error => error);
        expect(refused).toBeInstanceOf(PairingError);
        expect(refused).toMatchObject({ kind: 'NotFound', message: 'no such phone' });
        expect(call.mock.calls.filter(([, op]) => op === 'open')).toHaveLength(1);
    });

    it('hands on what a phone calls', async () => {
        let answer: unknown = JSON.stringify({ deviceSecret: 's', tunnelToken: 't', added: 'later' });
        const call = vi.fn(async (_store: string, op: string) => (op === 'call' ? answer : null) as never);
        const { phones } = createFrontPairings(OPTIONS, { call });
        const created = await phones.createDevice(create(CreateDeviceRequestSchema, { pairingSecret: 'p', name: 'iPhone' }));
        expect(created).toMatchObject({ deviceSecret: 's', tunnelToken: 't' });
        const [, op, body, timeout] = call.mock.calls.at(-1) as unknown as [string, string, { method: string; request: string }, number];
        expect([op, body.method, JSON.parse(body.request)]).toEqual(['call', 'CreateDevice', { pairingSecret: 'p', name: 'iPhone' }]);
        expect(timeout).toBeGreaterThan(180_000);
        answer = { code: 'permission_denied', message: 'unknown device' };
        await expect(phones.renewTunnelAccess(create(RenewTunnelAccessRequestSchema, { deviceId: 'd' })))
            .rejects.toMatchObject({ code: Code.PermissionDenied, rawMessage: 'unknown device' });
    });

    it('fails while coc-server cannot open the store, and tries again on the next call', async () => {
        let up = false;
        const call = vi.fn(async (_store: string, op: string) => {
            if (!up) {throw new InternalChannelError('unavailable', 'coc-server is down');}
            return (op === 'list' ? { value: [] } : null) as never;
        });
        const pairings = createFrontPairings(OPTIONS, { call });
        await expect(pairings.list()).rejects.toThrow('coc-server is down');
        up = true;
        expect(await pairings.list()).toEqual([]);
    });
});
