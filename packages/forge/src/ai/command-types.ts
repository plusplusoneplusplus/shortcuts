/**
 * Type definitions for configurable AI commands.
 * These are pure types with no editor-host dependencies.
 */

/**
 * Mode for AI command execution
 * - 'comment': AI response is added as a comment in the document (default)
 * - 'interactive': Opens an interactive AI session in external terminal
 * - 'background': Runs in background via SDK, tracks progress in AI Processes panel
 */
export type AICommandMode = 'comment' | 'interactive' | 'background';

/**
 * Serialized format of AI command for sending to webview
 */
export interface SerializedAICommand {
    id: string;
    label: string;
    icon?: string;
    order?: number;
    isCustomInput?: boolean;
    /** Prompt text shown in hover preview tooltip */
    prompt?: string;
}

/**
 * Serialized format of AI menu configuration for webview
 * Contains both comment and interactive mode commands
 */
export interface SerializedAIMenuConfig {
    /** Commands for "Ask AI to Comment" menu */
    commentCommands: SerializedAICommand[];
    /** Commands for "Ask AI Interactively" menu */
    interactiveCommands: SerializedAICommand[];
}
