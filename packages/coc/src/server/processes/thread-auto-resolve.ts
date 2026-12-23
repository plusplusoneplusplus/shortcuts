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
 * coc-native keeps the requests beside the processes, so they survive
 * restarts, and decides what happens to each.
 */

import { pullRequestResolveVerdict, threadResolveVerdict, ThreadResolveRequests, type NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { defineTool, type Tool } from '../../agents';
import { PullRequestState, type PullRequest } from '@plusplusoneplusplus/coc-api';
import { getProcessInfo, type AIProcess, type ProcessStore } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { openAskUserCount } from '../llm-tools/ask-user-resume';

export const SET_THREAD_RESOLVED_TOOL_NAME = 'set_thread_resolved';

/** How often the background job looks at pending requests. */
export const THREAD_RESOLVE_POLL_MS = 60_000;

/** How project threads are told to use the tool. */
export const THREAD_RESOLVE_GUIDANCE = 'Resolving: when your work is finished and nothing is left for the user or you, '
    + `call \`${SET_THREAD_RESOLVED_TOOL_NAME}\` (for a simple fix or change, right after you open or merge its PR). `
    + 'The thread then resolves once this turn ends and all its PRs have merged. '
    + 'Do not call it when follow-ups may come: a design, doc or artifact the user still has to review, open questions, '
    + `or a plan with more PRs to come. If new work arrives after you called it, call it again with resolved: false.`;

const requestStores = new WeakMap<NativeDatabase, ThreadResolveRequests>();

/** The pending requests of `store`'s database, or undefined when it has none. */
function requestsOf(store: Partial<Pick<ProcessStore, 'getDatabase'>>): ThreadResolveRequests | undefined {
    const db = store.getDatabase?.();
    if (!db) return undefined;
    let requests = requestStores.get(db);
    if (!requests) requestStores.set(db, requests = new ThreadResolveRequests(db));
    return requests;
}

/** Drop `processId`'s pending request, if any. Never throws. */
export function cancelThreadResolveRequest(store: Partial<Pick<ProcessStore, 'getDatabase'>>, processId: string): void {
    try {
        requestsOf(store)?.cancel(processId);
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
            const requests = requestsOf(deps.store);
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

function prState(pr: PullRequest): 'open' | 'merged' | 'closed' {
    return pr.state === PullRequestState.MERGED ? 'merged' : pr.state === PullRequestState.CLOSED ? 'closed' : 'open';
}

/**
 * Resolve the threads whose requests are due; drop those that can't be.
 * Returns how many threads were resolved. Never throws.
 */
export async function resolveRequestedThreads(deps: ResolveRequestedThreadsDeps): Promise<number> {
    let requests: ThreadResolveRequests | undefined;
    try {
        requests = requestsOf(deps.store);
    } catch {
        return 0;
    }
    if (!requests) return 0;
    const now = deps.now ?? Date.now;
    let resolved = 0;
    for (const { processId, requestedAt } of requests.list()) {
        try {
            const proc = await getProcessInfo(deps.store, processId);
            let verdict = threadResolveVerdict({
                status: proc?.status,
                needsUser: !!proc && (openAskUserCount(proc) > 0 || !!proc.decisions?.some(d => d.state === 'open')),
                endedAt: proc?.endTime ? new Date(proc.endTime) : undefined,
                requestedAt,
                now: now(),
            });
            if (verdict === 'pullRequests') verdict = pullRequestResolveVerdict((await deps.pullRequests(processId)).map(prState));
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
