/**
 * SessionTelemetry — tool-call tracking for a Copilot run.
 *
 * Pure data accumulator. No async, no I/O, no timers. Usage and reply text
 * are summed by the native Copilot turn (`createCopilotTurn`).
 */

import type { ToolCall } from './tool-call';
import type { ToolEvent } from './types';
import { tryConvertImageFileToDataUrl } from './image-converter';
import { serializeToolResultWithImages } from '@plusplusoneplusplus/coc-native';
import type { CapturedToolExecutionResult } from './tool-result-images';

// ============================================================================
// Types
// ============================================================================

/** Active tool call tracking entry. */
export interface ActiveToolCall {
    toolName: string;
    startTime: number;
}

// ============================================================================
// SessionTelemetry
// ============================================================================

export class SessionTelemetry {
    // ── Tool call tracking ──────────────────────────────────────────────────
    readonly activeToolCalls = new Map<string, ActiveToolCall>();
    readonly toolCallsMap: Map<string, ToolCall>;

    constructor(toolCallsMap?: Map<string, ToolCall>) {
        this.toolCallsMap = toolCallsMap ?? new Map<string, ToolCall>();
    }

    // ── Tool call tracking ──────────────────────────────────────────────────

    /**
     * Record a tool execution start event.
     * @returns The created ToolCall record and the tool event to emit.
     */
    recordToolStart(data: {
        toolCallId?: string;
        toolName?: string;
        parentToolCallId?: string;
        arguments?: unknown;
    }): { toolCall: ToolCall; event: ToolEvent } {
        const toolCallId       = data.toolCallId       || '(unknown)';
        const toolName         = data.toolName         || '(unknown)';
        const parentToolCallId = data.parentToolCallId;

        this.activeToolCalls.set(toolCallId, { toolName, startTime: Date.now() });

        const toolCall: ToolCall = {
            id:        toolCallId !== '(unknown)' ? toolCallId : `tool-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name:      toolName   !== '(unknown)' ? toolName   : 'unknown',
            status:    'running',
            startTime: new Date(),
            args:      (data.arguments ?? {}) as Record<string, unknown>,
            ...(parentToolCallId ? { parentToolCallId } : {}),
        };
        this.toolCallsMap.set(toolCall.id, toolCall);

        return {
            toolCall,
            event: {
                type:              'tool-start',
                toolCallId:        toolCall.id,
                toolName:          toolCall.name,
                parentToolCallId:  toolCall.parentToolCallId,
                parameters:        toolCall.args,
            },
        };
    }

    /**
     * Record a tool execution complete event.
     * @returns The tool event to emit.
     */
    recordToolComplete(data: {
        toolCallId?: string;
        success?: boolean;
        result?: CapturedToolExecutionResult;
        error?: { message?: string; code?: string };
        parentToolCallId?: string;
    }): { event: ToolEvent; tracked?: ActiveToolCall; durationMs?: number } {
        const toolCallId = data.toolCallId || '(unknown)';
        const tracked    = this.activeToolCalls.get(toolCallId);
        const durationMs = tracked ? Date.now() - tracked.startTime : undefined;
        this.activeToolCalls.delete(toolCallId);

        const capturedTool = this.toolCallsMap.get(toolCallId);
        let resultContent  = serializeToolResultWithImages(data.result) ?? data.result?.content;

        if (capturedTool) {
            if (data.parentToolCallId) {
                capturedTool.parentToolCallId = data.parentToolCallId;
            }
            capturedTool.status  = data.success ? 'completed' : 'failed';
            capturedTool.endTime = new Date();
            // Terminal state wins: progress is running-only status text.
            capturedTool.progressMessage = undefined;
            if (data.success) {
                // For the `view` tool on image files, replace the plain-text result
                // with a base64 data URL so the dashboard can render it inline.
                if (tracked?.toolName === 'view') {
                    const filePath = capturedTool.args?.path as string | undefined;
                    if (filePath) {
                        const dataUrl = tryConvertImageFileToDataUrl(filePath);
                        if (dataUrl) { resultContent = dataUrl; }
                    }
                }
                capturedTool.result = resultContent;
            } else {
                capturedTool.error = data.error?.message || 'Unknown error';
            }
        } else {
            // Orphaned complete event — tool started outside the observation window.
            this.toolCallsMap.set(toolCallId, {
                id:        toolCallId,
                name:      tracked?.toolName || 'unknown',
                status:    'failed',
                startTime: new Date(tracked?.startTime ?? Date.now()),
                endTime:   new Date(),
                args:      {},
                ...(data.parentToolCallId ? { parentToolCallId: data.parentToolCallId } : {}),
                error:     'Started outside observation window',
            });
        }

        const completeParentId = data.parentToolCallId || capturedTool?.parentToolCallId;

        if (data.success) {
            return {
                tracked,
                durationMs,
                event: {
                    type:             'tool-complete',
                    toolCallId,
                    toolName:         tracked?.toolName,
                    parentToolCallId: completeParentId,
                    result:           resultContent,
                },
            };
        } else {
            return {
                tracked,
                durationMs,
                event: {
                    type:             'tool-failed',
                    toolCallId,
                    toolName:         tracked?.toolName,
                    parentToolCallId: completeParentId,
                    error:            data.error?.message || 'Unknown error',
                },
            };
        }
    }

    /**
     * Record a tool progress message against a running tool call.
     *
     * Progress is display-only status for a call that has not settled yet, so
     * anything that cannot update a live row is dropped: an empty message,
     * a call that never started (or already completed/failed), and a repeat of
     * the message already shown. Only the latest message is kept — never a
     * history.
     *
     * @returns The tool event to emit, or `{}` when there is nothing new.
     */
    recordToolProgress(toolCallId: string, progressMessage?: string): { event?: ToolEvent } {
        const message  = progressMessage?.trim();
        const captured = this.toolCallsMap.get(toolCallId);
        if (!message || !captured || captured.status !== 'running') { return {}; }
        if (captured.progressMessage === message) { return {}; }
        captured.progressMessage = message;
        return {
            event: {
                type:             'tool-progress',
                toolCallId:       captured.id,
                toolName:         captured.name,
                parentToolCallId: captured.parentToolCallId,
                progressMessage:  message,
            },
        };
    }

    /** Get captured tool calls as an array (undefined if none). */
    getCapturedToolCalls(): ToolCall[] | undefined {
        return this.toolCallsMap.size > 0
            ? Array.from(this.toolCallsMap.values())
            : undefined;
    }

    /** Get a list of stale active tool call descriptions. */
    getActiveToolDescriptions(): string[] {
        return [...this.activeToolCalls.entries()].map(
            ([id, t]) => `${t.toolName}(${id}, ${Date.now() - t.startTime}ms)`,
        );
    }
}
