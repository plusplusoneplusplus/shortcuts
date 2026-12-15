/**
 * Where a chat runs (Chat.run_location, SandboxThread.run_location), the same
 * four cases the desktop's run-location icon shows: this server's folder, a
 * sandbox here, or a sandbox on a remote server (unreachable when the remote
 * did not answer). Shared by the real server and the mock.
 */

import { create } from '@bufbuild/protobuf';
import { RunLocationKind, RunLocationSchema, SandboxState, type RunLocation } from './gen/coc/v1/sandbox_pb';

/** The server id a sandbox thread hosted on this server carries. */
export const LOCAL_RUN_SERVER_ID = 'local';

const SANDBOX_STATE: Record<string, SandboxState> = {
    preparing: SandboxState.PREPARING,
    ready: SandboxState.READY,
    failed: SandboxState.FAILED,
    parked: SandboxState.PARKED,
    removed: SandboxState.REMOVED,
};

/** A chat in a project's or repo's own folder on this server. */
export function serverRunLocation(machine: string): RunLocation {
    return create(RunLocationSchema, { kind: RunLocationKind.SERVER, machine });
}

export interface SandboxRunLocationInput {
    /** "local" (or empty) for this server, else the remote server's id. */
    serverId?: string;
    /** The remote's label; this server's host name for a local sandbox. */
    machine: string;
    sandboxId: string;
    branch?: string;
    /** preparing, ready, failed, parked or removed. */
    sandboxStatus?: string;
    /** Remote sandboxes: whether the remote answered the last listing. */
    online?: boolean;
}

/** A chat in its own sandbox, here or on a remote server. */
export function sandboxRunLocation(input: SandboxRunLocationInput): RunLocation {
    const remote = !!input.serverId && input.serverId !== LOCAL_RUN_SERVER_ID;
    return create(RunLocationSchema, {
        kind: remote ? RunLocationKind.REMOTE_SANDBOX : RunLocationKind.SERVER_SANDBOX,
        machine: input.machine,
        serverId: remote ? input.serverId : '',
        sandboxId: input.sandboxId,
        branch: input.branch ?? '',
        sandboxState: input.sandboxStatus ? SANDBOX_STATE[input.sandboxStatus] ?? SandboxState.UNSPECIFIED : SandboxState.UNSPECIFIED,
        unreachable: remote && input.online === false,
    });
}
