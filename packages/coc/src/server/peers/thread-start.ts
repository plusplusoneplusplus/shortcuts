/**
 * `thread.start`: a project's server asks a sandbox host to make a sandbox
 * and queue its thread's first chat in it, in one call. It is the only way
 * one server starts a thread on another; `/mcp` is for agents. The project's
 * server dials the host, so this is a direct request with the answer, not a
 * queued event. A retry carries the same request id, which the sandbox
 * manager dedupes.
 */

import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { SandboxError } from '../sandboxes/sandbox-service';

export const THREAD_START = 'thread.start';

/** Long enough for a sandbox create to answer (it returns while the checkout prepares). */
export const THREAD_START_TIMEOUT_MS = 60_000;

export interface ThreadStartResult {
    sandbox?: SandboxInfo;
    /** The host said no and made nothing. Any other failure is an error, after which it may have. */
    refused?: { status: number; message: string };
}

/** Project side: the sandbox of a `thread.start` answer; a refusal is thrown as the {@link SandboxError} it was. */
export function startedSandbox(result: ThreadStartResult | undefined): SandboxInfo | undefined {
    if (result?.refused) throw new SandboxError(result.refused.status, result.refused.message);
    return result?.sandbox;
}
