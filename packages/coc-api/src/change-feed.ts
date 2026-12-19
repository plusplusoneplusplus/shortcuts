/**
 * Change signals for live lists. A feed counts changes per topic; the
 * EventService `changes` target (`watchChanges`) sends them to clients, and
 * the chats and projects subscriptions of EventService.Watch wait on it
 * instead of re-listing on a timer. The real server feeds it from its stores
 * and watchers, the mock from its store events. The topics are documented on
 * `ChangesRequest` in event.proto.
 */

import type { ChangedSchema, ChangesRequest } from './gen/coc/v1/event_pb';
import type { MessageInitShape } from '@bufbuild/protobuf';

export const CHANGE_TOPICS = [
    'chats', 'projects', 'repos', 'sandboxes', 'servers', 'queue', 'tasks', 'notes', 'schedules',
    'work_items', 'ralph', 'crons', 'git', 'comments', 'canvases', 'config',
] as const;

export type ChangeTopic = typeof CHANGE_TOPICS[number];

/** Hears a signal: its workspace (undefined = any) and the items it names (undefined = none named). */
export type ChangeListener = (topic: ChangeTopic, workspaceId: string | undefined, ids?: readonly string[]) => void;

export interface ChangeFeed {
    /** Bumped on every change of the topic. */
    version(topic: ChangeTopic): number;
    /** Signal a change of the topics, in no particular workspace. */
    notify(...topics: ChangeTopic[]): void;
    /** Signal a change of the topics in one workspace (repo or project id). */
    notifyIn(workspaceId: string | undefined, ...topics: ChangeTopic[]): void;
    /** Signal a change of these items (chat ids, file paths...; see ChangesRequest) of one topic. */
    notifyItems(topic: ChangeTopic, workspaceId: string | undefined, ids: readonly string[]): void;
    /** Hear every signal as it happens. Returns an unsubscribe function. */
    listen(listener: ChangeListener): () => void;
    /**
     * Resolves true once the topic's version passes `since` (at once if it
     * already has), false after `timeoutMs` or on abort.
     */
    wait(topic: ChangeTopic, since: number, signal: AbortSignal, timeoutMs: number): Promise<boolean>;
}

export class ServerChangeFeed implements ChangeFeed {
    private readonly versions = new Map<ChangeTopic, number>();
    private readonly waiters = new Map<ChangeTopic, Set<() => void>>();
    private readonly listeners = new Set<ChangeListener>();

    version(topic: ChangeTopic): number {
        return this.versions.get(topic) ?? 0;
    }

    listen(listener: ChangeListener): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    notify(...topics: ChangeTopic[]): void {
        this.notifyIn(undefined, ...topics);
    }

    notifyIn(workspaceId: string | undefined, ...topics: ChangeTopic[]): void {
        for (const topic of topics) this.signal(topic, workspaceId, undefined);
    }

    notifyItems(topic: ChangeTopic, workspaceId: string | undefined, ids: readonly string[]): void {
        this.signal(topic, workspaceId, ids.length > 0 ? ids : undefined);
    }

    private signal(topic: ChangeTopic, workspaceId: string | undefined, ids: readonly string[] | undefined): void {
        this.versions.set(topic, this.version(topic) + 1);
        for (const listener of [...this.listeners]) listener(topic, workspaceId, ids);
        const waiting = this.waiters.get(topic);
        if (!waiting) return;
        this.waiters.delete(topic);
        for (const wake of waiting) wake();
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

/** RPC names that only read; every other unary method counts as a write. */
// reportActiveRepo only records which repo a dashboard has open.
const READ_METHOD = /^(get|list|search|watch|preview|resolve|read|count|check|report)/;

/**
 * `impl` with every unary write RPC (by name, see {@link READ_METHOD}) signalling
 * `topics` once it succeeds. Chat pins, folders, read state and PR bindings live
 * outside the process store, so their writes reach no process broadcast.
 * Streaming methods are left as they are.
 */
export function notifyOnWrites<T extends object>(impl: T, feed: ChangeFeed | undefined, topics: ChangeTopic[]): T {
    if (!feed) return impl;
    const wrapped: Record<string, unknown> = { ...(impl as Record<string, unknown>) };
    for (const [name, method] of Object.entries(impl)) {
        if (typeof method !== 'function' || READ_METHOD.test(name)) continue;
        if (Object.prototype.toString.call(method) === '[object AsyncGeneratorFunction]') continue;
        wrapped[name] = async (...args: unknown[]) => {
            const result = await (method as (...a: unknown[]) => unknown).apply(impl, args);
            feed.notify(...topics);
            return result;
        };
    }
    return wrapped as T;
}

/**
 * A changes subscription's bookkeeping: the pending scope per topic index (a
 * signal naming no workspace, or no items, widens it to "any", reported as
 * empty) and which topics moved. The real server passes coc-native's
 * Verus-proved one (`createChangeScopes`, `changedFeedTopics`); the default
 * below is the TypeScript reference the mock uses.
 */
export interface ChangeCursor {
    scopes(topics: number): {
        record(topic: number, workspaceId: string | undefined, ids: readonly string[] | undefined): void;
        take(topic: number): { workspaceIds: string[]; ids: string[] };
    };
    changedTopics(seen: readonly number[], versions: readonly number[]): number[];
}

export const typescriptChangeCursor: ChangeCursor = {
    scopes(topics) {
        // Per topic: the workspaces and items changed since the last take, each null once any change named none.
        const empty = () => ({ workspaces: new Set<string>() as Set<string> | null, ids: new Set<string>() as Set<string> | null });
        const pending = Array.from({ length: topics }, empty);
        return {
            record(topic, workspaceId, ids) {
                const scope = pending[topic];
                if (!scope) return;
                scope.workspaces = workspaceId === undefined || scope.workspaces === null ? null : scope.workspaces.add(workspaceId);
                scope.ids = ids === undefined || ids.length === 0 || scope.ids === null ? null : new Set([...scope.ids, ...ids]);
            },
            take(topic) {
                const scope = pending[topic];
                if (!scope) return { workspaceIds: [], ids: [] };
                pending[topic] = empty();
                return { workspaceIds: scope.workspaces ? [...scope.workspaces] : [], ids: scope.ids ? [...scope.ids] : [] };
            },
        };
    },
    changedTopics(seen, versions) {
        const out: number[] = [];
        for (let i = 0; i < Math.min(seen.length, versions.length); i++) if (seen[i] !== versions[i]) out.push(i);
        return out;
    },
};

/** Least time between two signals of one topic on a changes subscription. */
export const CHANGES_MIN_INTERVAL_MS = 1_000;

type ChangesEvent = { event: { case: 'synced'; value: true } | { case: 'changed'; value: MessageInitShape<typeof ChangedSchema> } };

/**
 * The EventService `changes` target over a feed: synced once listening, then
 * one `changed` per topic that moved, each topic at most once per
 * `minIntervalMs`, naming the workspaces and items that changed since the
 * last one (none when a change named no workspace, or no items). Unknown
 * topic names are ignored; none = every topic.
 */
export async function* watchChanges(
    feed: ChangeFeed,
    req: Pick<ChangesRequest, 'topics'>,
    signal: AbortSignal,
    minIntervalMs = CHANGES_MIN_INTERVAL_MS,
    cursor: ChangeCursor = typescriptChangeCursor,
): AsyncGenerator<ChangesEvent> {
    const asked = req.topics.filter((t): t is ChangeTopic => (CHANGE_TOPICS as readonly string[]).includes(t));
    const topics = req.topics.length === 0 ? [...CHANGE_TOPICS] : [...new Set(asked)];
    if (topics.length === 0) return;
    const seen = topics.map(t => feed.version(t));
    const scopes = cursor.scopes(topics.length);
    const unlisten = feed.listen((topic, workspaceId, ids) => {
        const index = topics.indexOf(topic);
        if (index >= 0) scopes.record(index, workspaceId, ids);
    });
    try {
        yield { event: { case: 'synced', value: true } };
        while (!signal.aborted) {
            const round = new AbortController();
            const stop = () => round.abort();
            signal.addEventListener('abort', stop, { once: true });
            try {
                await Promise.race(topics.map((t, i) => feed.wait(t, seen[i], round.signal, 60_000)));
            } finally {
                round.abort();
                signal.removeEventListener('abort', stop);
            }
            if (signal.aborted) return;
            const versions = topics.map(t => feed.version(t));
            const changed = cursor.changedTopics(seen, versions);
            for (const index of changed) {
                seen[index] = versions[index];
                const { workspaceIds, ids } = scopes.take(index);
                yield { event: { case: 'changed', value: { topic: topics[index], workspaceIds, ids } } };
            }
            if (changed.length > 0) await delay(minIntervalMs, signal);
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
