/**
 * Title Generator
 *
 * Fire-and-forget title generation for AI processes.
 * Extracted from CLITaskExecutor to keep the bridge as a thin facade.
 *
 * Idempotent: skips if the process already has a title.
 * Re-syncs the visible title to the task's displayName with custom-title precedence.
 */

import type { AIProcess, ConversationTurn, ProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';
import type { ISDKService, TransformOptions } from '../../agents';
import type { ChatProvider } from '../tasks/task-types';
import { resolveRecordedProvider, type ProcessBindingSource } from '../processes/active-provider-session';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { isQueueProcessId, toTaskId, getProcessInfo } from '@plusplusoneplusplus/forge';
import { visiblePromptText } from '@plusplusoneplusplus/coc-native';

const SCRIPT_TITLE_MAX_LEN = 60;
export const TITLE_GENERATION_TIMEOUT_MS = 30_000;

/**
 * The cheapest model each provider offers for a title. Product policy is owned
 * here by the caller; the SDK transform boundary owns no model default.
 */
export const TITLE_GENERATION_MODELS = {
    copilot: { model: 'gpt-6-luna' },
    codex: { model: 'gpt-6-luna', reasoningEffort: 'low' },
    claude: { model: 'haiku' },
} as const satisfies Partial<Record<ChatProvider, Pick<TransformOptions, 'model' | 'reasoningEffort'>>>;

/** A chat's own provider names it. Freehand has no known cheap model, so Copilot names its chats. */
function titleProvider(process: ProcessBindingSource | undefined, defaultProvider: ChatProvider): keyof typeof TITLE_GENERATION_MODELS {
    const provider = (process && resolveRecordedProvider(process)) ?? defaultProvider;
    return provider === 'freehand' ? 'copilot' : provider;
}

export interface TitleGenerationServiceOptions {
    store: ProcessStore;
    /** The service of a provider; throws when the provider is disabled or missing. */
    resolveAiService: (provider: ChatProvider) => ISDKService;
    /** Provider of a chat that recorded none. Defaults to Copilot. */
    defaultProvider?: ChatProvider;
    /** The chat's saved environment, which can carry its provider's credentials. */
    resolveEnvironment?: (workspaceId: string | undefined) => Promise<Record<string, string> | undefined>;
    defaultWorkingDirectory?: string;
    queueManager?: TaskQueueManager;
    timeoutMs?: number;
}

/**
 * Derive a short, human-readable title from a shell script without any AI call.
 *
 * Takes the first non-empty, non-comment line and truncates it to
 * SCRIPT_TITLE_MAX_LEN characters. Falls back to "Script" for empty/comment-only input.
 */
export function deriveScriptTitle(script: string): string {
    const lines = script.split('\n');
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
            return trimmed.length > SCRIPT_TITLE_MAX_LEN
                ? trimmed.substring(0, SCRIPT_TITLE_MAX_LEN)
                : trimmed;
        }
    }
    return 'Script';
}

/**
 * Strip the server-injected blocks (mode directive, chat style, selected
 * skills) from a stored user turn.
 *
 * The title is a summary of what the user asked. Those blocks are prepended to
 * the stored content, and the title prompt only reads the first 400 characters
 * — the read-only directive alone is longer than that, so leaving them in would
 * push the actual message out of the window and title every ask chat after the
 * directive. The rule itself lives in coc-shared so titles, previews and the
 * dashboard agree.
 */
export function stripInjectedUserBlocks(content: string): string {
    return visiblePromptText(content);
}

export class TitleGenerationService {
    private readonly logger = getLogger();
    private readonly timeoutMs: number;
    private readonly inFlightByProcessId = new Map<string, Promise<void>>();
    private queueManager: TaskQueueManager | undefined;

    constructor(private readonly options: TitleGenerationServiceOptions) {
        this.timeoutMs = options.timeoutMs ?? TITLE_GENERATION_TIMEOUT_MS;
        this.queueManager = options.queueManager;
    }

    setQueueManager(queueManager: TaskQueueManager | undefined): void {
        this.queueManager = queueManager;
    }

    rebindWorkingDirectory(workingDirectory: string): void {
        this.options.defaultWorkingDirectory = workingDirectory;
    }

    generateIfNeeded(processId: string, turns: ConversationTurn[]): void {
        const firstUserContent = (turns ?? []).find(t => t?.role === 'user')?.content ?? '';
        if (!stripInjectedUserBlocks(firstUserContent)) return;

        // A chat stopped before the reply still gets a title from the user's
        // text alone; the reply only sharpens the title when there is one.
        const firstAssistantContent = (turns ?? []).find(t => t?.role === 'assistant')?.content ?? '';

        if (this.inFlightByProcessId.has(processId)) return;

        const job = this.generate(processId, firstUserContent, firstAssistantContent)
            .catch((err) => {
                const errMsg = err instanceof Error ? err.message : String(err);
                this.logger.warn(LogCategory.AI, `Title generation failed for ${processId}: ${errMsg}`);
            })
            .finally(() => {
                this.inFlightByProcessId.delete(processId);
            });

        this.inFlightByProcessId.set(processId, job);
    }

    private async generate(processId: string, firstUserContent: string, firstAssistantContent: string): Promise<void> {
        const existing = await getProcessInfo(this.options.store, processId);
        if (existing?.title) {
            this.syncQueueDisplayName(processId, existing.customTitle || existing.title);
            return;
        }

        const truncatedUser = stripInjectedUserBlocks(firstUserContent).substring(0, 400);
        const truncatedAssistant = firstAssistantContent.trim().substring(0, 400);

        const prompt = truncatedAssistant
            ? [
                'Summarise the following conversation as a short title (max 8 words, no punctuation).',
                'Focus on what was actually done or discussed, not on the instruction itself.',
                '',
                `User: "${truncatedUser}"`,
                `Assistant: "${truncatedAssistant}"`,
            ].join('\n')
            : [
                'Summarise the following request as a short title (max 8 words, no punctuation).',
                'Focus on what the user is asking about, not on the instruction itself.',
                '',
                `User: "${truncatedUser}"`,
            ].join('\n');

        const title = await this.generateTitle(prompt, existing);
        if (!title) return;

        await this.options.store.updateProcess(processId, { title });
        const updated = await getProcessInfo(this.options.store, processId);
        this.syncQueueDisplayName(processId, updated?.customTitle || title);
    }

    private async generateTitle(prompt: string, process: AIProcess | undefined): Promise<string> {
        // Route through the provider-agnostic SDK transform boundary. The
        // transform primitive owns safe isolation defaults (no MCP/tools, denied
        // permissions, fresh non-resumable request); this caller owns product
        // policy (provider, model, prompt) and never reuses a session/client.
        const provider = titleProvider(process, this.options.defaultProvider ?? 'copilot');
        const policy = TITLE_GENERATION_MODELS[provider];
        // Copilot's direct transport takes no environment.
        const environmentVariables = provider === 'copilot'
            ? undefined
            : await this.options.resolveEnvironment?.(process?.metadata?.workspaceId as string | undefined);
        const result = await this.options.resolveAiService(provider).transform(prompt, {
            ...policy,
            timeoutMs: this.timeoutMs,
            cwd: this.options.defaultWorkingDirectory,
            ...(environmentVariables ? { environmentVariables } : {}),
        });
        if (!result.success) {
            throw new Error(result.error || 'AI title generation failed');
        }
        // Defend against silent provider fallback: a title produced by a
        // different model is not what product policy requested.
        if (result.effectiveModel && result.effectiveModel !== policy.model) {
            throw new Error(
                `AI title generation used unexpected model '${result.effectiveModel}' (expected '${policy.model}')`,
            );
        }
        return (result.text ?? '').trim().replace(/[".]/g, '');
    }

    private syncQueueDisplayName(processId: string, title: string): void {
        if (!isQueueProcessId(processId) || !this.queueManager) return;
        this.queueManager.updateTask(toTaskId(processId), { displayName: title });
    }
}
