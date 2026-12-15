import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { PatchSourceSchema, RunResponseSchema } from '../gen/coc/v1/git_pb';
import {
    RemoteServerHealthSchema,
    RemoteServerKind,
    RemoteServerSchema,
    RemoteServerService,
    RemoteServerStatus,
    type RemoteServer,
} from '../gen/coc/v1/remote_server_pb';

export function defaultMockRemoteServers(): RemoteServer[] {
    return [
        create(RemoteServerSchema, {
            id: 'server-mac', label: 'Mac', kind: RemoteServerKind.URL, address: 'http://192.168.1.20:4000',
            status: RemoteServerStatus.ONLINE, effectiveUrl: 'http://192.168.1.20:4000', lastCheckedAt: timestampFromDate(new Date()),
            serverIdentity: 'mac-identity', addedAt: timestampFromDate(new Date(Date.now() - 86_400_000)), updatedAt: timestampFromDate(new Date(Date.now() - 3_600_000)),
        }),
        create(RemoteServerSchema, {
            id: 'server-vm', label: 'Cloud VM', kind: RemoteServerKind.SSH, address: 'vm', localPort: 4001,
            status: RemoteServerStatus.IDLE, addedAt: timestampFromDate(new Date(Date.now() - 172_800_000)), updatedAt: timestampFromDate(new Date(Date.now() - 172_800_000)),
        }),
    ];
}

/** Addresses containing "offline" fail TestRemoteServer and ConnectRemoteServer, so clients can test errors. */
export function createMockRemoteServerService(servers: RemoteServer[]): ServiceImpl<typeof RemoteServerService> {
    let next = servers.length + 1;
    const find = (id: string) => {
        if (!id) {throw new ConnectError('a server id is required', Code.InvalidArgument);}
        const found = servers.find(s => s.id === id);
        if (!found) {throw new ConnectError(`server ${id} not found`, Code.NotFound);}
        return found;
    };
    const urlOf = (s: { kind: RemoteServerKind; address: string; localPort: number }) =>
        s.kind === RemoteServerKind.URL ? s.address
            : s.kind === RemoteServerKind.SSH ? `http://127.0.0.1:${s.localPort}`
                : `https://${s.address}-4000.devtunnels.example`;
    const out = (s: RemoteServer) => ({ server: clone(RemoteServerSchema, s) });
    const healthOf = (s: { id?: string; kind: RemoteServerKind; address: string; localPort: number }) => {
        const offline = s.address.includes('offline');
        return create(RemoteServerHealthSchema, {
            serverId: s.id ?? '', online: !offline, kind: s.kind, localPort: s.localPort, checkedAt: timestampFromDate(new Date()),
            ...(offline ? { error: 'connection refused' } : {
                effectiveUrl: urlOf(s), version: '1.2.0', commit: 'abc1234', serverName: 'mock-remote',
                serverIdentity: `${s.address}-identity`, uptimeSeconds: 3600n, processCount: 4,
            }),
        });
    };
    const now = () => timestampFromDate(new Date());
    const connect = (s: RemoteServer) => {
        s.lastCheckedAt = now();
        if (s.address.includes('offline')) {
            s.status = RemoteServerStatus.FAILED;
            s.lastError = 'connection refused';
        } else {
            s.status = RemoteServerStatus.ONLINE;
            s.lastError = '';
            s.effectiveUrl = urlOf(s);
            if (s.kind === RemoteServerKind.DEV_TUNNEL) {s.publicUrl = s.effectiveUrl;}
        }
        return out(s);
    };
    return {
        listRemoteServers: () => ({ servers: servers.map(s => clone(RemoteServerSchema, s)) }),
        addRemoteServer: (req) => {
            if (!req.kind || !req.address) {throw new ConnectError('kind and address are required', Code.InvalidArgument);}
            if (req.kind === RemoteServerKind.SSH && !req.localPort) {throw new ConnectError('SSH needs local_port', Code.InvalidArgument);}
            const s = create(RemoteServerSchema, {
                id: `server-${next++}`, label: req.label || req.address, kind: req.kind, address: req.address,
                localPort: req.localPort, status: RemoteServerStatus.IDLE, addedAt: now(), updatedAt: now(),
            });
            servers.push(s);
            return out(s);
        },
        updateRemoteServer: (req) => {
            const patch = req.server;
            if (!patch) {throw new ConnectError('server is required', Code.InvalidArgument);}
            const s = find(patch.id);
            for (const path of req.updateMask?.paths ?? []) {
                if (path === 'label') {s.label = patch.label;}
                else if (path === 'address') {s.address = patch.address;}
                else if (path === 'local_port') {s.localPort = patch.localPort;}
                else {throw new ConnectError(`can't update ${path}`, Code.InvalidArgument);}
            }
            s.updatedAt = now();
            return out(s);
        },
        removeRemoteServer: (req) => {
            servers.splice(servers.indexOf(find(req.id)), 1);
            return {};
        },
        testRemoteServer: (req) => {
            if (!req.kind) {throw new ConnectError('a kind is required', Code.InvalidArgument);}
            const health = healthOf(req);
            return { online: health.online, version: health.version, serverName: health.serverName, error: health.error, health };
        },
        getRemoteServerHealth: (req) => {
            const s = find(req.id);
            const health = healthOf(s);
            if (health.online) {s.serverIdentity = health.serverIdentity;}
            return { health };
        },
        reconnectRemoteServer: (req) => connect(find(req.id)),
        connectRemoteServer: (req) => connect(find(req.id)),
        disconnectRemoteServer: (req) => {
            const s = find(req.id);
            s.status = RemoteServerStatus.IDLE;
            s.effectiveUrl = s.kind === RemoteServerKind.URL ? s.address : '';
            return out(s);
        },
        restartRemoteServer: (req) => {
            const s = find(req.id);
            if (s.status !== RemoteServerStatus.ONLINE) {throw new ConnectError(`server ${req.id} is not online`, Code.FailedPrecondition);}
            return { message: `Restarting ${s.label}` };
        },
        /** Pretends every commit lands on the target; an offline server on either side fails. */
        transferCommits: (req) => {
            if (!req.sourceRepoId || !req.targetRepoId) {throw new ConnectError('source_repo_id and target_repo_id are required', Code.InvalidArgument);}
            if (!req.shas.length) {throw new ConnectError('at least one sha is required', Code.InvalidArgument);}
            if (!req.shas.every(sha => /^[a-fA-F0-9]{4,40}$/.test(sha.trim()))) {throw new ConnectError('shas must all be git commit hashes', Code.InvalidArgument);}
            const endpoint = (id: string) => {
                if (!id) {return { id: '', label: 'Current CoC' };}
                const s = find(id);
                if (s.status !== RemoteServerStatus.ONLINE) {throw new ConnectError(`Remote server "${s.label}" is not online`, Code.Unavailable);}
                return { id: s.id, label: s.label };
            };
            const source = endpoint(req.sourceServerId);
            const target = endpoint(req.targetServerId);
            return {
                result: create(RunResponseSchema, { success: true, sha: `mock${req.shas.at(-1)}`.slice(0, 40), appliedCount: req.shas.length, stashed: req.stash, targetBranch: 'main' }),
                source: create(PatchSourceSchema, {
                    serverId: source.id, serverLabel: source.label, repoId: req.sourceRepoId,
                    commits: req.shas.map(sha => ({ sha, subject: `Commit ${sha.slice(0, 7)}` })),
                }),
                targetServerLabel: target.label,
            };
        },
    };
}
