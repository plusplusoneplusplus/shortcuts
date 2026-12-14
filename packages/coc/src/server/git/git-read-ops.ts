/**
 * Git reads of a repo checkout: commits, file history, blame, commit files and
 * diffs, the branch range against a base, working-tree changes and their
 * diffs, branches, branch status and the stopped operation. Shared by the git
 * REST routes and GitService, so both answer the same thing. Answers keep the
 * REST JSON shapes; GitService maps them onto its messages.
 *
 * Failures throw `APIError`s (400 bad input, 404 not found, 500 a missing
 * native capability); a few reads answer empty instead, like the routes did.
 */

import * as path from 'path';
import { NativeAddonLoadError } from '@plusplusoneplusplus/coc-native';
import type { NativeGitLogCommit } from '@plusplusoneplusplus/coc-native';
import {
    BranchService, GitRangeService, WorkingTreeService,
    loadCommitFiles, loadCommitShowPatch, loadGitHistory, loadRangePatch, loadWorkingTreePatch,
} from '@plusplusoneplusplus/forge';
import type { GitRangeBaseMode, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { readGitFileAtCommit } from '../core/api-handler';
import { DIFF_LINE_LIMIT } from '../routes/api-shared';
import { badRequest, internalError, notFound, type APIError } from '../errors';
import { gitCache } from './git-cache';
import { gitStatusToChar, patchContentResponse } from './git-response';
import { loadBranchRangeFileDiffContent, loadCommitFileDiffContent } from './ref-file-content';
import { loadFileHistory, loadRenamedCommitFilePatch } from './file-history';
import { loadFileBlame } from './file-blame';
import {
    WORKING_TREE_CONTENT_STAGES, createWorkingTreeContentIO, loadWorkingTreeFileContent, resolveWorkingTreePath,
    type WorkingTreeContentStage,
} from './working-tree-file-content';

/** The 5 s budget the two `diff-tree` spawns of a commit's files carried. */
const COMMIT_FILES_TIMEOUT_MS = 5_000;
const MAX_UNTRACKED_FILES = 500;

export type Repo = Pick<WorkspaceInfo, 'id' | 'rootPath'>;

/** Missing capabilities must surface their rebuild instruction, not empty history. */
function asLoadFailure(err: unknown): APIError | undefined {
    return err instanceof NativeAddonLoadError ? internalError(err.message) : undefined;
}

export function commitJson(commit: NativeGitLogCommit) {
    return {
        hash: commit.hash, shortHash: commit.shortHash, subject: commit.subject,
        author: commit.authorName, authorEmail: commit.authorEmail, date: commit.date,
        parentHashes: commit.parentHashes.split(' ').filter(Boolean), body: commit.body,
    };
}
export type CommitJson = ReturnType<typeof commitJson>;

function rangeFiles(files: Array<{ path: string; status: string; additions: number; deletions: number; oldPath?: string }>) {
    return files.map(f => ({
        path: f.path, status: gitStatusToChar(f.status), additions: f.additions, deletions: f.deletions,
        ...(f.oldPath && { oldPath: f.oldPath }),
    }));
}

export function createGitReadOps() {
    const branches = new BranchService();
    const workingTree = new WorkingTreeService();
    const ranges = new GitRangeService();

    const ops = {
        async listCommits(ws: Repo, q: { limit: number; skip: number; refresh?: boolean; search?: string }) {
            if (q.refresh) {gitCache.invalidateMutable(ws.id);}
            const search = q.search?.trim() ?? '';
            const cacheKey = `${ws.id}:commits:${q.limit}:${q.skip}${search ? `:search:${search}` : ''}`;
            const cached = gitCache.get<{ commits: CommitJson[]; unpushedCount: number; upstream?: string }>(cacheKey);
            if (cached) {return cached;}
            try {
                const commits = (await loadGitHistory(ws.rootPath, { maxCount: q.limit, skip: q.skip, search: search || undefined })).map(commitJson);
                const status = await branches.getBranchStatus(ws.rootPath, false);
                // Only a resolved upstream makes `unpushedCount: 0` mean "all pushed".
                const upstream = status && !status.isDetached ? status.trackingBranch : undefined;
                const result = { commits, unpushedCount: status?.ahead ?? 0, ...(upstream ? { upstream } : {}) };
                gitCache.set(cacheKey, result);
                return result;
            } catch (err) {
                const failure = asLoadFailure(err);
                if (failure) {throw failure;}
                return { commits: [] as CommitJson[], unpushedCount: 0 };
            }
        },

        fileHistory(ws: Repo, filePath: string, q: { limit: number; skip: number }) {
            if (!filePath) {throw badRequest('Missing path');}
            return loadFileHistory(ws.rootPath, filePath, q);
        },

        blame(ws: Repo, filePath: string) {
            if (!filePath) {throw badRequest('Missing path');}
            return loadFileBlame(ws.rootPath, filePath);
        },

        async getCommit(ws: Repo, hash: string): Promise<CommitJson> {
            const cacheKey = `${ws.id}:commit:${hash}`;
            const cached = gitCache.get<CommitJson>(cacheKey);
            if (cached) {return cached;}
            let commit: NativeGitLogCommit | undefined;
            try {
                [commit] = await loadGitHistory(ws.rootPath, { maxCount: 1, skip: 0 }, hash);
            } catch (err) {
                throw asLoadFailure(err) ?? notFound('Commit');
            }
            if (!commit) {throw notFound('Commit');}
            const result = commitJson(commit);
            gitCache.set(cacheKey, result);
            return result;
        },

        async commitFiles(ws: Repo, hash: string) {
            try {
                const files = await loadCommitFiles(ws.rootPath, hash, COMMIT_FILES_TIMEOUT_MS);
                return {
                    files: files.map(({ status, originalPath, ...file }) => ({
                        ...file, status: gitStatusToChar(status),
                        ...(originalPath !== undefined && { oldPath: originalPath }),
                    })),
                };
            } catch (err: any) {
                throw asLoadFailure(err) ?? badRequest('Failed to get commit files: ' + (err?.message || 'unknown error'));
            }
        },

        async commitDiff(ws: Repo, hash: string, signal?: AbortSignal) {
            try {
                const { content } = await loadCommitShowPatch(ws.rootPath, hash, undefined, { signal });
                return { diff: content.raw };
            } catch (err: any) {
                signal?.throwIfAborted();
                throw asLoadFailure(err) ?? badRequest('Failed to get commit diff: ' + (err?.message || 'unknown error'));
            }
        },

        async commitFileDiff(ws: Repo, hash: string, filePath: string, q: { full?: boolean; oldPath?: string }, signal?: AbortSignal) {
            try {
                if (q.oldPath && q.oldPath !== filePath) {
                    return await loadRenamedCommitFilePatch(ws.rootPath, hash, q.oldPath, filePath);
                }
                const { content } = await loadCommitShowPatch(ws.rootPath, hash, filePath, {
                    contextLines: 99999, maxLines: q.full ? undefined : DIFF_LINE_LIMIT, signal,
                });
                return patchContentResponse(content);
            } catch (err: any) {
                signal?.throwIfAborted();
                throw asLoadFailure(err) ?? badRequest('Failed to get commit file diff: ' + (err?.message || 'unknown error'));
            }
        },

        commitFileDiffContent(ws: Repo, hash: string, filePath: string) {
            return loadCommitFileDiffContent(ws.rootPath, ws.id, hash, filePath, gitCache);
        },

        async commitFileContent(ws: Repo, hash: string, filePath: string) {
            const cacheKey = `${ws.id}:commit-file-content:${hash}:${filePath}`;
            const cached = gitCache.get<{ path: string; fileName: string; lines: string[]; totalLines: number; truncated: boolean; language: string; resolvedRef: string }>(cacheKey);
            if (cached) {return cached;}
            try {
                const { content, resolvedRef } = await readGitFileAtCommit(hash, filePath, ws.rootPath);
                if (Buffer.byteLength(content, 'utf-8') > 10 * 1024 * 1024) {
                    throw badRequest('Commit file is too large (max 10MB)');
                }
                const lines = content.split('\n');
                if (lines.length > 0 && lines[lines.length - 1] === '') {lines.pop();}
                const ext = path.extname(filePath).toLowerCase();
                const result = {
                    path: filePath, fileName: path.basename(filePath), lines, totalLines: lines.length, truncated: false,
                    language: ext.startsWith('.') ? ext.slice(1) : ext, resolvedRef,
                };
                gitCache.set(cacheKey, result);
                return result;
            } catch (err: any) {
                if ((err as APIError)?.statusCode) {throw err;}
                throw badRequest('Failed to get commit file content: ' + (err?.message || 'unknown error'));
            }
        },

        /** The current branch against a base; `onDefaultBranch` when there is no range. */
        async branchRange(ws: Repo, q: { refresh?: boolean; baseMode: GitRangeBaseMode }, signal?: AbortSignal): Promise<Record<string, any>> {
            signal?.throwIfAborted();
            if (q.refresh) {gitCache.invalidateMutable(ws.id);}
            const cacheKey = `${ws.id}:branch-range:${q.baseMode}`;
            const cached = gitCache.get<Record<string, any>>(cacheKey);
            if (cached) {return cached;}
            try {
                const range = await ranges.detectCommitRange(ws.rootPath, { baseMode: q.baseMode, signal });
                if (!range) {
                    const branchName = await ranges.getCurrentBranch(ws.rootPath);
                    signal?.throwIfAborted();
                    const resolved = await ranges.resolveBaseRef(ws.rootPath, q.baseMode);
                    signal?.throwIfAborted();
                    const result = {
                        onDefaultBranch: true as const, branchName, baseMode: resolved.baseMode,
                        ...(resolved.baseRef && { baseRef: resolved.baseRef }),
                        ...(resolved.baseModeFallback && { baseModeFallback: true as const }),
                    };
                    gitCache.set(cacheKey, result);
                    return result;
                }
                const [commits, baseSha, headSha] = await Promise.all([
                    loadGitHistory(ws.rootPath, { maxCount: 500, skip: 0 }, `${range.baseRef}..${range.headRef}`)
                        .then(items => items.map(commitJson)).catch(() => undefined),
                    loadGitHistory(ws.rootPath, { maxCount: 1, skip: 0 }, range.baseRef).then(items => items[0]?.hash).catch(() => undefined),
                    loadGitHistory(ws.rootPath, { maxCount: 1, skip: 0 }, range.headRef).then(items => items[0]?.hash).catch(() => undefined),
                ]);
                signal?.throwIfAborted();
                const result = { ...range, commits, baseSha, headSha, ...(range.files && { files: rangeFiles(range.files) }) };
                gitCache.set(cacheKey, result);
                return result;
            } catch {
                signal?.throwIfAborted();
                const branchName = await ranges.getCurrentBranch(ws.rootPath).catch(() => 'HEAD');
                return { onDefaultBranch: true, branchName };
            }
        },

        async branchRangeFiles(ws: Repo, baseMode: GitRangeBaseMode, signal?: AbortSignal) {
            try {
                const range = await ranges.detectCommitRange(ws.rootPath, { baseMode, signal });
                return { files: range ? rangeFiles(range.files ?? []) : [] };
            } catch {
                signal?.throwIfAborted();
                return { files: [] };
            }
        },

        async branchRangeDiff(ws: Repo, baseMode: GitRangeBaseMode, signal?: AbortSignal) {
            try {
                const range = await ranges.detectCommitRange(ws.rootPath, { baseMode, signal });
                if (!range) {return { diff: '' };}
                return { diff: await ranges.getRangeDiff(ws.rootPath, range.baseRef, 'HEAD', signal) };
            } catch {
                signal?.throwIfAborted();
                return { diff: '' };
            }
        },

        async branchRangeFileDiff(ws: Repo, filePath: string, q: { full?: boolean; baseMode: GitRangeBaseMode }, signal?: AbortSignal) {
            try {
                const range = await ranges.detectCommitRange(ws.rootPath, { baseMode: q.baseMode, signal });
                if (!range) {return { diff: '', path: filePath };}
                const { content } = await loadRangePatch(ws.rootPath, range.baseRef, 'HEAD', filePath.replace(/\\/g, '/'), {
                    contextLines: 99999, maxLines: q.full ? undefined : DIFF_LINE_LIMIT, signal,
                });
                return { ...patchContentResponse(content), path: filePath };
            } catch {
                signal?.throwIfAborted();
                return { diff: '', path: filePath };
            }
        },

        async branchRangeFileDiffContent(ws: Repo, filePath: string, baseMode: GitRangeBaseMode) {
            const resolved = await ranges.resolveBaseRef(ws.rootPath, baseMode);
            if (!resolved.baseRef) {throw notFound('Branch-range base');}
            return loadBranchRangeFileDiffContent(ws.rootPath, ws.id, baseMode, resolved.baseRef, filePath, gitCache);
        },

        /** Working-tree changes (absolute paths) with the stopped operation; untracked capped at 500. */
        async changes(ws: Repo, q?: { refresh?: boolean }) {
            const all = await workingTree.getAllChanges(ws.rootPath, { includeStats: true, ...(q?.refresh ? { throwOnError: true } : {}) });
            const repoState = await branches.getRepoState(ws.rootPath);
            const untracked = all.filter(c => c.stage === 'untracked');
            const untrackedTotal = untracked.length;
            const untrackedTruncated = untrackedTotal > MAX_UNTRACKED_FILES;
            const kept = untrackedTruncated
                ? [...untracked].sort((a, b) => a.filePath.localeCompare(b.filePath)).slice(0, MAX_UNTRACKED_FILES)
                : untracked;
            const changes = [...all.filter(c => c.stage !== 'untracked'), ...kept].map(c => ({
                ...c, status: gitStatusToChar(c.status), ...(c.originalPath ? { oldPath: c.originalPath } : {}),
            }));
            return { changes, repoState, ...(untrackedTruncated ? { untrackedTotal, untrackedTruncated: true as const } : {}) };
        },

        async workingTreeFileDiff(ws: Repo, filePath: string, q: { stage?: string; full?: boolean }, signal?: AbortSignal) {
            try {
                const { content } = await loadWorkingTreePatch(ws.rootPath, q.stage === 'staged' ? 'staged' : 'unstaged', filePath, {
                    contextLines: 99999, maxLines: q.full ? undefined : DIFF_LINE_LIMIT, signal,
                });
                return { ...patchContentResponse(content), path: filePath };
            } catch (error) {
                signal?.throwIfAborted();
                if (error instanceof NativeAddonLoadError) {throw internalError(error.message);}
                return { diff: '', path: filePath };
            }
        },

        async workingTreeFileContent(ws: Repo, filePath: string, stage: string | undefined) {
            if (!stage || !WORKING_TREE_CONTENT_STAGES.includes(stage as WorkingTreeContentStage)) {
                throw badRequest(`Invalid stage: expected one of ${WORKING_TREE_CONTENT_STAGES.join(', ')}`);
            }
            const absPath = resolveWorkingTreePath(ws.rootPath, filePath);
            if (!absPath) {throw badRequest(`Path is outside the workspace: ${filePath}`);}
            const changes = await workingTree.getAllChanges(ws.rootPath);
            const change = changes.find(c => c.stage === stage && resolveWorkingTreePath(ws.rootPath, c.filePath) === absPath);
            if (!change) {throw notFound(`Working-tree change (${stage}) for ${filePath}`);}
            const baseAbsPath = change.originalPath && (stage === 'staged' || change.status === 'renamed' || change.status === 'copied')
                ? resolveWorkingTreePath(ws.rootPath, change.originalPath) ?? absPath
                : absPath;
            try {
                return await loadWorkingTreeFileContent(
                    createWorkingTreeContentIO(ws.rootPath),
                    { requestPath: filePath, absPath, baseAbsPath, repoRoot: ws.rootPath, stage: stage as WorkingTreeContentStage },
                    { service: gitCache, workspaceId: ws.id },
                );
            } catch (err: any) {
                throw badRequest('Failed to read working-tree file content: ' + (err?.message || 'unknown error'));
            }
        },

        async branches(ws: Repo, q: { type: string; limit: number; offset: number; search?: string }) {
            const options = { limit: q.limit, offset: q.offset, searchPattern: q.search };
            if (q.type === 'local') {return { local: await branches.getLocalBranchesPaginated(ws.rootPath, options) };}
            if (q.type === 'remote') {return { remote: await branches.getRemoteBranchesPaginated(ws.rootPath, options) };}
            const [local, remote] = await Promise.all([
                branches.getLocalBranchesPaginated(ws.rootPath, options),
                branches.getRemoteBranchesPaginated(ws.rootPath, options),
            ]);
            return { local, remote };
        },

        async branchStatus(ws: Repo) {
            const status = await branches.getRepositoryStatus(ws.rootPath);
            return branches.getBranchStatus(ws.rootPath, status?.dirty ?? false);
        },

        repoState(ws: Repo) {
            return branches.getRepoState(ws.rootPath);
        },
    };
    return ops;
}

export type GitReadOps = ReturnType<typeof createGitReadOps>;

let shared: GitReadOps | undefined;
/** One set of read ops per process: the services hold no per-repo state. */
export function gitReadOps(): GitReadOps {
    return (shared ??= createGitReadOps());
}
