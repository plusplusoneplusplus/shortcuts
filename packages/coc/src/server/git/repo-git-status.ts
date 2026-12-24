/**
 * Where the repos' git status of the repo lists is kept, and which repos the
 * open pages show: this server's
 * {@link gitInfoCache}, or `coc-server` with `COC_STORE_OWNER_GIT_STATUS=server`
 * (`rust/server/src/services/repo_status.rs` in coc-native).
 */
import { fromJson, type JsonValue } from '@bufbuild/protobuf';
import { RepoGitSchema, type RepoGit } from '@plusplusoneplusplus/coc-api';
import { internalChannel, storeOwner } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';
import type { ActiveWorkspaceTracker } from '../dashboard/active-workspace-tracker';
import { gitInfoCache } from './git-info-cache';

export const frontKeepsGitStatus = (): boolean => storeOwner('git_status') === 'server';

/** A repo changed: its status is read again. */
export function invalidateGitStatus(repoId: string): void {
    if (!frontKeepsGitStatus()) {
        gitInfoCache.invalidate(repoId);
        return;
    }
    internalChannel().call('git_status', 'invalidate', { repoId })
        .catch(err => getServerLogger().warn({ err, repoId }, 'coc-server did not hear that a repo changed'));
}

/** A page shows `repoId` now, or no repo; answers the repos all pages show. */
export async function reportOpenRepo(tracker: ActiveWorkspaceTracker, clientId: string, repoId: string): Promise<string[]> {
    return frontKeepsGitStatus()
        ? internalChannel().call<string[]>('git_status', 'open', { clientId, repoId })
        : tracker.reportActiveWorkspace({ clientId, workspaceId: repoId || null }).activeWorkspaceIds;
}

/** The status of each repo as `coc-server` knows it; `refresh` has it read them now. */
export async function readFrontGitStatus(ids: string[], refresh: boolean): Promise<Map<string, RepoGit>> {
    const read = await internalChannel().call<Record<string, JsonValue>>('git_status', 'read', { ids, refresh });
    return new Map(Object.entries(read).map(([id, git]) => [id, fromJson(RepoGitSchema, git)]));
}
