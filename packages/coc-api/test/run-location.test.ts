import { describe, expect, it } from 'vitest';
import { RunLocationKind, SandboxState, SandboxThreadState, sandboxRunLocation, sandboxThreadMessage, serverRunLocation } from '../src';

describe('run locations', () => {
    it('names this server for a chat in its own folder', () => {
        expect(serverRunLocation('box')).toMatchObject({ kind: RunLocationKind.SERVER, machine: 'box', serverId: '', unreachable: false });
    });

    it('marks a local sandbox with its branch and state', () => {
        expect(sandboxRunLocation({ serverId: 'local', machine: 'box', sandboxId: 's1', branch: 'b', sandboxStatus: 'parked', online: false }))
            .toMatchObject({ kind: RunLocationKind.SERVER_SANDBOX, serverId: '', sandboxId: 's1', branch: 'b', sandboxState: SandboxState.PARKED, unreachable: false });
    });

    it('marks a remote sandbox unreachable only when the remote did not answer', () => {
        const down = sandboxRunLocation({ serverId: 'mac', machine: 'Mac', sandboxId: 's2', sandboxStatus: 'ready', online: false });
        expect(down).toMatchObject({ kind: RunLocationKind.REMOTE_SANDBOX, serverId: 'mac', machine: 'Mac', unreachable: true });
        expect(sandboxRunLocation({ serverId: 'mac', machine: 'Mac', sandboxId: 's2' }).unreachable).toBe(false);
    });

    it('fills SandboxThread.run_location from the thread', () => {
        const base = { id: 't', projectId: 'p', sandboxId: 's', workspaceId: 'sandbox-s', title: 'x', state: 'started' as const, createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T00:00:00Z' };
        const local = sandboxThreadMessage({ ...base, serverId: 'local', branch: 'coc/x', sandboxStatus: 'ready' }, 'box');
        expect(local.state).toBe(SandboxThreadState.STARTED);
        expect(local.runLocation).toMatchObject({ kind: RunLocationKind.SERVER_SANDBOX, machine: 'box', branch: 'coc/x', sandboxState: SandboxState.READY });
        const remote = sandboxThreadMessage({ ...base, serverId: 'mac', serverLabel: 'Mac', online: false });
        expect(remote.runLocation).toMatchObject({ kind: RunLocationKind.REMOTE_SANDBOX, machine: 'Mac', unreachable: true });
    });
});
