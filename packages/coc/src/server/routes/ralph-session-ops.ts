/**
 * Ralph session journal reads behind AutomationService (GetAutomation and
 * ListAutomations ralph on Ralph sessions): the per-session record (`session.json`) plus the parsed
 * `progress.md` sections and raw session-folder files.
 */

import { RalphOpError } from '../ralph/ralph-op-error';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import { findInFlightRalphTask, recoverIterationPaths } from './ralph-route-utils';

export interface RalphSessionRouteContext {
    /** Repo-scoped data root (`~/.coc` or override). */
    dataDir: string;
    /** Optional process store used to recover transient Resume AI defaults. */
    store?: ProcessStore;
    /** Queue router used to detect whether a Ralph task is still in flight. */
    bridge: MultiRepoQueueRouter;
}

export function createRalphSessionReadOps(ctx: RalphSessionRouteContext) {
    const { dataDir, store: processStore, bridge } = ctx;

    /** Ralph sessions in a repo waiting for the user's answer. */
    const countAwaitingInput = async (workspaceId: string): Promise<number> => {
        const sessionStore = new RalphSessionStore({ dataDir });
        const ids = await sessionStore.listSessionIds(workspaceId);
        const records = await Promise.all(ids.map(id => sessionStore.readSessionRecord(workspaceId, id)));
        return records.filter(record => record?.phase === 'awaiting-input').length;
    };

    /** The session record, parsed progress sections, session files and live-task flag. */
    const getSession = async (workspaceId: string, sessionId: string): Promise<any> => {
        const store = new RalphSessionStore({ dataDir });

        const record = await store.readSessionRecord(workspaceId, sessionId);
        if (!record) {
            throw new RalphOpError(404, 'Ralph session not found');
        }

        const progressMd = await store.readProgress(workspaceId, sessionId);
        const sections = progressMd ? RalphSessionStore.parseProgressSections(progressMd) : [];
        const files = await store.readSessionFiles(workspaceId, sessionId);
        const resumeDefaults = processStore
            ? compactResumeDefaults(await recoverIterationPaths(record, processStore, workspaceId))
            : undefined;
        // Authoritative "is the loop actually live" signal. The session
        // record alone cannot tell a healthy in-progress session from one
        // wedged in phase=executing, because iterations are only persisted
        // on completion. The SPA gates the stuck-session Resume control on it.
        const hasInFlightTask = !!findInFlightRalphTask(bridge, sessionId);

        return {
            record,
            sections,
            files,
            hasInFlightTask,
            ...(resumeDefaults ? { resumeDefaults } : {}),
        };
    };

    return { countAwaitingInput, getSession };
}

function compactResumeDefaults(recovered: Awaited<ReturnType<typeof recoverIterationPaths>>) {
    const result = {
        ...(recovered.provider ? { provider: recovered.provider } : {}),
        ...(recovered.model ? { model: recovered.model } : {}),
        ...(recovered.reasoningEffort ? { reasoningEffort: recovered.reasoningEffort } : {}),
    };
    return Object.keys(result).length > 0 ? result : undefined;
}
