import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { RemoteServerKind, ServerService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode, itUnlessGap, uniqueLabel } from './helpers';

/** A URL nothing listens on, so health checks fail fast without the network. */
const DEAD_URL = 'http://127.0.0.1:9';

describe.each(conformanceTargets())('ServerService remote servers ($name)', (factory) => {
    let t: ConformanceTarget;
    const onServer = itUnlessGap(factory, 'serverPage');
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    onServer('starts with no remote servers on a fresh data directory', async () => {
        if (!t.isolated) return;
        const { servers } = await t.client(ServerService).listRemoteServers({});
        expect(servers).toEqual([]);
    });

    onServer('adds, lists, renames and removes a URL server', async () => {
        const client = t.client(ServerService);
        const label = uniqueLabel('conformance');
        const { server } = await client.createRemoteServer({ kind: RemoteServerKind.URL, label, address: DEAD_URL });
        try {
            expect(server?.id).toBeTruthy();
            expect(server?.label).toBe(label);
            expect(server?.kind).toBe(RemoteServerKind.URL);
            expect(server?.address).toBe(DEAD_URL);

            const listed = (await client.listRemoteServers({})).servers.find(s => s.id === server!.id);
            expect(listed?.label).toBe(label);

            const renamed = `${label}-renamed`;
            const { server: updated } = await client.updateRemoteServer({
                server: { ...server!, label: renamed, address: 'http://ignored.invalid' },
                updateMask: { paths: ['label'] },
            });
            expect(updated?.label).toBe(renamed);
            expect(updated?.address).toBe(DEAD_URL);
            expect((await client.listRemoteServers({})).servers.find(s => s.id === server!.id)?.label).toBe(renamed);
        } finally {
            await client.deleteRemoteServer({ id: server!.id });
        }
        expect((await client.listRemoteServers({})).servers.some(s => s.id === server!.id)).toBe(false);
    });

    itUnlessGap(factory, 'serverPage', 'remoteHealthProbe')('reports an unreachable server as offline rather than failing the call', async () => {
        const client = t.client(ServerService);
        const tested = await client.createRemoteServer({ kind: RemoteServerKind.URL, address: DEAD_URL, validateOnly: true });
        expect(tested.server).toBeUndefined();
        expect(tested.health?.online).toBe(false);
        expect(tested.health?.error).not.toBe('');

        const { server } = await client.createRemoteServer({ kind: RemoteServerKind.URL, label: uniqueLabel('health'), address: DEAD_URL });
        try {
            const { health } = await client.getRemoteServer({ id: server!.id });
            expect(health?.serverId || server!.id).toBe(server!.id);
            expect(health?.online).toBe(false);
        } finally {
            await client.deleteRemoteServer({ id: server!.id });
        }
    });

    onServer('requires a kind to add a server', async () => {
        await expectCode(t.client(ServerService).createRemoteServer({ label: 'x', address: DEAD_URL }), Code.InvalidArgument);
    });

    itUnlessGap(factory, 'serverPage', 'remoteServerKind')('requires a kind to test a server', async () => {
        await expectCode(t.client(ServerService).createRemoteServer({ address: DEAD_URL, validateOnly: true }), Code.InvalidArgument);
    });

    onServer('rejects update masks it cannot apply', async () => {
        const client = t.client(ServerService);
        const { server } = await client.createRemoteServer({ kind: RemoteServerKind.URL, label: uniqueLabel('mask'), address: DEAD_URL });
        try {
            await expectCode(client.updateRemoteServer({ server: { ...server!, id: 'renamed-id' }, updateMask: { paths: ['label'] } }), Code.NotFound);
            await expectCode(client.updateRemoteServer({ server: server!, updateMask: { paths: ['id'] } }), Code.InvalidArgument);
            await expectCode(client.updateRemoteServer({ updateMask: { paths: ['label'] } }), Code.InvalidArgument);
        } finally {
            await client.deleteRemoteServer({ id: server!.id });
        }
    });

    onServer('answers not_found for an unknown id', async () => {
        const client = t.client(ServerService);
        await expectCode(client.deleteRemoteServer({ id: 'no-such-server' }), Code.NotFound);
        await expectCode(client.getRemoteServer({ id: 'no-such-server' }), Code.NotFound);
    });

    itUnlessGap(factory, 'serverPage', 'remoteServerEmptyId')('answers invalid_argument for an empty id', async () => {
        await expectCode(t.client(ServerService).deleteRemoteServer({ id: '' }), Code.InvalidArgument);
    });

    onServer('validates TransferCommits before touching any server', async () => {
        const client = t.client(ServerService);
        const base = { sourceRepoId: 'src', targetRepoId: 'dst', sourceServerId: '', targetServerId: '', stash: false };
        await expectCode(client.transferCommits({ ...base, sourceRepoId: '', shas: ['abc1234'] }), Code.InvalidArgument);
        await expectCode(client.transferCommits({ ...base, shas: [] }), Code.InvalidArgument);
        await expectCode(client.transferCommits({ ...base, shas: ['not a sha'] }), Code.InvalidArgument);
        await expectCode(client.transferCommits({ ...base, sourceServerId: 'no-such-server', shas: ['abc1234'] }), Code.NotFound);
    });
});
