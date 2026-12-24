/**
 * Where the MCP sign-ins that wait for somebody are kept: this process's
 * {@link McpOauthManager}, or `coc-server` with
 * `COC_STORE_OWNER_MCP_SIGN_INS=server` (`rust/server/src/mcp_sign_ins.rs` in
 * coc-native). Callers await every answer, since `coc-server`'s come later.
 */
import {
    internalChannel, McpOauthManager, storeOwner,
    type McpOauthManagerOptions, type PendingMcpOAuth, type PendingMcpOAuthStatus, type RegisterMcpOAuthInput,
} from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';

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

export const frontKeepsSignIns = (): boolean => storeOwner('mcp_sign_ins') === 'server';

export function pendingSignIns(options: McpOauthManagerOptions = {}): PendingSignIns {
    return frontKeepsSignIns() ? frontSignIns : new McpOauthManager(options);
}
