import { describe, expect, it, vi } from 'vitest';
import { InternalChannelError, PairingError } from '@plusplusoneplusplus/coc-native';
import { createFrontPairings } from '../../src/server/rpc/front-pairings';

const OPTIONS = { dataDir: '/data', authorizedKeysPath: '/home/.ssh/authorized_keys', hostKeyDir: '/etc/ssh', windowMs: 5 };

describe('phone pairings that coc-server owns', () => {
    it('opens the store at once, then hands calls and refusals on', async () => {
        const answers: Record<string, unknown> = {
            'peek': { value: 'ssh' }, 'has-open-windows': { value: false },
            'claim': { error: { kind: 'PermissionDenied', message: 'pairing code is unknown or expired' } },
        };
        const call = vi.fn(async (_store: string, op: string) => (answers[op] ?? null) as never);
        const pairings = createFrontPairings(OPTIONS, { call });
        expect(call.mock.calls).toEqual([['pairings', 'open', OPTIONS]]);
        expect(await pairings.peek('s')).toBe('ssh');
        expect(await pairings.hasOpenWindows()).toBe(false);
        const refused = await Promise.resolve(pairings.claim('s', 'p', undefined, 4000)).catch(error => error);
        expect(refused).toBeInstanceOf(PairingError);
        expect(refused).toMatchObject({ kind: 'PermissionDenied', message: 'pairing code is unknown or expired' });
        expect(call.mock.calls.filter(([, op]) => op === 'open')).toHaveLength(1);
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
