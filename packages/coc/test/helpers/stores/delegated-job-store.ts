import { randomUUID } from 'node:crypto';
import type {
    DelegatedJob, DelegatedJobDelivery, DelegatedJobLedger, DelegatedJobPullRequest, DelegatedJobRegistration,
    DelegatedJobResult, DelegatedJobStep, NativeDatabase,
} from '@plusplusoneplusplus/coc-native';
import {
    DocumentCollection, getOrCreateServerIdentity, moveDelegatedDelivery, readDelegatedJobs, recordDelegatedPullRequest, recordDelegatedResult,
    registerDelegatedJob, requestDelegatedOutcomeWatch, setDelegatedOutcomeWatchError,
} from '@plusplusoneplusplus/coc-native';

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
        return this.change(workspaceId, ledger => registerDelegatedJob(ledger, registration, new Date().toISOString()));
    }

    /**
     * Called with the exact successful submission, never URLs inferred from prose.
     * This records provenance only; item eligibility and monitoring belong to callers.
     */
    recordPullRequest(workspaceId: string, jobId: string, itemId: string, prUrl: string, requestOutcomeWatch = false): DelegatedJobPullRequest {
        return this.change(workspaceId, ledger => recordDelegatedPullRequest(ledger, {
            jobId, itemId, url: prUrl, watch: requestOutcomeWatch,
            receiptId: `delegated-pr-${randomUUID()}`, now: new Date().toISOString(),
        }));
    }

    /** Persist intent before constructing the native monitor; older receipts are not backfilled. */
    requestPullRequestOutcomeWatch(workspaceId: string, jobId: string, receiptId: string): void {
        this.change(workspaceId, ledger => requestDelegatedOutcomeWatch(ledger, { jobId, receiptId }, new Date().toISOString()));
    }

    recordPullRequestOutcomeWatchError(workspaceId: string, jobId: string, receiptId: string,
        error?: { message: string; permanent: boolean }): void {
        this.change(workspaceId, ledger => setDelegatedOutcomeWatchError(ledger, { jobId, receiptId }, error));
    }

    /** First terminal result wins, including duplicate events with different IDs. */
    recordResult(
        workspaceId: string,
        jobId: string,
        result: DelegatedJobResult,
        initialDelivery: Extract<DelegatedJobDelivery, { state: 'pending' | 'failed' }> = { state: 'pending' },
    ): boolean {
        return this.change(workspaceId, ledger => recordDelegatedResult(ledger, { jobId, result, delivery: initialDelivery }));
    }

    /** Conditional transitions prevent stale workers from reopening settled results. */
    updateDelivery(
        workspaceId: string,
        jobId: string,
        expected: DelegatedJobDelivery['state'],
        next: DelegatedJobDelivery,
    ): boolean {
        return this.change(workspaceId, ledger => moveDelegatedDelivery(ledger, { jobId, expected, next }));
    }

    private ledger(workspaceId: string): DelegatedJobLedger {
        return { workspaceId, saved: this.docs.get(workspaceId, LEDGER_ID), dataDir: this.dataDir };
    }

    /** One transaction, because `coc-server` may write the ledger too (`project_replies`). */
    private change<T>(workspaceId: string, step: (ledger: DelegatedJobLedger) => DelegatedJobStep<T>): T {
        return this.docs.transaction(() => {
            const { value, rows } = step(this.ledger(workspaceId));
            if (rows) this.docs.put(workspaceId, LEDGER_ID, rows);
            return value;
        });
    }
}

/**
 * Whether the row is a message between projects, the only kind of job a ledger
 * gets now. Older ledgers also hold rows of removed features (Sentinel
 * hand-offs, delegated Ralph runs and their grilling milestones, Sentinel's
 * remote delegations); result delivery leaves those as they are, as `coc-server`
 * does (`is_message`).
 */
export function isProjectMessage(job: DelegatedJob): boolean {
    return job.kind === 'project-message' && !!job.child.requestId && !job.child.sessionId;
}
