/**
 * Both sides of a pull request's changed file: from the clone's own objects
 * when both commits are there, else through the provider's file API. The
 * reads and the result rules are coc-native's (`git-file-content.ts`); this
 * keeps the provider fallback, its typed failures and the per-PR cache.
 */

import {
    buildProviderFileContent, GitFileNotFoundError, GitHubRateLimitError, loadPullRequestLocalFileContent, parseFullDiffAsync,
    resolveWorkingTreePath, toRepoRelative,
} from '@plusplusoneplusplus/coc-native';
import type { ProviderPullRequest, WorkingTreeFileContent } from '@plusplusoneplusplus/coc-native';
import { badRequest, notFound } from '../errors';

/** Reads a file's bytes at a commit through the provider REST API. */
export type PullRequestFileReader = (filePath: string, commitSha: string) => Promise<Uint8Array>;

export interface PullRequestFileContentRequest {
    repoRoot: string;
    originId: string;
    prId: string;
    filePath: string;
    pullRequest: ProviderPullRequest;
    getProviderDiff: () => Promise<string>;
    /** Provider file reader; absent when the provider cannot serve file content. */
    readFile?: PullRequestFileReader;
}

export type PullRequestFileContentFailureCode =
    | 'missing-pr-shas'
    | 'provider-not-supported'
    | 'content-unavailable';

export class PullRequestFileContentError extends Error {
    constructor(
        readonly code: PullRequestFileContentFailureCode,
        message: string,
    ) {
        super(message);
        this.name = 'PullRequestFileContentError';
    }
}

const contentCache = new Map<string, WorkingTreeFileContent>();

export function clearPullRequestFileContentCache(): void {
    contentCache.clear();
}

function resolveFilePath(repoRoot: string, requestPath: string): string {
    const absolutePath = resolveWorkingTreePath(repoRoot, requestPath);
    if (!absolutePath || requestPath.includes('\0')) {
        throw badRequest('Path is outside the workspace or invalid');
    }
    return toRepoRelative(repoRoot, absolutePath);
}

/** Both sides from the clone's own objects; `null` when either commit is not there. */
async function loadFromLocalObjects(
    repoRoot: string,
    requestPath: string,
    filePath: string,
    baseSha: string,
    headSha: string,
): Promise<WorkingTreeFileContent | null> {
    try {
        return await loadPullRequestLocalFileContent(repoRoot, requestPath, filePath, baseSha, headSha);
    } catch (error) {
        throw error instanceof GitFileNotFoundError ? notFound(error.resource) : error;
    }
}

async function loadFromProvider(
    request: PullRequestFileContentRequest,
    filePath: string,
    baseSha: string,
    headSha: string,
): Promise<WorkingTreeFileContent> {
    let diff: string;
    try {
        diff = await request.getProviderDiff();
    } catch (error) {
        if (error instanceof GitHubRateLimitError) throw error;
        throw new PullRequestFileContentError(
            'content-unavailable',
            `Pull request file metadata is unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    const file = (await parseFullDiffAsync(diff)).files.find(item => item.path === filePath);
    if (!file) throw notFound('Changed pull-request file');
    const read = request.readFile;
    if (!read) {
        throw new PullRequestFileContentError('provider-not-supported', 'Pull request file content is not supported for this remote');
    }
    try {
        const [base, head] = await Promise.all([
            file.status === 'added' ? Promise.resolve(null) : read(file.originalPath ?? filePath, baseSha),
            file.status === 'deleted' ? Promise.resolve(null) : read(filePath, headSha),
        ]);
        return buildProviderFileContent(request.filePath, baseSha, headSha, base, head);
    } catch (error) {
        if (error instanceof PullRequestFileContentError || error instanceof GitHubRateLimitError) throw error;
        throw new PullRequestFileContentError(
            'content-unavailable',
            `Pull request file content is unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

export async function loadPullRequestFileContent(
    request: PullRequestFileContentRequest,
): Promise<WorkingTreeFileContent> {
    const baseSha = request.pullRequest.baseSha?.trim();
    const headSha = request.pullRequest.headSha?.trim();
    if (!baseSha || !headSha) {
        throw new PullRequestFileContentError('missing-pr-shas', 'Pull request base and head SHAs are required');
    }
    const filePath = resolveFilePath(request.repoRoot, request.filePath);
    const cacheKey = `${request.originId}|${request.prId}|${headSha}|${filePath}`;
    const cached = contentCache.get(cacheKey);
    if (cached) return { ...cached, path: request.filePath };

    const local = await loadFromLocalObjects(
        request.repoRoot,
        request.filePath,
        filePath,
        baseSha,
        headSha,
    );
    const result = local ?? await loadFromProvider(request, filePath, baseSha, headSha);
    contentCache.set(cacheKey, result);
    return result;
}
