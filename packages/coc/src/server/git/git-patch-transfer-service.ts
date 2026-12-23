/**
 * Owns the domain policy behind `POST /git/patch/export` and `POST /git/patch/apply`:
 * hash validation, source remote-URL resolution, provenance metadata, target
 * repo-state preflight, and the success/dirty/conflict result taxonomy.
 *
 * Methods throw `APIError` for the plain error responses and return an explicit
 * `{ status, payload }` for the 409 bodies that carry operation detail, so the
 * route module stays a thin adapter.
 */

import { type BranchStatus, type GitPatchApplyResult, type GitPatchExportResult, type GitPatchMultiExportResult, type GitRepositoryStatus, type RepoState } from '@plusplusoneplusplus/coc-native';
import { detectRemoteUrl, patchBranchRefusal, patchFailure, patchRefusal, patchRepoStateRefusal, readGitHashes, type PatchTransferResponse } from '@plusplusoneplusplus/coc-native';
import { buildPatchTransferMetadata, toGitOpCommitMetadata, type GitOpCommitMetadata, type GitOpMetadata } from '@plusplusoneplusplus/coc-native';
import { resolveRepoIdentity } from '@plusplusoneplusplus/coc-native';
import type {
    ProcessStore,
    WorkspaceInfo,
} from '@plusplusoneplusplus/forge';
import type { RepoIdentity } from '@plusplusoneplusplus/coc-native';
import { nativeRule, notFound } from '../errors';
import type { GitOperationRunner } from './git-operation-runner';

/** The `BranchService` surface this service needs. Narrow so tests can pass a fake. */
export interface PatchTransferBranchService {
    exportCommitPatch(repoRoot: string, hash: string): Promise<GitPatchExportResult>;
    exportCommitPatches(repoRoot: string, hashes: string[]): Promise<GitPatchMultiExportResult>;
    applyCommitPatch(
        repoRoot: string,
        patchBody: string,
        options?: { stashAndContinue?: boolean; stashMessage?: string },
    ): Promise<GitPatchApplyResult>;
    getRepoState(repoRoot: string): Promise<RepoState>;
    /**
     * The one status read behind both the dirty flag and the branch drift.
     * `hasUncommittedChanges` is deliberately absent: it answers the same
     * question with a second `git status`, and `getBranchStatus` already takes
     * the flag as a parameter so the caller can supply it from here.
     */
    getRepositoryStatus(repoRoot: string): Promise<GitRepositoryStatus | null>;
    getBranchStatus(repoRoot: string, hasUncommittedChanges: boolean): Promise<BranchStatus | null>;
}

export interface GitPatchTransferServiceDeps {
    branchService: PatchTransferBranchService;
    store: ProcessStore;
    runner: GitOperationRunner;
}

const STASH_MESSAGE = 'CoC patch-transfer cherry-pick';

export class GitPatchTransferService {
    constructor(private readonly deps: GitPatchTransferServiceDeps) {}

    /**
     * Export one commit, or a `hashes` range (oldest-first) as a single
     * concatenated format-patch mailbox.
     */
    async exportPatch(ws: WorkspaceInfo, body: any): Promise<Record<string, unknown>> {
        const sourceWorkspace = { id: ws.id, name: ws.name };

        const hashes = nativeRule(() => readGitHashes(body?.hashes, 'hashes'));
        const result = await this.deps.branchService.exportCommitPatches(ws.rootPath, hashes);
        if (!result.success) throw notFound('Commit');

        const sourceCommits = result.commits.map(commit => toGitOpCommitMetadata<GitOpCommitMetadata>(commit));
        const identity = await this.resolveRepoIdentityFor(ws);
        return {
            sourceWorkspace,
            sourceCommit: sourceCommits[0],
            sourceCommits,
            normalizedSourceRemoteUrl: identity.normalizedOrigin,
            sourceRepoName: identity.repoName,
            patch: { format: 'format-patch', body: result.patch },
        };
    }

    /**
     * Apply a format-patch payload to `ws`, recording a `cherry-pick-transfer`
     * job with the sanitized source provenance on success.
     */
    async applyPatch(ws: WorkspaceInfo, body: any): Promise<PatchTransferResponse> {
        const refusal = nativeRule(() => patchRefusal(body)) ?? await this.rejectForeignRepo(ws, body);
        if (refusal) return refusal;

        const preflight = await this.preflight(ws);
        if ('status' in preflight) return preflight;
        const branchStatus = preflight.branchStatus;

        const startedAt = new Date().toISOString();
        const result = await this.deps.branchService.applyCommitPatch(ws.rootPath, body.patch.body, {
            stashAndContinue: body.stashAndContinue === true,
            stashMessage: STASH_MESSAGE,
        });

        if (result.success) {
            const operation = await this.deps.runner.recordCompleted({
                workspaceId: ws.id,
                op: 'cherry-pick-transfer',
                startedAt,
                metadata: buildPatchTransferMetadata<GitOpMetadata>(
                    body,
                    ws,
                    branchStatus.name,
                    result.headHash,
                    result.stashed === true,
                ),
            });
            this.deps.runner.invalidateCache(ws.id);
            this.deps.runner.broadcast(ws.id, 'patch-apply');
            return {
                status: 200,
                payload: {
                    success: true,
                    targetWorkspace: { id: ws.id, name: ws.name },
                    targetBranch: branchStatus.name,
                    targetHead: result.headHash,
                    newCommitHash: result.headHash,
                    stashed: result.stashed === true,
                    ...(result.appliedCount !== undefined ? { appliedCount: result.appliedCount } : {}),
                    operation,
                },
            };
        }

        return nativeRule(() => patchFailure(result));
    }

    /**
     * Refuse a patch whose source is not a clone of this workspace's repository.
     *
     * Runs before `preflight`, `git am`, and any stash, so a rejected request
     * leaves the target working tree untouched. There is no override flag, and
     * `patchRefusal` already refused a request without any source identity.
     */
    private async rejectForeignRepo(ws: WorkspaceInfo, body: any): Promise<PatchTransferResponse | null> {
        const identity = await this.resolveRepoIdentityFor(ws);
        return nativeRule(() => patchRefusal(body, { identity, name: ws.name }));
    }

    /**
     * Reject targets that cannot safely take a patch: an in-progress git
     * operation, a non-repo, or detached HEAD.
     */
    private async preflight(ws: WorkspaceInfo): Promise<PatchTransferResponse | { branchStatus: BranchStatus }> {
        const repoState = await this.deps.branchService.getRepoState(ws.rootPath);
        const busy = patchRepoStateRefusal(repoState);
        if (busy) return busy;

        // One status read, not two. `getRepositoryStatus` already runs `git
        // status` and `getBranchStatus` takes the dirty flag as a parameter for
        // exactly this reason, so asking `hasUncommittedChanges` as well would
        // spawn a second `git status` for the same screen. A repository that
        // cannot be read answers `null` here and `null` from `getBranchStatus`
        // below, which is the error the caller already handles.
        const repositoryStatus = await this.deps.branchService.getRepositoryStatus(ws.rootPath);
        const hasUncommittedChanges = repositoryStatus?.dirty ?? false;
        const branchStatus = await this.deps.branchService.getBranchStatus(ws.rootPath, hasUncommittedChanges);
        return nativeRule(() => patchBranchRefusal(branchStatus)) ?? { branchStatus: branchStatus! };
    }

    /**
     * The workspace's repo identity, so both sides can tell whether they are
     * clones of the same repository.
     * Backfills `workspace.remoteUrl` when it was previously unknown.
     */
    private async resolveRepoIdentityFor(ws: WorkspaceInfo): Promise<RepoIdentity> {
        const remoteUrl = await this.resolveRemoteUrl(ws);
        return resolveRepoIdentity({ remoteUrl, name: ws.name, rootPath: ws.rootPath });
    }

    private async resolveRemoteUrl(ws: WorkspaceInfo): Promise<string | undefined> {
        if (ws.remoteUrl?.trim()) return ws.remoteUrl;
        const remoteUrl = await detectRemoteUrl(ws.rootPath);
        if (remoteUrl && remoteUrl !== ws.remoteUrl) {
            await this.deps.store.updateWorkspace(ws.id, { remoteUrl });
        }
        return remoteUrl;
    }
}
