/**
 * Core types for AI service operations. These types are editor-independent
 * and can be used in CLI tools, tests, and other Node.js environments.
 */

import type { ToolEvent, SystemMessageConfig, TokenUsage } from '@plusplusoneplusplus/coc-native';
import type { Tool, BackgroundTasksInfo } from './agent-contract';

/**
 * Supported AI backends for invocation.
 * - 'copilot-sdk': Use the @github/copilot-sdk for structured JSON-RPC communication
 * - 'copilot-cli': Use the copilot CLI via child process (legacy)
 * - 'clipboard': Copy prompt to clipboard for manual use
 */
export type AIBackendType = 'copilot-sdk' | 'copilot-cli' | 'clipboard';

export interface AIInvocationResult {
    /** Whether the invocation was successful */
    success: boolean;
    /** The response text from the AI (if successful) */
    response?: string;
    /** Error message (if failed) */
    error?: string;
}

// ============================================================================
// Shared AI execution types (relocated from map-reduce/types)
// ============================================================================

export type AIInvoker = (prompt: string, options?: AIInvokerOptions) => Promise<AIInvokerResult>;

export interface AIInvokerOptions {
    /** Model to use (optional, uses default if not specified) */
    model?: string;
    /** Working directory for execution */
    workingDirectory?: string;
    /** Timeout in ms */
    timeoutMs?: number;
    /** Abort signal for cooperative cancellation. */
    signal?: AbortSignal;
    /** Custom tools to register on the AI session (SDK-native tools, not MCP). */
    tools?: Tool<any>[];
    /** Callback invoked for each tool event during the AI session. */
    onToolEvent?: (event: ToolEvent) => void;
    /** Callback invoked whenever background task state changes. */
    onBackgroundTasksChanged?: (tasks: BackgroundTasksInfo) => void;
    /** System message configuration for the SDK session. */
    systemMessage?: SystemMessageConfig;
}

export interface AIInvokerResult {
    /** Whether the invocation succeeded */
    success: boolean;
    /** The AI response (if successful) */
    response?: string;
    /** Error message (if failed) */
    error?: string;
    /** SDK session ID if the request was made via SDK (for session resume) */
    sessionId?: string;
    /** Token usage data from the SDK (if available) */
    tokenUsage?: TokenUsage;
}

