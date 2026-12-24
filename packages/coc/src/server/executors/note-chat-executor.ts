/**
 * Note Chat Executor
 *
 * Concrete executor for note-chat tasks. Extends ChatBaseExecutor.
 * The note path is prepended to the user's first message by the client;
 * the AI reads the note file via its file-reading tools as needed.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AgentMode } from '../../agents';
import type {
    ProcessStore,
    QueuedTask,
} from '@plusplusoneplusplus/forge';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';
import type { ChatPayload } from '../tasks/task-types';
import type { ChatModeAIOptions, ChatModeExecutorOptions, ChatModeExecutionResult, OwnTools } from './chat-base-executor';
import { ChatBaseExecutor } from './chat-base-executor';
import {
    buildFollowUpSuggestionsAddon,
    buildSearchConversationsAddon,
    buildTavilyWebSearchAddon,
} from './prompt-builder';
import { applyLlmToolPreferences } from '@plusplusoneplusplus/coc-native';
import { systemMessageBuilder } from '@plusplusoneplusplus/coc-native';
import { readEffectiveDisabledLlmTools, readRepoPreferences } from '../preferences-handler';
import { getNotesRoot } from '../notes/notes-paths';

// ============================================================================
// Executor
// ============================================================================

export class NoteChatExecutor extends ChatBaseExecutor {
    constructor(
        store: ProcessStore,
        options: ChatModeExecutorOptions,
        dataDir?: string,
    ) {
        super(store, options, dataDir);
    }

    /**
     * Override execute to inject the note model preference when the task has no explicit model.
     */
    async execute(task: QueuedTask, prompt: string, preparedSandbox?: import('@plusplusoneplusplus/coc-shared/coc').SandboxInfo): Promise<ChatModeExecutionResult> {
        const payload = task.payload as unknown as ChatPayload;
        const wsId = payload.workspaceId;

        // Inject the note model preference when the task has no explicit model.
        // Resolution: task.config.model > defaultModels.note > lastModels.note > 'claude-sonnet-4.6'.
        if (!task.config.model) {
            const repoPrefs = this.dataDir && wsId
                ? readRepoPreferences(this.dataDir, wsId)
                : undefined;
            const noteModel = repoPrefs?.defaultModels?.note
                ?? repoPrefs?.defaultModel
                ?? repoPrefs?.lastModels?.note
                ?? 'claude-sonnet-4.6';
            task = { ...task, config: { ...task.config, model: noteModel } };
        }

        return super.execute(task, prompt, preparedSandbox);
    }

    protected async buildOwnTools(processId: string, payload: ChatPayload): Promise<OwnTools> {
        const wsId = payload.workspaceId;

        // Standard chat tools
        const followUp = buildFollowUpSuggestionsAddon(
            this.followUpSuggestions.enabled,
            this.followUpSuggestions.count,
        );
        const searchConversations = buildSearchConversationsAddon(this.store, wsId, processId);
        const tavilySearch = buildTavilyWebSearchAddon(this.dataDir);

        const disabledLlmTools = this.dataDir && wsId
            ? readEffectiveDisabledLlmTools(this.dataDir, wsId)
            : undefined;

        return applyLlmToolPreferences(
            [followUp, searchConversations, tavilySearch],
            disabledLlmTools,
        );
    }

    protected async buildModeOptions(
        task: QueuedTask,
        prompt: string,
    ): Promise<ChatModeAIOptions> {
        const payload = task.payload as unknown as ChatPayload;
        const { tools, toolGuidance } = await this.buildOwnTools(toQueueProcessId(task.id), payload);

        const systemMessage = await systemMessageBuilder()
            .appendGlobalSystemPrompt(this.resolveGlobalSystemPrompt())
            .appendToolGuidance(toolGuidance)
            .build();

        const payloadMode = payload.mode;
        const agentMode: AgentMode =
            payloadMode === 'ask' ? 'interactive'
            : payloadMode === 'autopilot' ? 'autopilot'
            : 'interactive';

        return {
            agentMode,
            systemMessage,
            tools,
            effectivePrompt: prompt,
            dispose: undefined,
        };
    }
}

// ============================================================================
// Shared helpers (exported for reuse by FollowUpExecutor)
// ============================================================================

/**
 * Read the note's markdown content from the data directory.
 * Returns undefined if the note cannot be read or the path escapes the notes root.
 */
export async function readNoteContent(dataDir: string, wsId: string, notePath: string): Promise<string | undefined> {
    if (!wsId || !notePath) return undefined;
    const notesRoot = getNotesRoot(dataDir, wsId);
    const resolved = path.resolve(notesRoot, notePath);

    // Security: ensure path stays within notes dir
    const normalizedResolved = path.normalize(resolved);
    const normalizedRoot = path.normalize(notesRoot);
    if (!normalizedResolved.startsWith(normalizedRoot)) return undefined;

    try {
        return await fs.promises.readFile(resolved, 'utf-8');
    } catch {
        return undefined;
    }
}
