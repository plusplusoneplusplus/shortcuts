/**
 * Resolve Comments Executor
 *
 * Concrete executor for resolve-comments chat tasks.
 * Injects a `resolve_comment` AI tool so the model can explicitly mark each
 * comment it addresses, then broadcasts WebSocket events and persists comment
 * status after the AI call completes.
 *
 * Extends ChatBaseExecutor so that the shared execute() lifecycle is reused.
 * The `buildModeOptions()` creates the resolve-comment tool and stores
 * what it noted in a per-process Map for retrieval after the AI call.
 */

import type { ProcessStore, QueuedTask } from '@plusplusoneplusplus/forge';
import type { Tool } from '../../agents';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';
import type { ChatPayload } from '../tasks/task-types';
import { createResolveCommentTool } from '../llm-tools/resolve-comment-tool';
import type { ChatModeAIOptions, ChatModeExecutionResult, ChatModeExecutorOptions, OpenTurnTools, OwnTools, TurnToolsRequest } from './chat-base-executor';
import { ChatBaseExecutor } from './chat-base-executor';
import { buildChatModeDirective, prependChatModeDirective, systemMessageBuilder } from '@plusplusoneplusplus/coc-native';
import type { ProcessWebSocketServer } from '../streaming/websocket';

// ============================================================================
// ResolveCommentsExecutor
// ============================================================================

export class ResolveCommentsExecutor extends ChatBaseExecutor {
    private readonly getWsServer?: () => ProcessWebSocketServer | undefined;

    /** What says which comments the AI addressed, keyed by processId during execution. */
    private readonly addressed = new Map<string, () => string[]>();

    constructor(
        store: ProcessStore,
        options: ChatModeExecutorOptions,
        getWsServer?: () => ProcessWebSocketServer | undefined,
        dataDir?: string,
    ) {
        super(store, options, dataDir);
        this.getWsServer = getWsServer;
    }

    /**
     * Execute a resolve-comments chat task.
     *
     * Flow:
     * 1. Update process store with preview
     * 2. Call this.execute(task, aiPrompt) — buildModeOptions() injects the resolve_comment tool
     * 3. Read resolved comment IDs from the Map populated during buildModeOptions()
     * 4. Persist comment status and broadcast WS events (best-effort)
     * 5. Return { revisedContent, commentIds }
     */
    async executeTask(task: QueuedTask, preparedSandbox?: import('@plusplusoneplusplus/coc-shared/coc').SandboxInfo): Promise<ChatModeExecutionResult & { revisedContent?: string; commentIds: string[] }> {
        const payload = task.payload as unknown as ChatPayload;
        const aiPrompt = payload.prompt;
        const processId = toQueueProcessId(task.id);
        await this.describeChat(processId, payload);

        try {
            const chatResult = await this.execute(task, aiPrompt, preparedSandbox);

            const commentIds = this.addressed.get(processId)?.() ?? askedComments(payload);
            await this.markResolved(payload, commentIds);
            return { ...chatResult, revisedContent: chatResult.response, commentIds };
        } finally {
            this.addressed.delete(processId);
        }
    }

    /** The chat's preview names what is resolved, not the prompt. */
    private async describeChat(processId: string, payload: ChatPayload): Promise<void> {
        const rc = payload.context?.resolveComments;
        const rdcm = payload.context?.resolveDiffCommentsMulti;
        const commentCount = askedComments(payload).length;
        const fileCount = rdcm?.files?.length;
        const targetFile = rc?.filePath || rc?.documentUri || (fileCount ? `${fileCount} file(s)` : 'document');
        const previewPrefix = fileCount ? `Resolve ${commentCount} comment(s) across ${fileCount} file(s)` : `Resolve ${commentCount} comment(s) in ${targetFile}`;
        try {
            await this.store.updateProcess(processId, {
                fullPrompt: payload.prompt,
                promptPreview: previewPrefix,
            });
        } catch {
            // Non-fatal: store may be a stub
        }
    }

    /** Persist the comments' status and broadcast it (best-effort). */
    private async markResolved(payload: ChatPayload, commentIds: string[]): Promise<void> {
        const rc = payload.context?.resolveComments;
        const rdcm = payload.context?.resolveDiffCommentsMulti;
        // Server-side resolution: persist comment status and broadcast WS events
        if (this.dataDir && rc?.wsId && commentIds.length > 0) {
            try {
                const { TaskCommentsManager } = await import('../tasks/comments/task-comments-handler');
                const mgr = new TaskCommentsManager(this.store.getDatabase());
                const wsServer = this.getWsServer?.();
                await Promise.all(
                    commentIds.map(async (id) => {
                        try {
                            await mgr.updateComment(rc.wsId!, rc.filePath, id, { status: 'resolved' });
                            if (wsServer) {
                                wsServer.broadcastFileEvent(rc.filePath, {
                                    type: 'comment-resolved',
                                    filePath: rc.filePath,
                                    commentId: id,
                                });
                            }
                        } catch {
                            // Non-fatal: best-effort resolution
                        }
                    })
                );
            } catch {
                // Non-fatal: server-side resolution is best-effort
            }
        }

        // Server-side resolution for multi-file diff comments
        if (this.dataDir && rdcm?.wsId && commentIds.length > 0) {
            try {
                const { DiffCommentsManager } = await import('../tasks/comments/diff-comments-manager');
                const manager = new DiffCommentsManager(this.store.getDatabase());
                const wsServer = this.getWsServer?.();
                // Build a commentId→storageKey lookup from files[]
                const commentToStorageKey = new Map<string, string>();
                for (const file of rdcm.files) {
                    for (const id of file.commentIds) {
                        commentToStorageKey.set(id, file.storageKey);
                    }
                }
                // Resolve each comment the AI addressed
                await Promise.all(
                    commentIds.map(async (commentId) => {
                        try {
                            const storageKey = commentToStorageKey.get(commentId);
                            if (!storageKey) return;
                            await manager.updateComment(rdcm.wsId, storageKey, commentId, { status: 'resolved' });
                            if (wsServer) {
                                wsServer.broadcastProcessEvent({
                                    type: 'diff-comment-updated',
                                    action: 'updated',
                                    workspaceId: rdcm.wsId,
                                    storageKey,
                                    commentId,
                                });
                            }
                        } catch {
                            // Non-fatal: best-effort resolution
                        }
                    })
                );
            } catch {
                // Non-fatal: server-side resolution is best-effort
            }
        }
    }

    override async openTurnTools(request: TurnToolsRequest): Promise<OpenTurnTools> {
        await this.describeChat(request.chatId, request.payload);
        return super.openTurnTools(request);
    }

    protected async buildOwnTools(_processId: string, payload: ChatPayload): Promise<OwnTools & { addressed: () => string[] }> {
        const { tool, getResolvedIds } = createResolveCommentTool();
        // An AI that marked none addressed them all.
        const addressed = () => {
            const resolved = getResolvedIds();
            return resolved.length > 0 ? resolved : askedComments(payload);
        };
        return {
            tools: [tool as Tool<unknown>], toolGuidance: '', addressed,
            settle: () => this.markResolved(payload, addressed()),
        };
    }

    protected async buildModeOptions(
        task: QueuedTask,
        prompt: string,
        _workingDirectory: string | undefined,
    ): Promise<ChatModeAIOptions> {
        const processId = toQueueProcessId(task.id);
        const payload = task.payload as unknown as ChatPayload;
        const { tools, addressed } = await this.buildOwnTools(processId, payload);
        this.addressed.set(processId, addressed);
        const isMultiFile = !!payload.context?.resolveDiffCommentsMulti;
        // Resolve-comments is a user-facing agent session (AC-03): append the
        // admin global system prompt via the shared builder. No-op when unset,
        // preserving the prior `undefined` default. The single-file read-only
        // constraint rides the user turn instead of this message, so a follow-up
        // (which routes through FollowUpExecutor) keeps the same prefix.
        const systemMessage = await systemMessageBuilder()
            .appendGlobalSystemPrompt(this.resolveGlobalSystemPrompt())
            .build();
        return {
            agentMode: isMultiFile ? 'autopilot' : 'interactive',
            systemMessage,
            tools,
            effectivePrompt: isMultiFile
                ? prompt
                : prependChatModeDirective(prompt, buildChatModeDirective({ mode: 'ask' })),
        };
    }
}

/** The comments the task was given. */
function askedComments({ context }: ChatPayload): string[] {
    return context?.resolveComments?.commentIds
        ?? context?.resolveDiffCommentsMulti?.files?.flatMap(file => file.commentIds) ?? [];
}
