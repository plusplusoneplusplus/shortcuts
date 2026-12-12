/**
 * A one-shot lookup is stateless and grounded: a single prompt, no session
 * resume, no follow-up, no tools, and every permission request denied. Several
 * features need exactly that — Quick Ask side-notes, comment drafting, canvas
 * capability completion — and each used to hand-roll the same wrapper around
 * `createCLIAIInvoker`, whose MCP default is tuned for agentic work and so
 * started ambient MCP servers for requests that can never use them.
 *
 * This module owns the one contract for every background ask: comment AI,
 * commit messages, side-notes, workflow and schedule-instruction drafting,
 * work item drafts. A bare prompt routes through the SDK's `transform`
 * primitive, which already owns the right isolation defaults. An ask that
 * needs more than a prompt and a model (attachments, a system message, a
 * working directory or a specific provider service) runs as a one-turn
 * session through the invoker with MCP explicitly disabled. Both branches are
 * MCP-free and permission-denied, so callers see one behaviour.
 *
 * Agentic work that needs tools (task generation, discovery, workflow
 * execution) does not belong here.
 */

import type { Attachment, ISDKService, SystemMessageConfig } from '@plusplusoneplusplus/coc-agent-sdk';

/** Timeout for a one-shot lookup (ms). Kept short — this is a cheap ask. */
export const ONE_SHOT_AI_TIMEOUT_MS = 60000;

/**
 * Model for a text-only one-shot lookup when the caller names none, or names
 * one the Copilot direct transport has no binding for. The direct transport
 * refuses a transform without an explicit, supported model, and the SDK owns
 * no model default, so the one-shot contract owns it here. Matches the fast
 * model title generation and the decision backend already use.
 */
export const ONE_SHOT_DEFAULT_MODEL = 'gpt-6-luna';

/** Options for {@link invokeOneShotAI}. */
export interface OneShotAIOptions {
    /**
     * Model to use. Omitted means {@link ONE_SHOT_DEFAULT_MODEL} for text-only
     * asks and the provider default for asks with attachments.
     */
    model?: string;
    /** Per-call timeout in ms. Defaults to {@link ONE_SHOT_AI_TIMEOUT_MS}. */
    timeoutMs?: number;
    /**
     * File/image attachments to include with the prompt. Present attachments
     * select the invoker path, since `transform` accepts none. The caller owns
     * the lifetime of the attached files.
     */
    attachments?: Attachment[];
    /** System message for the session (append to or replace the provider's). */
    systemMessage?: SystemMessageConfig;
    /** Working directory the session starts in (e.g. the repo, for its instructions). */
    workingDirectory?: string;
    /**
     * Provider service to ask, e.g. the server's configured AI service. It is
     * checked with `isAvailable()` first; unavailable maps to
     * `unavailable: true`. Omitted means the Copilot provider.
     */
    aiService?: ISDKService;
}

/**
 * Result of a one-shot lookup.
 *
 * `unavailable: true` means the AI service could not be reached at all (no
 * provider registered, import failure) — callers map it to HTTP 503.
 * `unavailable: false` means the provider responded with a failure — HTTP 502.
 */
export type OneShotAIResult =
    | { success: true; response: string }
    | { success: false; error: string; unavailable: boolean; errorCode?: string; requestId?: string };

export async function invokeOneShotAI(
    prompt: string,
    options: OneShotAIOptions = {},
): Promise<OneShotAIResult> {
    const timeoutMs = options.timeoutMs ?? ONE_SHOT_AI_TIMEOUT_MS;
    const { attachments, systemMessage, workingDirectory, aiService } = options;

    try {
        // Session path: `transform` takes only a prompt and a model, so anything
        // more uses the invoker with MCP explicitly off rather than inheriting
        // its agentic default.
        if ((attachments && attachments.length > 0) || systemMessage || workingDirectory || aiService) {
            if (aiService && !(await aiService.isAvailable()).available) {
                return { success: false, error: 'AI service unavailable', unavailable: true };
            }
            const { createCLIAIInvoker } = await import('../../ai-invoker');
            const invoker = createCLIAIInvoker({
                approvePermissions: false,
                model: options.model,
                ...(attachments && attachments.length > 0 ? { attachments } : {}),
                ...(workingDirectory ? { workingDirectory } : {}),
                ...(aiService ? { aiService } : {}),
                loadMcpConfig: false,
            });
            const result = await invoker(prompt, { timeoutMs, ...(systemMessage ? { systemMessage } : {}) });
            if (!result.success) {
                return { success: false, error: result.error || 'AI request failed', unavailable: false };
            }
            return { success: true, response: result.response || '' };
        }

        // Lazy-import forge so a server that never asks never loads the SDK stack.
        const { sdkServiceRegistry, SDK_PROVIDER_COPILOT } = await import('@plusplusoneplusplus/coc-agent-sdk');
        const service = sdkServiceRegistry.getOrThrow(SDK_PROVIDER_COPILOT);
        const model = options.model?.trim() || ONE_SHOT_DEFAULT_MODEL;
        let result = await service.transform(prompt, { model, timeoutMs });
        // The direct transport only serves models it has a wire binding for. A
        // user's chat model (e.g. a Claude model picked as the repo default)
        // has none, so retry once on the default one-shot model.
        if (!result.success && result.errorCode === 'DIRECT_UNSUPPORTED_MODEL' && model !== ONE_SHOT_DEFAULT_MODEL) {
            result = await service.transform(prompt, { model: ONE_SHOT_DEFAULT_MODEL, timeoutMs });
        }
        if (!result.success) {
            return { success: false, error: result.error || 'AI request failed', unavailable: false,
                ...(result.errorCode ? { errorCode: result.errorCode } : {}), ...(result.requestId ? { requestId: result.requestId } : {}) };
        }
        return { success: true, response: result.text || '' };
    } catch {
        return { success: false, error: 'AI service unavailable', unavailable: true };
    }
}
