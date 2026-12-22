import * as path from 'path';
import { parseFullDiffAsync } from '@plusplusoneplusplus/coc-native';
import { execGitAsync } from '@plusplusoneplusplus/coc-native';
import type { ProviderPullRequest } from '@plusplusoneplusplus/coc-native';
import { badRequest, notFound } from '../errors';
import { loadRefFileContent, parseRefFileChanges } from './ref-file-content';
import {
    isBinaryBuffer,
    MAX_WORKING_TREE_CONTENT_BYTES,
    resolveWorkingTreePath,
    toRepoRelative,
} from './working-tree-file-content';
import type { WorkingTreeFileContent, WorkingTreeFileSide } from './working-tree-file-content';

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

interface ProviderFileContent {
    bytes: Buffer;
    binary: boolean;
}

const contentCache = new Map<string, WorkingTreeFileContent>();

export function clearPullRequestFileContentCache(): void {
    contentCache.clear();
}

function isMissingObjectError(error: unknown): boolean {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    return message.includes('bad object')
        || message.includes('unknown revision')
        || message.includes('invalid object')
        || message.includes('not a valid object name')
        || message.includes('needed a single revision');
}

function resolveFilePath(repoRoot: string, requestPath: string): string {
    const absolutePath = resolveWorkingTreePath(repoRoot, requestPath);
    if (!absolutePath || requestPath.includes('\0')) {
        throw badRequest('Path is outside the workspace or invalid');
    }
    return toRepoRelative(repoRoot, absolutePath);
}

async function loadFromLocalObjects(
    repoRoot: string,
    requestPath: string,
    filePath: string,
    baseSha: string,
    headSha: string,
): Promise<WorkingTreeFileContent | null> {
    try {
        const output = await execGitAsync(
            ['diff', '--name-status', '-z', '-M', '-C', baseSha, headSha, '--'],
            repoRoot,
        );
        const change = parseRefFileChanges(output).find(item => item.path === filePath);
        if (!change) throw notFound('Changed pull-request file');
        return await loadRefFileContent(repoRoot, requestPath, baseSha, headSha, change);
    } catch (error) {
        if (isMissingObjectError(error)) return null;
        throw error;
    }
}

async function fetchProviderFile(read: PullRequestFileReader, ref: string, filePath: string): Promise<ProviderFileContent> {
    const bytes = Buffer.from(await read(filePath, ref));
    return { bytes, binary: isBinaryBuffer(bytes) };
}

function buildProviderResult(
    requestPath: string,
    baseSha: string,
    headSha: string,
    base: ProviderFileContent | null,
    head: ProviderFileContent | null,
): WorkingTreeFileContent {
    const side = (ref: string, value: ProviderFileContent | null): WorkingTreeFileSide => ({
        content: value?.bytes.toString('utf8') ?? '',
        ref,
        exists: value !== null,
    });
    const tooLarge = (base?.bytes.length ?? 0) > MAX_WORKING_TREE_CONTENT_BYTES
        || (head?.bytes.length ?? 0) > MAX_WORKING_TREE_CONTENT_BYTES;
    const binary = !tooLarge && (base?.binary === true || head?.binary === true);
    const result: WorkingTreeFileContent = {
        path: requestPath,
        fileName: path.basename(requestPath),
        language: path.extname(requestPath).replace(/^\./, '').toLowerCase(),
        base: side(baseSha, base),
        head: side(headSha, head),
        binary,
        tooLarge,
    };
    if (binary || tooLarge) {
        result.base.content = '';
        result.head.content = '';
    }
    return result;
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
            file.status === 'added' ? Promise.resolve(null) : fetchProviderFile(read, baseSha, file.originalPath ?? filePath),
            file.status === 'deleted' ? Promise.resolve(null) : fetchProviderFile(read, headSha, filePath),
        ]);
        return buildProviderResult(request.filePath, baseSha, headSha, base, head);
    } catch (error) {
        if (error instanceof PullRequestFileContentError) throw error;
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
