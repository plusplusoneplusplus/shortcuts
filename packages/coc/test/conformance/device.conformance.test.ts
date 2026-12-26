/**
 * ServerService device checks that change nothing on the host. Pairing over SSH
 * edits ~/.ssh/authorized_keys and Dev Tunnel pairing needs the devtunnel
 * CLI, so the happy paths are in
 * rust-front-devices.conformance.test.ts, with a home folder of its own.
 */
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { Code } from '@connectrpc/connect';
import { PairingMode, ServerService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode, itUnlessGap } from './helpers';

describe.each(conformanceTargets())('ServerService devices ($name)', (factory) => {
    const onServer = itUnlessGap(factory, 'serverPage');
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    onServer('lists no devices on a fresh data directory', async () => {
        const { devices } = await t.client(ServerService).listDevices({});
        if (t.isolated) expect(devices).toEqual([]);
        else expect(Array.isArray(devices)).toBe(true);
    });

    onServer('validates pairing requests before touching anything', async () => {
        await expectCode(t.client(ServerService).createPairing({}), Code.InvalidArgument);
    });

    onServer('refuses SSH pairing with a blank host', async () => {
        await expectCode(t.client(ServerService).createPairing({ mode: PairingMode.SSH, sshHost: '  ' }), Code.InvalidArgument);
    });

    onServer('refuses unknown pairing codes and device secrets', async () => {
        const client = t.client(ServerService);
        await expectCode(client.createDevice({ pairingSecret: 'not-a-real-code', name: 'Phone' }), Code.PermissionDenied);
        await expectCode(client.renewTunnelAccess({ deviceId: 'dev-unknown', deviceSecret: 'nope' }), Code.PermissionDenied);
    });

    onServer('treats cancelling an unknown pairing as done', async () => {
        await expect(t.client(ServerService).deletePairing({ pairingId: 'pair-unknown' })).resolves.toBeDefined();
    });

    onServer('answers not_found when removing an unknown device', async () => {
        await expectCode(t.client(ServerService).deleteDevice({ id: 'dev-unknown' }), Code.NotFound);
    });
});
