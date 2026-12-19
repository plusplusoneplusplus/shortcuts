/**
 * Single-file process store using coc-native's SQLite driver.
 * All methods are synchronous at the SQLite level, wrapped in async
 * to satisfy the ProcessStore interface's Promise return types.
 *
 * Designed for the standalone CoC server.
 */

import * as fs from 'fs';
import { createProcessEventBus } from './process-event-bus';
import { NativeDatabase, NativeProcessStore, type NativeProcessFilter } from '@plusplusoneplusplus/coc-native';

import {
    ProcessStore,
    ProcessFilter,
    ProcessIndexEntry,
    WorkspaceInfo,
    ProcessChangeCallback,
    ProcessOutputEvent,
    StorageStats,
    SearchFilter,
    ConversationSearchResult,
    PromptAutocompleteContext,
    PromptAutocompleteHistoryItem,
    ProcessHistoryOptions,
    ConversationTurnsPage,
    ForkProcessOptions,
    ProcessHead,
    LiveStreamingTurn,
    ConversationResetStart,
} from './process-store';
import { validateProcessHistoryOptions } from './process-history';
import {
    AIProcess,
    AIProcessStatus,
    ConversationTurn,
    TimelineItem,
    ToolCall,
    ToolCallPermissionRequest,
    ToolCallPermissionResult,
    ProcessEvent,
    ProcessCompactionState,
} from './ai/process-types';
import type { BotControlMetadata, PendingMessage, ActiveProviderSession } from './ai/process-interfaces';
import type { AIBackendType } from './ai/types';
import type { ProcessOwnerProjection, RelayRequestProjection } from './relay-request-projection';
import type { TokenUsage } from '@plusplusoneplusplus/coc-agent-sdk';
import { checkpointWal, initializeDatabase, type WalCheckpointResult } from './sqlite-schema';

/** How often the store checks that the WAL is being checkpointed. */
const WAL_WATCH_MS = 5 * 60 * 1000;
/** compactStoredToolOutput truncates the WAL after this many batches. */
const CHECKPOINT_EVERY_BATCHES = 20;
import { getLogger } from '@plusplusoneplusplus/coc-core/logger';
import { computeMessagePreview, computeReplyPreview } from './utils/message-preview';
import { finalReplyText, latestNoteText } from './utils/final-reply';
import { buildPromptPreview, INJECTED_PROMPT_BLOCK_TAGS } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import {
    compactStoredProcessResult,
    compactStoredTurn,
    packTurnToolData,
    restoreTimelineArgs,
    restoreToolCalls,
} from './tool-output-dedupe';

const logger = getLogger();

// ============================================================================
// Options
// ============================================================================

/**
 * One process row without the big columns (full prompt, result; turns live
 * in their own table). Same column set as coc-native's exclude-conversation
 * process reads.
 */
const PROCESS_INFO_SQL = `SELECT id, workspace_id, type, prompt_preview, NULL AS full_prompt, status,
    start_time, end_time, error, NULL AS result, result_file_path,
    raw_stdout_file_path, metadata, group_metadata, NULL AS structured_result,
    parent_process_id, sdk_session_id, active_provider_session, backend, working_directory,
    title, custom_title, last_message_preview, token_limit, current_tokens,
    cumulative_token_usage, stale, data_file_path, archived, pinned_at, seen_at, last_event_at
    FROM processes WHERE id = ?`;

/** Uses the (process_id, turn_index) index: no turn rows are read. */
const NEXT_TURN_INDEX_SQL = `SELECT COALESCE(MAX(turn_index), -1) + 1 AS next_idx, COUNT(*) AS turn_count
    FROM conversation_turns WHERE process_id = ?`;

export interface SqliteProcessStoreOptions {
    /** Absolute path to the .db file (e.g. ~/.coc/coc.db) */
    dbPath: string;
}

// ============================================================================
// Row types (snake_case, matching SQLite columns)
// ============================================================================

interface ProcessRow {
    id: string;
    workspace_id: string;
    type: string | null;
    prompt_preview: string | null;
    full_prompt: string | null;
    status: string;
    start_time: string;
    end_time: string | null;
    error: string | null;
    result: string | null;
    result_file_path: string | null;
    raw_stdout_file_path: string | null;
    metadata: string | null;
    group_metadata: string | null;
    structured_result: string | null;
    parent_process_id: string | null;
    sdk_session_id: string | null;
    active_provider_session: string | null;
    backend: string | null;
    working_directory: string | null;
    title: string | null;
    custom_title: string | null;
    last_message_preview: string | null;
    token_limit: number | null;
    current_tokens: number | null;
    system_tokens: number | null;
    tool_definitions_tokens: number | null;
    conversation_tokens: number | null;
    cumulative_token_usage: string | null;
    stale: number;
    data_file_path: string | null;
    archived: number;
    pinned_at: string | null;
    seen_at: string | null;
    last_event_at: string | null;
}

/** Counts from {@link SqliteProcessStore.compactStoredToolOutput}. Bytes are UTF-16 code units of the rewritten columns. */
export interface ToolOutputCompactionResult {
    turnsScanned: number;
    turnsRewritten: number;
    resultsRewritten: number;
    bytesBefore: number;
    bytesAfter: number;
}

interface TurnRow {
    id: number;
    process_id: string;
    turn_index: number;
    role: string;
    content: string | null;
    timestamp: string;
    streaming: number;
    interrupted: number;
    interruption_reason: string | null;
    tool_calls: string | null;
    timeline: string | null;
    images: string | null;
    historical: number;
    suggestions: string | null;
    token_usage: string | null;
    paste_externalized: number;
    model: string | null;
    mode: string | null;
    deleted_at: string | null;
    pinned_at: string | null;
    archived: number;
    sdk_event_id: string | null;
    display_only: number;
    compaction_summary: string | null;
    repo_group_context: string | null;
    chat_mode_context: string | null;
    provider: string | null;
    segment_id: string | null;
    relay_request_id: string | null;
    turn_source: string | null;
}

interface PromptAutocompleteHistoryRow {
    text: string;
    source: 'initial' | 'follow-up';
    workspaceId: string;
    processId: string;
    timestamp: string;
}

interface WorkspaceRow {
    id: string;
    name: string;
    root_path: string;
    color: string | null;
    remote_url: string | null;
    description: string | null;
    enabled_mcp_servers: string | null;
    disabled_skills: string | null;
    extra_skill_folders: string | null;
    virtual: number;
}

// ============================================================================
// Metadata envelope stored in the `metadata` TEXT column.
// Folds legacy metadata fields + pendingMessages alongside GenericProcessMetadata.
// ============================================================================

interface MetadataEnvelope {
    [key: string]: unknown;
    __codeReviewMetadata?: unknown;
    __discoveryMetadata?: unknown;
    __codeReviewGroupMetadata?: unknown;
    __pendingMessages?: unknown;
    __pendingAskUser?: unknown;
    __pendingAskUserAnswer?: unknown;
    __decisions?: unknown;
}

// ============================================================================
// Helpers
// ============================================================================

function jsonStringify(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    return JSON.stringify(value);
}

function jsonParse<T>(value: string | null): T | undefined {
    if (value === null || value === undefined) return undefined;
    try {
        return JSON.parse(value) as T;
    } catch {
        return undefined;
    }
}

function boolToInt(value: boolean | undefined): number {
    return value ? 1 : 0;
}

function intToBool(value: number): boolean | undefined {
    return value ? true : undefined;
}

function dateToIso(date: Date | undefined): string | null {
    if (!date) return null;
    return date.toISOString();
}

function isoToDate(iso: string | null): Date | undefined {
    if (!iso) return undefined;
    return new Date(iso);
}

/** Parse an ISO date string, returning a fallback for invalid/missing values. */
function safeDate(value: unknown, fallback?: Date): Date {
    if (!value) return fallback ?? new Date(0);
    const d = new Date(value as string);
    return isNaN(d.getTime()) ? (fallback ?? new Date(0)) : d;
}

/** Parse an optional ISO date string, returning undefined for missing values. */
function safeDateOptional(value: unknown): Date | undefined {
    if (!value) return undefined;
    const d = new Date(value as string);
    return isNaN(d.getTime()) ? undefined : d;
}

/** Serialize a ToolCall's Date fields to ISO strings for JSON storage. */
function serializeToolCall(tc: ToolCall): Record<string, unknown> {
    return {
        id: tc.id,
        name: tc.name,
        status: tc.status,
        startTime: tc.startTime.toISOString(),
        endTime: tc.endTime?.toISOString(),
        args: tc.args,
        result: tc.result,
        error: tc.error,
        parentToolCallId: tc.parentToolCallId,
        progressMessage: tc.progressMessage,
        approvalOutcome: tc.approvalOutcome,
        permissionRequest: tc.permissionRequest ? {
            kind: tc.permissionRequest.kind,
            timestamp: tc.permissionRequest.timestamp.toISOString(),
            resource: tc.permissionRequest.resource,
            operation: tc.permissionRequest.operation,
        } : undefined,
        permissionResult: tc.permissionResult ? {
            approved: tc.permissionResult.approved,
            timestamp: tc.permissionResult.timestamp.toISOString(),
            reason: tc.permissionResult.reason,
        } : undefined,
    };
}

/** Deserialize a ToolCall from JSON with ISO string dates. */
function deserializeToolCall(raw: Record<string, unknown>): ToolCall {
    return {
        id: (raw.id ?? '') as string,
        name: (raw.name ?? '') as string,
        status: (raw.status ?? 'completed') as ToolCall['status'],
        startTime: safeDate(raw.startTime),
        endTime: safeDateOptional(raw.endTime),
        args: (raw.args ?? {}) as Record<string, unknown>,
        result: raw.result as string | undefined,
        error: raw.error as string | undefined,
        parentToolCallId: raw.parentToolCallId as string | undefined,
        progressMessage: raw.progressMessage as string | undefined,
        approvalOutcome: raw.approvalOutcome as ToolCall['approvalOutcome'],
        permissionRequest: raw.permissionRequest ? {
            kind: (raw.permissionRequest as Record<string, unknown>).kind as string,
            timestamp: safeDate((raw.permissionRequest as Record<string, unknown>).timestamp),
            resource: (raw.permissionRequest as Record<string, unknown>).resource as string | undefined,
            operation: (raw.permissionRequest as Record<string, unknown>).operation as string | undefined,
        } as ToolCallPermissionRequest : undefined,
        permissionResult: raw.permissionResult ? {
            approved: (raw.permissionResult as Record<string, unknown>).approved as boolean,
            timestamp: safeDate((raw.permissionResult as Record<string, unknown>).timestamp),
            reason: (raw.permissionResult as Record<string, unknown>).reason as string | undefined,
        } as ToolCallPermissionResult : undefined,
    };
}

/** Serialize a TimelineItem's Date fields to ISO strings for JSON storage. */
function serializeTimelineItem(item: TimelineItem): Record<string, unknown> {
    return {
        type: item.type,
        timestamp: item.timestamp.toISOString(),
        content: item.content,
        steeringId: item.steeringId,
        contentOffset: item.contentOffset,
        timelineIndex: item.timelineIndex,
        eventOffset: item.eventOffset,
        compaction: item.compaction,
        goalCheck: item.goalCheck,
        toolCall: item.toolCall ? serializeToolCall(item.toolCall) : undefined,
    };
}

/** Deserialize a TimelineItem from JSON with ISO string dates. */
function deserializeTimelineItem(raw: Record<string, unknown>): TimelineItem {
    return {
        type: raw.type as TimelineItem['type'],
        timestamp: safeDate(raw.timestamp),
        content: raw.content as string | undefined,
        steeringId: raw.steeringId as string | undefined,
        contentOffset: raw.contentOffset as number | undefined,
        timelineIndex: raw.timelineIndex as number | undefined,
        eventOffset: raw.eventOffset as number | undefined,
        ...(raw.compaction ? { compaction: raw.compaction as TimelineItem['compaction'] } : {}),
        ...(raw.goalCheck ? { goalCheck: raw.goalCheck as TimelineItem['goalCheck'] } : {}),
        toolCall: raw.toolCall ? deserializeToolCall(raw.toolCall as Record<string, unknown>) : undefined,
    };
}

// ============================================================================
// Process ↔ Row conversion
// ============================================================================

function processToRow(process: AIProcess): Record<string, unknown> {
    // Fold legacy metadata + process-runtime state into the metadata JSON blob
    const envelope: MetadataEnvelope = { ...(process.metadata ?? {}) };
    if (process.codeReviewMetadata) envelope.__codeReviewMetadata = process.codeReviewMetadata;
    if (process.discoveryMetadata) envelope.__discoveryMetadata = process.discoveryMetadata;
    if (process.codeReviewGroupMetadata) envelope.__codeReviewGroupMetadata = process.codeReviewGroupMetadata;
    if (process.pendingMessages && process.pendingMessages.length > 0) envelope.__pendingMessages = process.pendingMessages;
    if (process.pendingAskUser) envelope.__pendingAskUser = process.pendingAskUser;
    if (process.pendingAskUserAnswer) envelope.__pendingAskUserAnswer = process.pendingAskUserAnswer;
    if (process.decisions?.length) envelope.__decisions = process.decisions;

    const hasMetadataContent = process.metadata || process.codeReviewMetadata ||
        process.discoveryMetadata || process.codeReviewGroupMetadata ||
        (process.pendingMessages && process.pendingMessages.length > 0) ||
        process.pendingAskUser || process.pendingAskUserAnswer || process.decisions?.length;

    return {
        id: process.id,
        workspace_id: process.metadata?.workspaceId ?? '',
        type: process.type ?? null,
        prompt_preview: process.promptPreview ?? null,
        full_prompt: process.fullPrompt ?? null,
        status: process.status,
        start_time: process.startTime.toISOString(),
        end_time: dateToIso(process.endTime),
        error: process.error ?? null,
        result: process.result ?? null,
        result_file_path: process.resultFilePath ?? null,
        raw_stdout_file_path: process.rawStdoutFilePath ?? null,
        metadata: hasMetadataContent ? JSON.stringify(envelope) : null,
        group_metadata: jsonStringify(process.groupMetadata),
        structured_result: process.structuredResult ?? null,
        parent_process_id: process.parentProcessId ?? null,
        sdk_session_id: process.sdkSessionId ?? null,
        active_provider_session: jsonStringify(process.activeProviderSession),
        backend: process.backend ?? null,
        working_directory: process.workingDirectory ?? null,
        title: process.title ?? null,
        custom_title: process.customTitle ?? null,
        last_message_preview: process.lastMessagePreview ?? null,
        token_limit: process.tokenLimit ?? null,
        current_tokens: process.currentTokens ?? null,
        system_tokens: process.systemTokens ?? null,
        tool_definitions_tokens: process.toolDefinitionsTokens ?? null,
        conversation_tokens: process.conversationTokens ?? null,
        cumulative_token_usage: jsonStringify(process.cumulativeTokenUsage),
        stale: boolToInt(process.stale),
        data_file_path: process.dataFilePath ?? null,
        archived: boolToInt(process.archived),
        pinned_at: process.pinnedAt ?? null,
        last_event_at: dateToIso(process.lastEventAt ?? process.startTime),
    };
}

function rowToProcess(row: ProcessRow, turns?: ConversationTurn[]): AIProcess {
    // Parse the metadata envelope and extract legacy/folded fields
    const envelope = jsonParse<MetadataEnvelope>(row.metadata);
    let metadata: AIProcess['metadata'] | undefined;
    let codeReviewMetadata: AIProcess['codeReviewMetadata'] | undefined;
    let discoveryMetadata: AIProcess['discoveryMetadata'] | undefined;
    let codeReviewGroupMetadata: AIProcess['codeReviewGroupMetadata'] | undefined;
    let pendingMessages: AIProcess['pendingMessages'] | undefined;
    let pendingAskUser: AIProcess['pendingAskUser'] | undefined;
    let pendingAskUserAnswer: AIProcess['pendingAskUserAnswer'] | undefined;
    let decisions: AIProcess['decisions'] | undefined;

    if (envelope) {
        const { __codeReviewMetadata, __discoveryMetadata, __codeReviewGroupMetadata, __pendingMessages, __pendingAskUser, __pendingAskUserAnswer, __decisions, ...rest } = envelope;
        metadata = Object.keys(rest).length > 0 ? rest as AIProcess['metadata'] : undefined;
        codeReviewMetadata = __codeReviewMetadata as AIProcess['codeReviewMetadata'];
        discoveryMetadata = __discoveryMetadata as AIProcess['discoveryMetadata'];
        codeReviewGroupMetadata = __codeReviewGroupMetadata as AIProcess['codeReviewGroupMetadata'];
        pendingMessages = __pendingMessages as AIProcess['pendingMessages'];
        pendingAskUser = __pendingAskUser as AIProcess['pendingAskUser'];
        pendingAskUserAnswer = __pendingAskUserAnswer as AIProcess['pendingAskUserAnswer'];
        decisions = Array.isArray(__decisions) ? __decisions as AIProcess['decisions'] : undefined;
    }

    const process: AIProcess = {
        id: row.id,
        type: (row.type ?? 'clarification') as AIProcess['type'],
        promptPreview: row.prompt_preview ?? '',
        fullPrompt: row.full_prompt ?? '',
        status: row.status as AIProcessStatus,
        startTime: new Date(row.start_time),
        endTime: isoToDate(row.end_time),
        error: row.error ?? undefined,
        result: row.result ?? undefined,
        resultFilePath: row.result_file_path ?? undefined,
        rawStdoutFilePath: row.raw_stdout_file_path ?? undefined,
        metadata,
        groupMetadata: jsonParse(row.group_metadata),
        codeReviewMetadata,
        discoveryMetadata,
        codeReviewGroupMetadata,
        structuredResult: row.structured_result ?? undefined,
        parentProcessId: row.parent_process_id ?? undefined,
        sdkSessionId: row.sdk_session_id ?? undefined,
        activeProviderSession: jsonParse<ActiveProviderSession>(row.active_provider_session),
        backend: (row.backend ?? undefined) as AIBackendType | undefined,
        workingDirectory: row.working_directory ?? undefined,
        title: row.title ?? undefined,
        customTitle: row.custom_title ?? undefined,
        lastMessagePreview: row.last_message_preview ?? undefined,
        tokenLimit: row.token_limit ?? undefined,
        currentTokens: row.current_tokens ?? undefined,
        systemTokens: row.system_tokens ?? undefined,
        toolDefinitionsTokens: row.tool_definitions_tokens ?? undefined,
        conversationTokens: row.conversation_tokens ?? undefined,
        cumulativeTokenUsage: jsonParse<TokenUsage>(row.cumulative_token_usage),
        stale: intToBool(row.stale),
        dataFilePath: row.data_file_path ?? undefined,
        pendingMessages,
        pendingAskUser,
        pendingAskUserAnswer,
        ...(decisions?.length ? { decisions } : {}),
        lastEventAt: isoToDate(row.last_event_at),
        pinnedAt: row.pinned_at ?? undefined,
        archived: intToBool(row.archived),
    };

    if (turns) {
        process.conversationTurns = turns;
    }

    return process;
}

// ============================================================================
// Turn ↔ Row conversion
// ============================================================================

/** A turn's `tool_calls` and `timeline` columns, each shared value stored once. */
function packTurnToolColumns(turn: Pick<ConversationTurn, 'toolCalls' | 'timeline'>): { tool_calls: string | null; timeline: string } {
    const packed = packTurnToolData(
        (turn.timeline ?? []).map(serializeTimelineItem),
        turn.toolCalls?.map(serializeToolCall),
    );
    return { tool_calls: packed.toolCalls, timeline: packed.timeline };
}

function turnToRow(turn: ConversationTurn, processId: string): Record<string, unknown> {
    return {
        process_id: processId,
        turn_index: turn.turnIndex,
        role: turn.role,
        content: turn.content ?? null,
        timestamp: turn.timestamp.toISOString(),
        streaming: boolToInt(turn.streaming),
        interrupted: boolToInt(turn.interrupted),
        interruption_reason: turn.interruptionReason ?? null,
        ...packTurnToolColumns(turn),
        images: turn.images ? JSON.stringify(turn.images) : null,
        historical: boolToInt(turn.historical),
        suggestions: turn.suggestions ? JSON.stringify(turn.suggestions) : null,
        token_usage: jsonStringify(turn.tokenUsage),
        paste_externalized: boolToInt(turn.pasteExternalized),
        model: turn.model ?? null,
        mode: turn.mode ?? null,
        sdk_event_id: turn.sdkEventId ?? null,
        display_only: boolToInt(turn.displayOnly),
        compaction_summary: turn.compactionSummary ?? null,
        repo_group_context: turn.repoGroupContext ?? null,
        chat_mode_context: turn.chatModeContext ?? null,
        provider: turn.provider ?? null,
        segment_id: turn.segmentId ?? null,
        relay_request_id: turn.relayRequestId ?? null,
        turn_source: jsonStringify(turn.turnSource),
        deleted_at: dateToIso(turn.deletedAt),
        pinned_at: dateToIso(turn.pinnedAt),
        archived: boolToInt(turn.archived),
    };
}

function rowToTurn(row: TurnRow): ConversationTurn {
    const rawToolCalls = jsonParse<Record<string, unknown>[]>(row.tool_calls);
    const rawTimeline = jsonParse<Record<string, unknown>[]>(row.timeline);
    if (Array.isArray(rawTimeline)) {
        restoreTimelineArgs(rawTimeline);
        if (Array.isArray(rawToolCalls)) restoreToolCalls(rawToolCalls, rawTimeline);
    }

    let toolCalls: ToolCall[] | undefined;
    if (rawToolCalls && Array.isArray(rawToolCalls)) {
        toolCalls = [];
        for (const raw of rawToolCalls) {
            if (!raw || typeof raw !== 'object') continue;
            try {
                toolCalls.push(deserializeToolCall(raw));
            } catch (err) {
                logger.warn('sqlite-process-store', `Skipping malformed tool call in turn ${row.turn_index}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        if (toolCalls.length === 0) toolCalls = undefined;
    }

    let timeline: TimelineItem[] = [];
    if (rawTimeline && Array.isArray(rawTimeline)) {
        for (const raw of rawTimeline) {
            if (!raw || typeof raw !== 'object') continue;
            try {
                timeline.push(deserializeTimelineItem(raw));
            } catch (err) {
                logger.warn('sqlite-process-store', `Skipping malformed timeline item in turn ${row.turn_index}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }

    const steering = row.role === 'user' ? timeline.find(item => item.type === 'steering' && item.steeringId) : undefined;
    return {
        role: row.role as ConversationTurn['role'],
        content: row.content ?? '',
        timestamp: new Date(row.timestamp),
        turnIndex: row.turn_index,
        streaming: intToBool(row.streaming),
        interrupted: intToBool(row.interrupted),
        interruptionReason: row.interruption_reason ?? undefined,
        toolCalls,
        timeline,
        ...(steering ? { optimisticId: steering.steeringId, steered: true } : {}),
        images: jsonParse<string[]>(row.images),
        historical: intToBool(row.historical),
        suggestions: jsonParse<string[]>(row.suggestions),
        tokenUsage: jsonParse<TokenUsage>(row.token_usage),
        pasteExternalized: intToBool(row.paste_externalized),
        displayOnly: intToBool(row.display_only),
        ...(row.compaction_summary ? { compactionSummary: row.compaction_summary } : {}),
        ...(row.repo_group_context ? { repoGroupContext: row.repo_group_context } : {}),
        ...(row.chat_mode_context ? { chatModeContext: row.chat_mode_context } : {}),
        ...(row.model ? { model: row.model } : {}),
        ...(row.mode ? { mode: row.mode } : {}),
        ...(row.provider ? { provider: row.provider as ConversationTurn['provider'] } : {}),
        ...(row.segment_id ? { segmentId: row.segment_id } : {}),
        ...(row.relay_request_id !== null ? { relayRequestId: row.relay_request_id } : {}),
        ...(row.turn_source ? { turnSource: jsonParse<ConversationTurn['turnSource']>(row.turn_source) } : {}),
        ...(row.sdk_event_id ? { sdkEventId: row.sdk_event_id } : {}),
        deletedAt: isoToDate(row.deleted_at),
        pinnedAt: isoToDate(row.pinned_at),
        archived: intToBool(row.archived),
    };
}

// ============================================================================
// Workspace ↔ Row conversion
// ============================================================================

function workspaceToRow(ws: WorkspaceInfo): Record<string, unknown> {
    return {
        id: ws.id,
        name: ws.name,
        root_path: ws.rootPath,
        color: ws.color ?? null,
        remote_url: ws.remoteUrl ?? null,
        description: ws.description ?? null,
        enabled_mcp_servers: ws.enabledMcpServers === null ? null :
            ws.enabledMcpServers !== undefined ? JSON.stringify(ws.enabledMcpServers) : null,
        disabled_skills: jsonStringify(ws.disabledSkills),
        extra_skill_folders: jsonStringify(ws.extraSkillFolders),
        virtual: boolToInt(ws.virtual),
    };
}

function rowToWorkspace(row: WorkspaceRow): WorkspaceInfo {
    const ws: WorkspaceInfo = {
        id: row.id,
        name: row.name,
        rootPath: row.root_path,
        color: row.color ?? undefined,
        remoteUrl: row.remote_url ?? undefined,
        description: row.description ?? undefined,
        virtual: intToBool(row.virtual),
    };

    // enabledMcpServers: null in DB means null/undefined; JSON string means parsed array
    if (row.enabled_mcp_servers !== null) {
        ws.enabledMcpServers = jsonParse<string[]>(row.enabled_mcp_servers);
    }
    if (row.disabled_skills !== null) {
        ws.disabledSkills = jsonParse<string[]>(row.disabled_skills);
    }
    if (row.extra_skill_folders !== null) {
        ws.extraSkillFolders = jsonParse<string[]>(row.extra_skill_folders);
    }

    return ws;
}

// ============================================================================
// SqliteProcessStore
// ============================================================================

/** The native filter for a {@link ProcessFilter}, matching on start time. */
/**
 * listProcessHeads' read. Every column and both flags come from
 * idx_processes_ws_heads, so no processes row (and none of its overflow
 * pages) is read; the flag expressions must match the index's text for
 * SQLite to use them.
 */
export function processHeadsSql(statusCount: number): string {
    // One JSON string for the whole list: converting thousands of rows to JS
    // objects column by column cost ~10x the read itself.
    return `SELECT json_group_array(json_array(id, type, status, archived, pinned_at, start_time, end_time, last_event_at,
                (CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.dreamStep') END IS NOT NULL),
                (CASE WHEN json_valid(metadata) THEN COALESCE(json_array_length(metadata, '$.__pendingAskUser'), 0) > 0
                    OR json_type(metadata, '$.threadResolution') IS NOT NULL END IS 1))) AS heads
            FROM processes WHERE workspace_id = ?${statusCount ? ` AND status IN (${Array(statusCount).fill('?').join(', ')})` : ''}`;
}

function nativeProcessFilter(filter: ProcessFilter | undefined): NativeProcessFilter | undefined {
    if (!filter) return undefined;
    return {
        workspaceId: filter.workspaceId,
        parentProcessId: filter.parentProcessId,
        statuses: filter.status === undefined ? undefined :
            Array.isArray(filter.status) ? filter.status : [filter.status],
        processType: filter.type,
        since: filter.since?.toISOString(),
        until: filter.until?.toISOString(),
        archived: filter.archived,
    };
}

/**
 * Column assignments for a partial process update. Metadata-envelope fields
 * merge into `existingRow`'s envelope and are skipped without one. A bare
 * `sdkSessionId` also moves the active binding's session id
 * (`syncSessionId`).
 */
function processUpdateAssignments(
    updates: Partial<Omit<AIProcess, 'conversationTurns'>>,
    existingRow: ProcessRow | undefined,
): { assignments: Record<string, unknown>; syncSessionId?: string } {
    const assignments: Record<string, unknown> = {};
    let syncSessionId: string | undefined;

    const mapField = (column: string, value: unknown, transform?: (v: unknown) => unknown) => {
        if (value !== undefined) {
            assignments[column] = transform ? transform(value) : value;
        }
    };

    mapField('type', updates.type);
    mapField('prompt_preview', updates.promptPreview);
    mapField('full_prompt', updates.fullPrompt);
    mapField('status', updates.status);
    mapField('start_time', updates.startTime, v => (v as Date).toISOString());
    mapField('end_time', updates.endTime, v => v ? (v as Date).toISOString() : null);
    mapField('error', updates.error);
    mapField('result', updates.result);
    mapField('result_file_path', updates.resultFilePath);
    mapField('raw_stdout_file_path', updates.rawStdoutFilePath);
    mapField('structured_result', updates.structuredResult);
    mapField('parent_process_id', updates.parentProcessId);
    mapField('sdk_session_id', updates.sdkSessionId);
    mapField('active_provider_session', updates.activeProviderSession, v => jsonStringify(v));
    // `sdkSessionId` is a compatibility projection of the binding. A caller
    // that writes only the projection must not leave the binding pointing at
    // the previous session, so the binding's session id moves in the same
    // UPDATE — provider and segment stay put.
    if (updates.sdkSessionId !== undefined && updates.activeProviderSession === undefined) {
        syncSessionId = updates.sdkSessionId;
    }
    mapField('backend', updates.backend);
    mapField('working_directory', updates.workingDirectory);
    mapField('title', updates.title);
    mapField('custom_title', updates.customTitle, v => (v === '' ? null : v));
    mapField('last_message_preview', updates.lastMessagePreview, v => (v === '' ? null : v));
    mapField('token_limit', updates.tokenLimit);
    mapField('current_tokens', updates.currentTokens);
    mapField('system_tokens', updates.systemTokens);
    mapField('tool_definitions_tokens', updates.toolDefinitionsTokens);
    mapField('conversation_tokens', updates.conversationTokens);
    mapField('cumulative_token_usage', updates.cumulativeTokenUsage, v => jsonStringify(v));
    mapField('group_metadata', updates.groupMetadata, v => jsonStringify(v));
    if (updates.stale !== undefined) {
        assignments.stale = boolToInt(updates.stale);
    }
    mapField('data_file_path', updates.dataFilePath);
    mapField('pinned_at', updates.pinnedAt);
    if (updates.archived !== undefined) {
        assignments.archived = boolToInt(updates.archived);
    }

    // Handle metadata envelope if any metadata-related fields are updated
    if (existingRow && ('metadata' in updates || 'codeReviewMetadata' in updates ||
        'discoveryMetadata' in updates || 'codeReviewGroupMetadata' in updates ||
        'pendingMessages' in updates || 'pendingAskUser' in updates ||
        'pendingAskUserAnswer' in updates || 'decisions' in updates)) {
        const existingEnvelope = jsonParse<MetadataEnvelope>(existingRow.metadata) ?? {};
        const { __codeReviewMetadata, __discoveryMetadata, __codeReviewGroupMetadata, __pendingMessages, __pendingAskUser, __pendingAskUserAnswer, __decisions, ...existingMeta } = existingEnvelope;

        const newMeta = 'metadata' in updates ? (updates.metadata ?? {}) : existingMeta;
        const newCrm = 'codeReviewMetadata' in updates ? updates.codeReviewMetadata : __codeReviewMetadata;
        const newDm = 'discoveryMetadata' in updates ? updates.discoveryMetadata : __discoveryMetadata;
        const newCrgm = 'codeReviewGroupMetadata' in updates ? updates.codeReviewGroupMetadata : __codeReviewGroupMetadata;
        const newPm = 'pendingMessages' in updates ? updates.pendingMessages : __pendingMessages;
        const newAskUser = 'pendingAskUser' in updates ? updates.pendingAskUser : __pendingAskUser;
        const newAskUserAnswer = 'pendingAskUserAnswer' in updates ? updates.pendingAskUserAnswer : __pendingAskUserAnswer;
        const newDecisions = 'decisions' in updates ? updates.decisions : __decisions;

        const envelope: MetadataEnvelope = { ...(newMeta as object) };
        if (newCrm) envelope.__codeReviewMetadata = newCrm;
        if (newDm) envelope.__discoveryMetadata = newDm;
        if (newCrgm) envelope.__codeReviewGroupMetadata = newCrgm;
        if (newPm && (newPm as unknown[]).length > 0) envelope.__pendingMessages = newPm;
        if (newAskUser) envelope.__pendingAskUser = newAskUser;
        if (newAskUserAnswer) envelope.__pendingAskUserAnswer = newAskUserAnswer;
        if (Array.isArray(newDecisions) && newDecisions.length > 0) envelope.__decisions = newDecisions;

        const hasContent = Object.keys(envelope).length > 0;
        assignments.metadata = hasContent ? JSON.stringify(envelope) : null;
    }

    return { assignments, syncSessionId };
}

/** A chat in one of these is done with its latest run, so its row shows that run's final answer. */
const FINISHED_PREVIEW_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled']);
/** Latest turns read for a row preview: the reply (or a running chat's current and previous request), plus room for display-only rows. */
const FINAL_PREVIEW_TURNS = 8;
/**
 * Finished-chat previews kept between summary reads (a finished run does not change).
 * Must exceed the finished chats one list can hold: the cache evicts oldest first, so a
 * longer list evicts every entry before it is read again and re-reads each chat's history
 * on every listing (blocking the event loop while live chat lists re-list on each change).
 */
const FINAL_PREVIEW_CACHE_MAX = 50_000;
/** Preview reads in flight at once for one chat list (the native read pool is small). */
const PREVIEW_READ_CONCURRENCY = 4;

export class SqliteProcessStore implements ProcessStore {
    private readonly db: NativeDatabase;
    private readonly dbPath: string;
    private readonly bus = createProcessEventBus();
    private readonly flushHandlers = new Map<string, () => Promise<void>>();
    private readonly liveTurnReaders = new Map<string, () => LiveStreamingTurn | undefined>();

    /** Process row queries, in Rust over {@link db}. */
    private readonly native: NativeProcessStore;

    /** Finished chats' final-answer previews, by id, until the chat moves on (see {@link finishedReplyPreview}). */
    private readonly finalPreviews = new Map<string, { stamp: string; preview: string | undefined }>();

    onProcessChange?: ProcessChangeCallback;

    /**
     * Fold a WAL left over from an earlier run back into the database and
     * truncate it. If something else holds the WAL open (another process with
     * a long read transaction), say so: auto-checkpoints can't make progress
     * past that reader either, so the WAL keeps growing until it closes.
     */
    private walWatch: ReturnType<typeof setInterval> | undefined;
    private walStuckSince: number | undefined;

    /**
     * Every few minutes, run a passive checkpoint (it never waits) and warn
     * once when the WAL is not being copied back, with how many frames are
     * stuck and the error if the checkpoint itself fails. SQLite's own
     * auto-checkpoint fails silently, so this is what shows a pinned WAL in
     * the server log before it grows to gigabytes.
     */
    watchWal(): WalCheckpointResult | undefined {
        let result: WalCheckpointResult;
        try {
            result = checkpointWal(this.db, 'PASSIVE');
        } catch (err) {
            if (this.walStuckSince === undefined) {
                this.walStuckSince = Date.now();
                getLogger().warn('sqlite-process-store', `WAL checkpoint failed on ${this.dbPath}: ${err instanceof Error ? err.message : String(err)}`);
            }
            return undefined;
        }
        const stuck = result.busy || result.checkpointed < result.log;
        if (stuck && this.walStuckSince === undefined) {
            this.walStuckSince = Date.now();
            getLogger().warn('sqlite-process-store', `WAL checkpoint is not keeping up on ${this.dbPath}: ${result.checkpointed}/${result.log} frames copied back; a connection holds an old read transaction`);
        } else if (!stuck && this.walStuckSince !== undefined) {
            getLogger().info('sqlite-process-store', `WAL checkpoint caught up on ${this.dbPath} after ${Math.round((Date.now() - this.walStuckSince) / 1000)} s`);
            this.walStuckSince = undefined;
        }
        return result;
    }

    private checkpointWalOnOpen(): void {
        const walPath = `${this.dbPath}-wal`;
        let before = 0;
        try { before = fs.statSync(walPath).size; } catch { return; }
        if (before === 0) return;
        const started = Date.now();
        try {
            const result = checkpointWal(this.db);
            const ms = Date.now() - started;
            if (result.busy || result.checkpointed < result.log) {
                getLogger().warn('sqlite-process-store', `WAL checkpoint at startup incomplete (${result.checkpointed}/${result.log} frames, ${before} bytes, ${ms} ms): another connection, likely another process, holds an old read transaction on ${this.dbPath}`);
            } else {
                getLogger().info('sqlite-process-store', `WAL checkpointed at startup: ${before} bytes copied back and truncated in ${ms} ms`);
            }
        } catch (err) {
            getLogger().warn('sqlite-process-store', `WAL checkpoint at startup failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    constructor(options: SqliteProcessStoreOptions) {
        this.dbPath = options.dbPath;
        this.db = new NativeDatabase(options.dbPath);
        initializeDatabase(this.db);
        this.checkpointWalOnOpen();
        this.walWatch = setInterval(() => this.watchWal(), WAL_WATCH_MS);
        this.walWatch.unref?.();

        this.repairInjectedPromptPreviews();
        this.native = new NativeProcessStore(this.db);
    }

    /**
     * One-time repair for chats saved before previews dropped injected blocks.
     * Their `prompt_preview` is the 80-character start of the hidden style,
     * mode or skills block, so an untitled chat showed the block (or
     * "Untitled chat") instead of what the user typed. Rebuilds those previews
     * from `full_prompt`. A repaired row no longer starts with a block tag, so
     * later starts find nothing to do. Never fails the store open.
     */
    private repairInjectedPromptPreviews(): void {
        try {
            const openTags = INJECTED_PROMPT_BLOCK_TAGS.map(tag => `<${tag}>`);
            const where = openTags.map(() => 'substr(prompt_preview, 1, ?) = ?').join(' OR ');
            const rows = this.db
                .prepare(`SELECT id, full_prompt FROM processes WHERE ${where}`)
                .all<{ id: string; full_prompt: string | null }>(...openTags.flatMap(tag => [tag.length, tag]));
            if (rows.length === 0) return;
            const update = this.db.prepare('UPDATE processes SET prompt_preview = ? WHERE id = ?');
            this.db.transaction(() => {
                for (const row of rows) {
                    update.run(buildPromptPreview(row.full_prompt) || null, row.id);
                }
            })();
            getLogger().info('sqlite-process-store', `Repaired ${rows.length} prompt preview(s) that started with an injected block`);
        } catch (err) {
            getLogger().warn('sqlite-process-store', `Prompt preview repair failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /**
     * Returns the underlying coc-native database handle.
     * Used by trusted callers (e.g. SqliteQueuePersistence) that need direct
     * access to the shared database connection.
     */
    getDatabase(): NativeDatabase {
        return this.db;
    }

    // ========================================================================
    // Process CRUD
    // ========================================================================

    async addProcess(process: AIProcess): Promise<void> {
        this.native.insertProcess(
            processToRow(process),
            (process.conversationTurns ?? []).map(turn => turnToRow(turn, process.id)),
        );
        this.onProcessChange?.({ type: 'process-added', process });
    }

    async getProcess(id: string, _workspaceId?: string): Promise<AIProcess | undefined> {
        // On a native worker: a long chat's every turn no longer holds the server's thread.
        const record = await this.native.getProcessAsync(id);
        if (!record) return undefined;
        return rowToProcess(record.process as unknown as ProcessRow, (record.turns as unknown as TurnRow[]).map(rowToTurn));
    }

    async getProcessInfo(id: string, _workspaceId?: string): Promise<AIProcess | undefined> {
        return this.readProcessInfo(id);
    }

    async getNextTurnIndex(id: string): Promise<number> {
        const row = this.db.prepare(NEXT_TURN_INDEX_SQL).get<{ next_idx: number; turn_count: number }>(id);
        return Math.max(row?.next_idx ?? 0, row?.turn_count ?? 0);
    }

    private readProcessInfo(id: string): AIProcess | undefined {
        const row = this.db.prepare(PROCESS_INFO_SQL).get<ProcessRow>(id);
        return row ? rowToProcess(row, undefined) : undefined;
    }

    /**
     * Emit `process-updated` with the process header only. Listeners (the
     * WebSocket summary broadcast, retry/resume hooks, canvas owners) never
     * read `conversationTurns`; loading every turn here re-read a long chat's
     * whole history on every status/metadata write.
     */
    private emitProcessUpdated(id: string): void {
        if (!this.onProcessChange) return;
        const process = this.readProcessInfo(id);
        if (process) this.onProcessChange({ type: 'process-updated', process });
    }

    async listProcessHeads(filter: { workspaceId: string; status?: AIProcessStatus[] }): Promise<ProcessHead[]> {
        const statuses = filter.status ?? [];
        const { heads } = this.db.prepare(processHeadsSql(statuses.length)).get<{ heads: string }>(filter.workspaceId, ...statuses)!;
        type HeadRow = [string, string, AIProcessStatus, number | null, string | null, string, string | null, string | null, number, number];
        return (JSON.parse(heads) as HeadRow[]).map(([id, type, status, archived, pinnedAt, startTime, endTime, lastEventAt, dream, marks]) => ({
            id,
            type,
            status,
            archived: !!archived,
            ...(pinnedAt ? { pinnedAt } : {}),
            startTime: new Date(startTime),
            ...(endTime ? { endTime: isoToDate(endTime) } : {}),
            ...(lastEventAt ? { lastEventAt: isoToDate(lastEventAt) } : {}),
            hasDreamStep: dream === 1,
            hasOpenMarks: marks === 1,
        }));
    }

    async getProcessHistory(id: string, workspaceId?: string, options?: ProcessHistoryOptions): Promise<{ process: AIProcess; page: ConversationTurnsPage } | undefined> {
        const { limit, beforeTurnIndex } = validateProcessHistoryOptions(options);
        // On a native worker (read connection): the page read never holds the server's thread.
        const history = await this.native.getProcessHistoryAsync(id, workspaceId, limit, beforeTurnIndex, options?.light);
        if (!history) return undefined;
        const row = history.process as unknown as ProcessRow & { history_revision: number };
        const turns = (history.turns as unknown as TurnRow[]).map(rowToTurn);
        const oldestTurnIndex = turns[0]?.turnIndex ?? null;
        const page = { turns, oldestTurnIndex, hasMore: history.hasMore, totalTurns: history.totalTurns, historyRevision: row.history_revision };
        return { process: rowToProcess(row, turns), page };
    }

    /**
     * Light-weight lookup for `pendingAskUser` counts across a set of running
     * processes. Avoids loading the full process row + all conversation turns
     * (`getProcess` does both) when callers only need to know whether a task
     * is awaiting user input.
     */
    getPendingAskUserCounts(processIds: readonly string[]): Map<string, number> {
        const result = new Map<string, number>();
        for (const { processId, count } of this.native.getPendingAskUserCounts(processIds)) {
            result.set(processId, count);
        }
        return result;
    }

    getProcessBySdkSessionId(sdkSessionId: string): AIProcess | undefined {
        const record = this.native.getProcessBySdkSessionId(sdkSessionId);
        if (!record) return undefined;
        return rowToProcess(record.process as unknown as ProcessRow, (record.turns as unknown as TurnRow[]).map(rowToTurn));
    }

    getSdkSessionIds(workspaceId: string): Set<string> {
        return new Set(this.native.getSdkSessionIds(workspaceId));
    }

    async forkProcess(
        sourceId: string,
        newId: string,
        upToTurnIndex?: number,
        options: ForkProcessOptions = {},
    ): Promise<AIProcess> {
        const forkTxn = this.db.transaction(() => {
            const sourceRow = this.native.getProcessRow(sourceId) as ProcessRow | undefined;
            if (!sourceRow) throw new Error(`Source process not found: ${sourceId}`);

            const sourceProcess = rowToProcess(sourceRow);
            const sourceTitle = sourceProcess.title || sourceProcess.promptPreview || '';
            const forkTitle = options.keepTitle ? (sourceProcess.title ?? null) : `[Fork] ${sourceTitle}`;

            const metadata: Record<string, unknown> = {
                ...(jsonParse<Record<string, unknown>>(sourceRow.metadata) ?? {}),
                forkSourceId: sourceId,
                ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
            };
            delete metadata.stoppedChatResume;
            delete metadata.rewindHistory;
            delete metadata.botControl;
            // Per-chat Sentinel instructions never carry into another chat.
            delete metadata.additionalInstructions;

            const now = new Date();
            const newRow: Record<string, unknown> = {
                id: newId,
                workspace_id: options.workspaceId ?? sourceRow.workspace_id,
                type: sourceRow.type,
                prompt_preview: sourceRow.prompt_preview
                    ? (options.keepTitle ? sourceRow.prompt_preview : `[Fork] ${sourceRow.prompt_preview}`) : null,
                full_prompt: sourceRow.full_prompt,
                status: 'completed',
                start_time: now.toISOString(),
                end_time: now.toISOString(),
                error: null,
                result: null,
                result_file_path: null,
                raw_stdout_file_path: null,
                metadata: JSON.stringify(metadata),
                group_metadata: null,
                structured_result: null,
                parent_process_id: null,
                sdk_session_id: null,
                active_provider_session: null,
                backend: sourceRow.backend,
                working_directory: options.workingDirectory ?? sourceRow.working_directory,
                title: forkTitle,
                custom_title: sourceRow.custom_title,
                last_message_preview: sourceRow.last_message_preview,
                token_limit: null,
                current_tokens: null,
                system_tokens: null,
                tool_definitions_tokens: null,
                conversation_tokens: null,
                cumulative_token_usage: null,
                stale: 0,
                data_file_path: null,
                archived: 0,
                pinned_at: null,
                last_event_at: now.toISOString(),
            };
            this.native.insertProcess(newRow);

            // Copy conversation turns from source
            // SQLite orders every number before any text or blob, so a
            // non-numeric bound (some callers pass a session id) copied every turn.
            this.native.copyTurns(newId, sourceId, typeof upToTurnIndex === 'number' ? upToTurnIndex : undefined);

            // Read back the new process
            const created = this.native.getProcess(newId)!;
            return rowToProcess(created.process as unknown as ProcessRow, (created.turns as unknown as TurnRow[]).map(rowToTurn));
        });

        const forked = forkTxn();
        this.onProcessChange?.({ type: 'process-added', process: forked });
        return forked;
    }

    async getAllProcesses(filter?: ProcessFilter): Promise<AIProcess[]> {
        const excludeConversation = filter?.exclude?.includes('conversation');
        const excludeToolCalls = filter?.exclude?.includes('toolCalls');
        const rows = await this.db.getAllProcesses({
            workspaceId: filter?.workspaceId,
            parentProcessId: filter?.parentProcessId,
            statuses: filter?.status === undefined ? undefined :
                Array.isArray(filter.status) ? filter.status : [filter.status],
            processType: filter?.type,
            ids: filter?.ids,
            since: filter?.since?.toISOString(),
            until: filter?.until?.toISOString(),
            limit: filter?.limit,
            offset: filter?.offset,
            excludeConversation,
            archived: filter?.archived,
        });
        const results: AIProcess[] = [];
        for (const entry of rows) {
            let turns: ConversationTurn[] | undefined;
            if (!excludeConversation) {
                turns = entry.turns?.map(row => rowToTurn(row as unknown as TurnRow));
                if (excludeToolCalls && turns) {
                    turns = turns.map(t => {
                        // eslint-disable-next-line @typescript-eslint/no-unused-vars
                        const { toolCalls, ...rest } = t;
                        return rest as ConversationTurn;
                    });
                }
            }

            const process = rowToProcess(entry.process as unknown as ProcessRow, turns);
            if (excludeConversation) {
                const { conversationTurns: _ct, fullPrompt: _fp, result: _r, ...rest } = process;
                results.push(rest as AIProcess);
            } else {
                results.push(process);
            }
        }
        return results;
    }

    async getProcessCount(filter?: ProcessFilter): Promise<number> {
        return this.native.countProcesses(nativeProcessFilter(filter));
    }

    async getProcessSummaries(filter?: ProcessFilter): Promise<{ entries: ProcessIndexEntry[]; total: number }> {
        const { rows, total } = await this.db.getProcessSummaries({
            workspaceId: filter?.workspaceId,
            parentProcessId: filter?.parentProcessId,
            statuses: filter?.status === undefined ? undefined :
                Array.isArray(filter.status) ? filter.status : [filter.status],
            processType: filter?.type,
            ids: filter?.ids,
            since: filter?.since?.toISOString(),
            until: filter?.until?.toISOString(),
            limit: filter?.limit,
            offset: filter?.offset,
            archived: filter?.archived,
        });

        type SummaryRow = ProcessRow & {
            pending_ask_user_count?: number | null;
            open_decision_count?: number | null;
            compaction_json?: string | null;
            bot_control_json?: string | null;
            thread_resolution_json?: string | null;
            last_reply_preview?: string | null;
            live_status?: string | null;
            usage_limit_retry_json?: string | null;
            folder_id?: string | null;
        };

        const entries: ProcessIndexEntry[] = [];
        // Previews not cached yet are read after the loop, on the native read pool.
        const misses: Array<{ entry: ProcessIndexEntry; id: string; stamp: string; opening: string; read: (turns: ConversationTurn[]) => string | undefined }> = [];
        for (const raw of rows) {
            const row = raw as unknown as SummaryRow;
            const startMs = new Date(row.start_time).getTime();
            const endMs = row.end_time ? new Date(row.end_time).getTime() : undefined;
            const askUserCount = typeof row.pending_ask_user_count === 'number' ? row.pending_ask_user_count : 0;
            const entry: ProcessIndexEntry = {
                id: row.id,
                workspaceId: row.workspace_id,
                status: row.status,
                type: row.type || 'clarification',
                startTime: new Date(row.start_time).toISOString(),
                endTime: row.end_time ? new Date(row.end_time).toISOString() : undefined,
                promptPreview: row.prompt_preview ?? '',
                error: row.error ?? undefined,
                parentProcessId: row.parent_process_id ?? undefined,
                title: row.title ?? undefined,
                customTitle: row.custom_title ?? undefined,
                lastMessagePreview: row.last_message_preview ?? undefined,
                duration: endMs !== undefined ? endMs - startMs : undefined,
                lastEventAt: row.last_event_at ? new Date(row.last_event_at).toISOString() : undefined,
                activityAt: new Date(row.last_event_at ?? row.start_time).toISOString(),
                pinnedAt: row.pinned_at ?? undefined,
                archived: intToBool(row.archived) || undefined,
                pendingAskUserCount: askUserCount > 0 ? askUserCount : undefined,
                ...(typeof row.open_decision_count === 'number' && row.open_decision_count > 0 ? { openDecisionCount: row.open_decision_count } : {}),
                compaction: jsonParse<ProcessCompactionState>(row.compaction_json ?? null),
                botControl: jsonParse<BotControlMetadata>(row.bot_control_json ?? null),
            };
            const resolution = jsonParse<{ resolved?: unknown; at?: unknown }>(row.thread_resolution_json ?? null);
            if (resolution && typeof resolution.resolved === 'boolean' && typeof resolution.at === 'string') {
                entry.resolution = { resolved: resolution.resolved, at: resolution.at };
            }
            // last_event_at does not move while a turn streams, so a running chat adds the size of its newest assistant turn.
            const stamp = `${row.status}|${row.last_event_at ?? ''}|${row.end_time ?? ''}` +
                (row.status === 'running' && row.last_reply_preview ? `|${this.streamingTurnSize(row.id)}` : '');
            const read = FINISHED_PREVIEW_STATUSES.has(row.status) && row.last_reply_preview ? finalReplyText
                : row.status === 'running' && row.last_reply_preview ? latestNoteText
                    : undefined;
            if (read) {
                const cached = this.finalPreviews.get(row.id);
                if (cached?.stamp === stamp) {
                    if (cached.preview) entry.lastReplyPreview = cached.preview;
                } else {
                    // Hold the key's place so entries keep their field order once the preview lands.
                    entry.lastReplyPreview = undefined;
                    // A running chat's newest turn may be mid-stream, so its opening is no fallback.
                    misses.push({ entry, id: row.id, stamp, opening: read === latestNoteText ? '' : row.last_reply_preview ?? '', read });
                }
            } else {
                const lastReplyPreview = computeReplyPreview(row.last_reply_preview);
                if (lastReplyPreview) entry.lastReplyPreview = lastReplyPreview;
            }
            const liveStatus = typeof row.live_status === 'string' ? row.live_status.trim() : '';
            if (liveStatus) entry.liveStatus = liveStatus;
            if (row.status === 'running') {
                const outputAt = this.bus.getLastOutputAt(row.id);
                if (outputAt !== undefined) entry.lastOutputAt = new Date(outputAt).toISOString();
            }
            const usageLimitRetry = jsonParse<{ firesAt?: unknown; resetsAt?: unknown }>(row.usage_limit_retry_json ?? null);
            if (usageLimitRetry && typeof usageLimitRetry.firesAt === 'string') {
                entry.usageLimitRetry = { firesAt: usageLimitRetry.firesAt, ...(typeof usageLimitRetry.resetsAt === 'string' ? { resetsAt: usageLimitRetry.resetsAt } : {}) };
            }
            if (row.folder_id != null) entry.folderId = row.folder_id;
            entries.push(entry);
        }
        await this.fillReplyPreviews(misses);

        return { entries, total };
    }

    /**
     * Reads the previews {@link getProcessSummaries} had no cached copy of, a
     * few at a time on the native read pool, so a cold chat list (every chat
     * after a restart) no longer reads hundreds of chats' last turns on the
     * main thread.
     */
    private async fillReplyPreviews(misses: Array<{ entry: ProcessIndexEntry; id: string; stamp: string; opening: string; read: (turns: ConversationTurn[]) => string | undefined }>): Promise<void> {
        let next = 0;
        const worker = async () => {
            while (next < misses.length) {
                const miss = misses[next++];
                const preview = await this.finishedReplyPreview(miss.id, miss.stamp, miss.opening, miss.read);
                if (preview) miss.entry.lastReplyPreview = preview;
                else delete miss.entry.lastReplyPreview;
            }
        };
        await Promise.all(Array.from({ length: Math.min(PREVIEW_READ_CONCURRENCY, misses.length) }, worker));
    }

    /** Byte sizes of a chat's newest assistant turn (content, timeline): changes whenever a streamed note lands, with no JSON parse. */
    private streamingTurnSize(id: string): string {
        try {
            const r = this.db.prepare(
                `SELECT length(CAST(content AS BLOB)) AS c, length(CAST(timeline AS BLOB)) AS t FROM conversation_turns
                 WHERE process_id = ? AND role = 'assistant' ORDER BY turn_index DESC LIMIT 1`,
            ).get<{ c: number | null; t: number | null }>(id);
            return `${r?.c ?? 0}/${r?.t ?? 0}`;
        } catch {
            return 'x';
        }
    }

    /**
     * A finished chat's row preview: its latest run's final answer (the text
     * after the last tool call), not the start of that run's text, which is
     * mostly progress notes. Reads only the chat's last few turns, once per
     * change of `stamp`. Falls back to `opening` when those turns hold no
     * response to read.
     */
    private async finishedReplyPreview(id: string, stamp: string, opening: string, read: (turns: ConversationTurn[]) => string | undefined): Promise<string | undefined> {
        const cached = this.finalPreviews.get(id);
        if (cached?.stamp === stamp) return cached.preview;
        let preview: string | undefined;
        try {
            const history = await this.native.getProcessHistoryAsync(id, undefined, FINAL_PREVIEW_TURNS, undefined, true);
            const turns = ((history?.turns ?? []) as unknown as TurnRow[]).map(rowToTurn);
            const text = read(turns);
            preview = text === undefined ? computeReplyPreview(opening) : computeReplyPreview(text);
        } catch {
            preview = computeReplyPreview(opening);
        }
        this.finalPreviews.delete(id);
        this.finalPreviews.set(id, { stamp, preview });
        if (this.finalPreviews.size > FINAL_PREVIEW_CACHE_MAX) this.finalPreviews.delete(this.finalPreviews.keys().next().value!);
        return preview;
    }

    async getProcessIds(filter?: ProcessFilter): Promise<string[]> {
        return this.native.getProcessIds(nativeProcessFilter(filter));
    }

    async updateProcess(id: string, updates: Partial<AIProcess>): Promise<void> {
        if ('conversationTurns' in updates) {
            throw new Error('Use appendConversationTurn/upsertStreamingTurn/updateTurnContent to modify conversationTurns');
        }

        const needsEnvelope = 'metadata' in updates || 'codeReviewMetadata' in updates ||
            'discoveryMetadata' in updates || 'codeReviewGroupMetadata' in updates ||
            'pendingMessages' in updates || 'pendingAskUser' in updates ||
            'pendingAskUserAnswer' in updates || 'decisions' in updates;
        // Re-read the existing process to merge metadata
        const existing = needsEnvelope ? this.native.getProcessRow(id) as ProcessRow | undefined : undefined;
        const { assignments, syncSessionId } = processUpdateAssignments(updates, existing);
        if (Object.keys(assignments).length === 0 && syncSessionId === undefined) return;
        this.native.updateProcess(id, assignments, syncSessionId);

        this.emitProcessUpdated(id);
    }

    async removeProcess(id: string): Promise<void> {
        const process = await this.getProcess(id);
        if (!process) return;
        this.native.deleteProcess(id);
        this.onProcessChange?.({ type: 'process-removed', process });
    }

    async clearProcesses(filter?: ProcessFilter): Promise<number> {
        const changes = this.native.clearProcesses(nativeProcessFilter(filter));
        this.onProcessChange?.({ type: 'processes-cleared' });
        return changes;
    }

    // ========================================================================
    // Pin & Archive Operations
    // ========================================================================

    pinProcess(id: string, pinnedAt: string): void {
        this.native.setProcessPinned(id, pinnedAt);
    }

    unpinProcess(id: string): void {
        this.native.setProcessPinned(id, null);
    }

    /**
     * Rewrite `pinned_at` for already-pinned processes in one workspace, in one
     * transaction. Unpinned ids and ids from other workspaces are skipped.
     * Returns the ids that were actually updated.
     */
    setPinOrder(workspaceId: string, entries: Array<{ id: string; pinnedAt: string }>): string[] {
        return this.native.setPinOrder(workspaceId, entries);
    }

    archiveProcess(id: string): void {
        this.archiveProcesses([id]);
    }

    unarchiveProcess(id: string): void {
        this.native.setProcessesArchived([id], false);
    }

    archiveProcesses(ids: string[]): void {
        if (ids.length === 0) return;
        this.native.setProcessesArchived(ids, true);
        // Notify runtime owners synchronously so archival revokes work before returning.
        if (this.onProcessChange) {
            for (const id of new Set(ids)) {
                const process = this.readProcessInfo(id);
                if (process) this.onProcessChange({ type: 'process-updated', process });
            }
        }
    }

    unarchiveProcesses(ids: string[]): void {
        if (ids.length === 0) return;
        this.native.setProcessesArchived(ids, false);
    }

    getPinnedProcesses(workspaceId: string): ProcessIndexEntry[] {
        const rows = this.native.getPinnedProcessRows(workspaceId) as unknown as (ProcessRow & {
            compaction_json?: string | null;
            bot_control_json?: string | null;
            mode_json?: unknown;
            work_item_id_json?: unknown;
            session_category_json?: unknown;
        })[];

        return rows.map(row => {
            const startMs = new Date(row.start_time).getTime();
            const endMs = row.end_time ? new Date(row.end_time).getTime() : undefined;
            return {
                id: row.id,
                workspaceId: row.workspace_id,
                status: row.status,
                type: row.type || 'clarification',
                startTime: new Date(row.start_time).toISOString(),
                endTime: row.end_time ? new Date(row.end_time).toISOString() : undefined,
                promptPreview: row.prompt_preview ?? '',
                error: row.error ?? undefined,
                parentProcessId: row.parent_process_id ?? undefined,
                title: row.title ?? undefined,
                customTitle: row.custom_title ?? undefined,
                lastMessagePreview: row.last_message_preview ?? undefined,
                duration: endMs !== undefined ? endMs - startMs : undefined,
                lastEventAt: row.last_event_at ? new Date(row.last_event_at).toISOString() : undefined,
                pinnedAt: row.pinned_at ?? undefined,
                archived: intToBool(row.archived) || undefined,
                ...(typeof row.mode_json === 'string' ? { mode: row.mode_json } : {}),
                ...(typeof row.work_item_id_json === 'string' ? { workItemId: row.work_item_id_json } : {}),
                ...(typeof row.session_category_json === 'string' ? { sessionCategory: row.session_category_json } : {}),
                compaction: jsonParse<ProcessCompactionState>(row.compaction_json ?? null),
                botControl: jsonParse<BotControlMetadata>(row.bot_control_json ?? null),
            };
        });
    }

    // ========================================================================
    // Conversation Turn Actions (per-message delete, pin, archive)
    //
    // The delete methods below (`softDeleteTurn` / `restoreTurn` / `hardDeleteTurn`)
    // and the `deleted_at` column are retained for backward compatibility with
    // older records and clients. The UI no longer offers a per-message delete
    // action, but read paths still filter out turns that already have
    // `deleted_at` set.
    // ========================================================================

    /**
     * Soft-delete a conversation turn by setting `deleted_at`.
     * The turn is not physically removed — it can be restored via `restoreTurn()`.
     */
    softDeleteTurn(processId: string, turnIndex: number): void {
        if (this.native.setTurnDeleted(processId, turnIndex, new Date().toISOString()) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Restore a soft-deleted conversation turn by clearing `deleted_at`.
     */
    restoreTurn(processId: string, turnIndex: number): void {
        if (this.native.setTurnDeleted(processId, turnIndex, null) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Permanently remove a soft-deleted turn from the database.
     */
    hardDeleteTurn(processId: string, turnIndex: number): void {
        this.native.hardDeleteTurn(processId, turnIndex);
    }

    /**
     * Pin a conversation turn within a process.
     */
    pinTurn(processId: string, turnIndex: number, pinnedAt: string): void {
        if (this.native.setTurnPinned(processId, turnIndex, pinnedAt) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Unpin a conversation turn.
     */
    unpinTurn(processId: string, turnIndex: number): void {
        if (this.native.setTurnPinned(processId, turnIndex, null) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Archive a conversation turn (collapse/hide).
     */
    archiveTurn(processId: string, turnIndex: number): void {
        if (this.native.setTurnArchived(processId, turnIndex, true) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Unarchive a conversation turn.
     */
    unarchiveTurn(processId: string, turnIndex: number): void {
        if (this.native.setTurnArchived(processId, turnIndex, false) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Get all pinned turns for a process.
     */
    getPinnedTurns(processId: string): ConversationTurn[] {
        return (this.native.getPinnedTurnRows(processId) as unknown as TurnRow[]).map(rowToTurn);
    }

    // ========================================================================
    // Conversation Turn Operations
    // ========================================================================

    /**
     * Rewrite stored turns and run results so each tool call's args and
     * result are kept once (see tool-output-dedupe.ts). Meant for an offline
     * maintenance run before VACUUM: it walks every row in batches, each in
     * its own write transaction, and skips live (streaming) turns. Safe to
     * run again; packed rows are skipped.
     */
    compactStoredToolOutput(options: {
        batchSize?: number;
        onProgress?: (progress: ToolOutputCompactionResult) => void;
    } = {}): ToolOutputCompactionResult {
        const batchSize = Math.max(1, options.batchSize ?? 500);
        const totals: ToolOutputCompactionResult = {
            turnsScanned: 0, turnsRewritten: 0, resultsRewritten: 0, bytesBefore: 0, bytesAfter: 0,
        };

        const turnBatch = this.db.prepare(
            'SELECT id, tool_calls, timeline FROM conversation_turns WHERE id > ? AND streaming = 0 ORDER BY id LIMIT ?',
        );
        const updateTurn = this.db.prepare('UPDATE conversation_turns SET tool_calls = ?, timeline = ? WHERE id = ?');
        let batches = 0;
        let lastId = 0;
        for (;;) {
            const rows = turnBatch.all<{ id: number; tool_calls: string | null; timeline: string | null }>(lastId, batchSize);
            if (rows.length === 0) break;
            lastId = rows[rows.length - 1].id;
            this.db.transaction(() => {
                for (const row of rows) {
                    totals.turnsScanned++;
                    const packed = compactStoredTurn(row.tool_calls, row.timeline);
                    if (!packed) continue;
                    totals.bytesBefore += (row.tool_calls?.length ?? 0) + (row.timeline?.length ?? 0);
                    totals.bytesAfter += (packed.toolCalls?.length ?? 0) + packed.timeline.length;
                    updateTurn.run(packed.toolCalls, packed.timeline, row.id);
                    totals.turnsRewritten++;
                }
            })();
            options.onProgress?.({ ...totals });
            // Keep the WAL from growing to the size of everything rewritten.
            if (++batches % CHECKPOINT_EVERY_BATCHES === 0) checkpointWal(this.db);
        }

        const resultBatch = this.db.prepare(
            'SELECT rowid AS rid, result FROM process_results WHERE rowid > ? ORDER BY rowid LIMIT ?',
        );
        const updateResult = this.db.prepare('UPDATE process_results SET result = ? WHERE rowid = ?');
        let lastRowId = 0;
        for (;;) {
            const rows = resultBatch.all<{ rid: number; result: string | null }>(lastRowId, batchSize);
            if (rows.length === 0) break;
            lastRowId = rows[rows.length - 1].rid;
            this.db.transaction(() => {
                for (const row of rows) {
                    const compacted = compactStoredProcessResult(row.result);
                    if (compacted === undefined) continue;
                    totals.bytesBefore += row.result?.length ?? 0;
                    totals.bytesAfter += compacted.length;
                    updateResult.run(compacted, row.rid);
                    totals.resultsRewritten++;
                }
            })();
            options.onProgress?.({ ...totals });
            if (++batches % CHECKPOINT_EVERY_BATCHES === 0) checkpointWal(this.db);
        }
        checkpointWal(this.db);
        return totals;
    }

    /**
     * Rebuild the database file without its free pages (`VACUUM`), then
     * checkpoint and truncate the WAL. Offline maintenance only: it needs the
     * server stopped and free disk about the size of the database.
     */
    vacuum(): void {
        this.db.exec('VACUUM');
        checkpointWal(this.db);
    }

    /**
     * Write a compacted copy of the database to `target` (`VACUUM INTO`).
     * Needs free disk about the size of the live data, not of the file, and
     * leaves this database untouched. Offline maintenance only.
     */
    vacuumInto(target: string): void {
        checkpointWal(this.db);
        this.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    }

    async upsertStreamingTurn(
        processId: string,
        content: string,
        streaming: boolean,
        timeline?: TimelineItem[],
    ): Promise<void> {
        await this.db.upsertStreamingTurn(
            processId,
            content,
            streaming,
            packTurnToolColumns({ timeline: timeline ?? [] }).timeline,
            new Date().toISOString(),
        );
        this.onProcessChange?.({ type: 'process-updated' });
    }

    async appendConversationTurn(
        processId: string,
        makeTurn: (turnIndex: number) => ConversationTurn,
        options?: {
            filterStreaming?: boolean;
            additionalUpdates?:
                | Partial<Omit<AIProcess, 'conversationTurns'>>
                | ((current: AIProcess) => Partial<Omit<AIProcess, 'conversationTurns'>>);
        }
    ): Promise<{ turn: ConversationTurn; allTurns: ConversationTurn[] } | undefined> {
        let appendResult: { turn: ConversationTurn; allTurns: ConversationTurn[] } | undefined;

        // Keep JS callbacks on the writer's thread: they can synchronously re-enter
        // the database, and releasing the lock across an async handoff would let
        // another append claim the same index or commit a turn before a callback throws.
        const appendTxn = this.db.transaction(() => {
            // Check process exists
            const processRow = this.native.getProcessRow(processId) as ProcessRow | undefined;
            if (!processRow) return;

            const turnIndex = this.native.claimTurnIndex(processId, options?.filterStreaming === true);
            const turn = makeTurn(turnIndex);

            this.native.insertTurns([turnToRow(turn, processId)]);

            // Update last_event_at to current time. Refresh the denormalized
            // last_message_preview snapshot only when the new turn is a USER
            // message — the sidebar shows this as the "latest user prompt"
            // fallback when no custom title is set.
            const previewText = turn.role === 'user'
                ? computeMessagePreview(turn.content)
                : undefined;
            this.native.touchProcess(processId, new Date().toISOString(), previewText);

            if (options?.additionalUpdates) {
                const currentProcess = rowToProcess(processRow);
                const extraUpdates = typeof options.additionalUpdates === 'function'
                    ? options.additionalUpdates(currentProcess)
                    : options.additionalUpdates;

                if (extraUpdates && Object.keys(extraUpdates).length > 0) {
                    this.applyProcessUpdatesInline(processId, extraUpdates, processRow);
                }
            }

            // Read all turns for return value
            const allTurnRows = this.native.getTurnRows(processId) as unknown as TurnRow[];
            const allTurns = allTurnRows.map(rowToTurn);

            appendResult = { turn, allTurns };
        });

        appendTxn();

        if (appendResult) {
            this.emitProcessUpdated(processId);
        }

        return appendResult;
    }

    async appendPendingMessage(processId: string, message: PendingMessage): Promise<PendingMessage[] | undefined> {
        return this.updatePendingMessages(processId, messages => [...messages, message]);
    }

    async removePendingMessage(processId: string, messageId: string): Promise<PendingMessage[] | undefined> {
        return this.updatePendingMessages(processId, messages => messages.filter(message => message.id !== messageId));
    }

    private async updatePendingMessages(
        processId: string,
        update: (messages: PendingMessage[]) => PendingMessage[],
    ): Promise<PendingMessage[] | undefined> {
        let result: PendingMessage[] | undefined;

        const appendTxn = this.db.transaction(() => {
            const processRow = this.native.getProcessRow(processId) as ProcessRow | undefined;
            if (!processRow) return;

            const currentProcess = rowToProcess(processRow);
            const pendingMessages = update(currentProcess.pendingMessages ?? []);

            // Read-update-persist shares one transaction with every pending-message mutation.
            this.applyProcessUpdatesInline(processId, { pendingMessages }, processRow);

            result = pendingMessages;
        });

        appendTxn();

        if (result) {
            this.emitProcessUpdated(processId);
        }

        return result;
    }

    async updateTurnContent(
        processId: string,
        turnIndex: number,
        content: string,
    ): Promise<void> {
        // Explicit edits invalidate even a live placeholder; native streaming writes do not.
        if (this.native.updateTurnContent(processId, turnIndex, content) === 0) {
            getLogger().warn('SqliteProcessStore', `Turn not found: processId=${processId}, turnIndex=${turnIndex}`);
        }
        this.onProcessChange?.({ type: 'process-updated' });
    }

    async updateTurnSdkEventId(
        processId: string,
        turnIndex: number,
        sdkEventId: string,
    ): Promise<void> {
        if (this.native.updateUserTurnField(processId, turnIndex, 'sdk_event_id', sdkEventId) === 0) {
            getLogger().warn('SqliteProcessStore', `User turn not found for sdkEventId update: processId=${processId}, turnIndex=${turnIndex}`);
        }
        this.onProcessChange?.({ type: 'process-updated' });
    }

    async updateTurnRepoGroupContext(
        processId: string,
        turnIndex: number,
        repoGroupContext: string,
    ): Promise<void> {
        if (this.native.updateUserTurnField(processId, turnIndex, 'repo_group_context', repoGroupContext) === 0) {
            getLogger().warn('SqliteProcessStore', `User turn not found for repoGroupContext update: processId=${processId}, turnIndex=${turnIndex}`);
        }
        this.onProcessChange?.({ type: 'process-updated' });
    }

    async updateTurnChatModeContext(
        processId: string,
        turnIndex: number,
        chatModeContext: string,
    ): Promise<void> {
        if (this.native.updateUserTurnField(processId, turnIndex, 'chat_mode_context', chatModeContext) === 0) {
            getLogger().warn('SqliteProcessStore', `User turn not found for chatModeContext update: processId=${processId}, turnIndex=${turnIndex}`);
        }
        this.onProcessChange?.({ type: 'process-updated' });
    }

    async truncateConversationTurns(
        processId: string,
        fromTurnIndex: number,
    ): Promise<{ removed: ConversationTurn[]; allTurns: ConversationTurn[] } | undefined> {
        let result: { removed: ConversationTurn[]; allTurns: ConversationTurn[] } | undefined;

        const txn = this.db.transaction(() => {
            const processRow = this.native.getProcessRow(processId) as ProcessRow | undefined;
            if (!processRow) return;

            // Snapshot and hard-delete the turns being dropped (turn_index >=
            // fromTurnIndex), in order, so the caller can repopulate the composer
            // from the removed user message — destructive in-place truncation,
            // mirroring the SDK history events that a rewind permanently drops.
            const removed = (this.native.truncateTurns(processId, fromTurnIndex) as unknown as TurnRow[]).map(rowToTurn);

            // Recompute conversation-derived process metadata from the survivors.
            // Remaining turns keep their original turn_index (no renumbering).
            const allTurnRows = this.native.getTurnRows(processId) as unknown as TurnRow[];
            const allTurns = allTurnRows.map(rowToTurn);
            const lastTurn = allTurns[allTurns.length - 1];
            const lastUserTurn = [...allTurns].reverse().find(t => t.role === 'user');
            const lastEventAt = lastTurn ? lastTurn.timestamp.toISOString() : null;
            const lastMessagePreview = lastUserTurn ? (computeMessagePreview(lastUserTurn.content) ?? null) : null;
            this.native.setLastActivity(processId, lastEventAt, lastMessagePreview);

            result = { removed, allTurns };
        });

        txn();

        if (result) {
            this.emitProcessUpdated(processId);
        }
        return result;
    }

    /** Clear the canonical transcript and native-session binding in one transaction. */
    async resetConversation(processId: string, start?: ConversationResetStart): Promise<boolean> {
        const reset = this.db.transaction(() => {
            const row = this.native.getProcessRow(processId) as ProcessRow | undefined;
            if (!row) return false;
            const metadata = jsonParse<MetadataEnvelope>(row.metadata) ?? {};
            const autoCompact = metadata.autoCompact as { enabled?: boolean; thresholdTokens?: number } | undefined;
            for (const key of ['compaction', 'autoCompact', 'rewind', 'rewindHistory', 'stoppedChatResume',
                '__pendingMessages', '__pendingAskUser', '__pendingAskUserAnswer', '__decisions']) {
                delete metadata[key];
            }
            if (typeof autoCompact?.enabled === 'boolean' && typeof autoCompact.thresholdTokens === 'number') {
                metadata.autoCompact = { enabled: autoCompact.enabled, thresholdTokens: autoCompact.thresholdTokens };
            }
            // Preserve the selected provider even for a conversation that has switched providers.
            const binding = jsonParse<ActiveProviderSession>(row.active_provider_session);
            if (binding) metadata.provider = binding.provider;
            if (start?.provider) {
                // A model or effort the old provider used may not exist on the new one.
                metadata.provider = start.provider;
                if (start.model) metadata.model = start.model; else delete metadata.model;
                if (start.reasoningEffort) metadata.reasoningEffort = start.reasoningEffort; else delete metadata.reasoningEffort;
            }
            this.native.truncateTurns(processId, 0);
            this.native.updateProcess(processId, {
                metadata: JSON.stringify(metadata), sdk_session_id: null, active_provider_session: null,
                prompt_preview: '', full_prompt: '', result: null, error: null, title: null,
                result_file_path: null, raw_stdout_file_path: null, structured_result: null,
                token_limit: null, current_tokens: null, system_tokens: null,
                tool_definitions_tokens: null, conversation_tokens: null, cumulative_token_usage: null,
                status: 'completed', stale: 0,
            });
            this.native.setLastActivity(processId, null, null);
            return true;
        })();
        if (reset) this.emitProcessUpdated(processId);
        return reset;
    }

    // ========================================================================
    // Workspace CRUD
    // ========================================================================

    async registerWorkspace(workspace: WorkspaceInfo): Promise<void> {
        this.native.registerWorkspace({ ...workspaceToRow(workspace) });
    }

    async getWorkspaces(): Promise<WorkspaceInfo[]> {
        return (this.native.getWorkspaceRows() as unknown as WorkspaceRow[]).map(rowToWorkspace);
    }

    async removeWorkspace(id: string): Promise<boolean> {
        return this.native.removeWorkspace(id) > 0;
    }

    async updateWorkspace(id: string, updates: Partial<Omit<WorkspaceInfo, 'id'>>): Promise<WorkspaceInfo | undefined> {
        const assignments: Record<string, unknown> = {};

        if (updates.name !== undefined) assignments.name = updates.name;
        if (updates.rootPath !== undefined) assignments.root_path = updates.rootPath;
        if (updates.color !== undefined) assignments.color = updates.color;
        if (updates.remoteUrl !== undefined) assignments.remote_url = updates.remoteUrl;
        if (updates.description !== undefined) assignments.description = updates.description;
        if ('enabledMcpServers' in updates) {
            assignments.enabled_mcp_servers = updates.enabledMcpServers === null ? null :
                updates.enabledMcpServers !== undefined ? JSON.stringify(updates.enabledMcpServers) : null;
        }
        if ('disabledSkills' in updates) assignments.disabled_skills = jsonStringify(updates.disabledSkills);
        if ('extraSkillFolders' in updates) assignments.extra_skill_folders = jsonStringify(updates.extraSkillFolders);
        if (updates.virtual !== undefined) assignments.virtual = boolToInt(updates.virtual);

        // No assignments just returns the existing workspace.
        this.native.updateWorkspace(id, assignments);
        const row = this.native.getWorkspaceRow(id) as unknown as WorkspaceRow | undefined;
        return row ? rowToWorkspace(row) : undefined;
    }

    /**
     * Re-key every reference to a physical workspace from `oldId` to `newId`
     * inside this database, in a single transaction. Covers the workspace
     * record, process history (and the seen/unseen state carried on those
     * rows), process metadata, workspace-scoped bindings, task-group records,
     * cron/container routing references, and queued/scheduled work keyed by
     * repo id. Returns false without changing anything when `oldId` is unknown
     * or a workspace `newId` already exists, so the startup migration can treat
     * a false result as a conflict and never merge two workspaces.
     */
    async renameWorkspaceId(oldId: string, newId: string): Promise<boolean> {
        return this.native.renameWorkspaceId(oldId, newId);
    }

    // ========================================================================
    // Admin: bulk clear & stats
    // ========================================================================

    async clearAllWorkspaces(): Promise<number> {
        return this.native.clearWorkspaces();
    }

    async getStorageStats(): Promise<StorageStats> {
        const counts = this.native.storageCounts();

        let storageSize = 0;
        try {
            storageSize = fs.statSync(this.dbPath).size;
        } catch {
            // File may not exist yet
        }

        return {
            totalProcesses: counts.processes,
            totalWorkspaces: counts.workspaces,
            storageSize,
        };
    }

    // ========================================================================
    // EventEmitter Bus
    // ========================================================================

    onProcessOutput(id: string, callback: (event: ProcessOutputEvent) => void): () => void {
        return this.bus.onProcessOutput(id, callback);
    }

    emitProcessOutput(id: string, content: string): void {
        this.bus.emitProcessOutput(id, content);
    }

    emitProcessComplete(id: string, status: AIProcessStatus, duration: string): void {
        this.bus.emitProcessComplete(id, status, duration);
    }

    emitProcessEvent(id: string, event: ProcessOutputEvent): void {
        this.bus.emitProcessEvent(id, event);
    }

    getLastOutputAt(id: string): number | undefined {
        return this.bus.getLastOutputAt(id);
    }

    // ========================================================================
    // Flush Handlers
    // ========================================================================

    registerFlushHandler(id: string, handler: () => Promise<void>, live?: () => LiveStreamingTurn | undefined): void {
        this.flushHandlers.set(id, handler);
        if (live) { this.liveTurnReaders.set(id, live); } else { this.liveTurnReaders.delete(id); }
    }

    unregisterFlushHandler(id: string): void {
        this.flushHandlers.delete(id);
        this.liveTurnReaders.delete(id);
    }

    getLiveStreamingTurn(id: string): LiveStreamingTurn | undefined {
        return this.liveTurnReaders.get(id)?.();
    }

    async requestFlush(id: string): Promise<void> {
        const handler = this.flushHandlers.get(id);
        if (handler) { await handler(); }
    }

    // ========================================================================
    // Seen state (read/unread tracking)
    // ========================================================================

    /**
     * Get the seen map for a workspace: processId → seenAt timestamp.
     */
    getSeenMap(workspaceId: string): Record<string, string> {
        return this.native.getSeenMap(workspaceId);
    }

    /**
     * Mark a single process as seen.
     */
    markSeen(processId: string, seenAt: string): void {
        this.native.markSeen([{ processId, seenAt }]);
    }

    /**
     * Batch-mark multiple processes as seen within a single transaction.
     */
    markManySeen(entries: Array<{ processId: string; seenAt: string }>): void {
        this.native.markSeen(entries);
    }

    /**
     * Mark a process as unseen (set seen_at to NULL).
     */
    markUnseen(processId: string): void {
        this.native.markSeen([{ processId, seenAt: null }]);
    }

    /**
     * Count unseen completed/failed processes for a workspace.
     * A process is "unseen" when seen_at IS NULL or seen_at != end_time.
     */
    getUnseenCount(workspaceId: string): number {
        return this.native.getUnseenCount(workspaceId);
    }

    // ========================================================================
    // Full-text search
    // ========================================================================

    async searchConversations(
        query: string,
        filter?: SearchFilter
    ): Promise<{ results: ConversationSearchResult[]; total: number }> {
        const empty = { results: [] as ConversationSearchResult[], total: 0 };
        try {
            const page = await this.db.searchConversations(query, {
                workspaceId: filter?.workspaceId,
                statuses: filter?.status ? (Array.isArray(filter.status) ? filter.status : [filter.status]) : undefined,
                processType: filter?.type,
                since: filter?.since?.toISOString(),
                until: filter?.until?.toISOString(),
                limit: filter?.limit,
                offset: filter?.offset,
                includeArchived: filter?.includeArchived,
            });
            if (page.total === 0) return empty;
            return {
                results: page.results.map(row => ({
                    processId: row.processId,
                    turnIndex: row.turnIndex,
                    role: row.role,
                    snippet: row.snippet,
                    rank: row.rank,
                    processTitle: row.processTitle ?? undefined,
                    promptPreview: row.promptPreview ?? '',
                    processStatus: row.processStatus,
                    processType: row.processType,
                    workspaceId: row.workspaceId,
                    startTime: row.startTime,
                })),
                total: page.total,
            };
        } catch (err) {
            if (err instanceof Error && /^\[sqlite:1\] fts5: syntax error near "/.test(err.message)) {
                logger.warn('searchConversations', `FTS5 query failed: ${err.message}`);
                return empty;
            }
            throw err;
        }
    }

    // ========================================================================
    // Prompt Autocomplete
    // ========================================================================

    /**
     * Find the single best inline-completion suffix for the given user prefix.
     *
     * Searches both initial prompts (`processes.full_prompt`) and user
     * follow-up turns (`conversation_turns.content WHERE role='user'`),
     * scoped globally (no workspace filter). Returns only the *suffix* the
     * client should append after the typed text, or `null` when nothing useful
     * matches.
     *
     * Ranking: most-frequent matching historical text wins, then most recent,
     * then shortest completion.
     */
    getBestPromptCompletion(
        rawPrefix: string,
        opts?: { minPrefixLen?: number },
    ): { completion: string; source: 'initial' | 'follow-up' } | null {
        const minLen = opts?.minPrefixLen ?? 3;
        // Strip leading whitespace; we match historical text from its start.
        const trimmed = (rawPrefix ?? '').replace(/^\s+/, '');
        if (trimmed.length < minLen) return null;
        if (trimmed.length > 500) return null;

        // Escape SQL LIKE wildcards in the user-supplied prefix.
        const escaped = trimmed.replace(/[\\%_]/g, c => '\\' + c);
        const likePattern = escaped + '%';
        const prefLen = trimmed.length;

        try {
            const row = this.native.bestPromptCompletion(likePattern, prefLen);
            if (!row) return null;
            // Strip exactly the prefix length from the historical text.
            // We matched LIKE which is case-insensitive in SQLite for ASCII,
            // so the historical text's first `prefLen` characters may differ
            // in case from the user's typed prefix. We always return the
            // historical text's suffix verbatim.
            const completion = row.text.slice(prefLen);
            if (!completion) return null;
            return { completion, source: row.source as 'initial' | 'follow-up' };
        } catch (err) {
            logger.warn(
                'getBestPromptCompletion',
                `Query failed for prefix "${trimmed.slice(0, 32)}…": ${String(err)}`,
            );
            return null;
        }
    }

    getPromptAutocompleteContext(
        rawPrefix: string,
        opts?: {
            workspaceId?: string;
            processId?: string;
            limit?: number;
            includeGlobalHistory?: boolean;
        },
    ): PromptAutocompleteContext {
        const trimmed = (rawPrefix ?? '').replace(/^\s+/, '');
        const limit = Math.max(1, Math.min(opts?.limit ?? 12, 50));
        const includeGlobalHistory = opts?.includeGlobalHistory === true;
        const workspaceId = opts?.workspaceId;
        const processId = opts?.processId;
        const scoped = includeGlobalHistory || !!workspaceId;

        if (!scoped) {
            return {
                exactPrefixMatches: [],
                recentWorkspacePrompts: [],
                recentProcessTurns: [],
                historyFingerprint: '0::0',
            };
        }

        const escaped = trimmed.replace(/[\\%_]/g, c => '\\' + c);
        const likePattern = escaped + '%';
        const rows = this.native.promptAutocompleteRows({
            likePattern,
            workspaceId,
            processId,
            limit,
            includeGlobalHistory,
        });
        const exactPrefixMatches = this.mapPromptAutocompleteRows(
            rows.exactPrefixMatches as unknown as PromptAutocompleteHistoryRow[],
            trimmed,
        );
        const recentWorkspacePrompts = this.mapPromptAutocompleteRows(
            rows.recentWorkspacePrompts as unknown as PromptAutocompleteHistoryRow[],
            trimmed,
        );
        const recentProcessTurns = this.mapPromptAutocompleteRows(
            rows.recentProcessTurns as unknown as PromptAutocompleteHistoryRow[],
            trimmed,
        );

        const allItems = [
            ...exactPrefixMatches,
            ...recentWorkspacePrompts,
            ...recentProcessTurns,
        ];
        const latest = allItems.reduce(
            (max, item) => item.timestamp > max ? item.timestamp : max,
            '',
        );
        const prefixCount = allItems.filter(item => item.prefixMatch).length;

        return {
            exactPrefixMatches,
            recentWorkspacePrompts,
            recentProcessTurns,
            historyFingerprint: `${allItems.length}:${latest}:${prefixCount}`,
        };
    }

    private mapPromptAutocompleteRows(
        rows: PromptAutocompleteHistoryRow[],
        prefix: string,
    ): PromptAutocompleteHistoryItem[] {
        const normalizedPrefix = prefix.toLocaleLowerCase();
        return rows.map(row => ({
            text: row.text,
            source: row.source,
            workspaceId: row.workspaceId || undefined,
            processId: row.processId || undefined,
            timestamp: row.timestamp,
            prefixMatch: normalizedPrefix.length > 0
                ? row.text.toLocaleLowerCase().startsWith(normalizedPrefix)
                : false,
        }));
    }

    /**
     * Recent unique user prompts in a workspace, ordered most-recent first.
     * Powers up/down arrow history navigation in chat inputs.
     *
     * Sources combined:
     *   - Initial process prompts from `processes.full_prompt`
     *   - User-role follow-up turns from `conversation_turns.content`
     *
     * Filters:
     *   - Excludes archived processes and archived/deleted turns.
     *   - Excludes empty/whitespace-only content.
     * Deduplicated by exact text (case-sensitive). The first (most recent)
     * occurrence wins; later duplicates are dropped.
     *
     * Caps `limit` to `[1, 200]`; default 50.
     */
    getRecentUserPrompts(workspaceId: string, opts?: { limit?: number }): string[] {
        if (!workspaceId) return [];
        const requested = opts?.limit ?? 50;
        const limit = Math.max(1, Math.min(200, Math.floor(requested)));

        return this.native.recentUserPrompts(workspaceId, limit);
    }

    // ========================================================================
    // Conversation Turns (lightweight accessor)
    // ========================================================================

    async getConversationTurns(processId: string): Promise<ConversationTurn[]> {
        const turnRows = await this.db.getConversationTurns(processId);
        return turnRows.map(row => rowToTurn(row as unknown as TurnRow));
    }

    // ========================================================================
    // Relay projections (bounded, transcript-free reads)
    // ========================================================================

    async getProcessOwnerProjection(id: string, _workspaceId?: string): Promise<ProcessOwnerProjection | undefined> {
        const row = this.native.getProcessOwnerRow(id) as
            { id: string; status: string; error: string | null; owner: unknown; mode: unknown } | undefined;
        if (!row) return undefined;
        return {
            id: row.id,
            status: row.status as AIProcessStatus,
            ...(typeof row.owner === 'string' ? { workspaceId: row.owner } : {}),
            ...(typeof row.mode === 'string' ? { mode: row.mode } : {}),
            ...(row.error !== null ? { error: row.error } : {}),
        };
    }

    async hasRelayRequestAdmission(processId: string, relayRequestId: string, _workspaceId?: string): Promise<boolean> {
        return this.native.hasRelayRequestAdmission(processId, relayRequestId);
    }

    async hasRelayReceiptTurn(processId: string, relayRequestId: string, _workspaceId?: string): Promise<boolean> {
        return this.native.hasRelayReceiptTurn(processId, relayRequestId);
    }

    async getRelayRequestProjection(processId: string, relayRequestId: string, _workspaceId?: string): Promise<RelayRequestProjection> {
        // One read transaction keeps the boundary and answer decisions on a coherent snapshot.
        const projection = this.native.getRelayRequestProjection(processId, relayRequestId);
        if (!projection.found) return { found: false, pending: projection.pending, closed: false };
        const failure = projection.failure;
        return {
            found: true,
            pending: projection.pending,
            closed: projection.closed,
            ...(projection.answer != null ? { answer: projection.answer } : {}),
            ...(failure ? {
                failure: {
                    interrupted: failure.interrupted,
                    ...(failure.interruptionReason != null ? { interruptionReason: failure.interruptionReason } : {}),
                    content: failure.content,
                },
            } : {}),
        };
    }

    // ========================================================================
    // Recent Processes
    // ========================================================================

    async listRecentProcesses(options: {
        workspaceId?: string;
        since?: Date;
        until?: Date;
        limit?: number;
        offset?: number;
        excludeProcessId?: string;
        includeArchived?: boolean;
    }): Promise<ProcessIndexEntry[]> {
        const rows = await this.db.listRecentProcesses({
            workspaceId: options.workspaceId || undefined,
            excludeProcessId: options.excludeProcessId || undefined,
            since: options.since?.toISOString(),
            until: options.until?.toISOString(),
            limit: options.limit,
            offset: options.offset,
            includeArchived: options.includeArchived,
        });

        const entries: ProcessIndexEntry[] = [];
        for (const raw of rows) {
            const row = raw as unknown as ProcessRow & { compaction_json?: string | null };
            const startMs = new Date(row.start_time).getTime();
            const endMs = row.end_time ? new Date(row.end_time).getTime() : undefined;
            entries.push({
                id: row.id,
                workspaceId: row.workspace_id,
                status: row.status,
                type: row.type || 'clarification',
                startTime: new Date(row.start_time).toISOString(),
                endTime: row.end_time ? new Date(row.end_time).toISOString() : undefined,
                promptPreview: row.prompt_preview ?? '',
                error: row.error ?? undefined,
                parentProcessId: row.parent_process_id ?? undefined,
                title: row.title ?? undefined,
                customTitle: row.custom_title ?? undefined,
                lastMessagePreview: row.last_message_preview ?? undefined,
                duration: endMs !== undefined ? endMs - startMs : undefined,
                lastEventAt: row.last_event_at ? new Date(row.last_event_at).toISOString() : undefined,
                activityAt: new Date(row.last_event_at ?? row.start_time).toISOString(),
                pinnedAt: row.pinned_at ?? undefined,
                archived: intToBool(row.archived) || undefined,
                compaction: jsonParse<ProcessCompactionState>(row.compaction_json ?? null),
            });
        }

        return entries;
    }

    // ========================================================================
    // Disposal
    // ========================================================================

    close(): void {
        if (this.walWatch) clearInterval(this.walWatch);
        this.walWatch = undefined;
        this.db.close();
    }

    // ========================================================================
    // Private helpers
    // ========================================================================

    /**
     * Apply partial process updates inline within a transaction (no re-read).
     * Used by appendConversationTurn for additionalUpdates.
     */
    private applyProcessUpdatesInline(
        processId: string,
        updates: Partial<Omit<AIProcess, 'conversationTurns'>>,
        existingRow: ProcessRow,
    ): void {
        const { assignments, syncSessionId } = processUpdateAssignments(updates, existingRow);
        this.native.updateProcess(processId, assignments, syncSessionId);
    }
}
