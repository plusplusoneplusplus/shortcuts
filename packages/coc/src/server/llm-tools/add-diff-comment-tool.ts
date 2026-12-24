/**
 * Factory that creates a per-invocation `add_diff_comment` custom tool
 * for commit chat. The AI calls this tool to leave persistent, anchored
 * review comments on specific lines of a commit diff.
 *
 * Per-invocation factory pattern: each AI call gets its own state,
 * avoiding cross-request contamination. Pre-bound context (workspace,
 * commit, parent) is closed over so the AI only provides per-call values.
 */

import type { DiffCommentContext } from '@plusplusoneplusplus/coc-shared';
import { execGitAsync } from '@plusplusoneplusplus/coc-native';
import type { DiffCommentsManager } from '../tasks/comments/diff-comments-manager';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { GIT_MAX_BUFFER } from '../routes/api-shared';
import { callNativeTool, nativeTool } from './native-tool';

export interface AddDiffCommentArgs {
    filePath: string;
    lineStart: number;
    lineEnd?: number;
    side: 'added' | 'removed' | 'context';
    comment: string;
    selectedText?: string;
    category?: 'bug' | 'question' | 'suggestion' | 'praise' | 'nitpick' | 'general';
}

export interface AddDiffCommentDeps {
    manager: DiffCommentsManager;
    workspaceId: string;
    commitHash: string;
    parentHash: string;
    workingDirectory: string;
    getWsServer?: () => ProcessWebSocketServer | undefined;
}

interface AddedComment {
    commentId: string;
    filePath: string;
    lineStart: number;
    lineEnd: number;
    category: string;
}

const DIFF_TIMEOUT_MS = 10_000;

const gitIn = (workingDirectory: string) => ({
    'git.exec': (args: string[]) => execGitAsync(args, workingDirectory, { timeout: DIFF_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER }),
});

/**
 * The unified diff of one file between two refs, or what an initial commit
 * (whose parent does not resolve) added.
 *
 * The returned text has lost its final line ending, because every command that
 * crosses the native boundary does. That is invisible here: a diff is a
 * rendering rather than a file's bytes, and its parser skips the empty string a
 * trailing newline leaves behind.
 */
export function getFileDiff(workingDirectory: string, parentHash: string, commitHash: string, filePath: string): Promise<string> {
    return callNativeTool('diffs.file', { filePath }, { context: () => ({ parentHash, commitHash }), host: gitIn(workingDirectory) });
}

/**
 * Create a per-invocation `add_diff_comment` tool with pre-bound commit context.
 *
 * Returns:
 * - `tool` — the Tool object to register on the AI session.
 * - `getAddedComments()` — accessor for post-execution summary.
 */
export function createAddDiffCommentTool({ manager, workspaceId, commitHash, parentHash, workingDirectory, getWsServer }: AddDiffCommentDeps) {
    const addedComments: AddedComment[] = [];
    const tool = nativeTool<unknown>('add_diff_comment', {
        served: true,
        context: () => ({ workspaceId, commitHash, parentHash, workingDirectory }),
        host: {
            ...gitIn(workingDirectory),
            'diffComments.add': async (context: DiffCommentContext, data: Parameters<DiffCommentsManager['addComment']>[2]) => {
                const comment = await manager.addComment(workspaceId, context, data);
                const storageKey = manager.hashContext(context);
                getWsServer?.()?.broadcastProcessEvent({ type: 'diff-comment-updated', action: 'added', workspaceId, storageKey, comment });
                return comment;
            },
            'diffComments.added': (comment: AddedComment) => { addedComments.push(comment); },
        },
    });
    return { tool, getAddedComments: () => [...addedComments] };
}
