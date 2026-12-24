/**
 * A chat read as the records the dashboard's chat state holds: the process record of one chat (`processFromChat`,
 * from a full-view GetChat) and the summaries-index entry of a list row (`summaryFromChat`), built from `Chat.detail`
 * / `Chat.metadata`.
 */

import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { tokenUsageFromProto, type Chat, type ChatDecision, type ChatListDetail, type Question } from '@plusplusoneplusplus/coc-api';

type Rec = Record<string, unknown>;

function iso(value: Timestamp | undefined): string | undefined {
    return value ? timestampDate(value).toISOString() : undefined;
}

function compact<T extends object>(value: T): T {
    for (const key of Object.keys(value) as (keyof T)[]) {
        if (value[key] === undefined || value[key] === '') {delete value[key];}
    }
    return value;
}

/** A ChatDecision back in the stored (ProcessDecision) shape. */
function decisionFromProto(d: ChatDecision): Rec {
    return compact({
        id: d.id, question: d.question, options: d.options.map(o => ({ label: o.label, consequence: o.consequence })),
        recommended: d.recommended, reason: d.reason || undefined, state: d.state || 'open',
        chosen: d.chosen, answeredBy: d.answeredBy || undefined, createdAt: iso(d.createdAt) ?? '', settledAt: iso(d.settledAt),
    });
}

/** A question answered on one of the chat's cards. */
export interface AnsweredQuestionRecord {
    id: string;
    batchId: string;
    question: string;
    options: { label: string; description?: string }[];
    /** Indexes into `options` of the ones picked. */
    chosen: number[];
    /** What was typed instead of an option, or besides the ones picked. */
    typed: string;
    answer: string;
    /** Skipped, or more context asked for; `answer` says which. */
    skipped: boolean;
}

const answeredQuestion = (q: Question): AnsweredQuestionRecord => ({
    id: q.id, batchId: q.batchId, question: q.text, answer: q.answer, typed: q.typed, skipped: q.skipped,
    options: q.options.map((label, i) => ({ label, ...(q.optionDescriptions[i] ? { description: q.optionDescriptions[i] } : {}) })),
    chosen: q.chosen.filter(at => at in q.options),
});

/** The process record the chat views hold, from a chat read with the full view. */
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
        answeredQuestions: chat.answeredQuestions.length ? chat.answeredQuestions.map(answeredQuestion) : undefined,
        jobPreview: d?.jobPreview ? compact({ excerpt: d.jobPreview.excerpt, source: d.jobPreview.source, updatedAt: iso(d.jobPreview.updatedAt) }) : undefined,
        ...(d?.extra ?? {}),
        backgroundCommands: chat.backgroundCommands.map(command => ({
            id: command.id, description: command.description, pid: command.pid,
        })),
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

/** The summaries-index entry the chat lists hold, from a ListChats row with detail. */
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

