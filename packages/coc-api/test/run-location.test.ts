import { describe, expect, it } from 'vitest';
import { RunLocationKind, SandboxState, sandboxRunLocation, serverRunLocation } from '../src';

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
});
