/**
 * Work one chat hands to another, on this server or a remote one, natively
 * (`rust/core/src/delegation`): the shapes and transitions of a workspace's
 * job ledger. coc reads and writes the rows, makes the ids and the times, and
 * talks to the other server.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeDelegationAddon {
    delegationRun: typeof Bindings.delegationRun;
}

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeDelegation(): NativeDelegationAddon {
    const addon = loadNativeAddon() as unknown as NativeDelegationAddon | null;
    if (typeof addon?.delegationRun === 'function') return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the delegation capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** One reason a value does not have its shape. It never quotes the value. */
export interface DelegationIssue {
    code: string;
    path: (string | number)[];
    message: string;
}

/** The input, or the saved rows, do not have their shape. */
export class DelegationShapeError extends Error {
    constructor(readonly issues: DelegationIssue[]) {
        super(JSON.stringify(issues, null, 2));
        this.name = 'DelegationShapeError';
    }
}

type Refused = { message: string } | { issues: DelegationIssue[] };

function run<T>(op: { op: string } & Record<string, unknown>): T {
    const answer = JSON.parse(loadNativeDelegation().delegationRun(JSON.stringify(op))) as { value?: T; refused?: Refused };
    if (answer.refused) {
        throw 'issues' in answer.refused ? new DelegationShapeError(answer.refused.issues) : new Error(answer.refused.message);
    }
    return answer.value as T;
}

export type DelegationKind = 'launch' | 'follow-up' | 'ralph';

/** The longest result summary the ledger keeps. */
export const MAX_RESULT_SUMMARY = 8_000;

export interface DelegatedJobResult {
    terminalEventId: string;
    outcome: 'completed' | 'failed' | 'cancelled' | 'capped';
    reason?: string;
    summary: string;
    links: string[];
}

export type DelegatedJobDelivery =
    | { state: 'pending' }
    | { state: 'queued'; receiptId: string }
    | { state: 'delivered'; receiptId: string }
    | { state: 'failed'; reason: string };

export interface DelegatedJobPullRequest {
    id: string;
    itemId: string;
    pr: { provider: 'github' | 'ado'; host: string; repoPath: string; number: number; url: string };
    recordedAt: string;
    outcomeWatchRequestedAt?: string;
    outcomeWatchError?: { message: string; permanent: boolean };
}

/** The message chat a job was asked from. */
export interface DelegatedJobMessagingOrigin {
    connector: 'whatsapp' | 'teams';
    chatKey: string;
    threadId?: string;
    desktopMirror?: { workspaceId: string; processId: string; requestId: string; bindingId: string };
}

export interface DelegatedJob {
    id: string;
    parent: { workspaceId: string; processId: string };
    child: {
        workspaceId: string;
        processId: string;
        /** Routes transport only; `remote` holds who owns the work. */
        serverId?: string;
        sessionId?: string;
        /** One request into an existing chat; absent when the whole job was handed off. */
        requestId?: string;
    };
    /** Durable ownership of work on another server. */
    remote?: {
        originServerIdentity: string;
        serverIdentity: string;
        requestId: string;
        kind: DelegationKind;
    };
    /** Another server's chat that gets the result: its server, and the job in that chat's workspace ledger. */
    replyTo?: { serverIdentity: string; workspaceId: string; jobId: string };
    title: string;
    /** A message one project's chat sent to another project's orchestrator; its reply returns as a "Result from" row. */
    kind?: 'project-message';
    messagingOrigin?: DelegatedJobMessagingOrigin;
    createdAt: string;
    terminal?: { result: DelegatedJobResult; delivery: DelegatedJobDelivery };
    grilling?: { result: DelegatedJobResult; delivery: DelegatedJobDelivery };
    boundary?: 'grill';
    pullRequests?: DelegatedJobPullRequest[];
}

export type DelegatedJobRegistration = Omit<DelegatedJob, 'createdAt' | 'terminal' | 'grilling' | 'boundary' | 'pullRequests'>;

/** A workspace's saved ledger; `saved` is undefined before its first job. */
export interface DelegatedJobLedger {
    workspaceId: string;
    saved: unknown;
    /** Where this server's identity is, read when the ledger holds remote work. */
    dataDir: string;
}

/** A step's answer; `rows` is the ledger to save, when it changed. */
export interface DelegatedJobStep<T> {
    value: T;
    rows?: DelegatedJob[];
}

/** One receipt in the ledger, by the job it belongs to. */
interface ReceiptRef {
    jobId: string;
    receiptId: string;
}

/** The ledger's jobs; throws when any row is damaged, foreign or repeated. */
export function readDelegatedJobs(ledger: DelegatedJobLedger): DelegatedJob[] {
    return run({ op: 'jobs.list', ...ledger });
}

export function registerDelegatedJob(
    ledger: DelegatedJobLedger, registration: DelegatedJobRegistration, now: string,
): DelegatedJobStep<DelegatedJob> {
    return run({ op: 'jobs.register', ...ledger, registration, now });
}

export function recordDelegatedPullRequest(
    ledger: DelegatedJobLedger,
    input: { jobId: string; itemId: string; url: string; watch: boolean; receiptId: string; now: string },
): DelegatedJobStep<DelegatedJobPullRequest> {
    return run({ op: 'jobs.recordPullRequest', ...ledger, ...input });
}

export function requestDelegatedOutcomeWatch(ledger: DelegatedJobLedger, receipt: ReceiptRef, now: string): DelegatedJobStep<undefined> {
    return run({ op: 'jobs.requestOutcomeWatch', ...ledger, ...receipt, now });
}

/** Sets, or without `error` clears, why a receipt's outcome is not watched. */
export function setDelegatedOutcomeWatchError(
    ledger: DelegatedJobLedger, receipt: ReceiptRef, error?: { message: string; permanent: boolean },
): DelegatedJobStep<undefined> {
    return run({ op: 'jobs.outcomeWatchError', ...ledger, ...receipt, error });
}

/** False when the job is unknown or already has a result. */
export function recordDelegatedResult(
    ledger: DelegatedJobLedger,
    input: { jobId: string; result: DelegatedJobResult; delivery: DelegatedJobDelivery; boundary?: 'grill' },
): DelegatedJobStep<boolean> {
    return run({ op: 'jobs.recordResult', ...ledger, ...input });
}

/** False when the result is no longer in the expected state. */
export function moveDelegatedDelivery(
    ledger: DelegatedJobLedger,
    input: { jobId: string; expected: DelegatedJobDelivery['state']; next: DelegatedJobDelivery; boundary?: 'grill' },
): DelegatedJobStep<boolean> {
    return run({ op: 'jobs.delivery', ...ledger, ...input });
}

/** What a job's result is delivered under: the same result is delivered once. */
export function delegatedReviewReceipt(job: DelegatedJob): string {
    return run({ op: 'replies.receipt', job });
}

/** The reply to a cross-project message, in the thread-result shape the dashboard shows as "Result from ‹project›". */
export function projectReplyPrompt(job: DelegatedJob, localServerIdentity: string): string {
    return run({ op: 'replies.prompt', job, serverIdentity: localServerIdentity });
}
