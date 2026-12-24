/**
 * What a reply's calls to CoC's own tools mean in the chat (`ToolCall.meaning`),
 * and thread results as typed messages, so no client reads tool JSON or prompt
 * text to draw them. Shared by the real server and the mock.
 */

import { create } from '@bufbuild/protobuf';
import {
    ThreadResultSchema, ToolCallMeaningSchema, ToolCallStatus,
    type Part, type ThreadResult, type ToolCall, type ToolCallMeaning,
} from './gen/coc/v1/chat_pb';

type Json = Record<string, unknown>;

/** CoC's own tool names carry this in front, spelled per provider. Another server's `send_message` is not ours. */
const COC_PREFIX = /^(?:mcp__coc_llm_tools__|coc_llm_tools-)/;
/** The keys a call or its answer names another chat by. */
const CHAT_KEYS = ['thread', 'thread_id', 'threadId', 'chat_id', 'chatId', 'processId'];
/** What besides its text makes two messages the same. */
const DELIVERY_KEYS = ['workspaceId', 'mode', 'model', 'effortTier', 'deliveryMode'];

const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

function parse(json: string): Json | undefined {
    try {
        const value: unknown = JSON.parse(json);
        return isObject(value) ? value : undefined;
    } catch {
        return undefined;
    }
}

const chatIdsIn = (...sources: (Json | undefined)[]) =>
    [...new Set(sources.flatMap(source => CHAT_KEYS.map(key => text(source?.[key]))).filter(Boolean))];

function relayOf(name: string, call: ToolCall, input: Json, output: Json | undefined) {
    const stopped = name === 'cancel_thread' || input.action === 'cancel';
    const failed = call.status === ToolCallStatus.FAILED;
    // A call that failed outright answers with the error alone.
    const error = text(output?.error) || (failed ? text(output ? '' : call.output) || (stopped ? 'Not stopped' : 'Not sent') : '');
    return {
        stopped,
        toProjectChat: output?.orchestrator === true,
        text: stopped ? '' : text(input.content) || text(input.message),
        error,
    };
}

function meaningOf(call: ToolCall): ToolCallMeaning | undefined {
    const name = call.name.replace(COC_PREFIX, '');
    const done = call.status === ToolCallStatus.SUCCEEDED;
    switch (name) {
        case 'react': {
            const reaction = done ? text(parse(call.inputJson)?.emoji) : '';
            return reaction ? create(ToolCallMeaningSchema, { reaction }) : undefined;
        }
        case 'task_complete': {
            const summary = done ? call.output.trim() || text(parse(call.inputJson)?.summary) : '';
            return summary ? create(ToolCallMeaningSchema, { summary }) : undefined;
        }
        case 'request_decision': case 'propose_linked_pull_requests': {
            const decisionId = done ? /"decision_id"\s*:\s*"(dec_\w+)"/.exec(call.output)?.[1] : undefined;
            return decisionId ? create(ToolCallMeaningSchema, { decisionId }) : undefined;
        }
        case 'start_thread': case 'cancel_thread': case 'send_message': case 'send_to_conversation': {
            const input = parse(call.inputJson) ?? {};
            const output = parse(call.output);
            return create(ToolCallMeaningSchema, {
                chatIds: chatIdsIn(output, input),
                chatTitle: text(output?.title) || text(input.title),
                relay: name === 'start_thread' ? undefined : relayOf(name, call, input, output),
            });
        }
        default: return undefined;
    }
}

/**
 * Fills `meaning` on a reply's tool calls. `denied`: part ids of calls the user
 * refused; those were never sent, so they stay plain tool calls.
 */
export function addToolMeanings(parts: readonly Part[], denied: ReadonlySet<string> = new Set()): void {
    const delivered: { ids: string[]; payload: string; key: string; confirmed: boolean }[] = [];
    // Newest first: a send that never started is settled by the same message going through later.
    for (const part of [...parts].reverse()) {
        if (part.kind.case !== 'toolCall' || denied.has(part.id)) {continue;}
        const call = part.kind.value;
        const meaning = meaningOf(call);
        call.meaning = meaning;
        const relay = meaning?.relay;
        if (!relay || relay.stopped) {continue;}
        const input = parse(call.inputJson) ?? {};
        const output = parse(call.output);
        const payload = JSON.stringify([input.content ?? input.message, input.attachments ?? [], ...DELIVERY_KEYS.map(key => input[key])]);
        if (relay.error) {
            relay.retried = output?.dispatchState === 'not-started'
                && delivered.some(sent => sent.confirmed && sent.payload === payload && sent.ids.some(id => meaning.chatIds.includes(id)));
        } else if (call.status === ToolCallStatus.SUCCEEDED && meaning.chatIds.length > 0) {
            const key = delivered.find(sent => sent.payload === payload)?.key ?? part.id;
            if (relay.text && !relay.toProjectChat) {relay.deliveryKey = key;}
            // Only a message that reached a chat already there names its turn: that settles a retry.
            delivered.push({ ids: meaning.chatIds, payload, key, confirmed: typeof output?.turnIndex === 'number' });
        }
    }
}

const PROBLEMS: Record<string, string> = {
    completed: '', waiting: '', running: '',
    failed: 'Failed', cancelled: 'Cancelled', capped: 'Stopped at its limit',
};

/** One thread's result from the JSON the server posts it as; an unreadable one is empty rather than shown raw. */
export function threadResultFromJson(entry: Json): ThreadResult {
    const outcome = text(entry.outcome) || 'completed';
    const thread = isObject(entry.thread) ? entry.thread : {};
    const reason = text(entry.reason);
    const summary = text(entry.summary);
    return create(ThreadResultSchema, {
        title: text(entry.title),
        // A waiting thread's latest reply is its question; otherwise why it stopped wins.
        text: outcome === 'waiting' ? summary || reason : reason || summary,
        outcome,
        problem: PROBLEMS[outcome] ?? outcome,
        chatIds: [...new Set([text(thread.processId), text(thread.threadId)].filter(Boolean))],
        askBatchId: outcome === 'waiting' ? text(entry.askBatchId) : '',
        pullRequests: (Array.isArray(entry.pullRequests) ? entry.pullRequests : []).filter(isObject)
            .map(pr => ({ name: text(pr.name), url: text(pr.url), state: text(pr.state) })).filter(pr => pr.name),
    });
}
