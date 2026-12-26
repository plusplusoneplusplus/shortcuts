/**
 * `Chat.detail` and `Chat.metadata` from old process JSON, for tests that fake a CoC server's ChatService.
 * coc's `processFromChat` and `summaryFromChat` read them back.
 */
import { create, type JsonObject } from '@bufbuild/protobuf';
import { timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    ChatCompactionSchema, ChatDecisionSchema, ChatListDetailSchema, tokenUsageToProto,
    type ChatCompaction, type ChatDecision, type ChatListDetail,
} from '@plusplusoneplusplus/coc-api';

type Rec = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : undefined);

function ts(value: unknown): Timestamp | undefined {
    if (value === undefined || value === null || value === '') {return undefined;}
    const date = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(date.getTime()) ? undefined : timestampFromDate(date);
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

interface ChatDetailOptions {
    /** Fill the full-view fields (30+): prompt, result, provider session, tokens, extra. */
    full?: boolean;
}

/** A process's `metadata.compaction` record (the latest /compact run) as a ChatCompaction. */
function chatCompactionToProto(compaction: Rec | undefined): ChatCompaction | undefined {
    if (!compaction) {return undefined;}
    return create(ChatCompactionSchema, {
        state: str(compaction.state), taskId: str(compaction.taskId), priorStatus: str(compaction.priorStatus),
        startedAt: ts(compaction.startedAt), completedAt: ts(compaction.completedAt), customInstructions: str(compaction.customInstructions),
        messagesRemoved: num(compaction.messagesRemoved), tokensRemoved: num(compaction.tokensRemoved), error: str(compaction.error), summary: str(compaction.summary),
    });
}

/** `Chat.detail` from a process record or a summaries-index entry. */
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
        usageLimitRetryAt: ts(record.usageLimitRetryAt),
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
    detail.extra = Object.keys(extra).length ? json(extra) : undefined;
    return detail;
}

/** A process's stored decision cards as ChatDecision messages. */
function decisionsToProto(raw: unknown): ChatDecision[] {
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

/** A process's metadata for `Chat.metadata` (JSON-safe copy). */
export function chatMetadataToProto(record: Rec): JsonObject | undefined {
    return json(record.metadata);
}
