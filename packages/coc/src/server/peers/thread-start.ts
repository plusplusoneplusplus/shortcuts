/**
 * `thread.start`: a project's server asks a sandbox host to make a sandbox
 * and queue its thread's first chat in it, in one call. It is the only way
 * one server starts a thread on another; `/mcp` is for agents. The project's
 * server dials the host, so this is a direct request with the answer, not a
 * queued event. A retry carries the same request id, which the sandbox
 * manager dedupes.
 */

import type { CreateSandboxRequest, SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import type { PeerChannel } from './peer-channel';

export const THREAD_START = 'thread.start';

/** Long enough for a sandbox create to answer (it returns while the checkout prepares). */
export const THREAD_START_TIMEOUT_MS = 60_000;

export interface ThreadStartResult {
    sandbox?: SandboxInfo;
}

/** Host side: make the sandbox for the sender, which is always its origin server. */
export function registerThreadStart(channel: Pick<PeerChannel, 'on'>, start: (request: CreateSandboxRequest) => Promise<SandboxInfo>): void {
    channel.on<CreateSandboxRequest>(THREAD_START, async event => {
        const request = event.payload;
        if (!request || typeof request !== 'object') throw new Error('malformed thread start');
        // A sandbox made for the sender names the sender as its origin, whatever the payload says.
        const origin = request.origin ? { ...request.origin, server: event.from } : undefined;
        const sandbox = await start({ ...request, ...(origin ? { origin } : {}) });
        return { sandbox } satisfies ThreadStartResult;
    });
}
