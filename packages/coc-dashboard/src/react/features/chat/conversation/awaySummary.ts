/**
 * "While you were away": the thread results a chat (usually a project's orchestrator) got while the user was gone,
 * folded into one card.
 *
 * Built from loaded turns and grouped by the project thread listing when available, so it never depends on how the
 * orchestrator worded its replies.
 */
import { parseThreadResultPayload, THREAD_RESULT_PREFIX, threadResultEntries } from '@plusplusoneplusplus/coc-shared/coc';
import { relayItemsFromTurn, relayPreview } from './relayMessages';
import type { RelayThreadRef } from './relayThreadContext';
import { locale, tr } from '../../../../i18n';

export type AwayGroup = 'needsYou' | 'done' | 'working';

export const AWAY_GROUPS: readonly AwayGroup[] = ['needsYou', 'done', 'working'];

export const AWAY_GROUP_TITLES: Record<AwayGroup, string> = {
    needsYou: tr('chat.needsYou'),
    done: tr('common.done'),
    working: tr('chat.stillWorking'),
};

export interface AwayPullRequest {
    /** "PR 12" from the URL's number, else the name the result gave. */
    label: string;
    url?: string;
    state?: string;
}

export interface AwayUpdate {
    key: string;
    turnIndex?: number;
    time: number;
    outcome: string;
    text?: string;
}

export interface AwayRow {
    key: string;
    title: string;
    /** `#repos/...` link to the thread, when the result had one. */
    href?: string;
    chatId?: string;
    threadId?: string;
    group: AwayGroup;
    /** Oldest first. */
    updates: AwayUpdate[];
    /** Each pull request once, at its latest state. */
    pullRequests: AwayPullRequest[];
    /** The first line of what the thread said last. */
    line?: string;
    /** Waiting on the user's answer to its questions. */
    waiting: boolean;
    askBatchId?: string;
}

export interface AwaySummary {
    /** The folded turns, in order, by turnIndex. */
    turnIndices: number[];
    /** Grouped (Needs you, Done, Still working), newest first within a group. */
    rows: AwayRow[];
    start: number;
    end: number;
    resultCount: number;
    lead: string;
}

export interface AwayTurnLike {
    role?: string;
    content?: string;
    timestamp?: string;
    turnIndex?: number;
    streaming?: boolean;
    turnSource?: { source?: string; chatId?: string; workspaceId?: string; title?: string; role?: string; prAutoFix?: unknown };
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function turnTime(turn: AwayTurnLike): number | null {
    if (!turn.timestamp) return null;
    const time = new Date(turn.timestamp).getTime();
    return Number.isNaN(time) ? null : time;
}

/** A user turn that no other chat or server posted: the user typed it. */
function isTyped(turn: AwayTurnLike): boolean {
    return turn.role === 'user' && relayItemsFromTurn(turn).length === 0;
}

/** The thread results a turn carries, raw: one, several, or none. */
function resultEntries(turn: AwayTurnLike): Record<string, unknown>[] {
    if (turn.role !== 'user' || turn.turnSource?.source === 'chat' || !turn.content?.includes(THREAD_RESULT_PREFIX)) return [];
    return threadResultEntries(parseThreadResultPayload(turn.content));
}

/** Where a thread stands from what it last reported. */
export function awayGroup(outcome: string | undefined): AwayGroup {
    if (outcome === 'waiting' || outcome === 'failed' || outcome === 'cancelled' || outcome === 'capped') return 'needsYou';
    return outcome === 'running' ? 'working' : 'done';
}

function pullRequestsOf(entry: Record<string, unknown>): AwayPullRequest[] {
    if (!Array.isArray(entry.pullRequests)) return [];
    return entry.pullRequests.flatMap((raw): AwayPullRequest[] => {
        if (!raw || typeof raw !== 'object') return [];
        const pr = raw as Record<string, unknown>;
        const url = str(pr.url);
        const number = url?.match(/\/(?:pull|pullrequest)\/(\d+)/i)?.[1];
        const label = number ? `PR ${number}` : str(pr.name);
        if (!label) return [];
        const state = str(pr.state);
        return [{ label, ...(url ? { url } : {}), ...(state ? { state } : {}) }];
    });
}

/** "4 finished, 1 needs you, and 1 is still working." */
export function awayLead(rows: readonly Pick<AwayRow, 'group'>[]): string {
    const count = (group: AwayGroup) => rows.filter(row => row.group === group).length;
    const done = count('done'), needs = count('needsYou'), working = count('working');
    const parts: string[] = [];
    if (done) parts.push(tr('chat.countFinished', { count: done }));
    if (needs) parts.push(tr('chat.countNeedYou', { count: needs }));
    if (working) parts.push(tr('chat.countAreStillWorking', { count: working }));
    if (!parts.length) return '';
    const list = new Intl.ListFormat(locale).format(parts);
    return tr('chat.sentence', { text: `${list.charAt(0).toUpperCase()}${list.slice(1)}` });
}

/** Use the thread listing's current state when available, retaining the reports as history. */
export function withAwayThreadGroups(
    summary: AwaySummary,
    groupFor?: (thread: RelayThreadRef) => AwayGroup | undefined,
    pullRequestsFor?: (thread: RelayThreadRef) => Array<{ name: string; url: string; state?: string }> | undefined,
): AwaySummary {
    if (!groupFor && !pullRequestsFor) return summary;
    const rows = summary.rows.map(row => {
        const thread = { chatId: row.chatId, threadId: row.threadId, href: row.href };
        const group = groupFor?.(thread);
        const currentPullRequests = pullRequestsFor?.(thread);
        return {
            ...row,
            ...(group ? { group, waiting: row.waiting && group === 'needsYou' } : {}),
            ...(currentPullRequests ? { pullRequests: pullRequestsOf({ pullRequests: currentPullRequests }) } : {}),
        };
    });
    rows.sort((a, b) => AWAY_GROUPS.indexOf(a.group) - AWAY_GROUPS.indexOf(b.group)
        || b.updates[b.updates.length - 1].time - a.updates[a.updates.length - 1].time);
    return { ...summary, rows, lead: awayLead(rows) };
}

/** "2 h 14 m", "35 m", "1 d 3 h". */
export function awayDuration(start: number, end: number): string {
    const minutes = Math.max(1, Math.floor((end - start) / 60000));
    if (minutes < 60) return `${minutes} m`;
    const hours = Math.floor(minutes / 60), rest = minutes % 60;
    if (hours >= 24) return `${Math.floor(hours / 24)} d ${hours % 24} h`;
    return rest ? `${hours} h ${rest} m` : `${hours} h`;
}

/**
 * Folds the turns after `left`, up to `back`, until the first message the user typed. Null unless at least
 * `minResults` thread results came: one alone shows as it always has. `turns` must be in display order. A reply still
 * being written (streaming) is never folded.
 */
export function buildAwaySummary(
    turns: readonly AwayTurnLike[],
    left: number,
    back: number,
    minResults = 2,
): AwaySummary | null {
    const folded: { turn: AwayTurnLike; time: number }[] = [];
    for (const turn of turns) {
        const time = turnTime(turn);
        if (time == null || time <= left) continue;
        if (time > back || isTyped(turn) || turn.streaming || turn.turnIndex == null) break;
        folded.push({ turn, time });
    }
    const rows: AwayRow[] = [];
    const byKey = new Map<string, AwayRow>();
    for (const { turn, time } of folded) {
        resultEntries(turn).forEach((entry, i) => {
            const thread = entry.thread && typeof entry.thread === 'object' ? entry.thread as Record<string, unknown> : {};
            const chatId = str(thread.processId);
            const threadId = str(thread.threadId);
            const title = str(entry.title);
            const key = chatId ?? threadId ?? `title:${title ?? ''}`;
            const outcome = str(entry.outcome) ?? 'completed';
            const text = outcome === 'waiting' ? str(entry.summary) ?? str(entry.reason) : str(entry.reason) ?? str(entry.summary);
            const href = Array.isArray(entry.links) ? entry.links.map(str).find(link => link?.startsWith('#')) : undefined;
            const update: AwayUpdate = { key: `${turn.turnIndex}-${i}`, turnIndex: turn.turnIndex, time, outcome, ...(text ? { text } : {}) };
            let row = byKey.get(key) ?? (threadId ? rows.find(r => r.threadId === threadId) : undefined) ?? (chatId ? rows.find(r => r.chatId === chatId) : undefined);
            if (!row) {
                row = { key, title: title ?? tr('chat.aThread'), group: 'done', updates: [], pullRequests: [], waiting: false };
                rows.push(row);
            }
            byKey.set(key, row);
            row.updates.push(update);
            if (title) row.title = title;
            if (href) row.href = href;
            if (chatId) row.chatId = chatId;
            if (threadId) row.threadId = threadId;
            for (const pr of pullRequestsOf(entry)) {
                const at = row.pullRequests.findIndex(known => known.label === pr.label);
                if (at < 0) row.pullRequests.push(pr);
                else row.pullRequests[at] = { ...row.pullRequests[at], ...pr };
            }
            row.waiting = outcome === 'waiting';
            row.askBatchId = outcome === 'waiting' ? str(entry.askBatchId) : undefined;
        });
    }
    const resultCount = rows.reduce((sum, row) => sum + row.updates.length, 0);
    if (resultCount < minResults || !folded.length) return null;
    for (const row of rows) {
        const latest = row.updates[row.updates.length - 1];
        row.group = awayGroup(latest?.outcome);
        // What the thread said last: a run's result over a pull request event.
        const said = [...row.updates].reverse().find(u => u.outcome !== 'running' && u.text) ?? latest;
        const line = relayPreview(said?.text);
        if (line) row.line = line;
    }
    const order = (group: AwayGroup) => AWAY_GROUPS.indexOf(group);
    rows.sort((a, b) => order(a.group) - order(b.group) || b.updates[b.updates.length - 1].time - a.updates[a.updates.length - 1].time);
    return {
        turnIndices: folded.map(({ turn }) => turn.turnIndex!),
        rows,
        start: folded[0].time,
        end: folded[folded.length - 1].time,
        resultCount,
        lead: awayLead(rows),
    };
}
