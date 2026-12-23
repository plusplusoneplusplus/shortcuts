import * as fs from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import type {
    DelegatedJob, RemoteAcceptedReceipt, RemoteDelegationRequest, RemoteDelegationReservation, RemoteRequestJournal,
} from '@plusplusoneplusplus/coc-native';
import {
    acceptedRemoteJobs, acceptRemoteRequest, beginRemoteDispatch, DelegationShapeError, readRemoteRequests, recordRemoteTransfer,
    rejectReservedRemoteRequest, reserveRemoteRequest, settleRemoteRequest,
} from '@plusplusoneplusplus/coc-native';
import { getRepoDataPath } from '../paths';
import { atomicWriteJsonUnique } from '../shared/fs-utils';
import type { DelegatedJobStore } from './delegated-job-store';

export type { RemoteDelegationRequest, RemoteDelegationReservation } from '@plusplusoneplusplus/coc-native';

export const REMOTE_DELEGATION_REQUESTS_FILE = 'remote-delegation-requests.json';

/** Only raised after a readable, owner-checked journal rules out an earlier claim. */
export class RemoteDelegationNotStartedError extends Error {
    readonly issues: { path: string; code: string }[];

    constructor(readonly phase: 'validation' | 'reservation', error?: unknown) {
        super(phase === 'validation'
            ? 'Remote request validation failed before dispatch. No remote work was sent.'
            : 'Remote request could not be reserved before dispatch. No remote work was sent.');
        const fields = new Set(['version', 'requestId', 'parent', 'destination', 'kind', 'targetProcessId',
            'intentDigest', 'title', 'messagingOrigin', 'workspaceId', 'body']);
        this.issues = error instanceof DelegationShapeError ? error.issues.map(issue => ({
            path: fields.has(String(issue.path[0])) ? String(issue.path[0]) : 'input', code: issue.code,
        })) : [];
    }
}

/**
 * Origin-owned admission journal, separate from terminal-result delivery.
 * The rules are native (coc-native's `delegation`); this reads and writes the file.
 * Persist a dispatch claim before I/O. A claimed request is reconciliation-only,
 * even if the process dies before sending: an absent reply never permits replay.
 * Identities and digests are correlation data; callers must verify receipt bindings.
 * The origin exposes no endpoint for this journal: only it calls the destination.
 */
export class RemoteDelegationRequestStore {
    constructor(private readonly dataDir: string, private readonly jobs: DelegatedJobStore) {}

    list(workspaceId: string): RemoteDelegationRequest[] {
        return readRemoteRequests(this.journal(workspaceId));
    }

    reserve(input: RemoteDelegationReservation): RemoteDelegationRequest {
        return this.reserveClaim(input, false).request;
    }

    /** Atomically publish a consumed dispatch claim before the only execution POST. */
    reserveDispatch(input: RemoteDelegationReservation): { request: RemoteDelegationRequest; execute: boolean } {
        return this.reserveClaim(input, true);
    }

    private reserveClaim(input: RemoteDelegationReservation, dispatch: boolean): { request: RemoteDelegationRequest; execute: boolean } {
        const { workspaceId } = input.parent;
        const reserved = reserveRemoteRequest(this.journal(workspaceId), {
            input, dispatch, requestId: input.requestId === undefined ? randomUUID() : input.requestId,
            proofToken: randomBytes(32).toString('hex'), now: new Date().toISOString(),
        });
        if (reserved.invalid) throw new RemoteDelegationNotStartedError('validation', reserved.invalid);
        const { request, rows } = reserved;
        if (!rows) return { request, execute: false };
        try { this.save(workspaceId, rows); }
        catch (error) {
            // Publication may have completed before an error. Only a verified absent
            // claim proves non-admission; unreadable/corrupt journals stay uncertain.
            if (!this.list(workspaceId).some(row => row.requestId === request.requestId)) {
                throw new RemoteDelegationNotStartedError('reservation');
            }
            throw error;
        }
        return { request, execute: dispatch };
    }

    rejectReserved(workspaceId: string, requestId: string): void {
        this.save(workspaceId, rejectReservedRemoteRequest(this.journal(workspaceId), requestId).rows);
    }

    /** The only transition that permits one execution POST. False means do not send. */
    beginDispatch(workspaceId: string, requestId: string): boolean {
        return this.save(workspaceId, beginRemoteDispatch(this.journal(workspaceId), requestId).rows);
    }

    /** Safe diagnostic text only; never persist raw transport bodies or credentials. */
    settleDispatch(workspaceId: string, requestId: string, state: 'uncertain' | 'rejected', reason: string): void {
        this.save(workspaceId, settleRemoteRequest(this.journal(workspaceId), { requestId, state, reason }).rows);
    }

    /**
     * Called only after the transport verifies the receipt's owner and request.
     * Publish admission before the delegated job: recovery repairs a failed second
     * write, without submitting execution again or inventing an unknown child ID.
     */
    accept(workspaceId: string, receipt: RemoteAcceptedReceipt): DelegatedJob {
        const { job, rows } = acceptRemoteRequest(this.journal(workspaceId), receipt);
        this.save(workspaceId, rows);
        return this.jobs.register(job);
    }

    /** Recovery may repair registration; it must never call remote execution. */
    recoverAccepted(workspaceId: string): DelegatedJob[] {
        return acceptedRemoteJobs(this.journal(workspaceId)).map(job => this.jobs.register(job));
    }

    recordTransfer(workspaceId: string, requestId: string, error?: string): void {
        this.save(workspaceId, recordRemoteTransfer(this.journal(workspaceId), { requestId, error, nowMs: Date.now() }).rows);
    }

    private file(workspaceId: string): string {
        return getRepoDataPath(this.dataDir, workspaceId, REMOTE_DELEGATION_REQUESTS_FILE);
    }

    private journal(workspaceId: string): RemoteRequestJournal {
        return { workspaceId, raw: readJournal(this.file(workspaceId)), serverIdentity: this.jobs.serverIdentity };
    }

    /** Whether there was anything to save. */
    private save(workspaceId: string, rows: RemoteDelegationRequest[] | undefined): boolean {
        if (rows) atomicWriteJsonUnique(this.file(workspaceId), rows, 0o600);
        return !!rows;
    }
}

/** A journal file's text; undefined when there is no file. */
export function readJournal(file: string): string | undefined {
    try { return fs.readFileSync(file, 'utf8'); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
}
