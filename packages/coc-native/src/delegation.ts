/**
 * Work one chat hands to another, on this server or a remote one, natively
 * (`rust/core/src/delegation`): the shapes and transitions of a workspace's
 * job ledger, the origin's request journal and the destination's admission
 * journal, and the claims and receipts two servers exchange. coc reads and
 * writes the files, makes the ids, the secrets and the times, and calls the
 * other server.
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

// ---------------------------------------------------------------- job ledger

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

export interface DelegatedJobRemoteDelivery {
    state: 'pending' | 'failed' | 'received';
    reason?: string;
}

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
        delivery?: DelegatedJobRemoteDelivery;
    };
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

export function setDelegatedRemoteDelivery(
    ledger: DelegatedJobLedger, jobId: string, delivery: DelegatedJobRemoteDelivery,
): DelegatedJobStep<undefined> {
    return run({ op: 'jobs.remoteDelivery', ...ledger, jobId, delivery });
}

/** False when the result is no longer in the expected state. */
export function moveDelegatedDelivery(
    ledger: DelegatedJobLedger,
    input: { jobId: string; expected: DelegatedJobDelivery['state']; next: DelegatedJobDelivery; boundary?: 'grill' },
): DelegatedJobStep<boolean> {
    return run({ op: 'jobs.delivery', ...ledger, ...input });
}

// ---------------------------------------------------------------- request journal

/** The chat (and the Ralph session) that does the work. */
export interface RemoteDelegationChild {
    processId: string;
    sessionId?: string;
}

export interface RemoteDelegationRequest {
    requestId: string;
    originServerIdentity: string;
    parent: { workspaceId: string; processId: string };
    destination: { serverId: string; serverIdentity: string; workspaceId: string };
    kind: DelegationKind;
    targetProcessId?: string;
    /** SHA-256 of the exact execution request; prompt text is not stored here. */
    intentDigest: string;
    /**
     * Private per-request receipt secret, sent only in POST bodies to the destination,
     * which binds its digest at first claim. Absent on historical rows: never polled.
     */
    proofToken?: string;
    title: string;
    /** A message to another project's project chat: its reply comes back as a "Result from" row. */
    purpose?: 'project-message';
    messagingOrigin?: DelegatedJobMessagingOrigin;
    createdAt: string;
    admission:
        | { state: 'reserved' }
        | { state: 'dispatching' }
        | { state: 'uncertain'; reason: string }
        | { state: 'rejected'; reason: string }
        | { state: 'accepted'; child: RemoteDelegationChild };
    transfer?: { attempts: number; nextAttemptAt: number; error?: string };
}

export type RemoteDelegationReservation = Omit<RemoteDelegationRequest,
    'requestId' | 'originServerIdentity' | 'createdAt' | 'admission' | 'proofToken' | 'transfer'> & { requestId?: string };

/** A workspace's saved request journal; `raw` is undefined when there is no file. */
export interface RemoteRequestJournal {
    workspaceId: string;
    raw: string | undefined;
    serverIdentity: string;
}

/** Rows to save, when the step changed them. */
interface RequestRows {
    rows?: RemoteDelegationRequest[];
}

/** The journal's requests; throws when any row is damaged, foreign or repeated. */
export function readRemoteRequests(journal: RemoteRequestJournal): RemoteDelegationRequest[] {
    return run({ op: 'requests.list', ...journal });
}

/** A new request comes with `rows`, a known one without; `invalid` proves nothing was reserved. */
export function reserveRemoteRequest(
    journal: RemoteRequestJournal,
    input: { input: RemoteDelegationReservation; requestId: string; proofToken: string; dispatch: boolean; now: string },
): (RequestRows & { request: RemoteDelegationRequest; invalid?: undefined }) | { invalid: DelegationShapeError } {
    const answer = run<RequestRows & { request: RemoteDelegationRequest; invalid?: { issues: DelegationIssue[] } }>(
        { op: 'requests.reserve', ...journal, ...input });
    return answer.invalid ? { invalid: new DelegationShapeError(answer.invalid.issues) } : { ...answer, invalid: undefined };
}

export function rejectReservedRemoteRequest(journal: RemoteRequestJournal, requestId: string): RequestRows {
    return run({ op: 'requests.rejectReserved', ...journal, requestId });
}

/** `rows` mean the request may be sent, this once. */
export function beginRemoteDispatch(journal: RemoteRequestJournal, requestId: string): RequestRows {
    return run({ op: 'requests.beginDispatch', ...journal, requestId });
}

export function settleRemoteRequest(
    journal: RemoteRequestJournal, input: { requestId: string; state: 'uncertain' | 'rejected'; reason: string },
): RequestRows {
    return run({ op: 'requests.settle', ...journal, ...input });
}

/** What the destination answered for a request it accepted. */
export interface RemoteAcceptedReceipt {
    requestId: string;
    originServerIdentity: string;
    serverIdentity: string;
    workspaceId: string;
    intentDigest: string;
    kind: DelegationKind;
    child: RemoteDelegationChild;
}

/** Answers the job to register, also when the request was accepted before. */
export function acceptRemoteRequest(
    journal: RemoteRequestJournal, receipt: RemoteAcceptedReceipt,
): RequestRows & { job: DelegatedJobRegistration } {
    return run({ op: 'requests.accept', ...journal, receipt });
}

/** The jobs of every accepted request. */
export function acceptedRemoteJobs(journal: RemoteRequestJournal): DelegatedJobRegistration[] {
    return run({ op: 'requests.accepted', ...journal });
}

/** Counts a try and sets when the next one is due. */
export function recordRemoteTransfer(
    journal: RemoteRequestJournal, input: { requestId: string; error?: string; nowMs: number },
): RequestRows {
    return run({ op: 'requests.recordTransfer', ...journal, ...input });
}

// ---------------------------------------------------------------- claims and receipts

export interface RemoteDelegationBinding {
    version: 1;
    requestId: string;
    originServerIdentity: string;
    parent: { workspaceId: string; processId: string };
    destination: { serverIdentity: string; workspaceId: string };
    kind: DelegationKind;
    targetProcessId?: string;
    intentDigest: string;
}

/** Private per-request receipt secret: POST bodies only, never tool replies, query strings or logs. */
export interface RemoteDelegationClaim extends RemoteDelegationBinding {
    proofToken: string;
}

interface RemoteTerminal {
    result: DelegatedJobResult;
    recordedAt: string;
}

/** The receipt a destination answers. */
export interface RemoteDelegationReceipt extends RemoteDelegationBinding {
    admission: { state: 'accepted'; child: RemoteDelegationChild } | { state: 'dispatching' | 'uncertain' | 'rejected' };
    terminal?: RemoteTerminal;
}

/** A claim's shape, whoever it is for. */
export function parseRemoteClaim(claim: unknown): RemoteDelegationClaim {
    return run({ op: 'claims.parse', claim });
}

/** A claim for this server from another one. */
export function admitRemoteClaim(claim: unknown, serverIdentity: string): RemoteDelegationClaim {
    return run({ op: 'claims.admit', claim, serverIdentity });
}

/** Compares explicit fields, so JSON property order cannot change correlation. */
export function sameRemoteDelegationBinding(a: RemoteDelegationBinding, b: RemoteDelegationBinding): boolean {
    return run({ op: 'claims.same', a, b });
}

/** The receipt answered to `claim`; throws when it is about another request. */
export function parseRemoteReceipt(receipt: unknown, claim: RemoteDelegationClaim): RemoteDelegationReceipt {
    return run({ op: 'claims.receipt', receipt, claim });
}

/** Store only a digest; the private secret itself never persists at the destination. */
export function remoteDelegationTokenDigest(token: string): string {
    return run({ op: 'claims.tokenDigest', token });
}

/** Constant-time ownership check. Rows without a digest (legacy reverse-proof receipts) never match. */
export function ownsRemoteDelegationReceipt(digest: string | undefined, token: string): boolean {
    return run({ op: 'claims.ownsReceipt', digest, token });
}

/** SHA-256 of an intent's canonical JSON text; throws when it is not an intent. */
export function remoteIntentDigest(canonical: string): string {
    return run({ op: 'claims.intentDigest', canonical });
}

interface RemoteLaunchAi {
    provider?: 'copilot' | 'claude' | 'codex' | 'freehand';
    autoProviderRouting?: boolean;
    config?: {
        model?: string;
        reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh';
        effortTier?: 'very-low' | 'low' | 'medium' | 'high';
    };
    title?: string;
}

/** The body each kind of remote work carries. */
export interface RemoteDelegationBodies {
    launch: RemoteLaunchAi & { content: string; mode?: 'ask' | 'autopilot'; priority?: 'high' | 'normal' | 'low' };
    ralph: RemoteLaunchAi & { goalSpec: string; entryPoint?: 'grill' | 'execute' };
    'follow-up': {
        content: string;
        mode?: 'ask' | 'autopilot' | 'plan';
        model?: string;
        reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh';
    };
}

export function parseRemoteDelegationBody<K extends DelegationKind>(kind: K, body: unknown): RemoteDelegationBodies[K] {
    return run({ op: 'claims.body', kind, body });
}

// ---------------------------------------------------------------- admission journal

export interface RemoteDelegationAdmission extends RemoteDelegationBinding {
    /** Destination-local task/relay identity, independent of colliding origin request IDs. */
    executionId: string;
    createdAt: string;
    admission: { state: 'dispatching' } | { state: 'uncertain' } | { state: 'rejected' } | { state: 'accepted'; child: RemoteDelegationChild };
    /** SHA-256 of the submitter's private secret. Legacy rows without it are never readable. */
    receiptTokenDigest?: string;
    terminal?: RemoteTerminal;
}

/** A workspace's saved admission journal; `raw` is undefined when there is no file. */
export interface RemoteAdmissionJournal {
    raw: string | undefined;
    serverIdentity: string;
}

interface AdmissionRows {
    rows?: RemoteDelegationAdmission[];
}

/** The journal's receipts; throws when any row is damaged, foreign or repeated. */
export function readRemoteAdmissions(journal: RemoteAdmissionJournal, workspaceId: string): RemoteDelegationAdmission[] {
    return run({ op: 'admissions.list', ...journal, workspaceId });
}

/** The workspace whose journal holds a request, once its binding (or whole claim) is valid. */
export function remoteAdmissionWorkspace(input: RemoteDelegationBinding, serverIdentity: string, claim = false): string {
    return run({ op: claim ? 'admissions.bindClaim' : 'admissions.bind', input, serverIdentity });
}

/** `rows` mean the work may run, this once; `foreign` that another submitter claimed it. */
export function claimRemoteAdmission(
    journal: RemoteAdmissionJournal, input: RemoteDelegationClaim, made: { executionId: string; now: string },
): AdmissionRows & ({ receipt: RemoteDelegationAdmission; foreign?: undefined } | { foreign: true }) {
    return run({ op: 'admissions.claim', ...journal, input, ...made });
}

/** Undefined for a missing, foreign or legacy row alike. */
export function ownedRemoteAdmission(journal: RemoteAdmissionJournal, input: RemoteDelegationClaim): RemoteDelegationAdmission | undefined {
    return run<{ receipt?: RemoteDelegationAdmission }>({ op: 'admissions.owned', ...journal, input }).receipt;
}

export function findRemoteAdmission(journal: RemoteAdmissionJournal, input: RemoteDelegationBinding): RemoteDelegationAdmission | undefined {
    return run<{ receipt?: RemoteDelegationAdmission }>({ op: 'admissions.get', ...journal, input }).receipt;
}

export function acceptRemoteAdmission(
    journal: RemoteAdmissionJournal, input: RemoteDelegationBinding, child: RemoteDelegationChild,
): AdmissionRows & { receipt: RemoteDelegationAdmission } {
    return run({ op: 'admissions.accept', ...journal, input, child });
}

export function settleRemoteAdmission(
    journal: RemoteAdmissionJournal, input: RemoteDelegationBinding, state: 'uncertain' | 'rejected',
): AdmissionRows & { receipt: RemoteDelegationAdmission } {
    return run({ op: 'admissions.settle', ...journal, input, state });
}

/** `rows` mean this result was the first. */
export function recordRemoteAdmissionResult(
    journal: RemoteAdmissionJournal, input: RemoteDelegationBinding, result: DelegatedJobResult, now: string,
): AdmissionRows {
    return run({ op: 'admissions.recordResult', ...journal, input, result, now });
}
