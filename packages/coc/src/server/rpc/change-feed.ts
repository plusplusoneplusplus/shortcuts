/**
 * Change signals for the RPC watch streams (EventService.Watch chats and
 * projects subscriptions). The streams used to re-list every 1-2 s per open
 * stream whether or not anything changed; with a feed they re-list only after
 * a change on their topic (no more often than their old interval), plus a slow
 * safety resync.
 *
 * The server feeds it from its process, queue, schedule, comment and other
 * store events, see {@link signalServerMessage}.
 * The feed itself is coc-api's `ServerChangeFeed`, which also drives the
 * EventService `changes` target.
 */

import type { ChangeFeed, ChangeTopic } from '@plusplusoneplusplus/coc-api';
import { watchStep } from '@plusplusoneplusplus/coc-native';

export { ServerChangeFeed, notifyOnWrites, type ChangeFeed, type ChangeTopic } from '@plusplusoneplusplus/coc-api';

type Message = { type: string; [key: string]: unknown };

/** The `changes` topics a server event changes, if any, with the items it names (see ChangesRequest in event.proto). */
export function signalsOfServerMessage(message: { type: string }): { topics: ChangeTopic[]; ids?: string[] } {
    const m = message as Message;
    const str = (v: unknown) => (typeof v === 'string' && v ? [v] : undefined);
    const type = m.type;
    switch (type) {
        case 'process-added':
        case 'process-updated':
        // A project's updated_at and needs_you_count come from its chats.
            return { topics: ['chats', 'projects'], ids: str((m.process as { id?: unknown } | undefined)?.id) };
        case 'process-removed':
            return { topics: ['chats', 'projects'], ids: str(m.processId) };
        case 'turn-pinned':
        case 'turn-archived':
        case 'turn-rewound':
            return { topics: ['chats'], ids: str(m.processId) };
        case 'processes-cleared':
            return { topics: ['chats', 'projects'] };
        case 'data-wiped':
        case 'data-imported':
            return { topics: ['chats', 'projects', 'repos', 'queue', 'tasks', 'notes', 'schedules', 'work_items', 'ralph', 'crons', 'comments', 'canvases'] };
        case 'workspace-topology-changed':
            return { topics: ['chats', 'projects', 'repos', 'sandboxes'] };
        case 'server-topology-changed':
            return { topics: ['chats', 'projects', 'repos', 'sandboxes', 'servers'] };
        case 'project-order-changed':
            return { topics: ['projects', 'repos'] };
        case 'queue-updated':
            // Every repo snapshot comes with an all-repos aggregate (no repoId): signal the repo's only.
            return { topics: (m.queue as { repoId?: unknown } | undefined)?.repoId ? ['queue'] : [] };
        case 'tasks-changed':
        case 'workflows-changed':
            return { topics: ['tasks'] };
        case 'notes-changed':
            return { topics: ['notes'], ids: Array.isArray(m.changedPaths) ? m.changedPaths.filter((p): p is string => typeof p === 'string') : undefined };
        case 'work-item-added':
        case 'work-item-updated':
            return { topics: ['work_items'], ids: str((m.item as { id?: unknown } | undefined)?.id) };
        case 'work-item-removed':
            return { topics: ['work_items'], ids: str(m.itemId) };
        case 'work-item-pr-created':
            return { topics: ['work_items'], ids: str(m.workItemId) };
        case 'git-changed':
            return { topics: ['git'] };
        case 'comment-added':
        case 'comment-updated':
        case 'comment-deleted':
        case 'comment-resolved':
        case 'comments-cleared':
        case 'document-updated':
            return { topics: ['comments'], ids: str(m.filePath) };
        case 'diff-comment-updated':
            return { topics: ['comments'] };
        case 'page-comment-updated':
            return { topics: ['comments'], ids: str(m.processId) };
        case 'canvas-updated':
            return { topics: ['canvases'], ids: str(m.canvasId) };
        default:
            if (/^schedule-/.test(type)) return { topics: ['schedules'] };
            if (/^ralph-session-/.test(type)) return { topics: ['ralph'], ids: str(m.sessionId) };
            if (/^(cron|trigger|wakeup)-/.test(type)) return { topics: ['crons'], ids: str(m.processId) };
            return { topics: [] };
    }
}

/** The workspace (repo or project id) a server event belongs to, if it names one. */
export function workspaceOfServerMessage(message: { type: string }): string | undefined {
    const m = message as Message;
    const process = m.process as { workspaceId?: unknown } | undefined;
    const queue = m.queue as { repoId?: unknown } | undefined;
    for (const value of [m.workspaceId, process?.workspaceId, m.repoId, queue?.repoId]) {
        if (typeof value === 'string' && value) return value;
    }
    return undefined;
}

/** Signal the feed for one server event (see {@link signalsOfServerMessage}). */
export function signalServerMessage(feed: ChangeFeed, message: { type: string }, workspaceId = workspaceOfServerMessage(message)): void {
    const { topics, ids } = signalsOfServerMessage(message);
    for (const topic of topics) {
        if (ids && (topic === 'chats' || topic === 'notes' || topic === 'comments' || topic === 'canvases' || topic === 'ralph' || topic === 'crons' || topic === 'work_items')) {
            feed.notifyItems(topic, workspaceId, ids);
        } else {
            feed.notifyIn(workspaceId, topic);
        }
    }
}

export interface WatchPacing {
    /** Least time between two reads (the stream's old poll interval). */
    minIntervalMs: number;
    /** Most time between two reads even when nothing was signalled. */
    resyncMs: number;
    /** Most time to wait before returning, so the stream can send heartbeats. */
    idleMs: number;
}

/** Default safety resync for feed-driven watches. */
export const WATCH_RESYNC_MS = 60_000;

/**
 * State of one watch stream between reads: the topic version it last read
 * at and when. Call {@link WatchReads.read} right before each read.
 */
export class WatchReads {
    private seen = 0;
    private readAt = Date.now();

    constructor(
        private readonly feed: ChangeFeed | undefined,
        private readonly topic: ChangeTopic,
        private readonly pacing: WatchPacing,
    ) {
        this.seen = feed?.version(topic) ?? 0;
    }

    /** Note a read starting now; changes from here on trigger the next one. */
    read(): void {
        this.seen = this.feed?.version(this.topic) ?? 0;
        this.readAt = Date.now();
    }

    /**
     * Wait for the next read. Without a feed: the old fixed interval, always
     * true. With one: true once the topic changed (no sooner than
     * minIntervalMs after the last read) or the resync is due; false when it
     * returns for a heartbeat check or on abort.
     */
    async next(signal: AbortSignal): Promise<boolean> {
        let waited = false;
        while (!signal.aborted) {
            const step = watchStep({
                ...this.pacing,
                now: Date.now(),
                readAt: this.readAt,
                hasFeed: !!this.feed,
                moved: !!this.feed && this.feed.version(this.topic) > this.seen,
            });
            if (step.kind === 'read') return true;
            // One wait per call, so the stream can send a heartbeat in between.
            if (step.kind === 'wait' && waited) return false;
            if (step.kind === 'delay') await delay(step.ms, signal);
            else {
                waited = true;
                await this.feed!.wait(this.topic, this.seen, signal, step.ms);
            }
        }
        return false;
    }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        if (signal.aborted) return resolve();
        const timer = setTimeout(done, ms);
        function done() {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        }
        signal.addEventListener('abort', done, { once: true });
    });
}
