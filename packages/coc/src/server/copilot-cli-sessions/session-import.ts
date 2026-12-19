/**
 * Import of a Copilot CLI session into a repo's chat list. The import copies
 * the session's reconstructed history into a new, idle `chat` process bound to
 * the same Copilot session id, so follow-ups resume that session through the
 * normal per-turn resume path. `~/.copilot` is only read.
 */

import type { AIProcess, ConversationTurn, ProcessStore, TimelineItem, ToolCall } from '@plusplusoneplusplus/forge';
import { generateTaskId, toQueueProcessId } from '@plusplusoneplusplus/forge';

/** A tool call as coc-native's Copilot transcript reader reconstructs it. */
export interface CliToolCall {
    id: string;
    toolName: string;
    args: unknown;
    result?: string;
    error?: string;
    status: 'pending' | 'running' | 'completed' | 'failed';
    startTime?: string;
    endTime?: string;
}

export interface CliTimelineItem {
    type: 'content' | 'tool-start' | 'tool-complete' | 'tool-failed';
    timestamp: string;
    content?: string;
    toolCall?: CliToolCall;
}

/** One turn of `readCopilotSessionState`'s output. */
export interface CliConversationTurn {
    role: 'user' | 'assistant';
    content: string;
    timestamp?: string;
    toolCalls?: CliToolCall[];
    timeline: CliTimelineItem[];
    images?: string[];
    thinking?: string;
    model?: string;
}

/** Provenance recorded on an imported chat as `metadata.importedFrom`. */
export interface ImportedFromMetadata {
    provider: 'copilot';
    nativeSessionId: string;
    importedAt: string;
}

const PREVIEW_MAX = 80;

function truncate(text: string, max = PREVIEW_MAX): string {
    const trimmed = text.replace(/\s+/g, ' ').trim();
    return trimmed.length > max ? `${trimmed.substring(0, max - 3)}...` : trimmed;
}

function toDate(value: string | undefined, fallback: Date): Date {
    if (!value) {return fallback;}
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function toArgs(args: unknown): Record<string, unknown> {
    if (args && typeof args === 'object' && !Array.isArray(args)) {return args as Record<string, unknown>;}
    return args === undefined ? {} : { value: args };
}

function toToolCall(call: CliToolCall, fallback: Date): ToolCall {
    return {
        id: call.id,
        name: call.toolName,
        status: call.status,
        startTime: toDate(call.startTime, fallback),
        ...(call.endTime ? { endTime: toDate(call.endTime, fallback) } : {}),
        args: toArgs(call.args),
        ...(call.result !== undefined ? { result: call.result } : {}),
        ...(call.error !== undefined ? { error: call.error } : {}),
    };
}

function toTimelineItem(item: CliTimelineItem, fallback: Date): TimelineItem {
    return {
        type: item.type,
        timestamp: toDate(item.timestamp, fallback),
        ...(item.content !== undefined ? { content: item.content } : {}),
        ...(item.toolCall ? { toolCall: toToolCall(item.toolCall, fallback) } : {}),
    };
}

/** Reasoning as a markdown blockquote: CoC turns have no reasoning slot. */
function thinkingToMarkdown(thinking: string): string {
    const quoted = thinking.split('\n').map(line => (line.length > 0 ? `> ${line}` : '>')).join('\n');
    return `> 🧠 **Reasoning**\n>\n${quoted}\n\n`;
}

/** Convert reconstructed CLI turns into persisted CoC conversation turns. */
export function toImportedConversationTurns(conversation: CliConversationTurn[], fallbackTime: Date): ConversationTurn[] {
    let lastTime = fallbackTime;
    return conversation.map((turn, index) => {
        const timestamp = toDate(turn.timestamp, lastTime);
        lastTime = timestamp;
        const timeline = (turn.timeline ?? []).map(item => toTimelineItem(item, timestamp));
        let content = turn.content ?? '';
        if (turn.role === 'assistant' && turn.thinking) {
            const reasoning = thinkingToMarkdown(turn.thinking);
            timeline.unshift({ type: 'content', timestamp, content: reasoning });
            content = `${reasoning}${content}`;
        }
        return {
            role: turn.role,
            content,
            timestamp,
            turnIndex: index,
            timeline,
            provider: 'copilot',
            ...(turn.toolCalls && turn.toolCalls.length > 0 ? { toolCalls: turn.toolCalls.map(call => toToolCall(call, timestamp)) } : {}),
            ...(turn.images && turn.images.length > 0 ? { images: turn.images } : {}),
            ...(turn.model ? { model: turn.model } : {}),
        };
    });
}

export interface BuildImportedChatInput {
    workspaceId: string;
    /** The repo root; the imported chat runs follow-ups here. */
    workingDirectory?: string;
    sessionId: string;
    /** The CLI's summary or first prompt. */
    title?: string;
    conversation: CliConversationTurn[];
    now?: Date;
}

/** The idle, completed `chat` process that represents an imported CLI session. */
export function buildImportedCopilotChatProcess(input: BuildImportedChatInput): AIProcess {
    const now = input.now ?? new Date();
    const turns = toImportedConversationTurns(input.conversation, now);
    const firstUser = turns.find(turn => turn.role === 'user')?.content ?? '';
    const lastModel = [...turns].reverse().find(turn => turn.model)?.model;
    const title = input.title?.trim() || firstUser || `Copilot session ${input.sessionId}`;
    const importedFrom: ImportedFromMetadata = { provider: 'copilot', nativeSessionId: input.sessionId, importedAt: now.toISOString() };
    return {
        id: toQueueProcessId(generateTaskId()),
        type: 'chat',
        promptPreview: truncate(firstUser || title),
        fullPrompt: firstUser,
        status: 'completed',
        startTime: turns[0]?.timestamp ?? now,
        endTime: turns[turns.length - 1]?.timestamp ?? now,
        title: truncate(title),
        ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
        sdkSessionId: input.sessionId,
        activeProviderSession: {
            provider: 'copilot',
            sessionId: input.sessionId,
            segmentId: `import-${input.sessionId}`,
            firstTurnIndex: 0,
            boundAt: now.toISOString(),
        },
        conversationTurns: turns,
        metadata: {
            type: 'chat',
            workspaceId: input.workspaceId,
            provider: 'copilot',
            ...(lastModel ? { model: lastModel } : {}),
            importedFrom,
        },
    };
}

/**
 * Native session id -> chat id for one repo's chats that already stand for a
 * Copilot session: imports (`metadata.importedFrom`) first, then chats CoC ran
 * on that session (`sdkSessionId`). Per repo, so one session can be imported
 * into several repos.
 */
export async function importedSessionChatIds(store: ProcessStore, workspaceId: string): Promise<Map<string, string>> {
    const processes = (await store.getAllProcesses({ workspaceId, exclude: ['conversation'] }))
        .filter(proc => (proc.metadata?.workspaceId ?? workspaceId) === workspaceId);
    const byNativeId = new Map<string, string>();
    for (const proc of processes) {
        const nativeId = (proc.metadata?.importedFrom as Partial<ImportedFromMetadata> | undefined)?.nativeSessionId;
        if (typeof nativeId === 'string' && nativeId) {byNativeId.set(nativeId, proc.id);}
    }
    for (const proc of processes) {
        if (proc.sdkSessionId && !byNativeId.has(proc.sdkSessionId)) {byNativeId.set(proc.sdkSessionId, proc.id);}
    }
    return byNativeId;
}
