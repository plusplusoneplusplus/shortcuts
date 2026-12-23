/**
 * `thread.start`: a project's server asks a sandbox host to make a sandbox
 * and queue its thread's first chat in it, in one call. It is the only way
 * one server starts a thread on another; `/mcp` is for agents. The project's
 * server dials the host, so this is a direct request with the answer, not a
 * queued event. A retry carries the same request id, which the sandbox
 * manager dedupes.
 */

import type { CreateSandboxRequest, SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { SandboxError } from '../sandboxes/sandbox-service';
import type { PeerChannel } from './peer-channel';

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

/** Host side: make the sandbox for the sender, which is always its origin server. */
export function registerThreadStart(channel: Pick<PeerChannel, 'on'>, start: (request: CreateSandboxRequest) => Promise<SandboxInfo>): void {
    channel.on<CreateSandboxRequest>(THREAD_START, async event => {
        const request = event.payload;
        if (!request || typeof request !== 'object') throw new Error('malformed thread start');
        // A sandbox made for the sender names the sender as its origin, whatever the payload says.
        const origin = request.origin ? { ...request.origin, server: event.from } : undefined;
        try {
            return { sandbox: await start({ ...request, ...(origin ? { origin } : {}) }) } satisfies ThreadStartResult;
        } catch (error) {
            if (!(error instanceof SandboxError)) throw error;
            return { refused: { status: error.status, message: error.message } } satisfies ThreadStartResult;
        }
    });
}
