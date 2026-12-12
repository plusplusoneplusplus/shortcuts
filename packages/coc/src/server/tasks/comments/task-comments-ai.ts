/**
 * AI prompt builders for task comments.
 *
 * Extracted from task-comments-handler.ts to reduce file size.
 */

import {
    DEFAULT_AI_COMMANDS,
    type AICommand,
    buildPromptFromContext,
    type PromptContext,
} from '@plusplusoneplusplus/forge';
import type { TaskComment, DocumentContext } from './task-comments-manager';

/**
 * Build an enriched prompt using a named AI command and optional document context.
 */
export function buildEnrichedPrompt(
    command: AICommand,
    comment: { selectedText: string; filePath?: string },
    customQuestion: string | undefined,
    docCtx: DocumentContext | undefined
): string {
    const promptTemplate =
        command.isCustomInput && customQuestion ? customQuestion : command.prompt;

    const context: PromptContext = {
        selectedText: comment.selectedText,
        filePath: docCtx?.filePath ?? comment.filePath ?? '',
        surroundingContent: docCtx?.surroundingLines,
        nearestHeading: docCtx?.nearestHeading ?? null,
        headings: docCtx?.allHeadings,
    };

    return buildPromptFromContext(promptTemplate, context);
}

/**
 * Build a prompt for AI clarification from a comment.
 */
export function buildAIPrompt(comment: Pick<TaskComment, 'selectedText' | 'comment'>, question: string): string {
    let prompt = 'Context: The user is reviewing a markdown task document.\n';
    if (comment.selectedText) {
        prompt += 'They selected the following text:\n---\n' + comment.selectedText + '\n---\n\n';
    }
    if (comment.comment) {
        prompt += 'Their comment says: "' + comment.comment + '"\n\n';
    }
    prompt += 'Question: ' + question + '\n\nProvide a clear, actionable response.';
    return prompt;
}

/** Re-export DEFAULT_AI_COMMANDS so the handler doesn't need a separate forge import for it. */
export { DEFAULT_AI_COMMANDS };
