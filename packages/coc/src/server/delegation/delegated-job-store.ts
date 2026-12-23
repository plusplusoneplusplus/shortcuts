import { randomUUID } from 'node:crypto';
import type {
    DelegatedJob, DelegatedJobDelivery, DelegatedJobLedger, DelegatedJobPullRequest, DelegatedJobRegistration,
    DelegatedJobRemoteDelivery, DelegatedJobResult, DelegatedJobStep, NativeDatabase,
} from '@plusplusoneplusplus/coc-native';
import {
    getOrCreateServerIdentity, moveDelegatedDelivery, readDelegatedJobs, recordDelegatedPullRequest, recordDelegatedResult,
    registerDelegatedJob, requestDelegatedOutcomeWatch, setDelegatedOutcomeWatchError, setDelegatedRemoteDelivery,
} from '@plusplusoneplusplus/coc-native';
import { DocumentCollection } from '../storage/document-collection';

export type {
    DelegatedJob, DelegatedJobDelivery, DelegatedJobPullRequest, DelegatedJobRegistration, DelegatedJobResult,
} from '@plusplusoneplusplus/coc-native';

export const DELEGATED_JOBS_COLLECTION = 'delegated-jobs';
/** The whole workspace ledger is one record, so every check sees every row. */
const LEDGER_ID = 'ledger';

/**
 * One ledger per originating workspace, stored as a single record in the
 * `delegated-jobs` collection of the SQLite `documents` table.
 * The rules are native (coc-native's `delegation`): every step re-validates the
 * whole ledger and reads return detached snapshots.
 * The server owns the ledger. Child output is data, never routing authority.
 */
export class DelegatedJobStore {
    private readonly docs: DocumentCollection<unknown>;

    constructor(db: NativeDatabase, private readonly dataDir: string) {
        this.docs = new DocumentCollection(db, DELEGATED_JOBS_COLLECTION);
    }

    get serverIdentity(): string { return getOrCreateServerIdentity(this.dataDir); }

    list(workspaceId: string): DelegatedJob[] {
        return readDelegatedJobs(this.ledger(workspaceId));
    }

    /** Register only new delegations; callers never backfill unrelated historical jobs. */
    register(registration: DelegatedJobRegistration): DelegatedJob {
        const { workspaceId } = registration.parent;
        return this.save(workspaceId, registerDelegatedJob(this.ledger(workspaceId), registration, new Date().toISOString()));
    }

    /**
     * Called with the exact successful submission, never URLs inferred from prose.
     * This records provenance only; item eligibility and monitoring belong to callers.
     */
    recordPullRequest(workspaceId: string, jobId: string, itemId: string, prUrl: string, requestOutcomeWatch = false): DelegatedJobPullRequest {
        return this.save(workspaceId, recordDelegatedPullRequest(this.ledger(workspaceId), {
            jobId, itemId, url: prUrl, watch: requestOutcomeWatch,
            receiptId: `delegated-pr-${randomUUID()}`, now: new Date().toISOString(),
        }));
    }

    /** Persist intent before constructing the native monitor; older receipts are not backfilled. */
    requestPullRequestOutcomeWatch(workspaceId: string, jobId: string, receiptId: string): void {
        this.save(workspaceId, requestDelegatedOutcomeWatch(this.ledger(workspaceId), { jobId, receiptId }, new Date().toISOString()));
    }

    recordPullRequestOutcomeWatchError(workspaceId: string, jobId: string, receiptId: string,
        error?: { message: string; permanent: boolean }): void {
        this.save(workspaceId, setDelegatedOutcomeWatchError(this.ledger(workspaceId), { jobId, receiptId }, error));
    }

    /** First terminal result wins, including duplicate events with different IDs. */
    recordResult(
        workspaceId: string,
        jobId: string,
        result: DelegatedJobResult,
        initialDelivery: Extract<DelegatedJobDelivery, { state: 'pending' | 'failed' }> = { state: 'pending' },
        boundary?: 'grill',
    ): boolean {
        return this.save(workspaceId, recordDelegatedResult(this.ledger(workspaceId), { jobId, result, delivery: initialDelivery, boundary }));
    }

    /** Transport failures may recover, but a received result cannot become undelivered. */
    updateRemoteDelivery(workspaceId: string, jobId: string, delivery: DelegatedJobRemoteDelivery): void {
        this.save(workspaceId, setDelegatedRemoteDelivery(this.ledger(workspaceId), jobId, delivery));
    }

    /** Conditional transitions prevent stale workers from reopening settled results. */
    updateDelivery(
        workspaceId: string,
        jobId: string,
        expected: DelegatedJobDelivery['state'],
        next: DelegatedJobDelivery,
        boundary?: 'grill',
    ): boolean {
        return this.save(workspaceId, moveDelegatedDelivery(this.ledger(workspaceId), { jobId, expected, next, boundary }));
    }

    private ledger(workspaceId: string): DelegatedJobLedger {
        return { workspaceId, saved: this.docs.get(workspaceId, LEDGER_ID), dataDir: this.dataDir };
    }

    private save<T>(workspaceId: string, step: DelegatedJobStep<T>): T {
        if (step.rows) this.docs.put(workspaceId, LEDGER_ID, step.rows);
        return step.value;
    }
}

/** Reuse result delivery without consuming the whole execution-session receipt. */
export function grillingResultJob(job: DelegatedJob): DelegatedJob | undefined {
    return job.grilling ? { ...job, boundary: 'grill', terminal: job.grilling } : undefined;
}
