import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { MessagingJobOrigin } from '@plusplusoneplusplus/coc-native';
import { buildDashboardChatReference, parseDashboardChatReference } from '@plusplusoneplusplus/coc-native';
import type { RemoteServerSource } from '../servers/workspace-directory';
import { RemoteChatAdmissionError } from '../servers/workspace-directory';
import { captureRemoteDelegationIntent, type RemoteDelegationIntent } from './remote-delegation-admission';
import { remoteDelegationBindingSchema, sameRemoteDelegationBinding, type RemoteDelegationClaim } from './remote-delegation-auth';
import { delegatedJobResultSchema, type DelegatedJob, type DelegatedJobStore } from './delegated-job-store';
import { RemoteDelegationNotStartedError, RemoteDelegationRequestStore, type RemoteDelegationRequest } from './remote-delegation-request-store';
import { getServerLogger } from '../logging/server-logger';
import { Code, ConnectError } from '@connectrpc/connect';
import { createCocClient, createCocTransport, ServerService } from '@plusplusoneplusplus/coc-api';

const receiptSchema = remoteDelegationBindingSchema.extend({
    admission: z.discriminatedUnion('state', [
        z.object({ state: z.literal('accepted'), child: z.object({ processId: z.string().min(1).max(512), sessionId: z.string().min(1).max(512).optional() }).strict() }).strict(),
        z.object({ state: z.enum(['dispatching', 'uncertain', 'rejected']) }).strict(),
    ]),
    terminal: z.object({ result: delegatedJobResultSchema, recordedAt: z.iso.datetime() }).strict().optional(),
}).strict();

export interface RemoteResultOrigin {
    parent: { workspaceId: string; processId: string };
    title: string;
    requestId?: string;
    messagingOrigin?: MessagingJobOrigin;
    /**
     * A message to another project's project chat. Tracked even while general
     * remote result return is off, and from any chat (not only Sentinel).
     */
    purpose?: 'project-message';
}
export interface UnavailableRemoteResult {
    status: 'unavailable';
    code: 'unsupported' | 'unavailable';
    reason: string;
}
/** The delegation protocol's HTTP status for each Connect refusal; an older server without the RPCs reads as unsupported. */
const HTTP_STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400, [Code.PermissionDenied]: 403, [Code.NotFound]: 404, [Code.Unimplemented]: 404,
};

class RemoteResultHttpError extends Error {
    constructor(readonly status: number) { super('Remote receipt unavailable'); }
}

/**
 * Sender-only transport: the origin submits admission, then polls the destination's
 * receipt. The destination never calls back. Polling never replays execution.
 */
export class RemoteDelegationReturn {
    private timer?: ReturnType<typeof setInterval>;
    private pending: Promise<void> = Promise.resolve();
    private recovering = false;
    private readonly abort = new AbortController();

    constructor(private readonly deps: {
        requests: RemoteDelegationRequestStore;
        jobs: DelegatedJobStore;
        store: Pick<ProcessStore, 'getProcess' | 'getWorkspaces'>;
        remotes: RemoteServerSource;
        enabled: () => boolean;
        onResult: (job: DelegatedJob) => Promise<void>;
        fetchImpl?: typeof fetch;
        timeoutMs?: number;
    }) {}

    start(): void {
        this.timer ??= setInterval(() => {
            void this.recover().catch(() => console.error('[remote-delegation-return] Recovery is unavailable.'));
        }, 5_000);
        this.timer.unref();
    }

    dispose(): void {
        clearInterval(this.timer);
        this.abort.abort();
    }

    async dispatch(serverId: string, execution: RemoteDelegationIntent, origin: RemoteResultOrigin, expectedIdentity?: string) {
        const diagnostic = { phase: 'journal' };
        try { return await this.dispatchRequest(serverId, execution, origin, diagnostic, expectedIdentity); }
        catch (error) {
            if (error instanceof RemoteChatAdmissionError) throw error;
            this.diagnose(error instanceof RemoteDelegationNotStartedError ? error.phase : diagnostic.phase, origin,
                error instanceof RemoteDelegationNotStartedError ? error.issues : []);
            if (error instanceof RemoteDelegationNotStartedError) {
                throw new RemoteChatAdmissionError(error.message, 'not-started');
            }
            throw new RemoteChatAdmissionError('Remote tracking could not be reconciled. Inspect the destination and origin journal before retrying; no automatic work retry will be made.', 'uncertain');
        }
    }

    private diagnose(phase: string, origin: RemoteResultOrigin, issues: { path: string; code: string }[] = []): void {
        getServerLogger().warn({
            category: 'remote-delegation-admission', phase,
            correlationId: createHash('sha256').update(JSON.stringify([
                origin.parent.workspaceId, origin.parent.processId, origin.requestId,
            ])).digest('hex').slice(0, 16),
            issues,
        }, 'Remote delegation admission could not be completed');
    }

    private async dispatchRequest(serverId: string, execution: RemoteDelegationIntent, origin: RemoteResultOrigin,
        diagnostic: { phase: string }, expectedIdentity?: string) {
        const existing = origin.requestId
            ? this.deps.requests.list(origin.parent.workspaceId).find(row => row.requestId === origin.requestId) : undefined;
        const projectMessage = (existing ?? origin).purpose === 'project-message';
        if (!existing && !projectMessage && !this.deps.enabled()) return undefined;
        diagnostic.phase = 'validation';
        const parent = await this.deps.store.getProcess(origin.parent.processId, origin.parent.workspaceId);
        if (parent?.id !== origin.parent.processId || parent.type !== 'chat' || parent.archived
            || parent.metadata?.workspaceId !== origin.parent.workspaceId) {
            throw new RemoteChatAdmissionError(existing
                ? 'Originating conversation is unavailable. Inspect the recorded remote work; it will not be repeated.'
                : 'Originating conversation is unavailable. No remote work was sent.', existing ? 'uncertain' : 'not-started');
        }
        if (!projectMessage && parent.metadata.mode !== 'sentinel') {
            if (existing) throw new RemoteChatAdmissionError('Originating Sentinel changed; inspect existing work, which will not be repeated.', 'uncertain');
            return undefined;
        }
        const remote = this.deps.remotes.list().find(row => row.id === serverId);
        if (existing) {
            const { digest } = captureRemoteDelegationIntent(execution);
            if (existing.parent.processId !== origin.parent.processId || existing.intentDigest !== digest
                || (expectedIdentity && existing.destination.serverIdentity !== expectedIdentity)) {
                throw new RemoteChatAdmissionError('Remote request identity cannot be reassigned. Inspect existing work; it will not be repeated.', 'uncertain');
            }
            if (existing.admission.state === 'reserved' || existing.admission.state === 'rejected') {
                throw new RemoteChatAdmissionError(existing.admission.state === 'reserved'
                    ? 'Origin stopped before dispatch; no remote work was sent.'
                    : existing.admission.reason, existing.admission.state === 'reserved' ? 'not-started' : 'rejected');
            }
            diagnostic.phase = 'receipt';
            try {
                const job = await this.receive(existing, await this.request(existing.destination.serverIdentity,
                    existing.destination.serverId, 'receipt', this.claim(existing)));
                if (!job) throw new Error('Admission is uncertain');
                return this.tracked(existing, job.child);
            } catch {
                this.diagnose('receipt', origin);
                if (existing.admission.state === 'accepted') {
                    return this.tracked(existing, existing.admission.child, 'Execution was admitted; result delivery recovery is pending. Do not repeat the work.');
                }
                throw new RemoteChatAdmissionError('Remote receipt recovery is pending; existing work will not be repeated.', 'uncertain');
            }
        }
        if (expectedIdentity && remote?.serverIdentity !== expectedIdentity) {
            throw new RemoteChatAdmissionError('Remote owning server changed. No work was sent.', 'not-started');
        }
        if (!remote?.serverIdentity) return { unavailable: {
            status: 'unavailable' as const, code: 'unavailable' as const, reason: 'Authenticated destination identity is unavailable; automatic result return is unavailable.',
        } };
        let supported: unknown;
        try { supported = await this.request(remote.serverIdentity, serverId, 'capabilities'); }
        catch (error) { return { unavailable: {
            status: 'unavailable' as const, code: error instanceof RemoteResultHttpError && error.status === 404 ? 'unsupported' as const : 'unavailable' as const,
            reason: error instanceof RemoteResultHttpError && error.status === 404
                ? 'Destination does not support authenticated remote result return. Inspect openLink for its outcome.'
                : 'Compatible authenticated remote result support could not be verified; automatic result return is unavailable.',
        } }; }
        // Older destinations verify origins by calling back; only sender-polling peers qualify.
        if (!supported || typeof supported !== 'object' || !('version' in supported) || supported.version !== 1
            || !('results' in supported) || supported.results !== true
            || !('senderPolling' in supported) || supported.senderPolling !== true
            || !('serverIdentity' in supported) || supported.serverIdentity !== remote.serverIdentity) return { unavailable: {
                status: 'unavailable' as const, code: 'unsupported' as const, reason: 'Destination does not support sender-polling remote result return; upgrade the destination server. Inspect openLink for its outcome.',
            } };
        if (this.deps.remotes.list().find(row => row.id === serverId)?.serverIdentity !== remote.serverIdentity) {
            throw new RemoteChatAdmissionError('Remote owning server changed. No work was sent.', 'not-started');
        }
        const currentParent = await this.deps.store.getProcess(origin.parent.processId, origin.parent.workspaceId);
        if (currentParent?.id !== origin.parent.processId || currentParent.archived || currentParent.type !== 'chat'
            || currentParent.metadata?.workspaceId !== origin.parent.workspaceId
            || (!projectMessage && currentParent.metadata.mode !== 'sentinel')) {
            throw new RemoteChatAdmissionError('Originating Sentinel changed before admission. No remote work was sent.', 'not-started');
        }
        let captured: ReturnType<typeof captureRemoteDelegationIntent>;
        try { captured = captureRemoteDelegationIntent(execution); }
        catch (error) {
            // Recheck after preflight awaits: an earlier or concurrent claim wins.
            const rows = this.deps.requests.list(origin.parent.workspaceId);
            if (rows.some(row => row.requestId === origin.requestId)) throw error;
            throw new RemoteDelegationNotStartedError('validation', error);
        }
        const { intent, digest } = captured;
        diagnostic.phase = 'reservation';
        const { request, execute: claimed } = this.deps.requests.reserveDispatch({
            ...origin, destination: { serverId, serverIdentity: remote.serverIdentity, workspaceId: intent.workspaceId },
            kind: intent.kind, intentDigest: digest,
            ...(intent.targetProcessId ? { targetProcessId: intent.targetProcessId } : {}),
        });
        diagnostic.phase = claimed ? 'execution' : 'receipt';
        try {
            const response = await this.request(request.destination.serverIdentity, serverId,
                claimed ? 'admit' : 'receipt',
                claimed ? { claim: this.claim(request), intent } : this.claim(request));
            diagnostic.phase = 'receipt';
            const job = await this.receive(request, response);
            if (!job) throw new Error('Remote admission has not been confirmed');
            return this.tracked(request, job.child);
        } catch (error) {
            this.diagnose(diagnostic.phase, origin);
            // Only the first claimed POST can prove non-admission: the destination refuses
            // with 400 before any durable claim, and no earlier send of this request exists.
            if (claimed && error instanceof RemoteResultHttpError && error.status === 400) {
                const reason = 'Remote destination refused the admission before execution; no work was started.';
                this.deps.requests.settleDispatch(request.parent.workspaceId, request.requestId, 'rejected', reason);
                throw new RemoteChatAdmissionError(reason, 'rejected');
            }
            const current = this.deps.requests.list(request.parent.workspaceId).find(row => row.requestId === request.requestId)!;
            if (current.admission.state !== 'rejected') this.deps.requests.settleDispatch(request.parent.workspaceId, request.requestId,
                'uncertain', 'Remote admission is uncertain; receipt recovery will not repeat execution.');
            try {
                this.deps.requests.recordTransfer(request.parent.workspaceId, request.requestId, 'Remote receipt is unavailable; recovery is pending.');
            } catch (transferError) {
                if (current.admission.state !== 'accepted') throw transferError;
                this.diagnose('receipt', origin);
            }
            if (current.admission.state === 'accepted') {
                return this.tracked(current, current.admission.child, 'Execution was admitted; result delivery recovery is pending. Do not repeat the work.');
            }
            if (error instanceof RemoteChatAdmissionError) throw error;
            throw new RemoteChatAdmissionError('Remote admission is uncertain. Automatic receipt recovery is pending; do not send duplicate work.', 'uncertain');
        }

    }

    private tracked(request: RemoteDelegationRequest, child: { processId: string; sessionId?: string }, reason?: string) {
        return { serverIdentity: request.destination.serverIdentity, ...child, turnIndex: -1,
            resultDelivery: { status: 'tracked' as const, jobId: `remote:${request.requestId}`,
                remote: { serverIdentity: request.destination.serverIdentity, requestId: request.requestId },
                ...(reason ? { reason } : {}) } };
    }

    recover(force = false): Promise<void> {
        if (this.recovering) return this.pending;
        this.recovering = true;
        const work = this.pending.catch(() => {}).then(async () => {
            // Disposal can close the process store before queued recovery runs.
            if (this.abort.signal.aborted) return;
            for (const workspace of await this.deps.store.getWorkspaces()) {
                if (this.abort.signal.aborted) return;
                let requests: RemoteDelegationRequest[];
                try { requests = this.deps.requests.list(workspace.id); }
                catch {
                    console.error('[remote-delegation-return] Could not read workspace requests.');
                    continue;
                }
                for (const request of requests) {
                    if (request.admission.state === 'reserved') {
                        try { this.deps.requests.rejectReserved(workspace.id, request.requestId); }
                        catch { console.error('[remote-delegation-return] Could not settle interrupted reservation.'); }
                        continue;
                    }
                    if (!request.proofToken || request.admission.state === 'rejected') continue;
                    if (!force && (request.transfer?.nextAttemptAt ?? 0) > Date.now()) continue;
                    let job: DelegatedJob | undefined;
                    try {
                        job = request.admission.state === 'accepted'
                            ? this.deps.requests.accept(workspace.id, {
                                requestId: request.requestId, originServerIdentity: request.originServerIdentity,
                                serverIdentity: request.destination.serverIdentity, workspaceId: request.destination.workspaceId,
                                intentDigest: request.intentDigest, kind: request.kind, child: request.admission.child,
                            }) : undefined;
                        if (job?.terminal && !['pending', 'queued'].includes(job.terminal.delivery.state)) continue;
                        if (!job?.terminal) {
                            job = await this.receive(request, await this.request(request.destination.serverIdentity,
                                request.destination.serverId, 'receipt', this.claim(request)));
                        } else await this.deps.onResult(job);
                        this.deps.requests.recordTransfer(workspace.id, request.requestId);
                    } catch {
                        if (this.abort.signal.aborted) return;
                        const reason = 'Remote result delivery is unavailable; receipt polling will retry.';
                        try {
                            this.deps.requests.recordTransfer(workspace.id, request.requestId, reason);
                            const current = job ?? this.deps.jobs.list(workspace.id).find(row => row.remote?.requestId === request.requestId);
                            if (current && !current.terminal) {
                                this.deps.jobs.updateRemoteDelivery(workspace.id, current.id, { state: 'failed', reason });
                            }
                        } catch { console.error('[remote-delegation-return] Could not persist delivery failure.'); }
                    }
                }
            }
        });
        this.pending = work.finally(() => { this.recovering = false; });
        return this.pending;
    }

    private claim(request: RemoteDelegationRequest): RemoteDelegationClaim {
        if (!request.proofToken) throw new Error('Remote reservation has no proof credential');
        return { version: 1, requestId: request.requestId, originServerIdentity: request.originServerIdentity,
            parent: request.parent, destination: { serverIdentity: request.destination.serverIdentity, workspaceId: request.destination.workspaceId },
            kind: request.kind, targetProcessId: request.targetProcessId, intentDigest: request.intentDigest, proofToken: request.proofToken };
    }

    private current(job: DelegatedJob): DelegatedJob {
        return this.deps.jobs.list(job.parent.workspaceId).find(row => row.id === job.id)!;
    }

    private async receive(request: RemoteDelegationRequest, input: unknown): Promise<DelegatedJob | undefined> {
        const receipt = receiptSchema.parse(input);
        if (!sameRemoteDelegationBinding(this.claim(request), receipt)) throw new Error('Remote receipt owner mismatch');
        if (receipt.admission.state === 'rejected') {
            this.deps.requests.settleDispatch(request.parent.workspaceId, request.requestId, 'rejected', 'Remote work was rejected before execution.');
            throw new RemoteChatAdmissionError('Remote work was rejected before execution.', 'rejected');
        }
        if (receipt.admission.state !== 'accepted') return undefined;
        const job = this.deps.requests.accept(request.parent.workspaceId, {
            ...receipt, serverIdentity: receipt.destination.serverIdentity, workspaceId: receipt.destination.workspaceId,
            child: receipt.admission.child,
        });
        if (receipt.terminal) {
            const result = receipt.terminal.result;
            const expected = `remote:${JSON.stringify([request.originServerIdentity, request.parent.workspaceId, request.requestId])}:terminal`;
            if (result.terminalEventId !== expected || (result.outcome === 'capped' && request.kind !== 'ralph')) {
                throw new Error('Remote terminal identity mismatch');
            }
            const chat = buildDashboardChatReference(request.destination.serverIdentity, request.destination.workspaceId, job.child.processId);
            // Links are data, not callback destinations. Only exact owner-qualified references cross servers.
            if (result.links.some(link => {
                const reference = parseDashboardChatReference(link);
                return !reference || reference.serverIdentity !== request.destination.serverIdentity
                    || (request.kind !== 'ralph' && (reference.workspaceId !== request.destination.workspaceId
                        || reference.processId !== job.child.processId));
            })) {
                throw new Error('Remote result contains an unqualified link');
            }
            this.deps.jobs.recordResult(job.parent.workspaceId, job.id, { ...result, links: [...new Set([chat, ...result.links])].slice(0, 20) });
            this.deps.jobs.updateRemoteDelivery(job.parent.workspaceId, job.id, { state: 'received' });
            try { await this.deps.onResult(this.current(job)); }
            catch { console.error('[remote-delegation-return] Result persisted; assessment admission will retry.'); }
        } else {
            this.deps.jobs.updateRemoteDelivery(job.parent.workspaceId, job.id, { state: 'pending' });
        }
        return this.current(job);
    }

    /**
     * One call to the destination's ServerService delegation RPCs, between two
     * identity checks (GetServer), over the registered connection it was
     * started on: a changed connection, an oversized answer or the abort
     * signal ends it. A refusal throws {@link RemoteResultHttpError} with the
     * protocol's status (400 nothing admitted, 403 foreign owner, 404
     * unsupported or no receipt, 503 anything else).
     */
    private async request(identity: string, hint: string, op: 'capabilities' | 'admit' | 'receipt', body?: unknown): Promise<unknown> {
        const source = this.deps.remotes.list().find(row => row.id === hint && row.serverIdentity === identity && row.effectiveUrl)
            ?? this.deps.remotes.list().find(row => row.serverIdentity === identity && row.effectiveUrl);
        if (!source) throw new Error('Registered remote owner unavailable');
        const target = { ...source };
        const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(this.deps.timeoutMs ?? 15_000)]);
        const current = () => {
            signal.throwIfAborted();
            const row = this.deps.remotes.list().find(row => row.id === target.id);
            if (!row || row.effectiveUrl !== target.effectiveUrl || row.serverIdentity !== identity
                || row.updatedAt !== target.updatedAt || row.kind !== target.kind) throw new Error('Remote connection changed');
        };
        /** The first guard failure inside a fetch; Connect would otherwise wrap it. */
        let guardFailure: unknown;
        const guardedFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            try {
                current();
                const response = await (this.deps.fetchImpl ?? fetch)(input, { ...init, signal, redirect: 'error', credentials: 'omit' });
                current();
                const reader = response.body?.getReader();
                if (!reader) throw new Error('Remote response unavailable');
                const chunks: Uint8Array[] = [];
                let size = 0;
                const cancel = () => { void reader.cancel().catch(() => {}); };
                signal.addEventListener('abort', cancel, { once: true });
                try {
                    for (;;) {
                        const { done, value } = await reader.read();
                        current();
                        if (done) break;
                        size += value.byteLength;
                        if (size > 262_144) throw new Error('Remote receipt exceeds limit');
                        chunks.push(value);
                    }
                } finally {
                    signal.removeEventListener('abort', cancel);
                    void reader.cancel().catch(() => {});
                    reader.releaseLock();
                }
                return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
            } catch (error) {
                guardFailure ??= error;
                throw error;
            }
        };
        const rpc = createCocClient(ServerService, createCocTransport({ baseUrl: target.effectiveUrl!, fetch: guardedFetch as typeof fetch }));
        const call = async <T>(work: () => Promise<T>): Promise<T> => {
            try {
                return await work();
            } catch (error) {
                if (guardFailure !== undefined) throw guardFailure;
                if (error instanceof ConnectError) throw new RemoteResultHttpError(HTTP_STATUS[error.code] ?? 503);
                throw error;
            }
        };
        const health = async () => {
            const { server } = await call(() => rpc.getServer({}, { signal }));
            z.literal(identity).parse(server?.identity);
        };
        const receipt = (json: string) => JSON.parse(json) as unknown;
        let cancel!: () => void;
        const cancelled = new Promise<never>((_, reject) => {
            cancel = () => reject(signal.reason);
            signal.addEventListener('abort', cancel, { once: true });
        });
        try {
            return await Promise.race([cancelled, (async () => {
                await health();
                let result: unknown;
                if (op === 'capabilities') {
                    const { server } = await call(() => rpc.getServer({}, { signal }));
                    if (!server?.delegation) {throw new RemoteResultHttpError(404);}
                    result = server.delegation;
                } else if (op === 'admit') {
                    const { claim, intent } = body as { claim: unknown; intent: unknown };
                    result = receipt((await call(() => rpc.admitDelegation({ claimJson: JSON.stringify(claim), intentJson: JSON.stringify(intent) }, { signal }))).receiptJson);
                } else {
                    result = receipt((await call(() => rpc.getDelegationReceipt({ claimJson: JSON.stringify(body) }, { signal }))).receiptJson);
                }
                await health();
                current();
                return result;
            })()]);
        } finally { signal.removeEventListener('abort', cancel); }
    }
}
