import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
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
        }),
        create(RemoteServerSchema, {
            id: 'server-vm', label: 'Cloud VM', kind: RemoteServerKind.SSH, address: 'vm', localPort: 4001,
            status: RemoteServerStatus.IDLE,
        }),
    ];
}

/** Addresses containing "offline" fail TestRemoteServer and ConnectRemoteServer, so clients can test errors. */
export function createMockRemoteServerService(servers: RemoteServer[]): ServiceImpl<typeof RemoteServerService> {
    let next = servers.length + 1;
    const find = (id: string) => {
        const found = servers.find(s => s.id === id);
        if (!found) {throw new ConnectError(`server ${id} not found`, Code.NotFound);}
        return found;
    };
    const urlOf = (s: { kind: RemoteServerKind; address: string; localPort: number }) =>
        s.kind === RemoteServerKind.URL ? s.address
            : s.kind === RemoteServerKind.SSH ? `http://127.0.0.1:${s.localPort}`
                : `https://${s.address}-4000.devtunnels.example`;
    const out = (s: RemoteServer) => ({ server: clone(RemoteServerSchema, s) });
    return {
        listRemoteServers: () => ({ servers: servers.map(s => clone(RemoteServerSchema, s)) }),
        addRemoteServer: (req) => {
            if (!req.kind || !req.address) {throw new ConnectError('kind and address are required', Code.InvalidArgument);}
            if (req.kind === RemoteServerKind.SSH && !req.localPort) {throw new ConnectError('SSH needs local_port', Code.InvalidArgument);}
            const s = create(RemoteServerSchema, {
                id: `server-${next++}`, label: req.label || req.address, kind: req.kind, address: req.address,
                localPort: req.localPort, status: RemoteServerStatus.IDLE,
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
            return out(s);
        },
        removeRemoteServer: (req) => {
            servers.splice(servers.indexOf(find(req.id)), 1);
            return {};
        },
        testRemoteServer: (req) => req.address.includes('offline')
            ? { online: false, error: 'connection refused' }
            : { online: true, version: '1.2.0', serverName: 'mock-remote' },
        connectRemoteServer: (req) => {
            const s = find(req.id);
            s.lastCheckedAt = timestampFromDate(new Date());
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
        },
        disconnectRemoteServer: (req) => {
            const s = find(req.id);
            s.status = RemoteServerStatus.IDLE;
            s.effectiveUrl = s.kind === RemoteServerKind.URL ? s.address : '';
            return out(s);
        },
        restartRemoteServer: (req) => {
            const s = find(req.id);
            if (s.status !== RemoteServerStatus.ONLINE) {throw new ConnectError(`server ${req.id} is not online`, Code.FailedPrecondition);}
            return {};
        },
    };
}
