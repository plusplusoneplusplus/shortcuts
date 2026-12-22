/**
 * Shared payload interface and prompt-building logic for follow-prompt tasks.
 * Used by the CoC server and Node queue consumers to ensure consistent prompt
 * construction when executing skill/prompt-file based AI tasks.
 */

import { forgeQueueBuildFollowPrompt } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Payload Interface
// ============================================================================

/**
 * Payload for follow-prompt tasks (instruction file or direct content).
 */
export interface FollowPromptPayload {
    /** Path to the prompt/instruction file */
    promptFilePath?: string;
    /** Direct prompt content (preferred over promptFilePath when present) */
    promptContent?: string;
    /** Path to the plan file to pass along */
    planFilePath?: string;
    /** Skill name (metadata only, not included in prompt text) */
    skillName?: string;
    /** Additional context appended to the prompt */
    additionalContext?: string;
    /** Working directory for AI execution */
    workingDirectory?: string;
}

// ============================================================================
// Prompt Builder
// ============================================================================

/**
 * Format:
 * - With direct content: `{promptContent} {planFilePath}`
 * - With file path:      `Follow the instruction {promptFilePath}. {planFilePath}`
 * - Additional context is appended as: `\n\nAdditional context: {text}`
 */
export function buildFollowPromptText(payload: FollowPromptPayload): string {
    return forgeQueueBuildFollowPrompt(payload);
}
