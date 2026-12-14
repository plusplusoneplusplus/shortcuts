/**
 * Title Generator
 *
 * Fire-and-forget title generation for AI processes.
 * Extracted from CLITaskExecutor to keep the bridge as a thin facade.
 *
 * Idempotent: skips if the process already has a title.
 * Re-syncs the visible title to the task's displayName with custom-title precedence.
 */

import type { ConversationTurn, ProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';
import type { ISDKService } from '@plusplusoneplusplus/coc-agent-sdk';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';

const SCRIPT_TITLE_MAX_LEN = 60;
export const TITLE_GENERATION_TIMEOUT_MS = 30_000;

/**
 * Model used for AI title generation.
 *
 * This is an internal, non-user-selectable model (like the previous `gpt-4.1`),
 * so it intentionally lives outside the user-facing model registry. Product
 * policy (model choice) is owned here by the caller; the SDK transform boundary
 * owns no model default.
 */
export const TITLE_GENERATION_MODEL = 'gpt-6-luna';

export interface TitleGenerationServiceOptions {
    store: ProcessStore;
    aiService: ISDKService;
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
 * Server-injected blocks that are stored on the user turn for disclosure but
 * are not what the user asked about: the mode directive, the chat-style block
 * and the selected-skills directive.
 */
const INJECTED_USER_BLOCK_TAGS = ['coc-chat-mode', 'chat-style', 'selected_skills'] as const;

/**
 * Strip the server-injected blocks from a stored user turn.
 *
 * The title is a summary of what the user asked. Those blocks are prepended to
 * the stored content, and the title prompt only reads the first 400 characters
 * — the read-only directive alone is longer than that, so leaving them in would
 * push the actual message out of the window and title every ask chat after the
 * directive.
 */
export function stripInjectedUserBlocks(content: string): string {
    let result = content;
    for (const tag of INJECTED_USER_BLOCK_TAGS) {
        result = result.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>\\s*`, 'g'), '');
    }
    return result.trim();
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

    /**
     * Best-effort warm-up of the provider so the first real title generation is
     * fast. Runs an isolated one-shot transform (no MCP/tools, denied
     * permissions) through the SDK transform boundary, mirroring the real call.
     */
    async prewarm(): Promise<void> {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), Math.min(this.timeoutMs, 30_000));
        try {
            await this.options.aiService.transform(
                'Generate a title for: user asked a question and assistant answered.',
                {
                    model: TITLE_GENERATION_MODEL,
                    timeoutMs: Math.min(this.timeoutMs, 30_000),
                    cwd: this.options.defaultWorkingDirectory,
                    signal: controller.signal,
                },
            );
        } catch {
            // Pre-warm is best-effort; normal title generation can retry lazily.
        } finally {
            clearTimeout(timeout);
        }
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
        const existing = await this.options.store.getProcess(processId);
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

        const title = await this.generateTitle(prompt);
        if (!title) return;

        await this.options.store.updateProcess(processId, { title });
        const updated = await this.options.store.getProcess(processId);
        this.syncQueueDisplayName(processId, updated?.customTitle || title);
    }

    private async generateTitle(prompt: string): Promise<string> {
        // Route through the provider-agnostic SDK transform boundary. The
        // transform primitive owns safe isolation defaults (no MCP/tools, denied
        // permissions, fresh non-resumable request); this caller owns product
        // policy (model + prompt) and never reuses a session/client.
        const result = await this.options.aiService.transform(prompt, {
            model: TITLE_GENERATION_MODEL,
            timeoutMs: this.timeoutMs,
            cwd: this.options.defaultWorkingDirectory,
        });
        if (!result.success) {
            throw new Error(result.error || 'AI title generation failed');
        }
        // Defend against silent provider fallback: a title produced by a
        // different model is not what product policy requested.
        if (result.effectiveModel && result.effectiveModel !== TITLE_GENERATION_MODEL) {
            throw new Error(
                `AI title generation used unexpected model '${result.effectiveModel}' (expected '${TITLE_GENERATION_MODEL}')`,
            );
        }
        return (result.text ?? '').trim().replace(/[".]/g, '');
    }

    private syncQueueDisplayName(processId: string, title: string): void {
        if (!isQueueProcessId(processId) || !this.queueManager) return;
        this.queueManager.updateTask(toTaskId(processId), { displayName: title });
    }
}

export function generateTitleIfNeeded(
    processId: string,
    turns: ConversationTurn[],
    store: ProcessStore,
    aiService: ISDKService,
    defaultWorkingDirectory: string | undefined,
    queueManager: TaskQueueManager | undefined,
): void {
    new TitleGenerationService({ store, aiService, defaultWorkingDirectory, queueManager }).generateIfNeeded(processId, turns);
}
