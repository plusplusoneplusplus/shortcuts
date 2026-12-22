/**
 * Seed process records straight into a store. The server has no REST route
 * for raw process writes; suites that need a record in a given state write it
 * here instead.
 */

import type { AIProcess, ProcessStore, SerializedAIProcess } from '@plusplusoneplusplus/forge';

/** A process record in its JSON shape (dates as ISO strings), plus an optional `workspaceId`. */
export type SeedProcessBody = Record<string, any> & { id: string };

/** Add a process built from its JSON shape; `workspaceId` lands in its metadata. */
export async function seedProcess(store: ProcessStore, body: SeedProcessBody): Promise<AIProcess> {
    const proc: AIProcess = deserializeProcess({
        promptPreview: body.promptPreview ?? `Process ${body.id}`,
        fullPrompt: body.fullPrompt ?? '',
        status: body.status ?? 'running',
        startTime: body.startTime ?? new Date().toISOString(),
        ...body,
    } as any);
    if (body.workspaceId) {
        proc.metadata = {
            type: proc.metadata?.type ?? proc.type ?? 'unknown',
            ...proc.metadata,
            workspaceId: body.workspaceId,
        };
    }
    await store.addProcess(proc);
    return proc;
}

/** Write raw fields of a process (status, result, error, endTime, turns, ...). */
export async function patchProcess(store: ProcessStore, id: string, fields: Record<string, any>): Promise<void> {
    const updates: Partial<AIProcess> = { ...fields };
    if (typeof fields.endTime === 'string') updates.endTime = new Date(fields.endTime);
    await store.updateProcess(id, updates);
}

/** A process from its JSON shape (dates as ISO strings). */
function deserializeProcess(serialized: SerializedAIProcess): AIProcess {
    return {
        id: serialized.id,
        type: serialized.type || 'clarification',
        promptPreview: serialized.promptPreview,
        fullPrompt: serialized.fullPrompt,
        status: serialized.status,
        startTime: new Date(serialized.startTime),
        endTime: serialized.endTime ? new Date(serialized.endTime) : undefined,
        error: serialized.error,
        result: serialized.result,
        resultFilePath: serialized.resultFilePath,
        rawStdoutFilePath: serialized.rawStdoutFilePath,
        metadata: serialized.metadata,
        groupMetadata: serialized.groupMetadata,
        codeReviewMetadata: serialized.codeReviewMetadata,
        discoveryMetadata: serialized.discoveryMetadata,
        codeReviewGroupMetadata: serialized.codeReviewGroupMetadata,
        structuredResult: serialized.structuredResult,
        parentProcessId: serialized.parentProcessId,
        // Session resume fields
        sdkSessionId: serialized.sdkSessionId,
        activeProviderSession: serialized.activeProviderSession,
        backend: serialized.backend,
        workingDirectory: serialized.workingDirectory,
        // Title
        title: serialized.title,
        customTitle: serialized.customTitle,
        lastMessagePreview: serialized.lastMessagePreview,
        conversationTurns: serialized.conversationTurns?.map(turn => ({
            role: turn.role,
            content: turn.content,
            timestamp: new Date(turn.timestamp),
            turnIndex: turn.turnIndex,
            relayRequestId: turn.relayRequestId,
            optimisticId: turn.optimisticId,
            steered: turn.steered,
            turnSource: turn.turnSource,
            streaming: turn.streaming,
            interrupted: turn.interrupted,
            interruptionReason: turn.interruptionReason,
            toolCalls: turn.toolCalls?.map(tc => ({
                id: tc.id,
                name: tc.name,
                status: tc.status,
                startTime: new Date(tc.startTime),
                endTime: tc.endTime ? new Date(tc.endTime) : undefined,
                args: tc.args,
                result: tc.result,
                error: tc.error,
                parentToolCallId: tc.parentToolCallId,
                progressMessage: tc.progressMessage,
                approvalOutcome: tc.approvalOutcome,
                permissionRequest: tc.permissionRequest ? {
                    kind: tc.permissionRequest.kind,
                    timestamp: new Date(tc.permissionRequest.timestamp),
                    resource: tc.permissionRequest.resource,
                    operation: tc.permissionRequest.operation
                } : undefined,
                permissionResult: tc.permissionResult ? {
                    approved: tc.permissionResult.approved,
                    timestamp: new Date(tc.permissionResult.timestamp),
                    reason: tc.permissionResult.reason
                } : undefined
            })),
            timeline: (turn.timeline ?? []).map(item => ({
                type: item.type,
                timestamp: new Date(item.timestamp),
                content: item.content,
                steeringId: item.steeringId,
                contentOffset: item.contentOffset,
                timelineIndex: item.timelineIndex,
                eventOffset: item.eventOffset,
                ...(item.compaction ? { compaction: item.compaction } : {}),
                ...(item.goalCheck ? { goalCheck: item.goalCheck } : {}),
                toolCall: item.toolCall ? {
                    id: item.toolCall.id,
                    name: item.toolCall.name,
                    status: item.toolCall.status,
                    startTime: new Date(item.toolCall.startTime),
                    endTime: item.toolCall.endTime ? new Date(item.toolCall.endTime) : undefined,
                    args: item.toolCall.args,
                    result: item.toolCall.result,
                    error: item.toolCall.error,
                    parentToolCallId: item.toolCall.parentToolCallId,
                    progressMessage: item.toolCall.progressMessage,
                    approvalOutcome: item.toolCall.approvalOutcome,
                    permissionRequest: item.toolCall.permissionRequest ? {
                        kind: item.toolCall.permissionRequest.kind,
                        timestamp: new Date(item.toolCall.permissionRequest.timestamp),
                        resource: item.toolCall.permissionRequest.resource,
                        operation: item.toolCall.permissionRequest.operation
                    } : undefined,
                    permissionResult: item.toolCall.permissionResult ? {
                        approved: item.toolCall.permissionResult.approved,
                        timestamp: new Date(item.toolCall.permissionResult.timestamp),
                        reason: item.toolCall.permissionResult.reason
                    } : undefined
                } : undefined
            })),
            images: turn.images,
            suggestions: turn.suggestions,
            tokenUsage: turn.tokenUsage,
            pasteExternalized: turn.pasteExternalized,
            displayOnly: turn.displayOnly,
            compactionSummary: turn.compactionSummary,
            repoGroupContext: turn.repoGroupContext,
            chatModeContext: turn.chatModeContext,
            model: turn.model,
            provider: turn.provider,
            segmentId: turn.segmentId,
            sdkEventId: turn.sdkEventId,
            deletedAt: turn.deletedAt ? new Date(turn.deletedAt) : undefined,
            pinnedAt: turn.pinnedAt ? new Date(turn.pinnedAt) : undefined,
            archived: turn.archived,
        })),
        // Context window tracking fields
        tokenLimit: serialized.tokenLimit,
        currentTokens: serialized.currentTokens,
        systemTokens: serialized.systemTokens,
        toolDefinitionsTokens: serialized.toolDefinitionsTokens,
        conversationTokens: serialized.conversationTokens,
        cumulativeTokenUsage: serialized.cumulativeTokenUsage,
        // Pending messages (plain JSON, no Date conversion needed)
        pendingMessages: serialized.pendingMessages,
        pendingAskUser: serialized.pendingAskUser,
        pendingAskUserAnswer: serialized.pendingAskUserAnswer,
        decisions: serialized.decisions,
        lastEventAt: serialized.lastEventAt ? new Date(serialized.lastEventAt) : undefined,
    };
}
