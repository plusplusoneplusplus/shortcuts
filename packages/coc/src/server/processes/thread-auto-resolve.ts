/**
 * Project threads that resolve themselves, as Claude app threads do.
 *
 * A thread whose work is done (a simple fix or change, nothing left for the
 * user) calls `set_thread_resolved`. That only records a request: the thread
 * is resolved by {@link resolveRequestedThreads} once its turn has ended, no
 * question or decision card waits on the user, and every pull request bound
 * to it has merged. A thread with open PRs therefore stays Idle until they
 * merge, then leaves the Threads list by itself. A PR closed without merging
 * (and none merged), a failed or stopped run, the user's own message, or a
 * manual Resolve / Reopen drops the request, and the thread stays as it is.
 *
 * Threads where follow-ups may come (a design or doc under review, open
 * questions, an unfinished multi-PR plan) don't call it and stay Idle.
 *
 * Requests live in `thread_resolve_requests` beside the processes, so they
 * survive restarts.
 */

import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { defineTool, type Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import { PullRequestState, type PullRequest } from '@plusplusoneplusplus/coc-api';
import { getProcessInfo, type AIProcess, type ProcessStore } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { openAskUserCount } from '../llm-tools/ask-user-resume';

export const SET_THREAD_RESOLVED_TOOL_NAME = 'set_thread_resolved';

/** A request older than this is dropped (its PRs never settled). */
export const THREAD_RESOLVE_REQUEST_MAX_AGE_MS = 14 * 86_400_000;
/**
 * How long after a turn ends before it may resolve: PRs a turn opened are
 * bound to it as the turn finishes, and must be seen before it resolves.
 */
export const THREAD_RESOLVE_SETTLE_MS = 30_000;
/** How often the background job looks at pending requests. */
export const THREAD_RESOLVE_POLL_MS = 60_000;

/** How project threads are told to use the tool. */
export const THREAD_RESOLVE_GUIDANCE = 'Resolving: when your work is finished and nothing is left for the user or you, '
    + `call \`${SET_THREAD_RESOLVED_TOOL_NAME}\` (for a simple fix or change, right after you open or merge its PR). `
    + 'The thread then resolves once this turn ends and all its PRs have merged. '
    + 'Do not call it when follow-ups may come: a design, doc or artifact the user still has to review, open questions, '
    + `or a plan with more PRs to come. If new work arrives after you called it, call it again with resolved: false.`;

const requestStores = new WeakMap<NativeDatabase, ThreadResolveRequests>();

/** Pending `set_thread_resolved` requests, keyed by process id. */
export class ThreadResolveRequests {
    private constructor(private readonly db: NativeDatabase) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS thread_resolve_requests (
                process_id TEXT PRIMARY KEY,
                requested_at TEXT NOT NULL
            )
        `);
    }

    /** The requests table of `store`'s database, or undefined when it has none. */
    static of(store: Partial<Pick<ProcessStore, 'getDatabase'>>): ThreadResolveRequests | undefined {
        const db = store.getDatabase?.();
        if (!db) return undefined;
        let requests = requestStores.get(db);
        if (!requests) {
            requests = new ThreadResolveRequests(db);
            requestStores.set(db, requests);
        }
        return requests;
    }

    request(processId: string, at: string): void {
        this.db.prepare('INSERT OR REPLACE INTO thread_resolve_requests (process_id, requested_at) VALUES (?, ?)').run(processId, at);
    }

    /** Drop a request; true when there was one. */
    cancel(processId: string): boolean {
        const had = this.has(processId);
        if (had) this.db.prepare('DELETE FROM thread_resolve_requests WHERE process_id = ?').run(processId);
        return had;
    }

    has(processId: string): boolean {
        return !!this.db.prepare('SELECT 1 AS hit FROM thread_resolve_requests WHERE process_id = ?').get(processId);
    }

    list(): Array<{ processId: string; requestedAt: string }> {
        return (this.db.prepare('SELECT process_id, requested_at FROM thread_resolve_requests ORDER BY requested_at').all() as Array<{ process_id: string; requested_at: string }>)
            .map(row => ({ processId: row.process_id, requestedAt: row.requested_at }));
    }
}

/** Drop `processId`'s pending request, if any. Never throws. */
export function cancelThreadResolveRequest(store: Partial<Pick<ProcessStore, 'getDatabase'>>, processId: string): void {
    try {
        ThreadResolveRequests.of(store)?.cancel(processId);
    } catch {
        // No database, or no table yet: nothing to cancel.
    }
}

export interface SetThreadResolvedArgs {
    resolved?: boolean;
}

/** `set_thread_resolved` for a project thread: resolves itself (see the file comment). */
export function createSetThreadResolvedTool(deps: {
    processId: string;
    store: Partial<Pick<ProcessStore, 'getDatabase'>>;
    now?: () => Date;
}): Tool<SetThreadResolvedArgs> {
    return defineTool<SetThreadResolvedArgs>(SET_THREAD_RESOLVED_TOOL_NAME, {
        description: 'Resolve this thread when its work is finished and nothing is left for the user: it leaves the project\'s open threads. '
            + 'It resolves after this turn ends, once all of its pull requests have merged (a PR closed without merging keeps it open). '
            + 'resolved: false cancels a request made earlier.',
        parameters: {
            type: 'object',
            properties: {
                resolved: { type: 'boolean', description: 'true (default) to resolve, false to cancel an earlier request.' },
            },
        },
        handler: async (args): Promise<{ resolved: 'pending' | 'cancelled'; note: string } | { error: string }> => {
            const requests = ThreadResolveRequests.of(deps.store);
            if (!requests) return { error: 'Resolving is unavailable on this server.' };
            if (args?.resolved === false) {
                requests.cancel(deps.processId);
                return { resolved: 'cancelled', note: 'This thread stays open.' };
            }
            requests.request(deps.processId, (deps.now?.() ?? new Date()).toISOString());
            return { resolved: 'pending', note: 'This thread resolves when this turn ends and all its PRs have merged.' };
        },
    });
}

export interface ResolveRequestedThreadsDeps {
    store: Pick<ProcessStore, 'getProcess' | 'updateProcess'> & Partial<Pick<ProcessStore, 'getProcessInfo' | 'getDatabase'>>;
    /** The chat's bound PRs with fresh states (see ChatPullRequests.current). */
    pullRequests(chatId: string): Promise<PullRequest[]>;
    now?: () => number;
}

type Verdict = 'resolve' | 'wait' | 'drop';

function verdictFor(proc: AIProcess | undefined, requestedAt: string, now: number): Verdict | 'prs' {
    if (!proc) return 'drop';
    if (now - Date.parse(requestedAt) > THREAD_RESOLVE_REQUEST_MAX_AGE_MS) return 'drop';
    if (proc.status === 'failed' || proc.status === 'cancelled') return 'drop';
    if (proc.status !== 'completed') return 'wait';
    if (openAskUserCount(proc) > 0 || proc.decisions?.some(d => d.state === 'open')) return 'wait';
    const ended = proc.endTime ? new Date(proc.endTime).getTime() : NaN;
    if (!Number.isFinite(ended) || now - ended < THREAD_RESOLVE_SETTLE_MS) return 'wait';
    return 'prs';
}

function prVerdict(prs: readonly PullRequest[]): Verdict {
    if (prs.some(pr => pr.state !== PullRequestState.MERGED && pr.state !== PullRequestState.CLOSED)) return 'wait';
    if (prs.length > 0 && !prs.some(pr => pr.state === PullRequestState.MERGED)) return 'drop';
    return 'resolve';
}

/**
 * Resolve the threads whose requests are due; drop those that can't be.
 * Returns how many threads were resolved. Never throws.
 */
export async function resolveRequestedThreads(deps: ResolveRequestedThreadsDeps): Promise<number> {
    let requests: ThreadResolveRequests | undefined;
    try {
        requests = ThreadResolveRequests.of(deps.store);
    } catch {
        return 0;
    }
    if (!requests) return 0;
    const now = deps.now ?? Date.now;
    let resolved = 0;
    for (const { processId, requestedAt } of requests.list()) {
        try {
            const proc = await getProcessInfo(deps.store, processId);
            let verdict = verdictFor(proc, requestedAt, now());
            if (verdict === 'prs') verdict = prVerdict(await deps.pullRequests(processId));
            if (verdict === 'wait') continue;
            // The user may have answered, reopened or resolved while the PRs were read.
            if (!requests.cancel(processId) || verdict === 'drop' || !proc) continue;
            const threadResolution = { resolved: true, at: new Date(now()).toISOString() };
            await deps.store.updateProcess(processId, { metadata: { ...(proc.metadata ?? {}), threadResolution } as AIProcess['metadata'] });
            resolved += 1;
            getLogger().info(LogCategory.AI, `[ThreadAutoResolve] Resolved ${processId}`);
        } catch (err) {
            getLogger().debug(LogCategory.AI, `[ThreadAutoResolve] ${processId}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return resolved;
}
