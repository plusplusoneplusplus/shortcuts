/**
 * One "Resolve with AI" path for every comment kind.
 *
 * Task, note, diff and work item comments store different records, but a
 * resolve run needs the same thing from each: where the comment sits, what it
 * says, and its thread. Adapters turn each record into a
 * {@link ResolveCommentItem}; one renderer writes every item, and two prompt
 * shapes cover the two kinds of run:
 *
 * - {@link buildDocumentResolvePrompt}: revise one document (task file, note,
 *   work item plan) and output it whole.
 * - {@link buildDiffResolvePrompt}: address comments on code changes across
 *   files, reading the diff with tools.
 *
 * Every run gets the `resolve-comments` tool and is enqueued through
 * {@link enqueueCommentResolution}.
 */

import * as path from 'path';
import type { CreateTaskInput, DiffComment } from '@plusplusoneplusplus/forge';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import type { TaskComment } from '../tasks/comments/task-comments-manager';
import type { CommentThread } from '../notes/notes-comments-types';

/** A comment ready to be written into a resolve prompt. */
export interface ResolveCommentItem {
    /** The id the model passes to `resolve_comment`. */
    id: string;
    /** Where the comment sits, e.g. `Line 12`, `Diff line 3`, `Whole file`. */
    location?: string;
    selectedText?: string;
    contextBefore?: string;
    contextAfter?: string;
    comment: string;
    author?: string;
    category?: string;
    tags?: string[];
    previousAiResponse?: string;
    replies: Array<{ author?: string; text: string }>;
    /** Sort key within its file; lower first. */
    order: number;
}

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

/** A note thread's first comment is the comment; the rest are replies. */
export function noteThreadResolveItem(t: CommentThread): ResolveCommentItem {
    const [first, ...rest] = t.comments;
    return {
        id: t.id,
        selectedText: t.anchor.quotedText,
        contextBefore: t.anchor.prefix || undefined,
        contextAfter: t.anchor.suffix || undefined,
        comment: first?.content ?? '',
        replies: rest.map(c => ({ text: c.content })),
        order: new Date(t.createdAt).getTime(),
    };
}

// ============================================================================
// Rendering
// ============================================================================

function renderItem(item: ResolveCommentItem, index: number, heading: string): string {
    let block = `${heading} Comment ${index + 1}${item.location ? ` (${item.location})` : ''}\n\n`;
    block += `**ID:** \`${item.id}\`\n\n`;
    if (item.selectedText) block += '**Selected Text:**\n```\n' + item.selectedText + '\n```\n\n';
    if (item.contextBefore) block += `**Context before:** …${item.contextBefore}\n\n`;
    if (item.contextAfter) block += `**Context after:** ${item.contextAfter}…\n\n`;
    // Empty bodies exist in records written before a body was required.
    if (item.comment.trim()) block += `**Comment:** ${item.comment}\n\n`;
    if (item.author?.trim()) block += `**Author:** ${item.author.trim()}\n\n`;
    if (item.category?.trim()) block += `**Category:** ${item.category.trim()}\n\n`;
    const tags = (item.tags ?? []).map(t => t.trim()).filter(Boolean);
    if (tags.length) block += `**Tags:** ${tags.join(', ')}\n\n`;
    if (item.previousAiResponse?.trim()) block += `**Previous AI Response:**\n${item.previousAiResponse}\n\n`;
    const replies = item.replies.filter(r => r.text?.trim()).map(r => `> ${r.author ? `${r.author}: ` : ''}${r.text}`);
    if (replies.length) block += `**Replies:**\n${replies.join('\n')}\n\n`;
    return block;
}

function userContextSection(userContext?: string): string {
    return userContext?.trim() ? `\n## Additional Context from User\n\n${userContext.trim()}\n` : '';
}

const RESOLVE_TOOL_RULES =
    '- Call `resolve_comment` with the comment\'s ID and a brief summary of the change for each comment you address.\n'
    + '- Do NOT call `resolve_comment` for comments you cannot address (ambiguous, need clarification, out of scope).\n';

/** Revise one document; the model outputs the whole revised document. */
export function buildDocumentResolvePrompt(input: {
    displayPath: string;
    absolutePath?: string;
    documentContent?: string;
    items: ResolveCommentItem[];
    userContext?: string;
}): string {
    const items = [...input.items].sort((a, b) => a.order - b.order);
    let prompt = '# Document Revision Request\n\n';
    prompt += 'Please review and address the following comments in the document.\n';
    prompt += 'For each comment, make the necessary changes to the document.\n\n';
    prompt += '---\n\n';
    prompt += `## File: ${input.displayPath}\n\n`;
    if (input.absolutePath) prompt += `The document is located at: ${input.absolutePath}\n`;
    if (input.documentContent) {
        prompt += '\n### Current Document Content\n\n```markdown\n' + input.documentContent + '\n```\n\n';
    } else {
        prompt += 'Read it using your tools before making changes.\n\n';
    }
    items.forEach((item, i) => {
        prompt += renderItem(item, i, '###');
        prompt += '**Requested Action:** Revise this section to address the comment.\n\n';
    });
    prompt += '---\n\n# Instructions\n\n';
    prompt += '- For each comment above, modify the corresponding section in the document.\n';
    prompt += '- Preserve the overall document structure and formatting.\n';
    prompt += '- Output the COMPLETE revised document content, with no markdown fencing or explanation.\n';
    prompt += RESOLVE_TOOL_RULES;
    return prompt + userContextSection(input.userContext);
}

/**
 * Address comments on code changes across files. Returns `''` when no file
 * has a comment.
 */
export function buildDiffResolvePrompt(input: {
    files: Array<{ filePath: string; items: ResolveCommentItem[] }>;
    oldRef: string;
    newRef: string;
    userContext?: string;
}): string {
    const files = input.files.filter(f => f.items.length > 0);
    if (files.length === 0) return '';
    let prompt = '# Code Review Comment Resolution\n\n';
    prompt += `You are addressing review comments on code changes from \`${input.oldRef}\` to \`${input.newRef}\`.\n`;
    prompt += 'Use your tools to examine the actual code changes for each file listed below.\n\n';
    prompt += '## Files with Open Comments\n\n';
    files.forEach((file, fileIdx) => {
        prompt += `### File ${fileIdx + 1}: \`${file.filePath}\`\n\n`;
        [...file.items].sort((a, b) => a.order - b.order).forEach((item, i) => { prompt += renderItem(item, i, '####'); });
    });
    prompt += '## Instructions\n\n';
    prompt += `- For each file, examine the diff between \`${input.oldRef}\` and \`${input.newRef}\` with your tools.\n`;
    prompt += '- Address each comment in the context of the actual code changes; comments can span files.\n';
    prompt += RESOLVE_TOOL_RULES;
    return prompt + userContextSection(input.userContext);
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
