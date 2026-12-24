/**
 * Conversation turns as `Turn` messages and back. The server encodes a stored
 * turn with `turnToProto`; the dashboard decodes it with `turnFromProto` into
 * the JSON shape the old `/api/processes` routes answered with (dates as ISO
 * strings, absent fields left out), so its chat view renders unchanged.
 */

import { create, type JsonObject } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    ToolEventKind, TurnRole, TurnSchema,
    type GoalCheck, type ProviderCompaction, type TurnTimelineEntry, type Turn, type TurnSource, type PrAutoFix, type TurnTokenUsage, type TurnToolCall,
} from './gen/coc/v1/turn_pb';

type DateLike = Date | string | number | null | undefined;

/** A turn's tool call in its JSON form. */
export interface TurnToolCallJson {
    id: string;
    name: string;
    status: string;
    startTime: string;
    endTime?: string;
    args: JsonObject;
    result?: string;
    error?: string;
    parentToolCallId?: string;
    progressMessage?: string;
    approvalOutcome?: string;
    permissionRequest?: { kind: string; timestamp: string; resource?: string; operation?: string };
    permissionResult?: { approved: boolean; timestamp: string; reason?: string };
}

export interface TimelineItemJson {
    type: 'content' | 'tool-start' | 'tool-complete' | 'tool-failed' | 'steering' | 'compaction' | 'goal-check';
    timestamp: string;
    content?: string;
    toolCall?: TurnToolCallJson;
    steeringId?: string;
    contentOffset?: number;
    timelineIndex?: number;
    eventOffset?: number;
    compaction?: { id: string; phase: string; trigger: string; execution?: string; tokensBefore?: number; tokensAfter?: number; error?: string };
    goalCheck?: { id: string; round: number; phase: string; reason?: string };
}

/** A conversation turn in the JSON form the REST routes used. */
export interface TurnJson {
    role: 'user' | 'assistant';
    content: string;
    timestamp: string;
    turnIndex: number;
    timeline: TimelineItemJson[];
    toolCalls?: TurnToolCallJson[];
    images?: string[];
    attachmentContext?: string;
    suggestions?: string[];
    tokenUsage?: Record<string, unknown>;
    streaming?: boolean;
    interrupted?: boolean;
    interruptionReason?: string;
    historical?: boolean;
    pasteExternalized?: boolean;
    displayOnly?: boolean;
    compactionSummary?: string;
    repoGroupContext?: string;
    chatModeContext?: string;
    model?: string;
    mode?: string;
    provider?: string;
    segmentId?: string;
    pinnedAt?: string;
    archived?: boolean;
    turnSource?: Record<string, unknown>;
    optimisticId?: string;
    steered?: boolean;
    relayRequestId?: string;
    sdkEventId?: string;
    deletedAt?: string;
}

/** Anything turn-shaped: a stored turn (with Dates) or its JSON form. */
export type TurnInput = {
    role: string;
    content?: string;
    timestamp?: DateLike;
    turnIndex: number;
    timeline?: unknown[];
    toolCalls?: unknown[];
    [key: string]: unknown;
};

function ts(value: DateLike): Timestamp | undefined {
    if (value === undefined || value === null || value === '') {return undefined;}
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : timestampFromDate(date);
}

function iso(value: Timestamp | undefined): string | undefined {
    return value ? timestampDate(value).toISOString() : undefined;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined);

/** Drops `undefined` values so a JSON form has the same keys REST sent. */
function compact<T extends object>(value: T): T {
    for (const key of Object.keys(value) as (keyof T)[]) {
        if (value[key] === undefined) {delete value[key];}
    }
    return value;
}

/** Round-trips args through JSON so Dates and undefineds become what JSON would carry. */
function jsonObject(value: unknown): JsonObject {
    const o = obj(value);
    if (!o) {return {};}
    try { return JSON.parse(JSON.stringify(o)) as JsonObject; } catch { return {}; }
}

function toolCallToProto(raw: unknown): TurnToolCall | undefined {
    const c = obj(raw);
    if (!c) {return undefined;}
    const req = obj(c.permissionRequest);
    const res = obj(c.permissionResult);
    return {
        $typeName: 'coc.v1.TurnToolCall',
        id: str(c.id), name: str(c.name) || str(c.toolName), status: str(c.status),
        startTime: ts(c.startTime as DateLike), endTime: ts(c.endTime as DateLike),
        args: jsonObject(c.args),
        result: typeof c.result === 'string' ? c.result : undefined,
        error: typeof c.error === 'string' ? c.error : undefined,
        parentToolCallId: str(c.parentToolCallId), progressMessage: str(c.progressMessage), approvalOutcome: str(c.approvalOutcome),
        permissionRequest: req ? { $typeName: 'coc.v1.ToolPermissionRequest', kind: str(req.kind), timestamp: ts(req.timestamp as DateLike), resource: str(req.resource), operation: str(req.operation) } : undefined,
        permissionResult: res ? { $typeName: 'coc.v1.ToolPermissionResult', approved: res.approved === true, timestamp: ts(res.timestamp as DateLike), reason: str(res.reason) } : undefined,
    };
}

function toolCallFromProto(c: TurnToolCall): TurnToolCallJson {
    return compact<TurnToolCallJson>({
        id: c.id, name: c.name, status: c.status,
        startTime: iso(c.startTime) ?? new Date(0).toISOString(), endTime: iso(c.endTime),
        args: c.args ?? {},
        result: c.result, error: c.error,
        parentToolCallId: c.parentToolCallId || undefined,
        progressMessage: c.progressMessage || undefined,
        approvalOutcome: c.approvalOutcome || undefined,
        permissionRequest: c.permissionRequest ? compact({
            kind: c.permissionRequest.kind, timestamp: iso(c.permissionRequest.timestamp) ?? '',
            resource: c.permissionRequest.resource || undefined, operation: c.permissionRequest.operation || undefined,
        }) : undefined,
        permissionResult: c.permissionResult ? compact({
            approved: c.permissionResult.approved, timestamp: iso(c.permissionResult.timestamp) ?? '', reason: c.permissionResult.reason || undefined,
        }) : undefined,
    });
}

const TOOL_KINDS: Record<string, ToolEventKind> = {
    'tool-start': ToolEventKind.START, 'tool-complete': ToolEventKind.COMPLETE, 'tool-failed': ToolEventKind.FAILED,
};
const TOOL_TYPES: Record<ToolEventKind, TimelineItemJson['type'] | undefined> = {
    [ToolEventKind.UNSPECIFIED]: undefined, [ToolEventKind.START]: 'tool-start', [ToolEventKind.COMPLETE]: 'tool-complete', [ToolEventKind.FAILED]: 'tool-failed',
};

/** One timeline item as a `TurnTimelineEntry`; undefined for item types this API doesn't know. */
export function timelineItemToProto(raw: unknown): TurnTimelineEntry | undefined {
    const item = obj(raw);
    if (!item) {return undefined;}
    const timestamp = ts(item.timestamp as DateLike);
    const entry = (kind: TurnTimelineEntry['kind']): TurnTimelineEntry => ({ $typeName: 'coc.v1.TurnTimelineEntry', timestamp, kind });
    switch (item.type) {
        case 'content': return entry({ case: 'content', value: str(item.content) });
        case 'tool-start': case 'tool-complete': case 'tool-failed': {
            return entry({ case: 'tool', value: { $typeName: 'coc.v1.ToolEvent', kind: TOOL_KINDS[item.type], call: toolCallToProto(item.toolCall) } });
        }
        case 'steering': return entry({ case: 'steering', value: {
            $typeName: 'coc.v1.SteeringMarker', steeringId: str(item.steeringId), contentOffset: num(item.contentOffset) ?? 0,
            timelineIndex: num(item.timelineIndex), eventOffset: num(item.eventOffset),
        } });
        case 'compaction': {
            const c = obj(item.compaction) ?? {};
            return entry({ case: 'compaction', value: {
                $typeName: 'coc.v1.ProviderCompaction', id: str(c.id), phase: str(c.phase), trigger: str(c.trigger), execution: str(c.execution),
                tokensBefore: num(c.tokensBefore), tokensAfter: num(c.tokensAfter), error: str(c.error),
            } satisfies ProviderCompaction });
        }
        case 'goal-check': {
            const g = obj(item.goalCheck) ?? {};
            return entry({ case: 'goalCheck', value: { $typeName: 'coc.v1.GoalCheck', id: str(g.id), round: num(g.round) ?? 0, phase: str(g.phase), reason: str(g.reason) } satisfies GoalCheck });
        }
        default: return undefined;
    }
}

export function timelineItemFromProto(e: TurnTimelineEntry): TimelineItemJson | undefined {
    const timestamp = iso(e.timestamp) ?? new Date(0).toISOString();
    switch (e.kind.case) {
        case 'content': return { type: 'content', timestamp, content: e.kind.value };
        case 'tool': {
            const type = TOOL_TYPES[e.kind.value.kind];
            if (!type) {return undefined;}
            return compact<TimelineItemJson>({ type, timestamp, toolCall: e.kind.value.call ? toolCallFromProto(e.kind.value.call) : undefined });
        }
        case 'steering': return compact<TimelineItemJson>({
            type: 'steering', timestamp, steeringId: e.kind.value.steeringId, contentOffset: e.kind.value.contentOffset,
            timelineIndex: e.kind.value.timelineIndex, eventOffset: e.kind.value.eventOffset,
        });
        case 'compaction': {
            const c = e.kind.value;
            return { type: 'compaction', timestamp, compaction: compact({
                id: c.id, phase: c.phase, trigger: c.trigger, execution: c.execution || undefined,
                tokensBefore: c.tokensBefore, tokensAfter: c.tokensAfter, error: c.error || undefined,
            }) };
        }
        case 'goalCheck': {
            const g = e.kind.value;
            return { type: 'goal-check', timestamp, goalCheck: compact({ id: g.id, round: g.round, phase: g.phase, reason: g.reason || undefined }) };
        }
        default: return undefined;
    }
}

/** Token usage (a turn's, or a chat's running total) as a `TurnTokenUsage`. */
export function tokenUsageToProto(raw: unknown): TurnTokenUsage | undefined {
    const u = obj(raw);
    if (!u) {return undefined;}
    const b = obj(u.costBreakdown);
    return {
        $typeName: 'coc.v1.TurnTokenUsage',
        inputTokens: num(u.inputTokens) ?? 0, outputTokens: num(u.outputTokens) ?? 0,
        cacheReadTokens: num(u.cacheReadTokens) ?? 0, cacheWriteTokens: num(u.cacheWriteTokens) ?? 0, totalTokens: num(u.totalTokens) ?? 0,
        cost: num(u.cost), actualUsdCost: num(u.actualUsdCost), estimatedUsdCost: num(u.estimatedUsdCost), displayedUsdCost: num(u.displayedUsdCost),
        displayedUsdCostSource: str(u.displayedUsdCostSource),
        costBreakdown: b ? { $typeName: 'coc.v1.UsdCostBreakdown', inputUsd: num(b.inputUsd) ?? 0, cachedInputUsd: num(b.cachedInputUsd) ?? 0, cacheWriteUsd: num(b.cacheWriteUsd) ?? 0, outputUsd: num(b.outputUsd) ?? 0 } : undefined,
        pricingSource: str(u.pricingSource), pricingUnavailable: u.pricingUnavailable === true,
        durationMs: num(u.duration), turnCount: num(u.turnCount) ?? 0,
        tokenLimit: num(u.tokenLimit), currentTokens: num(u.currentTokens), systemTokens: num(u.systemTokens),
        toolDefinitionsTokens: num(u.toolDefinitionsTokens), conversationTokens: num(u.conversationTokens),
    };
}

export function tokenUsageFromProto(u: TurnTokenUsage): Record<string, unknown> {
    return compact({
        inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens,
        totalTokens: u.totalTokens, cost: u.cost, actualUsdCost: u.actualUsdCost, estimatedUsdCost: u.estimatedUsdCost,
        displayedUsdCost: u.displayedUsdCost, displayedUsdCostSource: u.displayedUsdCostSource || undefined,
        costBreakdown: u.costBreakdown ? {
            inputUsd: u.costBreakdown.inputUsd, cachedInputUsd: u.costBreakdown.cachedInputUsd,
            cacheWriteUsd: u.costBreakdown.cacheWriteUsd, outputUsd: u.costBreakdown.outputUsd,
        } : undefined,
        pricingSource: u.pricingSource || undefined, pricingUnavailable: u.pricingUnavailable || undefined,
        duration: u.durationMs, turnCount: u.turnCount,
        tokenLimit: u.tokenLimit, currentTokens: u.currentTokens, systemTokens: u.systemTokens,
        toolDefinitionsTokens: u.toolDefinitionsTokens, conversationTokens: u.conversationTokens,
    });
}

function turnSourceToProto(raw: unknown): TurnSource | undefined {
    const s = obj(raw);
    if (!s) {return undefined;}
    return {
        $typeName: 'coc.v1.TurnSource', source: str(s.source), cronId: str(s.cronId), wakeupId: str(s.wakeupId), triggerId: str(s.triggerId),
        deliveryId: str(s.deliveryId), chatId: str(s.chatId), workspaceId: str(s.workspaceId), title: str(s.title), role: str(s.role),
        prAutoFix: prAutoFixToProto(s.prAutoFix),
    };
}

function prAutoFixToProto(raw: unknown): PrAutoFix | undefined {
    const p = obj(raw);
    if (!p) {return undefined;}
    const failing = p.failingChecks;
    return {
        $typeName: 'coc.v1.PrAutoFix', kind: str(p.kind), prNumber: str(p.prNumber), prUrl: str(p.prUrl),
        ...(typeof failing === 'number' && Number.isInteger(failing) && failing >= 0 ? { failingChecks: failing } : {}),
    };
}

function prAutoFixFromProto(p: PrAutoFix): Record<string, unknown> {
    return compact({
        kind: p.kind, prNumber: p.prNumber, prUrl: p.prUrl || undefined, failingChecks: p.failingChecks,
    });
}

function turnSourceFromProto(s: TurnSource): Record<string, unknown> {
    return compact({
        source: s.source, cronId: s.cronId || undefined, wakeupId: s.wakeupId || undefined, triggerId: s.triggerId || undefined,
        deliveryId: s.deliveryId || undefined, chatId: s.chatId || undefined, workspaceId: s.workspaceId || undefined,
        title: s.title || undefined, role: s.role || undefined,
        prAutoFix: s.prAutoFix ? prAutoFixFromProto(s.prAutoFix) : undefined,
    });
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** A stored conversation turn (or its JSON form) as a `Turn`. */
export function turnToProto(turn: TurnInput): Turn {
    return create(TurnSchema, {
        turnIndex: turn.turnIndex,
        role: turn.role === 'user' ? TurnRole.USER : TurnRole.ASSISTANT,
        content: str(turn.content),
        timestamp: ts(turn.timestamp),
        timeline: (turn.timeline ?? []).map(timelineItemToProto).filter((e): e is TurnTimelineEntry => !!e),
        toolCalls: (turn.toolCalls ?? []).map(toolCallToProto).filter((c): c is TurnToolCall => !!c),
        images: strings(turn.images),
        attachmentContext: typeof turn.attachmentContext === 'string' ? turn.attachmentContext : undefined,
        suggestions: strings(turn.suggestions),
        tokenUsage: tokenUsageToProto(turn.tokenUsage),
        streaming: turn.streaming === true,
        interrupted: turn.interrupted === true,
        interruptionReason: str(turn.interruptionReason),
        historical: turn.historical === true,
        pasteExternalized: turn.pasteExternalized === true,
        displayOnly: turn.displayOnly === true,
        compactionSummary: str(turn.compactionSummary),
        repoGroupContext: str(turn.repoGroupContext),
        chatModeContext: str(turn.chatModeContext),
        model: str(turn.model),
        mode: str(turn.mode),
        provider: str(turn.provider),
        segmentId: str(turn.segmentId),
        pinnedAt: ts(turn.pinnedAt as DateLike),
        archived: turn.archived === true,
        turnSource: turnSourceToProto(turn.turnSource),
        optimisticId: str(turn.optimisticId),
        steered: turn.steered === true,
        relayRequestId: str(turn.relayRequestId),
        sdkEventId: str(turn.sdkEventId),
        deletedAt: ts(turn.deletedAt as DateLike),
    });
}

/** A `Turn` in the JSON form the REST routes answered with. */
export function turnFromProto(t: Turn): TurnJson {
    return compact<TurnJson>({
        role: t.role === TurnRole.USER ? 'user' : 'assistant',
        content: t.content,
        timestamp: iso(t.timestamp) ?? new Date(0).toISOString(),
        turnIndex: t.turnIndex,
        timeline: t.timeline.map(timelineItemFromProto).filter((e): e is TimelineItemJson => !!e),
        toolCalls: t.toolCalls.length ? t.toolCalls.map(toolCallFromProto) : undefined,
        images: t.images.length ? [...t.images] : undefined,
        attachmentContext: t.attachmentContext,
        suggestions: t.suggestions.length ? [...t.suggestions] : undefined,
        tokenUsage: t.tokenUsage ? tokenUsageFromProto(t.tokenUsage) : undefined,
        streaming: t.streaming || undefined,
        interrupted: t.interrupted || undefined,
        interruptionReason: t.interruptionReason || undefined,
        historical: t.historical || undefined,
        pasteExternalized: t.pasteExternalized || undefined,
        displayOnly: t.displayOnly || undefined,
        compactionSummary: t.compactionSummary || undefined,
        repoGroupContext: t.repoGroupContext || undefined,
        chatModeContext: t.chatModeContext || undefined,
        model: t.model || undefined,
        mode: t.mode || undefined,
        provider: t.provider || undefined,
        segmentId: t.segmentId || undefined,
        pinnedAt: iso(t.pinnedAt),
        archived: t.archived || undefined,
        turnSource: t.turnSource ? turnSourceFromProto(t.turnSource) : undefined,
        optimisticId: t.optimisticId || undefined,
        steered: t.steered || undefined,
        relayRequestId: t.relayRequestId || undefined,
        sdkEventId: t.sdkEventId || undefined,
        deletedAt: iso(t.deletedAt),
    });
}
