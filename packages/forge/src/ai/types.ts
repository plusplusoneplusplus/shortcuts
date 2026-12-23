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

/**
 * A generic item with string key-value pairs for template substitution.
 * Used across pipeline and workflow execution engines.
 */
export interface PromptItem {
    [key: string]: string;
}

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

export interface SessionMetadata {
    /** SDK session ID for resuming sessions */
    sessionId?: string;
    /** Backend type used for this process */
    backend?: 'copilot-sdk' | 'copilot-cli' | 'clipboard';
    /** Working directory used for the session */
    workingDirectory?: string;
}

/**
 * Process tracking hooks for integration with AI process manager
 */
export interface ProcessTracker {
    /**
     * Register a new process for tracking
     * @param description Description of the process
     * @param parentGroupId Optional parent group ID
     * @returns Process ID
     */
    registerProcess(description: string, parentGroupId?: string): string;

    /**
     * Update process status
     * @param processId Process ID
     * @param status New status
     * @param response Optional response
     * @param error Optional error
     * @param structuredResult Optional structured result (JSON string)
     */
    updateProcess(
        processId: string,
        status: 'running' | 'completed' | 'failed',
        response?: string,
        error?: string,
        structuredResult?: string
    ): void;

    /**
     * Attach session metadata to a process for session resume functionality.
     * @param processId Process ID
     * @param metadata Session metadata (sessionId, backend, workingDirectory)
     */
    attachSessionMetadata?(processId: string, metadata: SessionMetadata): void;

    /**
     * Register a group of processes
     * @param description Description of the group
     * @returns Group ID
     */
    registerGroup(description: string): string;

    /**
     * Complete a process group
     * @param groupId Group ID
     * @param summary Summary text
     * @param stats Execution statistics
     */
    completeGroup(
        groupId: string,
        summary: string,
        stats: { totalItems: number; successfulMaps: number; failedMaps: number; mapPhaseTimeMs: number; reducePhaseTimeMs: number; maxConcurrency: number }
    ): void;
}

export interface JobProgress {
    /** Current phase of execution */
    phase: 'splitting' | 'mapping' | 'reducing' | 'complete';
    /** Total number of work items */
    totalItems: number;
    /** Number of completed items */
    completedItems: number;
    /** Number of failed items */
    failedItems: number;
    /** Progress percentage (0-100) */
    percentage: number;
    /** Optional message for display */
    message?: string;
}
