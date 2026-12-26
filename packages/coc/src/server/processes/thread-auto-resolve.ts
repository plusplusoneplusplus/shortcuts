/**
 * Project threads that resolve themselves, as Claude app threads do.
 *
 * A thread whose work is done (a simple fix or change, nothing left for the
 * user) calls `set_thread_resolved`. That only records a request: the thread
 * is resolved by coc-server (`rust/server/src/services/thread_resolves.rs`)
 * once its turn has ended, no question or decision card waits on the user, and every pull request bound
 * to it has merged. A thread with open PRs therefore stays Idle until they
 * merge, then leaves the Threads list by itself. A PR closed without merging
 * (and none merged), a failed or stopped run, the user's own message, or a
 * manual Resolve / Reopen drops the request, and the thread stays as it is.
 *
 * Threads where follow-ups may come (a design or doc under review, open
 * questions, an unfinished multi-PR plan) don't call it and stay Idle.
 *
 * coc-native keeps the requests beside the processes, so they survive
 * restarts.
 */

import { llmToolDefinition, ThreadResolveRequests, type NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { defineTool, servedByCocServer, type Tool } from '../../agents';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { callNativeTool } from '../llm-tools/native-tool';

export const SET_THREAD_RESOLVED_TOOL_NAME = 'set_thread_resolved';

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
    const context = () => ({ processId: deps.processId, ownThread: true });
    const tool = defineTool<SetThreadResolvedArgs>(SET_THREAD_RESOLVED_TOOL_NAME, {
        ...llmToolDefinition(SET_THREAD_RESOLVED_TOOL_NAME, { ownThread: true }),
        handler: async (args): Promise<{ resolved: 'pending' | 'cancelled'; note: string } | { error: string }> => {
            const requests = requestsOf(deps.store);
            if (!requests) return { error: 'Resolving is unavailable on this server.' };
            return callNativeTool(SET_THREAD_RESOLVED_TOOL_NAME, args ?? {}, {
                context, now: deps.now,
                host: {
                    'thread.requestResolve': at => requests.request(deps.processId, at),
                    'thread.dropResolve': () => requests.cancel(deps.processId),
                },
            });
        },
    });
    return servedByCocServer(tool, { context, host: () => ({}) });
}
