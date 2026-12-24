/**
 * Artifacts shared through a person's cloud storage, and the accounts for it (ShareService). Only coc-server answers
 * it, and only when it offers a storage provider, so {@link sharingUnavailable} hides sharing everywhere.
 */

import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { ShareService, StorageSignInState, type StorageAccount, type StorageSignIn } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { createRpcClient, rpcTargetOf } from './rpc';

export type SharesRpc = Client<typeof ShareService>;

export function sharesRpc(client: Pick<CocClient, 'options'>): SharesRpc {
    return createRpcClient(ShareService, rpcTargetOf(client));
}

/** This server has no ShareService. */
export function sharingUnavailable(error: unknown): boolean {
    return error instanceof ConnectError && error.code === Code.Unimplemented;
}

/** A sign-in in the shape the accounts page shows a code in. */
export interface StorageSignInSession {
    id: string;
    status:
        | { state: 'waiting'; /** Empty: the page shows a code, to enter in CoC. */ userCode: string; verificationUri: string; expiresAt: number }
        | { state: 'done'; account: StorageAccount }
        | { state: 'failed'; error: string };
}

function toSession(signIn: StorageSignIn | undefined): StorageSignInSession {
    if (!signIn) throw new Error('ShareService answered without a sign-in');
    const { id, state, account, error, userCode, verificationUri, expiresAt } = signIn;
    if (state === StorageSignInState.DONE && account) return { id, status: { state: 'done', account } };
    if (state === StorageSignInState.WAITING) return { id, status: { state: 'waiting', userCode, verificationUri, expiresAt: Number(expiresAt) } };
    return { id, status: { state: 'failed', error } };
}

export function storageSignIns(rpc: SharesRpc) {
    return {
        start: async (providerId: string) => toSession((await rpc.createStorageSignIn({ providerId })).signIn),
        getSignIn: async (id: string) => toSession((await rpc.getStorageSignIn({ id })).signIn),
        answerSignIn: async (id: string, code: string) => { await rpc.answerStorageSignIn({ id, code }); },
        cancelSignIn: async (id: string) => { await rpc.deleteStorageSignIn({ id }); },
    };
}
