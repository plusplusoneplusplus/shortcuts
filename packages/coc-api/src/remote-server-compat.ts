/**
 * REST-shaped helpers over RemoteServerService for callers that still speak
 * the old /api/servers JSON (the dashboard's cross-clone cherry-pick).
 */
import type { Client } from '@connectrpc/connect';
import type { RemoteServerService } from './gen/coc/v1/remote_server_pb';
import { applyPatchResultJson, patchCommitJson } from './git-compat';

/** The id the dashboard uses for this server in a transfer endpoint. */
export const LOCAL_TRANSFER_SERVER_ID = 'local';

export interface CherryPickTransferEndpointJson {
    serverId?: string | null;
    workspaceId: string;
}

export interface CherryPickTransferRequestJson {
    source: CherryPickTransferEndpointJson & { commitHash?: string; commitHashes?: string[] };
    target: CherryPickTransferEndpointJson & { stashAndContinue?: boolean };
}

const serverIdOf = (id: string | null | undefined) => (id && id !== LOCAL_TRANSFER_SERVER_ID ? id : '');
const serverJson = (id: string, label: string) => ({ id: id || LOCAL_TRANSFER_SERVER_ID, label });

export function createRemoteServerFacade(rpc: Client<typeof RemoteServerService>) {
    return {
        /**
         * Export commits on the source server and apply them on the target, in
         * the old cherry-pick-transfer response shape. A refusal on the target
         * (dirty tree, conflicts, repo-mismatch) throws GitRunError.
         */
        async cherryPickTransfer(req: CherryPickTransferRequestJson) {
            const shas = req.source.commitHashes ?? (req.source.commitHash ? [req.source.commitHash] : []);
            const r = await rpc.transferCommits({
                sourceServerId: serverIdOf(req.source.serverId),
                sourceRepoId: req.source.workspaceId,
                shas,
                targetServerId: serverIdOf(req.target.serverId),
                targetRepoId: req.target.workspaceId,
                stash: req.target.stashAndContinue === true,
            });
            const result = applyPatchResultJson(req.target.workspaceId, r.result ?? ({ success: false, message: 'No result', conflictPaths: [] } as never));
            const commits = (r.source?.commits ?? []).map(patchCommitJson);
            return {
                success: true as const,
                source: {
                    server: serverJson(r.source?.serverId ?? '', r.source?.serverLabel ?? ''),
                    workspace: { id: r.source?.repoId || req.source.workspaceId, ...(r.source?.repoName ? { name: r.source.repoName } : {}) },
                    commit: commits[0],
                    commits,
                    normalizedRemoteUrl: r.source?.normalizedRemoteUrl || null,
                },
                target: {
                    server: serverJson(serverIdOf(req.target.serverId), r.targetServerLabel),
                    workspace: result.targetWorkspace,
                    branch: result.targetBranch,
                    head: result.targetHead || result.newCommitHash,
                },
                result,
            };
        },
    };
}

export type RemoteServerFacade = ReturnType<typeof createRemoteServerFacade>;
