/**
 * Change signals for live lists. A feed counts changes per topic; the
 * EventService `changes` target (`watchChanges`) and the server's own
 * The chats and projects subscriptions of EventService.Watch wait on it instead of re-listing on a timer.
 * The real server feeds it from its process and topology broadcasts, the mock
 * from its store events.
 */

import type { ChangedSchema, ChangesRequest } from './gen/coc/v1/event_pb';
import type { MessageInitShape } from '@bufbuild/protobuf';

export type ChangeTopic = 'chats' | 'projects' | 'sandboxes' | 'servers';

export const CHANGE_TOPICS: readonly ChangeTopic[] = ['chats', 'projects', 'sandboxes', 'servers'];

export interface ChangeFeed {
    /** Bumped on every change of the topic. */
    version(topic: ChangeTopic): number;
    /** Signal a change of the topics, in no particular workspace. */
    notify(...topics: ChangeTopic[]): void;
    /** Signal a change of the topics in one workspace (repo or project id). */
    notifyIn(workspaceId: string | undefined, ...topics: ChangeTopic[]): void;
    /** Hear every signal as it happens, with its workspace (undefined = any). Returns an unsubscribe function. */
    listen(listener: (topic: ChangeTopic, workspaceId: string | undefined) => void): () => void;
    /**
     * Resolves true once the topic's version passes `since` (at once if it
     * already has), false after `timeoutMs` or on abort.
     */
    wait(topic: ChangeTopic, since: number, signal: AbortSignal, timeoutMs: number): Promise<boolean>;
}

export class ServerChangeFeed implements ChangeFeed {
    private readonly versions = new Map<ChangeTopic, number>();
    private readonly waiters = new Map<ChangeTopic, Set<() => void>>();
    private readonly listeners = new Set<(topic: ChangeTopic, workspaceId: string | undefined) => void>();

    version(topic: ChangeTopic): number {
        return this.versions.get(topic) ?? 0;
    }

    listen(listener: (topic: ChangeTopic, workspaceId: string | undefined) => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    notify(...topics: ChangeTopic[]): void {
        this.notifyIn(undefined, ...topics);
    }

    notifyIn(workspaceId: string | undefined, ...topics: ChangeTopic[]): void {
        for (const topic of topics) {
            this.versions.set(topic, this.version(topic) + 1);
            for (const listener of [...this.listeners]) listener(topic, workspaceId);
            const waiting = this.waiters.get(topic);
            if (!waiting) continue;
            this.waiters.delete(topic);
            for (const wake of waiting) wake();
        }
    }

    wait(topic: ChangeTopic, since: number, signal: AbortSignal, timeoutMs: number): Promise<boolean> {
        if (this.version(topic) > since) return Promise.resolve(true);
        if (signal.aborted) return Promise.resolve(false);
        return new Promise(resolve => {
            let set = this.waiters.get(topic);
            if (!set) {
                set = new Set();
                this.waiters.set(topic, set);
            }
            const waiting = set;
            const finish = (changed: boolean) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                waiting.delete(wake);
                resolve(changed);
            };
            const wake = () => finish(true);
            const onAbort = () => finish(false);
            const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
            (timer as { unref?: () => void }).unref?.();
            waiting.add(wake);
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }
}

/** Least time between two signals of one topic on a changes subscription. */
export const CHANGES_MIN_INTERVAL_MS = 1_000;

type ChangesEvent = { event: { case: 'synced'; value: true } | { case: 'changed'; value: MessageInitShape<typeof ChangedSchema> } };

/**
 * The EventService `changes` target over a feed: synced once listening, then
 * one `changed` per topic that moved, each topic at most once per
 * `minIntervalMs`, naming the workspaces that changed since the last one
 * (none when a change named no workspace). Unknown topic names are ignored;
 * none = every topic.
 */
export async function* watchChanges(
    feed: ChangeFeed,
    req: Pick<ChangesRequest, 'topics'>,
    signal: AbortSignal,
    minIntervalMs = CHANGES_MIN_INTERVAL_MS,
): AsyncGenerator<ChangesEvent> {
    const asked = req.topics.filter((t): t is ChangeTopic => (CHANGE_TOPICS as readonly string[]).includes(t));
    const topics = req.topics.length === 0 ? [...CHANGE_TOPICS] : [...new Set(asked)];
    if (topics.length === 0) return;
    const seen = new Map(topics.map(t => [t, feed.version(t)]));
    // Per topic: the workspaces changed since the last signal, or null once any change named none.
    const scopes = new Map<ChangeTopic, Set<string> | null>();
    const unlisten = feed.listen((topic, workspaceId) => {
        if (!topics.includes(topic)) return;
        const scope = scopes.has(topic) ? scopes.get(topic)! : new Set<string>();
        scopes.set(topic, workspaceId === undefined || scope === null ? null : scope.add(workspaceId));
    });
    try {
        yield { event: { case: 'synced', value: true } };
        while (!signal.aborted) {
            const round = new AbortController();
            const stop = () => round.abort();
            signal.addEventListener('abort', stop, { once: true });
            try {
                await Promise.race(topics.map(t => feed.wait(t, seen.get(t) ?? 0, round.signal, 60_000)));
            } finally {
                round.abort();
                signal.removeEventListener('abort', stop);
            }
            if (signal.aborted) return;
            let sent = false;
            for (const topic of topics) {
                const version = feed.version(topic);
                if (version === seen.get(topic)) continue;
                seen.set(topic, version);
                const scope = scopes.get(topic);
                scopes.delete(topic);
                sent = true;
                yield { event: { case: 'changed', value: { topic, workspaceIds: scope ? [...scope] : [] } } };
            }
            if (sent) await delay(minIntervalMs, signal);
        }
    } finally {
        unlisten();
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
