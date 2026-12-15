/**
 * Work item actions that start work, called by WorkItemService: execute as a
 * queue task, submit execution commits as a PR, start an AI review, resolve
 * comments as a Run# session, and create a work item from a chat.
 *
 * Each op stays thin: resolve the scope, parse the shared AI settings, call
 * the matching command service, and turn a plain command failure into a 400.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { APIError, badRequest } from '../errors';
import {
    resolveWorkItemScope,
    type ResolvedWorkItemScope,
    type WorkItemOpScope,
} from './work-item-scope';
import type { WorkItemStore } from './types';
import type { EnqueueFunction } from './work-item-executor';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { TaskCommentsManager } from '../tasks/comments/task-comments-manager';
import { DiffCommentsManager } from '../tasks/comments/diff-comments-manager';
import { parseWorktreeExecutionRequest } from '../worktree/worktree-request';
import {
    parseSkillNamesField,
    parseExecutionModeField,
    parseWorkItemAiSettings,
} from './work-item-execution-settings';
import type {
    WorkItemCommandOptions,
    WorkItemCommandResult,
    WorkItemCommandRunner,
    WorkItemExecutionCommandContext,
} from './work-item-execution-shared';
import { executeWorkItemCommand } from './work-item-execution-command';
import { submitWorkItemPrCommand } from './work-item-pr-submission-command';
import { startWorkItemAiReviewCommand } from './work-item-ai-review-command';
import {
    parseCommentResolutionType,
    resolveWorkItemCommentsCommand,
    type WorkItemCommentResolutionContext,
} from './work-item-comment-resolution-command';
import { createWorkItemFromChatCommand } from './work-item-from-chat-command';

export type { WorkItemCommandOptions, WorkItemCommandResult, WorkItemCommandRunner };

export interface WorkItemExecutionOpsContext {
    workItemStore: WorkItemStore;
    processStore: ProcessStore;
    enqueue?: EnqueueFunction;
    getWsServer?: () => ProcessWebSocketServer;
    getWorkflowEnabled?: () => boolean;
    /** Whether the opt-in Git worktree execution feature flag is enabled on this server. */
    getGitWorktreeExecutionEnabled?: () => boolean;
    runCommand?: WorkItemCommandRunner;
    /** Provider PR API seam (tests). Defaults to the connected-account REST client. */
    pullRequestsApi?: WorkItemExecutionCommandContext['pullRequestsApi'];
    /** CoC data directory (e.g. ~/.coc). When provided, a placeholder task file is
     *  created in the workspace tasks folder as soon as execution is enqueued so that
     *  the Tasks panel shows live activity immediately. */
    dataDir?: string;
}

async function resolveExecutionScope(
    ctx: WorkItemExecutionOpsContext,
    op: WorkItemOpScope,
): Promise<ResolvedWorkItemScope> {
    if (op.kind === 'origins' && !op.workspaceId) {
        throw badRequest('workspaceId is required for origin-scoped Work Item execution actions');
    }
    return resolveWorkItemScope(ctx, op.kind, op.scopeId, op.workspaceId);
}

/**
 * Runs a command. {@link APIError}s (404/409/…) keep their status; anything
 * else becomes a 400 with the original message, matching the legacy behavior.
 */
async function runCommand<T>(run: () => Promise<T>, fallbackMessage?: string): Promise<T> {
    try {
        return await run();
    } catch (err) {
        if (err instanceof APIError) {
            throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        throw badRequest(message || fallbackMessage || 'Command failed');
    }
}

/** Free-form JSON body of an action; the command parsers validate it. */
export type WorkItemActionBody = Record<string, any>;

export function createWorkItemExecutionOps(ctx: WorkItemExecutionOpsContext) {
    const { dataDir, getWorkflowEnabled } = ctx;
    const commandCtx: WorkItemExecutionCommandContext = ctx;
    const commentCtx: WorkItemCommentResolutionContext = {
        ...ctx,
        taskCommentsManager: new TaskCommentsManager(ctx.processStore.getDatabase(), dataDir ?? ''),
        diffCommentsManager: new DiffCommentsManager(ctx.processStore.getDatabase(), dataDir ?? ''),
    };
    const requireEnqueue = () => {
        if (!ctx.enqueue) {
            throw badRequest('Task execution is not available');
        }
    };

    return {
        /** Executes a work item as a queue task. */
        async execute(op: WorkItemOpScope, workItemId: string, body: WorkItemActionBody = {}) {
            requireEnqueue();
            return runCommand(async () => {
                const scope = await resolveExecutionScope(ctx, op);
                const worktree = parseWorktreeExecutionRequest(body.worktree);
                if (!worktree.ok) {
                    throw badRequest(worktree.error);
                }
                return executeWorkItemCommand(commandCtx, {
                    workItemId,
                    storageRepoId: scope.storageRepoId,
                    commandRepoId: scope.commandRepoId,
                    settings: parseWorkItemAiSettings(body),
                    skillNames: parseSkillNamesField(body.skillNames),
                    worktree: worktree.value,
                    executionMode: parseExecutionModeField(body.executionMode),
                    mode: body.mode,
                });
            });
        },

        /** Creates a PR from eligible execution commits. */
        async submitPr(op: WorkItemOpScope, workItemId: string, body: WorkItemActionBody = {}) {
            if (getWorkflowEnabled?.() !== true) {
                throw badRequest('Work Item PR submission requires workItems.workflow.enabled');
            }
            return runCommand(async () => {
                const scope = await resolveExecutionScope(ctx, op);
                return submitWorkItemPrCommand(commandCtx, {
                    workItemId,
                    storageRepoId: scope.storageRepoId,
                    commandRepoId: scope.commandRepoId,
                    changeId: body.changeId,
                    title: body.title,
                    body: body.body,
                    baseBranch: body.baseBranch,
                    branchName: body.branchName,
                });
            }, 'Failed to submit PR');
        },

        /** Enqueues an explicit AI review for the Review state. */
        async aiReview(op: WorkItemOpScope, workItemId: string, body: WorkItemActionBody = {}) {
            if (getWorkflowEnabled?.() !== true) {
                throw badRequest('Work Item AI review requires workItems.workflow.enabled');
            }
            requireEnqueue();
            return runCommand(async () => {
                const scope = await resolveExecutionScope(ctx, op);
                return startWorkItemAiReviewCommand(commandCtx, {
                    workItemId,
                    storageRepoId: scope.storageRepoId,
                    commandRepoId: scope.commandRepoId,
                    settings: parseWorkItemAiSettings(body),
                });
            }, 'Failed to start AI review');
        },

        /** Resolves comments as a Run# session. */
        async resolveComments(op: WorkItemOpScope, workItemId: string, body: WorkItemActionBody = {}) {
            requireEnqueue();
            return runCommand(async () => {
                const scope = await resolveExecutionScope(ctx, op);
                return resolveWorkItemCommentsCommand(
                    commentCtx,
                    {
                        workItemId,
                        storageRepoId: scope.storageRepoId,
                        commandRepoId: scope.commandRepoId,
                        type: parseCommentResolutionType(body.type),
                        commitSha: body.commitSha,
                        sourceRunIndex: body.sourceRunIndex,
                        model: body.model,
                    },
                );
            });
        },

        /** Creates a work item in workspace `repoId` from a chat (`processId`). */
        async createFromChat(repoId: string, body: WorkItemActionBody) {
            return runCommand(() => createWorkItemFromChatCommand(commandCtx, {
                repoId,
                processId: body.processId,
                id: body.id,
                title: body.title,
                description: body.description,
                priority: body.priority,
                tags: body.tags,
                extractPlan: !!body.extractPlan,
            }));
        },
    };
}

export type WorkItemExecutionOps = ReturnType<typeof createWorkItemExecutionOps>;
