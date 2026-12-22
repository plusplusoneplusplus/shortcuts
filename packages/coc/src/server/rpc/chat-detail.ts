/**
 * `Chat.detail` and `Chat.metadata` from process records and summaries-index
 * entries (`chatDetailToProto`), for ChatService's reads, and back again
 * (`processFromChat`, `summaryFromChat`) for chats this server reads from
 * another CoC server (remote project chats, the workspace directory).
 */

import { create, type JsonObject } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    ChatCompactionSchema, ChatDecisionSchema, ChatListDetailSchema, tokenUsageFromProto, tokenUsageToProto,
    type Chat, type ChatCompaction, type ChatDecision, type ChatListDetail,
} from '@plusplusoneplusplus/coc-api';
import { usageLimitWaitAt } from '@plusplusoneplusplus/coc-native';
import { unavailableCopilotModel } from '../processes/unavailable-model';

type Rec = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : undefined);

function ts(value: unknown): Timestamp | undefined {
    if (value === undefined || value === null || value === '') {return undefined;}
    const date = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(date.getTime()) ? undefined : timestampFromDate(date);
}

function iso(value: Timestamp | undefined): string | undefined {
    return value ? timestampDate(value).toISOString() : undefined;
}

function compact<T extends object>(value: T): T {
    for (const key of Object.keys(value) as (keyof T)[]) {
        if (value[key] === undefined || value[key] === '') {delete value[key];}
    }
    return value;
}

/** A JSON-safe copy (Dates as ISO strings, undefineds dropped). */
function json(value: unknown): JsonObject | undefined {
    const o = obj(value);
    if (!o) {return undefined;}
    try { return JSON.parse(JSON.stringify(o)) as JsonObject; } catch { return undefined; }
}

/**
 * Process-record keys `Chat`/`ChatListDetail` carry in typed fields. Every
 * other key of a full process goes into `detail.extra`.
 */
const TYPED_PROCESS_KEYS = new Set([
    'id', 'type', 'promptPreview', 'fullPrompt', 'status', 'startTime', 'endTime', 'error', 'result', 'metadata',
    'parentProcessId', 'sdkSessionId', 'backend', 'workingDirectory', 'activeProviderSession', 'title', 'customTitle',
    'lastMessagePreview', 'conversationTurns', 'tokenLimit', 'currentTokens', 'systemTokens', 'toolDefinitionsTokens',
    'conversationTokens', 'cumulativeTokenUsage', 'lastEventAt', 'pinnedAt', 'archived', 'botControl', 'jobPreview',
    'workspaceId', 'duration', 'activityAt', 'resolution', 'lastReplyPreview', 'liveStatus', 'mode',
    'sessionCategory', 'folderId', 'pendingAskUserCount', 'compaction', 'openDecisionCount', 'decisions', 'usageLimitRetry', 'lastOutputAt',
]);

export interface ChatDetailOptions {
    /** Fill the full-view fields (30+): prompt, result, provider session, tokens, extra. */
    full?: boolean;
}

/**
 * `Chat.detail` from a process record (full or `exclude=conversation`) or a
 * summaries-index entry. Index-only fields (activity, previews, compaction,
 * resolution) come from the entry or, for a process, from its metadata.
 */
/** A process's `metadata.compaction` record (the latest /compact run) as a ChatCompaction. */
export function chatCompactionToProto(compaction: Rec | undefined): ChatCompaction | undefined {
    if (!compaction) {return undefined;}
    return create(ChatCompactionSchema, {
        state: str(compaction.state), taskId: str(compaction.taskId), priorStatus: str(compaction.priorStatus),
        startedAt: ts(compaction.startedAt), completedAt: ts(compaction.completedAt), customInstructions: str(compaction.customInstructions),
        messagesRemoved: num(compaction.messagesRemoved), tokensRemoved: num(compaction.tokensRemoved), error: str(compaction.error), summary: str(compaction.summary),
    });
}

export function chatDetailToProto(record: Rec, options: ChatDetailOptions = {}): ChatListDetail {
    const meta = obj(record.metadata) ?? {};
    const bot = obj(record.botControl);
    const compaction = obj(record.compaction) ?? obj(meta.compaction);
    const resolution = obj(record.resolution) ?? obj(meta.threadResolution);
    const session = obj(record.activeProviderSession);
    const job = obj(record.jobPreview);
    const pendingAsk = Array.isArray(record.pendingAskUser) ? record.pendingAskUser.length : num(record.pendingAskUserCount);
    const openDecisions = Array.isArray(record.decisions)
        ? record.decisions.filter(d => obj(d)?.state === 'open').length
        : num(record.openDecisionCount);
    const detail = create(ChatListDetailSchema, {
        type: str(record.type),
        status: str(record.status),
        endedAt: ts(record.endTime),
        error: str(record.error),
        pinnedAt: ts(record.pinnedAt),
        botControl: bot ? { state: str(bot.state), source: str(bot.source), controllerLabel: str(bot.controllerLabel), externalThreadUrl: str(bot.externalThreadUrl) } : undefined,
        promptPreview: str(record.promptPreview),
        customTitle: str(record.customTitle),
        lastMessagePreview: str(record.lastMessagePreview),
        sessionCategory: str(record.sessionCategory) || str(meta.sessionCategory),
        parentProcessId: str(record.parentProcessId),
        mode: str(record.mode) || str(meta.mode),
        generatedTitle: str(record.title),
        lastEventAt: ts(record.lastEventAt),
        activityAt: ts(record.activityAt),
        lastReplyPreview: str(record.lastReplyPreview),
        liveStatus: str(record.liveStatus) || str(meta.liveStatus),
        lastOutputAt: ts(record.lastOutputAt),
        compaction: chatCompactionToProto(compaction),
        resolution: resolution ? { resolved: resolution.resolved === true, at: ts(resolution.at) } : undefined,
        pendingQuestionCount: pendingAsk ?? 0,
        openDecisionCount: openDecisions ?? 0,
        workspaceId: str(record.workspaceId) || str(meta.workspaceId),
        durationMs: num(record.duration),
        usageLimitRetryAt: ts(usageLimitWaitAt(str(record.status), obj(record.usageLimitRetry) ?? obj(meta.usageLimitRetry))),
    });
    if (!options.full) {return detail;}
    detail.fullPrompt = str(record.fullPrompt);
    detail.result = str(record.result);
    detail.activeProviderSession = session ? {
        $typeName: 'coc.v1.ChatProviderSession', provider: str(session.provider), sessionId: str(session.sessionId), segmentId: str(session.segmentId),
        firstTurnIndex: num(session.firstTurnIndex) ?? 0, boundAt: ts(session.boundAt),
    } : undefined;
    detail.cumulativeTokenUsage = tokenUsageToProto(record.cumulativeTokenUsage);
    detail.tokenLimit = num(record.tokenLimit);
    detail.currentTokens = num(record.currentTokens);
    detail.systemTokens = num(record.systemTokens);
    detail.toolDefinitionsTokens = num(record.toolDefinitionsTokens);
    detail.conversationTokens = num(record.conversationTokens);
    detail.sdkSessionId = str(record.sdkSessionId);
    detail.backend = str(record.backend);
    detail.workingDirectory = str(record.workingDirectory);
    detail.decisions = decisionsToProto(record.decisions);
    detail.jobPreview = job ? { $typeName: 'coc.v1.ChatJobPreview', excerpt: str(job.excerpt), source: str(job.source), updatedAt: ts(job.updatedAt) } : undefined;
    const extra: Rec = {};
    for (const [key, value] of Object.entries(record)) {
        if (!TYPED_PROCESS_KEYS.has(key) && value !== undefined) {extra[key] = value;}
    }
    delete extra.unavailableModel;
    const unavailableModel = unavailableCopilotModel(meta.provider, record.status, record.error);
    if (unavailableModel) extra.unavailableModel = unavailableModel;
    detail.extra = Object.keys(extra).length ? json(extra) : undefined;
    return detail;
}

/** A process's stored decision cards as ChatDecision messages. */
export function decisionsToProto(raw: unknown): ChatDecision[] {
    if (!Array.isArray(raw)) {return [];}
    return raw.map(obj).filter((d): d is Rec => !!d && typeof d.id === 'string').map(d => create(ChatDecisionSchema, {
        id: str(d.id),
        question: str(d.question),
        options: (Array.isArray(d.options) ? d.options : []).map(obj).filter((o): o is Rec => !!o)
            .map(o => ({ label: str(o.label), consequence: str(o.consequence) })),
        recommended: num(d.recommended) ?? 0,
        reason: str(d.reason),
        state: str(d.state),
        ...(typeof d.chosen === 'number' ? { chosen: d.chosen } : {}),
        answeredBy: str(d.answeredBy),
        createdAt: ts(d.createdAt),
        settledAt: ts(d.settledAt),
    }));
}

/** A ChatDecision back in the stored (ProcessDecision) shape. */
export function decisionFromProto(d: ChatDecision): Rec {
    return compact({
        id: d.id, question: d.question, options: d.options.map(o => ({ label: o.label, consequence: o.consequence })),
        recommended: d.recommended, reason: d.reason || undefined, state: d.state || 'open',
        chosen: d.chosen, answeredBy: d.answeredBy || undefined, createdAt: iso(d.createdAt) ?? '', settledAt: iso(d.settledAt),
    });
}

/** A process's metadata for `Chat.metadata` (JSON-safe copy). */
export function chatMetadataToProto(record: Rec): JsonObject | undefined {
    return json(record.metadata);
}

/** A process record (as `GET /api/processes/:id` answered it) from a chat read with the full view. */
export function processFromChat(chat: Chat): Rec {
    const d = chat.detail;
    const process: Rec = {
        id: chat.id,
        type: d?.type || 'chat',
        promptPreview: d?.promptPreview ?? '',
        fullPrompt: d?.fullPrompt || undefined,
        status: d?.status || 'completed',
        startTime: iso(chat.createdAt),
        endTime: iso(d?.endedAt),
        error: d?.error || undefined,
        result: d?.result || undefined,
        metadata: chat.metadata,
        parentProcessId: d?.parentProcessId || undefined,
        sdkSessionId: d?.sdkSessionId || undefined,
        backend: d?.backend || undefined,
        workingDirectory: d?.workingDirectory || undefined,
        activeProviderSession: d?.activeProviderSession ? compact({
            provider: d.activeProviderSession.provider, sessionId: d.activeProviderSession.sessionId || undefined,
            segmentId: d.activeProviderSession.segmentId, firstTurnIndex: d.activeProviderSession.firstTurnIndex,
            boundAt: iso(d.activeProviderSession.boundAt),
        }) : undefined,
        title: d?.generatedTitle || undefined,
        customTitle: d?.customTitle || undefined,
        lastMessagePreview: d?.lastMessagePreview || undefined,
        tokenLimit: d?.tokenLimit,
        currentTokens: d?.currentTokens,
        systemTokens: d?.systemTokens,
        toolDefinitionsTokens: d?.toolDefinitionsTokens,
        conversationTokens: d?.conversationTokens,
        cumulativeTokenUsage: d?.cumulativeTokenUsage ? tokenUsageFromProto(d.cumulativeTokenUsage) : undefined,
        lastEventAt: iso(d?.lastEventAt),
        pinnedAt: iso(d?.pinnedAt),
        archived: chat.archived || undefined,
        botControl: d?.botControl ? compact({ ...botControlJson(d) }) : undefined,
        decisions: d?.decisions.length ? d.decisions.map(decisionFromProto) : undefined,
        jobPreview: d?.jobPreview ? compact({ excerpt: d.jobPreview.excerpt, source: d.jobPreview.source, updatedAt: iso(d.jobPreview.updatedAt) }) : undefined,
        ...(d?.extra ?? {}),
    };
    for (const key of Object.keys(process)) {
        if (process[key] === undefined) {delete process[key];}
    }
    return process;
}

function botControlJson(d: ChatListDetail): Rec {
    const b = d.botControl!;
    return { state: b.state, source: b.source, controllerLabel: b.controllerLabel, externalThreadUrl: b.externalThreadUrl || undefined };
}

/** A summaries-index entry (as `GET /api/processes/summaries` answered it) from a ListChats row with detail. */
export function summaryFromChat(chat: Chat): Rec {
    const d = chat.detail;
    return compact<Rec>({
        id: chat.id,
        workspaceId: d?.workspaceId ?? '',
        status: d?.status ?? '',
        type: d?.type ?? '',
        startTime: iso(chat.createdAt) ?? '',
        endTime: iso(d?.endedAt),
        promptPreview: d?.promptPreview ?? '',
        error: d?.error,
        parentProcessId: d?.parentProcessId,
        title: d?.generatedTitle,
        customTitle: d?.customTitle,
        lastMessagePreview: d?.lastMessagePreview,
        duration: d?.durationMs,
        lastEventAt: iso(d?.lastEventAt),
        activityAt: iso(d?.activityAt),
        pinnedAt: iso(d?.pinnedAt),
        archived: chat.archived || undefined,
        resolution: d?.resolution ? { resolved: d.resolution.resolved, at: iso(d.resolution.at) ?? '' } : undefined,
        lastReplyPreview: d?.lastReplyPreview,
        liveStatus: d?.liveStatus,
        lastOutputAt: iso(d?.lastOutputAt),
        mode: d?.mode,
        sessionCategory: d?.sessionCategory,
        folderId: chat.folderId || undefined,
        pendingAskUserCount: d?.pendingQuestionCount || undefined,
        openDecisionCount: d?.openDecisionCount || undefined,
        usageLimitRetryAt: iso(d?.usageLimitRetryAt),
        compaction: d?.compaction ? compact({
            state: d.compaction.state, taskId: d.compaction.taskId || undefined, priorStatus: d.compaction.priorStatus,
            startedAt: iso(d.compaction.startedAt) ?? '', completedAt: iso(d.compaction.completedAt),
            customInstructions: d.compaction.customInstructions || undefined, messagesRemoved: d.compaction.messagesRemoved,
            tokensRemoved: d.compaction.tokensRemoved, error: d.compaction.error || undefined, summary: d.compaction.summary || undefined,
        }) : undefined,
        botControl: d?.botControl ? compact({ ...botControlJson(d) }) : undefined,
    });
}

