/**
 * The MCP sign-ins that wait for somebody. `coc-server` keeps them
 * (`rust/server/src/mcp_sign_ins.rs` in coc-native); a Node server without one
 * refuses each call. Callers await every answer.
 */
import type { ConnectError } from '@connectrpc/connect';
import {
    internalChannel, storeOwner,
    type PendingMcpOAuth, type PendingMcpOAuthStatus, type RegisterMcpOAuthInput,
} from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';
import { needsRustServer } from '../shared/needs-rust-server';

type Later<T> = T | Promise<T>;

export interface PendingSignInFilter {
    status?: PendingMcpOAuthStatus;
    processId?: string;
    workspaceId?: string;
}

export interface PendingSignIns {
    addPending(input: RegisterMcpOAuthInput): Later<PendingMcpOAuth>;
    getPending(id: string): Later<PendingMcpOAuth | undefined>;
    listPending(filter?: PendingSignInFilter): Later<PendingMcpOAuth[]>;
    resolve(id: string, status: 'completed' | 'failed', error?: string): Later<PendingMcpOAuth | undefined>;
    remove(id: string): Later<boolean>;
    clear(): void;
    /** Why no sign-in can start here, asked before anything is done for one. */
    readonly refusal?: ConnectError;
}

/** An entry as `coc-server` answers it: null for what is not set. */
export function pendingSignIn(entry: object): PendingMcpOAuth {
    return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== null)) as unknown as PendingMcpOAuth;
}

const call = <T>(op: string, body: object): Promise<T> => internalChannel().call<T>('mcp_sign_ins', op, body);
const one = async (found: Promise<object | null>) => {
    const entry = await found;
    return entry ? pendingSignIn(entry) : undefined;
};

const frontSignIns: PendingSignIns = {
    addPending: async input => pendingSignIn(await call<object>('add', input)),
    getPending: id => one(call('get', { id })),
    listPending: async (filter = {}) => (await call<object[]>('list', filter)).map(pendingSignIn),
    resolve: (id, status, error) => one(call('resolve', { id, status, error })),
    remove: id => call('remove', { id }),
    clear: () => {
        call('clear', {}).catch(err => getServerLogger().debug({ err }, 'coc-server did not forget the pending MCP sign-ins'));
    },
};

/** The sign-ins of a Node server without coc-server. */
export function missingSignIns(): PendingSignIns {
    const refusal = needsRustServer('MCP sign-ins need');
    const refuse = async (): Promise<never> => { throw refusal; };
    return { refusal, addPending: refuse, getPending: refuse, listPending: refuse, resolve: refuse, remove: refuse, clear() {} };
}

export const pendingSignIns = (): PendingSignIns => storeOwner('mcp_sign_ins') === 'server' ? frontSignIns : missingSignIns();
