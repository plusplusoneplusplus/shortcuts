import { z } from 'zod';
import { RemoteDelegationRefusedError, remoteDelegationClaimSchema } from './remote-delegation-auth';
import { captureRemoteDelegationIntent, RemoteDelegationAdmissionService } from './remote-delegation-admission';
import {
    RemoteDelegationReceiptOwnerError, type RemoteDelegationAdmissionStore, type RemoteDelegationAdmission,
} from './remote-delegation-admission-store';
import { emitDeliveryEvents, RemoteFollowUpRejectedError, type ProcessMessageDeliveryService } from '../processes/process-message-delivery-service';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { remoteChatLaunchBody, remoteRalphLaunchBody } from './remote-delegation-launch';
import type { RemoteDelegationDispatch, RemoteDelegationFindChild } from './remote-delegation-admission';

const followUpBody = z.object({
    content: z.string().min(1).refine(value => !!value.trim()),
    mode: z.enum(['ask', 'autopilot', 'plan']).optional(),
    model: z.string().min(1).max(512).optional(),
    reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),
}).strict();

/** Wire receipt omits the destination's private execution ID and storage metadata. */
function publicReceipt(row: RemoteDelegationAdmission) {
    return { version: row.version, requestId: row.requestId, originServerIdentity: row.originServerIdentity,
        parent: row.parent, destination: row.destination, kind: row.kind, targetProcessId: row.targetProcessId,
        intentDigest: row.intentDigest, admission: row.admission, ...(row.terminal ? { terminal: row.terminal } : {}) };
}

/**
 * A refusal with the HTTP status the delegation protocol gives it: 400 proves
 * this request admitted nothing, 403 a foreign owner (admitted nothing for this
 * caller), 404 no receipt or no capability, 503 unknown (reconcile first).
 */
export class RemoteDelegationRequestError extends Error {
    constructor(readonly status: 400 | 403 | 404 | 503, message: string) { super(message); }
}

function admissionFailure(error: unknown, unavailable: string): RemoteDelegationRequestError {
    if (error instanceof RemoteDelegationRefusedError) return new RemoteDelegationRequestError(400, 'Remote admission was refused before execution; no work was started.');
    if (error instanceof RemoteDelegationReceiptOwnerError) return new RemoteDelegationRequestError(403, 'Remote admission is unavailable for this request.');
    return new RemoteDelegationRequestError(503, unavailable);
}

/** Largest admission request (claim + intent JSON) and receipt claim accepted. */
const MAX_ADMISSION_BYTES = 1_065_000;
const MAX_RECEIPT_CLAIM_BYTES = 16_384;

export interface RemoteDelegationOps {
    /** Undefined when this server can't return results (the capability is not advertised). */
    capabilities(): { version: 1; results: true; senderPolling: true; serverIdentity: string } | undefined;
    /** Admit a launch, Ralph run or follow-up from its claim and intent JSON; answers the public receipt. */
    admit(claimJson: string, intentJson: string): Promise<unknown>;
    /** Read an admitted request's receipt again. */
    receipt(claimJson: string): Promise<unknown>;
}

/**
 * Sender-polling admission: the destination never registers, connects to or calls the
 * origin. No capability is advertised until the complete result lifecycle is composed.
 * Served as Server.delegation (ServerService.GetServer) / AdmitDelegation / GetDelegationReceipt.
 */
export function createRemoteDelegationOps(options: {
    admissions: RemoteDelegationAdmissionStore;
    delivery: ProcessMessageDeliveryService; store: ProcessStore;
    launch?: { dispatch: RemoteDelegationDispatch; findChild: RemoteDelegationFindChild };
    results?: { ready: Promise<void>; capture: () => Promise<void> };
}): RemoteDelegationOps {
    const gateway = new RemoteDelegationAdmissionService(options.admissions);
    const capture = async () => {
        try { await options.results?.capture(); }
        catch { console.error('[remote-delegation-results] Could not capture admitted result.'); }
    };
    const parseJson = (json: string, limit: number): unknown => {
        if (Buffer.byteLength(json, 'utf8') > limit) throw new Error('too large');
        return JSON.parse(json) as unknown;
    };
    const followUp = async (claim: z.infer<typeof remoteDelegationClaimSchema>, intent: unknown) => gateway.admit(claim, intent, async ({ binding, intent, executionId }) => {
        try {
            const result = await options.delivery.deliverRemoteFollowUpOnce(
                binding.destination.workspaceId, binding.targetProcessId!, executionId, followUpBody.parse(intent.body));
            // Events cannot roll back durable admission or cause another send.
            try { emitDeliveryEvents(options.store, binding.targetProcessId!, result.events); } catch { /* persisted receipt wins */ }
            return { state: 'accepted', child: { processId: binding.targetProcessId! } };
        } catch (error) {
            if (error instanceof RemoteFollowUpRejectedError) return { state: 'rejected' };
            throw error;
        }
    });

    return {
        capabilities: () => (options.results && options.launch
            ? { version: 1, results: true, senderPolling: true, serverIdentity: options.admissions.serverIdentity }
            : undefined),

        async admit(claimJson, intentJson) {
            let claim: z.infer<typeof remoteDelegationClaimSchema>;
            let intent: unknown;
            let kind: 'launch' | 'ralph' | 'follow-up';
            try {
                if (Buffer.byteLength(claimJson, 'utf8') + Buffer.byteLength(intentJson, 'utf8') > MAX_ADMISSION_BYTES) throw new Error('too large');
                claim = remoteDelegationClaimSchema.parse(parseJson(claimJson, MAX_ADMISSION_BYTES));
                intent = parseJson(intentJson, MAX_ADMISSION_BYTES);
                const captured = captureRemoteDelegationIntent(intent).intent;
                kind = captured.kind;
                if (claim.kind !== kind) throw new Error();
                if (kind === 'follow-up') followUpBody.parse(captured.body);
                else {
                    if (!options.launch) throw new Error();
                    (kind === 'launch' ? remoteChatLaunchBody : remoteRalphLaunchBody).parse(captured.body);
                }
            } catch {
                throw new RemoteDelegationRequestError(400, kind! === 'follow-up' ? 'Invalid remote follow-up admission.' : 'Invalid remote launch admission.');
            }
            try {
                await options.results?.ready;
                const receipt = kind === 'follow-up' ? await followUp(claim, intent) : await gateway.admit(claim, intent, options.launch!.dispatch);
                await capture();
                return publicReceipt(options.admissions.get(receipt) ?? receipt);
            } catch (error) {
                throw admissionFailure(error, kind === 'follow-up'
                    ? 'Remote follow-up admission is unavailable; reconcile before any further action.'
                    : 'Remote launch admission is unavailable; reconcile before any further action.');
            }
        },

        async receipt(claimJson) {
            let claim: z.infer<typeof remoteDelegationClaimSchema>;
            try {
                claim = remoteDelegationClaimSchema.parse(parseJson(claimJson, MAX_RECEIPT_CLAIM_BYTES));
                if (claim.kind !== 'follow-up' && !options.launch) throw new Error();
            } catch { throw new RemoteDelegationRequestError(400, 'Invalid remote admission receipt request.'); }
            let receipt: RemoteDelegationAdmission | undefined;
            try {
                await options.results?.ready;
                receipt = await gateway.reconcile(claim, async row => {
                    if (row.kind !== 'follow-up') return options.launch!.findChild(row);
                    const found = await options.delivery.findRemoteFollowUpReceipt(
                        row.destination.workspaceId, row.targetProcessId!, row.executionId);
                    return found ? { processId: row.targetProcessId! } : undefined;
                });
            } catch (error) {
                if (error instanceof RemoteDelegationRefusedError) throw new RemoteDelegationRequestError(400, 'Invalid remote admission receipt request.');
                throw new RemoteDelegationRequestError(503, 'Remote admission receipt is unavailable.');
            }
            if (!receipt) throw new RemoteDelegationRequestError(404, 'Remote admission receipt is unavailable.');
            await capture();
            return publicReceipt(options.admissions.get(receipt) ?? receipt);
        },
    };
}
