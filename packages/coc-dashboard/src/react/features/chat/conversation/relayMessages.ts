/**
 * Cross-chat messages ("relays") between a project's orchestrator and its threads, or between any two chats via
 * `send_message`.
 *
 * The transcript shows them Claude-style: a quiet collapsible row such as "Sent to orchestrator, sent to ‹thread›",
 * never a user bubble.
 */

import { parseThreadResultPayload, SENTINEL_JOB_REVIEW_PREFIX, THREAD_RESULT_PREFIX, threadResultEntries } from '@plusplusoneplusplus/coc-shared/coc';
import { bareCocToolName } from '../../../utils/conversationScan';
import { extractInjectedBlocks } from './injectedBlocks';
import { prAutoFixVerb, readPrAutoFix } from './prAutoFixRow';
import { tr } from '../../../../i18n';

export type RelayKind = 'sent' | 'stopped' | 'from' | 'result' | 'autofix';

export interface RelayTarget {
    /** True for a project's orchestrator chat (shown as the word "orchestrator"). */
    orchestrator: boolean;
    /** The other chat's title, when known; `#1623` for an auto-fix row's PR. */
    title?: string;
    /** Where "View thread" goes, when known; the PR's web page for an auto-fix row. */
    href?: string;
    /** The other chat's id, when known: a project view names and opens its thread from it. */
    chatId?: string;
    /** Project sandbox link id, available before its chat has started. */
    threadId?: string;
}

export interface RelayItem {
    key: string;
    kind: RelayKind;
    target: RelayTarget;
    /** The message text (markdown), when there is one. */
    content?: string;
    /** Images persisted on the receiving user turn, not paths on the sender. */
    images?: string[];
    /** True while a `send_message` call has not finished. */
    running?: boolean;
    /** Failure text for a call that did not go through. */
    error?: string;
    /** This rejected attempt was followed by a confirmed send of the same message. */
    retried?: boolean;
    /** Durable identity of the server whose files the content names (a thread result's thread server). */
    fileServerIdentity?: string;
    /** `autofix` only: the label before the PR, e.g. "Auto-fix: merge conflict on". */
    verb?: string;
    /** A thread result's first pull request and its state, e.g. "PR 12 merged". */
    pullRequest?: string;
    /** The thread is still running but waits for the user's answer. */
    waiting?: boolean;
    /** The question set a waiting thread asked, when its result names it. */
    askBatchId?: string;
}

const SEND_TOOLS = new Set(['send_message', 'send_to_conversation']);
const CANCEL_TOOL = 'cancel_thread';

/** True for the tools that message or stop another chat, including MCP-qualified names. */
export function isRelayToolName(rawName: string | undefined): boolean {
    const name = bareCocToolName(rawName ?? '');
    return SEND_TOOLS.has(name) || name === CANCEL_TOOL;
}

function parseObject(value: unknown): Record<string, unknown> | null {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
        return null;
    }
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** `#repos/{workspace}/chats/{id}` for a chat we know the workspace of. */
export function chatHref(workspaceId: string | undefined, chatId: string | undefined): string | undefined {
    if (!workspaceId || !chatId) return undefined;
    return `#repos/${encodeURIComponent(workspaceId)}/chats/${encodeURIComponent(chatId)}`;
}

interface RelayToolCallLike {
    id?: string;
    toolName?: string;
    args?: unknown;
    result?: unknown;
    status?: string;
    error?: string;
    approvalOutcome?: string;
}

/**
 * A `send_message` / `cancel_thread` call as a relay item, or null for any other tool. A call the user denied was
 * never sent: it keeps its tool card and approval badge.
 */
export function relayItemFromToolCall(call: RelayToolCallLike): RelayItem | null {
    if (!isRelayToolName(call.toolName) || call.approvalOutcome === 'deny') return null;
    const name = bareCocToolName(call.toolName ?? '');
    const args = parseObject(call.args) ?? {};
    const result = parseObject(call.result) ?? {};
    const resultError = str(result.error);
    const legacyCancel = name === 'send_to_conversation' && args.action === 'cancel';
    const kind: RelayKind = name === CANCEL_TOOL || legacyCancel ? 'stopped' : 'sent';
    const title = str(result.title) ?? str(args.title);
    const href = str(result.openLink);
    // A failed send has no result to name the thread: the id the call addressed does.
    const chatId = str(result.processId) ?? str(result.thread) ?? str(args.thread) ?? str(args.processId);
    const threadId = str(result.threadId);
    const target: RelayTarget = {
        orchestrator: result.orchestrator === true,
        ...(title ? { title } : {}),
        ...(href ? { href } : {}),
        ...(chatId ? { chatId } : {}),
        ...(threadId ? { threadId } : {}),
    };
    const content = kind === 'sent' ? str(args.content) ?? str(args.message) : undefined;
    const running = call.status === 'running' || call.status === 'pending';
    const error = call.error ?? resultError ?? (call.status === 'failed' ? tr('chat.notSent') : undefined);
    return {
        key: call.id ?? `${name}-${content ?? ''}`,
        kind,
        target,
        ...(content ? { content } : {}),
        ...(running ? { running: true } : {}),
        ...(error ? { error } : {}),
    };
}

/** Reconcile only confirmed retries within one assistant turn; keep the earlier error for inspection. */
export function relayItemsFromToolCalls(calls: readonly RelayToolCallLike[]): Map<string, RelayItem> {
    const items = new Map<string, RelayItem>();
    const delivered: { ids: string[]; payload: string }[] = [];
    for (const call of [...calls].reverse()) {
        const item = relayItemFromToolCall(call);
        if (!item || !call.id) continue;
        const args = parseObject(call.args) ?? {};
        const result = parseObject(call.result) ?? {};
        const addressed = str(args.thread) ?? str(args.processId);
        const ids = [addressed, item.target.chatId, item.target.threadId].filter((id): id is string => !!id);
        const payload = JSON.stringify([
            args.content ?? args.message, args.attachments ?? [], args.workspaceId,
            args.mode, args.model, args.effortTier, args.deliveryMode,
        ]);
        if (addressed && item.kind === 'sent') {
            if (item.error && result.dispatchState === 'not-started'
                && delivered.some(sent => sent.payload === payload && sent.ids.some(id => ids.includes(id)))) {
                item.retried = true;
            }
            if (!item.error && !item.running && (call.status === 'completed' || call.status === 'succeeded')
                && typeof result.turnIndex === 'number') {
                delivered.push({ ids, payload });
            }
        }
        items.set(call.id, item);
    }
    return items;
}

interface RelayTurnLike {
    role?: string;
    content?: string;
    images?: string[];
    turnIndex?: number;
    turnSource?: { source?: string; chatId?: string; workspaceId?: string; title?: string; role?: string; prAutoFix?: unknown };
}

/**
 * A user turn another chat posted, or a delegated result, as relay items: one per thread for several results posted
 * together, else at most one; empty for a typed message.
 */
export function relayItemsFromTurn(turn: RelayTurnLike): RelayItem[] {
    if (turn.role === 'user' && turn.turnSource?.source !== 'chat' && turn.content?.includes(THREAD_RESULT_PREFIX)) {
        const entries = threadResultEntries(parseThreadResultPayload(turn.content));
        if (entries.length > 1) {
            return entries.map((entry, i) => resultItem(`turn-${turn.turnIndex ?? ''}-${i}`, threadResultFields(entry)));
        }
    }
    const item = relayItemFromTurn(turn);
    return item ? [item] : [];
}

/** Shown beside a thread result that waits for the user's answer. */
export const WAITING_LABEL = tr('chat.needsYourAnswer');

/**
 * A user turn another chat posted, a delegated result, or a PR auto-fix
 * prompt, as a relay item; null for a typed message.
 */
export function relayItemFromTurn(turn: RelayTurnLike): RelayItem | null {
    if (turn.role !== 'user') return null;
    const source = turn.turnSource;
    // Only the server's structured marker counts; the same words typed by a user stay a bubble.
    const autoFix = readPrAutoFix(source);
    if (autoFix) {
        return {
            key: `turn-${turn.turnIndex ?? ''}`,
            kind: 'autofix',
            verb: prAutoFixVerb(autoFix),
            target: {
                orchestrator: false,
                title: `#${autoFix.prNumber}`,
                ...(autoFix.prUrl ? { href: autoFix.prUrl } : {}),
            },
            // The exact prompt the model received, unchanged.
            ...(turn.content?.trim() ? { content: turn.content } : {}),
        };
    }
    if (source?.source === 'chat') {
        const href = chatHref(source.workspaceId, source.chatId);
        const text = messageText(turn.content);
        return {
            key: `turn-${turn.turnIndex ?? ''}`,
            kind: 'from',
            target: {
                orchestrator: source.role === 'orchestrator',
                ...(source.title ? { title: source.title } : {}),
                ...(href ? { href } : {}),
                ...(source.chatId ? { chatId: source.chatId } : {}),
            },
            ...(text ? { content: text } : {}),
            ...(turn.images?.length ? { images: turn.images } : {}),
        };
    }
    const delegated = parseDelegatedResultJson(turn.content);
    if (!delegated) return null;
    return resultItem(`turn-${turn.turnIndex ?? ''}`, delegated);
}

function resultItem(key: string, delegated: DelegatedResultJson): RelayItem {
    return {
        key,
        kind: 'result',
        target: {
            orchestrator: false,
            ...(delegated.title ? { title: delegated.title } : {}),
            ...(delegated.href ? { href: delegated.href } : {}),
            ...(delegated.chatId ? { chatId: delegated.chatId } : {}),
            ...(delegated.threadId ? { threadId: delegated.threadId } : {}),
        },
        ...(delegated.summary ? { content: delegated.summary } : {}),
        ...(delegated.serverIdentity ? { fileServerIdentity: delegated.serverIdentity } : {}),
        ...(delegated.pullRequest ? { pullRequest: delegated.pullRequest } : {}),
        ...(delegated.outcome === 'waiting' ? { waiting: true, ...(delegated.askBatchId ? { askBatchId: delegated.askBatchId } : {}) }
            // `running` is a thread's pull request event (opened, merged or closed), not an error.
            : delegated.outcome && delegated.outcome !== 'completed' && delegated.outcome !== 'running' ? { error: OUTCOME_LABELS[delegated.outcome] ?? delegated.outcome } : {}),
    };
}

const OUTCOME_LABELS: Record<string, string> = {
    failed: tr('chat.failed2'),
    cancelled: tr('chat.cancelled'),
    capped: tr('chat.stoppedAtItsLimit'),
};

interface DelegatedResultJson {
    title: string | null;
    summary?: string;
    outcome?: string;
    href?: string;
    serverIdentity?: string;
    pullRequest?: string;
    /** A project thread result's chat id on its server, and its project link id. */
    chatId?: string;
    threadId?: string;
    askBatchId?: string;
}

/** The JSON a delegated result turn carries after its review rules, or null for an ordinary message. */
export function parseDelegatedResultJson(content: string | undefined): DelegatedResultJson | null {
    if (!content) return null;
    if (content.includes(THREAD_RESULT_PREFIX)) return threadResultFields(parseThreadResultPayload(content));
    const at = content.indexOf(SENTINEL_JOB_REVIEW_PREFIX);
    if (at < 0) return null;
    const parsed = parseObject(content.slice(at + SENTINEL_JOB_REVIEW_PREFIX.length).trim());
    if (!parsed) return { title: null };
    const child = parseObject(parsed.child);
    const href = chatHref(str(child?.workspaceId), str(child?.processId))
        ?? (Array.isArray(parsed.links) ? parsed.links.map(str).find(link => link?.startsWith('#')) : undefined);
    const summary = str(parsed.summary) ?? str(parsed.reason);
    const outcome = str(parsed.outcome);
    return {
        title: str(parsed.title) ?? null,
        ...(summary ? { summary } : {}),
        ...(outcome ? { outcome } : {}),
        ...(href ? { href } : {}),
    };
}

/** A project thread's result (`ThreadResultReport`): its chat link is the first application-generated link. */
function threadResultFields(parsed: Record<string, unknown> | null): DelegatedResultJson {
    if (!parsed) return { title: null };
    const href = Array.isArray(parsed.links) ? parsed.links.map(str).find(link => link?.startsWith('#')) : undefined;
    const outcome = str(parsed.outcome);
    // A waiting thread's latest reply is its question; otherwise a failure reason wins.
    const summary = outcome === 'waiting' ? str(parsed.summary) ?? str(parsed.reason) : str(parsed.reason) ?? str(parsed.summary);
    // Paths in the summary are on the thread's server, not this one.
    const thread = parseObject(parsed.thread);
    const serverIdentity = str(thread?.serverIdentity);
    const chatId = str(thread?.processId);
    const threadId = str(thread?.threadId);
    const askBatchId = outcome === 'waiting' ? str(parsed.askBatchId) : undefined;
    const pullRequest = pullRequestLabel(Array.isArray(parsed.pullRequests) ? parseObject(parsed.pullRequests[0]) : null);
    return {
        title: str(parsed.title) ?? null,
        ...(summary ? { summary } : {}),
        ...(outcome ? { outcome } : {}),
        ...(href ? { href } : {}),
        ...(serverIdentity ? { serverIdentity } : {}),
        ...(pullRequest ? { pullRequest } : {}),
        ...(chatId ? { chatId } : {}),
        ...(threadId ? { threadId } : {}),
        ...(askBatchId ? { askBatchId } : {}),
    };
}

/** "PR 12 merged" from a result's `{ url, state }` pull request; the number comes from the URL. */
function pullRequestLabel(pr: Record<string, unknown> | null): string | undefined {
    const number = str(pr?.url)?.match(/\/(?:pull|pullrequest)\/(\d+)/i)?.[1];
    if (!number) return undefined;
    const state = str(pr?.state);
    return state ? tr('chat.prNumberState', { number, state }) : tr('chat.prNumber', { number });
}

const VERBS: Record<RelayKind, string> = {
    sent: tr('chat.sentTo'),
    stopped: tr('chat.stopped'),
    from: tr('chat.from'),
    result: tr('chat.resultFrom'),
    autofix: tr('chat.autoFixOn'),
};

/** "Sent to", "From", ... for an item label; lower-cased after the first entry of a summary. */
export function relayVerb(kind: RelayKind, first: boolean): string {
    const verb = VERBS[kind];
    return first ? verb : verb.charAt(0).toLowerCase() + verb.slice(1);
}

/** The words for a target: "orchestrator", its title (or `knownTitle`, what the view lists for it), or "a thread" when untitled. */
export function relayTargetText(target: RelayTarget, knownTitle?: string): string {
    if (target.orchestrator) return 'orchestrator';
    return target.title ?? knownTitle ?? 'a thread';
}

/** A relayed message without the style/mode/skills blocks the server put ahead of it. */
function messageText(content: string | undefined): string | undefined {
    if (!content?.trim()) return undefined;
    return extractInjectedBlocks(content).text.trim() || undefined;
}

const PREVIEW_MAX = 160;

/**
 * One line of a relayed message for its collapsed row: the first line with
 * text, with headings, list markers, emphasis and link targets stripped.
 */
export function relayPreview(content: string | undefined): string | undefined {
    if (!content) return undefined;
    for (const raw of content.split(/\r?\n/)) {
        const line = raw
            .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, '')
            .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/[*_`~]+/g, '')
            .replace(/\s+/g, ' ')
            .trim();
        if (!line || /^[-=|:]+$/.test(line)) continue;
        return line.length > PREVIEW_MAX ? `${line.slice(0, PREVIEW_MAX - 1).trimEnd()}…` : line;
    }
    return undefined;
}

/** "View thread" / "View orchestrator" / "View PR" link text. */
export function relayViewLabel(target: RelayTarget, kind?: RelayKind): string {
    if (kind === 'autofix') return tr('chat.viewPr');
    return target.orchestrator ? tr('chat.viewOrchestrator') : tr('chat.viewThread');
}

/**
 * For each turn, the thread results that steered into the reply it started: a thread result turn (not itself steered)
 * collects the steered result turns that follow it, up to the next turn the user or another chat started.
 */
export function steeredThreadResults(turns: readonly (RelayTurnLike & { steered?: boolean })[]): RelayItem[][] {
    const extra: RelayItem[][] = turns.map(() => []);
    let owner = -1;
    turns.forEach((turn, i) => {
        if (turn.role !== 'user') return;
        const items = relayItemsFromTurn(turn).filter(item => item.kind === 'result');
        if (turn.steered) {
            if (owner >= 0) extra[owner].push(...items);
            return;
        }
        owner = items.length ? i : -1;
    });
    return extra;
}

/**
 * Two or more messages in a row from the project's orchestrator, as indexes into `turns`: each run shows as one
 * "N messages from orchestrator" row. A message with images stays on its own, so they are seen, and a run never
 * crosses `unreadTurnIndex`, so new messages are not folded in with read ones.
 */
export function orchestratorRuns(turns: readonly RelayTurnLike[], unreadTurnIndex?: number | null): number[][] {
    const runs: number[][] = [];
    let run: number[] = [];
    turns.forEach((turn, i) => {
        const source = turn.role === 'user' ? turn.turnSource : undefined;
        const folds = source?.source === 'chat' && source.role === 'orchestrator' && !turn.images?.length;
        if (!folds || (unreadTurnIndex != null && turn.turnIndex === unreadTurnIndex)) run = [];
        if (!folds) return;
        run.push(i);
        if (run.length === 2) runs.push(run);
    });
    return runs;
}
