/**
 * The GitService client for the server behind a clone-aware `CocClient`, so a
 * remote clone's reads and writes land on that clone's server. Connect errors
 * throw as plain `Error`s carrying the server's message (what the git UI shows).
 */

import { ConnectError, type Client } from '@connectrpc/connect';
import { ChangeStage, GitService } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../api/coc-client';
import { createRpcClient, rpcTargetOf } from '../../api/rpc';

export type GitServiceClient = Client<typeof GitService>;

export function gitService(client: Pick<CocClient, 'options'>): GitServiceClient {
    const rpc = createRpcClient(GitService, rpcTargetOf(client));
    return new Proxy(rpc, {
        get(target, prop, receiver) {
            const method = Reflect.get(target, prop, receiver) as unknown;
            if (typeof method !== 'function') {return method;}
            return async (...args: unknown[]) => {
                try {
                    return await (method as (...a: unknown[]) => Promise<unknown>).apply(target, args);
                } catch (error) {
                    if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
                    throw error;
                }
            };
        },
    });
}

/** A failed Run's message (git's own text), or `fallback`. */
export const runError = (r: { message: string }, fallback = 'Git operation failed'): string => r.message || fallback;

const STAGES: Record<string, ChangeStage> = { staged: ChangeStage.STAGED, unstaged: ChangeStage.UNSTAGED, untracked: ChangeStage.UNTRACKED };

/** A working-tree row's stage name as the proto `ChangeStage`. */
export const changeStageOf = (stage: string): ChangeStage => STAGES[stage] ?? ChangeStage.UNSPECIFIED;
