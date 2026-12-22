/**
 * One "Resolve with AI" path for every comment kind.
 *
 * Task, note, diff and work item comments store different records, but a
 * resolve run needs the same thing from each: where the comment sits, what it
 * says, and its thread. Adapters turn each record into a
 * {@link ResolveCommentItem}; coc-native renders them into one of two prompt
 * shapes (`rust/core/src/comment_resolution.rs`):
 *
 * - `buildDocumentResolvePrompt`: revise one document (task file, note,
 *   work item plan) and output it whole.
 * - `buildDiffResolvePrompt`: address comments on code changes across
 *   files, reading the diff with tools.
 *
 * Every run gets the `resolve-comments` tool and is enqueued through
 * {@link enqueueCommentResolution}.
 */

import * as path from 'path';
import type { CreateTaskInput } from '@plusplusoneplusplus/forge';
import type { DiffComment } from '@plusplusoneplusplus/coc-shared';
import type { ResolveCommentItem } from '@plusplusoneplusplus/coc-native';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import type { TaskComment } from '../tasks/comments/task-comments-manager';
import type { NoteComment } from '../notes/notes-comments-types';

export { buildDiffResolvePrompt, buildDocumentResolvePrompt } from '@plusplusoneplusplus/coc-native';
export type { ResolveCommentItem };

// ============================================================================
// Adapters
// ============================================================================

export function taskCommentResolveItem(c: TaskComment): ResolveCommentItem {
    return {
        id: c.id,
        location: `Line ${c.selection.startLine}`,
        selectedText: c.selectedText,
        comment: c.comment,
        author: c.author,
        category: c.category,
        tags: c.tags,
        previousAiResponse: c.aiResponse,
        replies: (c.replies ?? []).map(r => ({ author: r.author, text: r.text })),
        order: c.selection.startLine,
    };
}

export function diffCommentResolveItem(c: DiffComment): ResolveCommentItem {
    const wholeFile = c.scope === 'file';
    return {
        id: c.id,
        location: wholeFile ? 'Whole file' : c.selection?.diffLineStart != null ? `Diff line ${c.selection.diffLineStart}` : undefined,
        selectedText: wholeFile ? undefined : c.selectedText,
        comment: c.comment,
        author: c.author,
        tags: c.tags,
        previousAiResponse: c.aiResponse,
        replies: (c.replies ?? []).map(r => ({ author: r.author, text: r.text })),
        order: c.selection?.diffLineStart ?? 0,
    };
}

export function noteCommentResolveItem(c: NoteComment): ResolveCommentItem {
    return {
        id: c.id,
        selectedText: c.anchor.quotedText,
        contextBefore: c.anchor.prefix || undefined,
        contextAfter: c.anchor.suffix || undefined,
        comment: c.comment,
        previousAiResponse: c.aiResponse,
        replies: (c.replies ?? []).map(r => ({ author: r.author, text: r.text })),
        order: new Date(c.createdAt).getTime(),
    };
}

// ============================================================================
// Enqueue
// ============================================================================

export interface CommentResolutionRun {
    workspaceId: string;
    /** The workspace checkout; the chat runs there. */
    rootPath: string;
    prompt: string;
    /** `ask` revises one document; `autopilot` edits code. */
    mode: 'ask' | 'autopilot';
    /** Files to attach, relative to `rootPath`. */
    files?: string[];
    /** The resolve-comments tool's binding (`resolveComments` or `resolveDiffCommentsMulti`). */
    binding: Record<string, unknown>;
    skills?: string[];
    displayName: string;
}

/** Enqueue a resolve chat with the `resolve-comments` tool; returns the task id. */
export function enqueueCommentResolution(bridge: MultiRepoQueueRouter, run: CommentResolutionRun): string {
    bridge.getOrCreateBridge(run.rootPath);
    const queueManager = bridge.registry.getQueueForRepo(run.rootPath);
    const input: CreateTaskInput = {
        type: 'chat',
        priority: 'normal',
        // repoId makes the resulting process inherit the workspace, so the
        // conversation shows in the workspace's Activity history.
        repoId: run.workspaceId,
        payload: {
            kind: 'chat',
            mode: run.mode,
            prompt: run.prompt,
            tools: ['resolve-comments'],
            workspaceId: run.workspaceId,
            workingDirectory: run.rootPath,
            context: {
                ...(run.files?.length ? { files: run.files.map(f => path.resolve(run.rootPath, f)) } : {}),
                ...run.binding,
                ...(run.skills?.length ? { skills: run.skills } : {}),
            },
        },
        config: {},
        displayName: run.displayName,
    };
    return queueManager.enqueue(input);
}
