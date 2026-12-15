import { Code, ConnectError } from '@connectrpc/connect';

/** True when the terminal session (or its repo) no longer exists on the server. */
export function isTerminalNotFound(err: unknown): boolean {
    return err instanceof ConnectError && err.code === Code.NotFound;
}
