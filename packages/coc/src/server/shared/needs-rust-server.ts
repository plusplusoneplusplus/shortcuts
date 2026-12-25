import { Code, ConnectError } from '@connectrpc/connect';

/**
 * The refusal of a part that only runs in coc-server, for a Node server
 * started without one. `part` is the start of the sentence: "Voice needs".
 */
export function needsRustServer(part: string): ConnectError {
    return new ConnectError(`${part} CoC's Rust server. Restart CoC to use it; if COC_SERVE_RUST_FRONT=0 is set, remove that first.`, Code.FailedPrecondition);
}
