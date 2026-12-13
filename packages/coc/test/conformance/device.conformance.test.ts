/**
 * DeviceService checks that change nothing on the host. Pairing over SSH
 * edits ~/.ssh/authorized_keys and Dev Tunnel pairing needs the devtunnel
 * CLI, so the happy paths stay in test/server/rpc-device-service.test.ts,
 * which injects both.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { DeviceService, PairingMode } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode } from './helpers';

describe.each(conformanceTargets())('DeviceService ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    it('lists no devices on a fresh data directory', async () => {
        const { devices } = await t.client(DeviceService).listDevices({});
        if (t.isolated) expect(devices).toEqual([]);
        else expect(Array.isArray(devices)).toBe(true);
    });

    it('validates pairing requests before touching anything', async () => {
        const client = t.client(DeviceService);
        await expectCode(client.startPairing({}), Code.InvalidArgument);
        await expectCode(client.startPairing({ mode: PairingMode.SSH, sshHost: '  ' }), Code.InvalidArgument);
    });

    it('refuses unknown pairing codes and device secrets', async () => {
        const client = t.client(DeviceService);
        await expectCode(client.registerDevice({ pairingSecret: 'not-a-real-code', name: 'Phone' }), Code.PermissionDenied);
        await expectCode(client.renewTunnelAccess({ deviceId: 'dev-unknown', deviceSecret: 'nope' }), Code.PermissionDenied);
    });

    it('treats cancelling an unknown pairing as done', async () => {
        await expect(t.client(DeviceService).cancelPairing({ pairingId: 'pair-unknown' })).resolves.toBeDefined();
    });

    it('answers not_found when removing an unknown device', async () => {
        await expectCode(t.client(DeviceService).removeDevice({ id: 'dev-unknown' }), Code.NotFound);
    });
});
