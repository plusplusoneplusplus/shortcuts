/**
 * Stops Copilot Autopilot from nudging a model that has nothing left to do.
 *
 * In Autopilot mode the Copilot runtime re-prompts the model ("continue") each
 * time a turn ends without `task_complete`, up to five times per request. A
 * thread that is legitimately waiting on someone (a sandbox approval, another
 * thread, a PR) has no way to make progress, so each nudge just produces the
 * same "Waiting for ..." line again, and each one re-sends the whole context
 * (a 200K-token conversation turned one reply into 1.2M input tokens).
 *
 * The guard watches one request's events. Once a continuation ends with no tool
 * call, the model was nudged and did no work, so further continuations are
 * switched off for the rest of the request. A nudge that leads to real work
 * (a tool call) keeps continuations on, so a model that stopped early still
 * gets pushed to finish. Continuations are switched back on at the start of
 * the session's next Autopilot request.
 */

/** The parts of a Copilot session the guard uses. */
export interface AutopilotGuardSession {
    sessionId: string;
    on(handler: (event: { type: string; data?: unknown }) => void): () => void;
    rpc?: {
        options?: {
            update?: (params: { autopilot?: { continuationEnabled?: boolean } }) => Promise<unknown>;
        };
    };
}

export interface AutopilotGuardLogger {
    debug(obj: Record<string, unknown>, msg: string): void;
}

/** Sessions whose continuations a guard switched off, keyed by session ID. */
const pausedSessions = new Set<string>();

function setContinuation(session: AutopilotGuardSession, enabled: boolean): Promise<boolean> {
    const update = session.rpc?.options?.update;
    if (typeof update !== 'function') return Promise.resolve(false);
    return update.call(session.rpc!.options, { autopilot: { continuationEnabled: enabled } })
        .then(() => true, () => false);
}

/**
 * Switches continuations back on when an earlier request on this session
 * switched them off. Call before sending an Autopilot request.
 */
export async function resumeAutopilotContinuation(
    session: AutopilotGuardSession,
    log?: AutopilotGuardLogger,
): Promise<void> {
    if (!pausedSessions.has(session.sessionId)) return;
    pausedSessions.delete(session.sessionId);
    const ok = await setContinuation(session, true);
    log?.debug({ ok }, 'Autopilot continuation re-enabled for new request');
}

/**
 * Watches one request and switches continuations off after a continuation that
 * made no tool call. Returns a detach function.
 */
export function attachAutopilotNoProgressGuard(
    session: AutopilotGuardSession,
    log?: AutopilotGuardLogger,
): () => void {
    let inContinuation = false;
    let continuationUsedTools = false;
    let stopped = false;
    let continuations = 0;

    const stop = (reason: string) => {
        if (stopped) return;
        stopped = true;
        pausedSessions.add(session.sessionId);
        void setContinuation(session, false).then(ok => {
            log?.debug({ ok, reason, continuations }, 'Autopilot continuation stopped: nudged turn made no progress');
        });
    };

    const unsubscribe = session.on(event => {
        const data = (event.data ?? {}) as Record<string, unknown>;
        // Sub-agent events say nothing about whether the root agent progressed.
        if (data.parentToolCallId !== undefined && data.parentToolCallId !== null) {
            if (event.type === 'tool.execution_start') continuationUsedTools = true;
            return;
        }
        switch (event.type) {
            case 'user.message':
                if (data.isAutopilotContinuation === true) {
                    // A second nudge right after one that did nothing.
                    if (inContinuation && !continuationUsedTools) stop('repeat-continuation');
                    inContinuation = true;
                    continuations++;
                } else {
                    inContinuation = false;
                }
                continuationUsedTools = false;
                break;
            case 'tool.execution_start':
                continuationUsedTools = true;
                break;
            case 'assistant.message': {
                const requests = data.toolRequests;
                const hasToolRequests = Array.isArray(requests) && requests.length > 0;
                if (hasToolRequests) continuationUsedTools = true;
                else if (inContinuation && !continuationUsedTools) stop('text-only-continuation');
                break;
            }
        }
    });
    return unsubscribe;
}

/** Test hook: forget which sessions were paused. */
export function resetAutopilotGuardStateForTests(): void {
    pausedSessions.clear();
}
