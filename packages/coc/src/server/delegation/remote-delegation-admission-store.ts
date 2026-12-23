import { randomUUID } from 'node:crypto';
import type {
    DelegatedJobResult, RemoteAdmissionJournal, RemoteDelegationAdmission, RemoteDelegationBinding, RemoteDelegationChild,
    RemoteDelegationClaim,
} from '@plusplusoneplusplus/coc-native';
import {
    acceptRemoteAdmission, claimRemoteAdmission, findRemoteAdmission, getOrCreateServerIdentity, ownedRemoteAdmission,
    readRemoteAdmissions, recordRemoteAdmissionResult, remoteAdmissionWorkspace, settleRemoteAdmission,
} from '@plusplusoneplusplus/coc-native';
import { getRepoDataPath } from '../paths';
import { atomicWriteJsonUnique } from '../shared/fs-utils';
import { readJournal } from './remote-delegation-request-store';

export type { RemoteDelegationAdmission, RemoteDelegationChild } from '@plusplusoneplusplus/coc-native';

export const REMOTE_DELEGATION_ADMISSIONS_FILE = 'remote-delegation-admissions.json';
/** The key is already claimed under another secret; this request admitted nothing. */
export class RemoteDelegationReceiptOwnerError extends Error {
    constructor() { super('Remote request is owned by another submitter'); }
}

/**
 * Destination-owned execution claims. The first claim binds the submitter's secret
 * digest; `claim`/`owned` enforce it, other methods are destination-internal.
 * A claimed request can only be reconciled, even after a crash before dispatch.
 * No prompt or raw secret is saved.
 * The rules are native (coc-native's `delegation`); this reads and writes the file,
 * only after a binding proves its workspace id is one.
 */
export class RemoteDelegationAdmissionStore {
    readonly serverIdentity: string;
    constructor(private readonly dataDir: string) {
        this.serverIdentity = getOrCreateServerIdentity(dataDir);
    }

    list(workspaceId: string): RemoteDelegationAdmission[] {
        return readRemoteAdmissions(this.journal(workspaceId), workspaceId);
    }

    /** Persist before execution. A duplicate never grants another execution attempt. */
    claim(input: RemoteDelegationClaim): { execute: boolean; receipt: RemoteDelegationAdmission } {
        const workspaceId = remoteAdmissionWorkspace(input, this.serverIdentity, true);
        const claimed = claimRemoteAdmission(this.journal(workspaceId), input, { executionId: randomUUID(), now: new Date().toISOString() });
        if (claimed.foreign) throw new RemoteDelegationReceiptOwnerError();
        return { execute: this.save(workspaceId, claimed.rows), receipt: claimed.receipt };
    }

    /** Owner read: a missing, foreign or legacy row is indistinguishable. */
    owned(input: RemoteDelegationClaim): RemoteDelegationAdmission | undefined {
        return ownedRemoteAdmission(this.journal(remoteAdmissionWorkspace(input, this.serverIdentity, true)), input);
    }

    /** Read-only reconciliation, including receipts left dispatching by a crashed adapter. */
    get(input: RemoteDelegationBinding): RemoteDelegationAdmission | undefined {
        return findRemoteAdmission(this.journal(remoteAdmissionWorkspace(input, this.serverIdentity)), input);
    }

    accept(input: RemoteDelegationBinding, child: RemoteDelegationChild): RemoteDelegationAdmission {
        const workspaceId = remoteAdmissionWorkspace(input, this.serverIdentity);
        const { receipt, rows } = acceptRemoteAdmission(this.journal(workspaceId), input, child);
        this.save(workspaceId, rows);
        return receipt;
    }

    settle(input: RemoteDelegationBinding, state: 'uncertain' | 'rejected'): RemoteDelegationAdmission {
        const workspaceId = remoteAdmissionWorkspace(input, this.serverIdentity);
        const { receipt, rows } = settleRemoteAdmission(this.journal(workspaceId), input, state);
        this.save(workspaceId, rows);
        return receipt;
    }

    /** First terminal outcome wins. Persistence never grants another execution attempt. */
    recordResult(input: RemoteDelegationBinding, result: DelegatedJobResult): boolean {
        const workspaceId = remoteAdmissionWorkspace(input, this.serverIdentity);
        return this.save(workspaceId, recordRemoteAdmissionResult(this.journal(workspaceId), input, result, new Date().toISOString()).rows);
    }

    private file(workspaceId: string): string {
        return getRepoDataPath(this.dataDir, workspaceId, REMOTE_DELEGATION_ADMISSIONS_FILE);
    }

    private journal(workspaceId: string): RemoteAdmissionJournal {
        return { raw: readJournal(this.file(workspaceId)), serverIdentity: this.serverIdentity };
    }

    /** Whether there was anything to save. */
    private save(workspaceId: string, rows: RemoteDelegationAdmission[] | undefined): boolean {
        if (rows) atomicWriteJsonUnique(this.file(workspaceId), rows, 0o600);
        return !!rows;
    }
}
