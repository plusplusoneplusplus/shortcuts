/**
 * AIReviewer — Phase 2c
 *
 * Implements `IDiffReviewer` for AI-powered code reviews.
 * Delegates to the code-review skill via `CopilotSDKService`.
 * The skill handles multi-rule parallelism internally (multi-subagent).
 */

import type { DiffSource } from '../diff/types';
import type {
    IDiffReviewer,
    ReviewComment,
    ReviewOptions,
    ReviewResult,
    ReviewAuthor,
} from './types';
import { createReviewComment, buildReviewResult, type CreateReviewCommentInput } from './utils';
import {
    forgeReviewBuildPrompt,
    forgeReviewExtractJson,
    forgeReviewParseFindings,
} from '@plusplusoneplusplus/coc-native';
import type { CopilotSDKService, SendMessageOptions, SDKInvocationResult } from '@plusplusoneplusplus/coc-agent-sdk';

// ── AI reviewer configuration ───────────────────────────────

export interface AIReviewerConfig {
    /** CopilotSDKService instance for AI invocations. */
    sdkService: CopilotSDKService;
    /** Model override (e.g. 'claude-sonnet-4.6', 'gpt-5'). */
    model?: string;
    /** Working directory for the SDK session. */
    workingDirectory?: string;
    /** Skill directories containing the code-review skill. */
    skillDirectories?: string[];
    /** Disabled skills to exclude. */
    disabledSkills?: string[];
    /** Custom system prompt to append to the default. */
    systemPromptAppend?: string;
    /** Timeout in milliseconds for the AI invocation. */
    timeoutMs?: number;
}

// ── Response parsing ─────────────────────────────────────────

const AI_AUTHOR: ReviewAuthor = { name: 'AI Code Review', isAI: true };

/**
 * Extract JSON from an AI response that may contain markdown fences or prose.
 */
export function extractJsonFromResponse(text: string): unknown | undefined {
    return forgeReviewExtractJson(text);
}

/**
 * Handles the response formats seen in practice: array of findings, object
 * with a findings array, and so on.
 */
export function parseReviewFindings(
    responseText: string,
    onComment?: (comment: ReviewComment) => void,
): ReviewComment[] {
    const comments: ReviewComment[] = [];
    for (const finding of forgeReviewParseFindings(responseText)) {
        const comment = createReviewComment({ ...finding, author: AI_AUTHOR } as unknown as CreateReviewCommentInput);
        comments.push(comment);
        onComment?.(comment);
    }
    return comments;
}

// ── AIReviewer class ─────────────────────────────────────────

/**
 * AI-powered diff reviewer.
 *
 * Delegates to the code-review skill via CopilotSDKService.
 * The skill handles multi-rule parallelism internally (multi-subagent).
 * The AIReviewer collects the output, parses it into ReviewComment[],
 * and streams comments via the `onComment` callback.
 */
export class AIReviewer implements IDiffReviewer {
    readonly name = 'AI Code Review';
    private readonly _config: AIReviewerConfig;

    constructor(config: AIReviewerConfig) {
        this._config = config;
    }

    async review(source: DiffSource, options?: ReviewOptions): Promise<ReviewResult> {
        const startedAt = new Date().toISOString();
        const prompt = forgeReviewBuildPrompt(source, options?.filePaths);

        // Check for pre-cancellation
        if (options?.signal?.aborted) {
            return buildReviewResult(source, [], startedAt, 'Review cancelled before start.');
        }

        const sendOptions: SendMessageOptions = {
            prompt,
            model: this._config.model,
            workingDirectory: this._config.workingDirectory ?? source.repositoryRoot,
            timeoutMs: this._config.timeoutMs,
            signal: options?.signal,
            streaming: true,
            skillDirectories: this._config.skillDirectories,
            disabledSkills: this._config.disabledSkills,
            onPermissionRequest: () => ({ kind: 'approve-once' as const }),
            mode: 'autopilot',
        };

        if (this._config.systemPromptAppend) {
            sendOptions.systemMessage = {
                mode: 'append',
                content: this._config.systemPromptAppend,
            };
        }

        try {
            const result: SDKInvocationResult = await this._config.sdkService.sendMessage(sendOptions);

            if (!result.success || !result.response) {
                return buildReviewResult(
                    source, [], startedAt,
                    `AI review failed: ${result.error ?? 'No response received.'}`,
                );
            }

            const comments = parseReviewFindings(result.response, options?.onComment);
            return buildReviewResult(source, comments, startedAt);

        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (options?.signal?.aborted) {
                return buildReviewResult(source, [], startedAt, 'Review cancelled.');
            }
            return buildReviewResult(source, [], startedAt, `AI review error: ${message}`);
        }
    }
}
