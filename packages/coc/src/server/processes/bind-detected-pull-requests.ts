/**
 * bindDetectedPullRequestsForProcess — server-side backstop that records the
 * pull request a chat created once that chat finishes.
 *
 * The dashboard detects a PR in the loaded turns and POSTs a binding, but that
 * only happens while a human has the chat open. A chat that runs as a queued
 * background task, opens a PR, and is never opened stays unbound forever. This
 * pass runs the *same* detector over the finished conversation and upserts the
 * binding, so the association exists regardless of who was watching.
 *
 * Deliberately best-effort: every failure is swallowed and logged at debug. A
 * task must never fail because its PR could not be recorded.
 */

import { isRepoGroupWorkspaceId, resolveRepoGroupMembers } from '../workspaces/repo-group-workspace';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import {
    getLogger,
    LogCategory,
} from '@plusplusoneplusplus/coc-core';
import { type ConversationTurn, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import {
    collectToolCallsFromTurns,
    detectPullRequestsInToolGroup,
    syntheticRemoteUrlForDetectedPr,
} from '@plusplusoneplusplus/coc-shared/git/pull-request-detection';
import { resolveWorkspaceRemoteUrl, resolveWorkspaceOriginId } from '../repos/origin-scope';
import { PullRequestChatBindingStore } from './pull-request-chat-binding-store';
import { bareTaskIdForProcess } from './record-pull-request-binding';

const logger = getLogger();

/**
 * The slice of `ProcessStore` this pass needs. `getDatabase` and
 * `getConversationTurns` are optional so narrow test doubles can omit them; an
 * absent method is a clean no-op.
 */
export interface PrBindingProcessStore {
    getDatabase?(): NativeDatabase;
    getConversationTurns?(processId: string): Promise<ConversationTurn[]>;
    getWorkspaces(): Promise<WorkspaceInfo[]>;
    updateWorkspace?(id: string, updates: Partial<Omit<WorkspaceInfo, 'id'>>): Promise<WorkspaceInfo | undefined>;
}

export { bareTaskIdForProcess };

/**
 * Detects the pull requests created in `processId`'s conversation and upserts a
 * binding for each one that belongs to the chat's repo or a live group member.
 *
 * Idempotent: `bind()` is an `INSERT OR REPLACE`, so re-running after a
 * follow-up turn rewrites the same row rather than adding one.
 *
 * @returns the PR ids bound (empty when nothing was detected or the pass bailed).
 */
export async function bindDetectedPullRequestsForProcess(
    store: PrBindingProcessStore,
    processId: string,
    workspaceId: string | undefined,
    dataDir?: string,
): Promise<string[]> {
    return (await bindDetectedPullRequestTargetsForProcess(store, processId, workspaceId, dataDir)).map(target => target.prId);
}

/** {@link bindDetectedPullRequestsForProcess}, returning each bound PR with its origin. */
export async function bindDetectedPullRequestTargetsForProcess(
    store: PrBindingProcessStore,
    processId: string,
    workspaceId: string | undefined,
    dataDir?: string,
): Promise<Array<{ originId: string; prId: string }>> {
    try {
        if (!workspaceId) return [];

        const db = store.getDatabase?.();
        if (!db) return [];

        const turns = await store.getConversationTurns?.(processId);
        if (!turns || turns.length === 0) return [];

        const toolCalls = collectToolCallsFromTurns(turns);
        if (toolCalls.length === 0) return [];

        const workspaces = await store.getWorkspaces();
        const workspace = workspaces.find(ws => ws.id === workspaceId);
        if (!workspace) return [];
        const members = isRepoGroupWorkspaceId(workspaceId)
            ? (dataDir ? await resolveRepoGroupMembers(dataDir, store, workspaceId, { strict: true }) : [])
            : [{ workspaceId, stale: false }];
        const taskId = bareTaskIdForProcess(processId);
        const bindingStore = new PullRequestChatBindingStore(db);
        const bound: Array<{ originId: string; prId: string }> = [];
        const seen = new Set<string>();
        for (const member of members) {
            if (member.stale) continue;
            const repo = workspaces.find(ws => ws.id === member.workspaceId);
            if (!repo) continue;
            const remoteUrl = await resolveWorkspaceRemoteUrl(repo, store);
            if (!remoteUrl) continue;
            const originId = await resolveWorkspaceOriginId({ id: repo.id, remoteUrl, rootPath: repo.rootPath });
            for (const pr of detectPullRequestsInToolGroup(toolCalls, { remoteUrl })) {
                const prRemoteUrl = syntheticRemoteUrlForDetectedPr(pr);
                if (!prRemoteUrl || resolveCanonicalOriginId({ workspaceId: repo.id, remoteUrl: prRemoteUrl }) !== originId) continue;
                const prId = String(pr.number);
                const key = `${originId}:${prId}`;
                if (seen.has(key)) continue;
                seen.add(key);
                bindingStore.bind(originId, prId, taskId);
                bound.push({ originId, prId });
            }
        }

        if (bound.length > 0) {
            logger.debug(
                LogCategory.AI,
                `[PrChatBinding] Bound PR(s) ${bound.map(target => target.prId).join(', ')} to ${taskId} for workspace ${workspaceId}`,
            );
        }
        return bound;
    } catch (err) {
        logger.debug(
            LogCategory.AI,
            `[PrChatBinding] Skipped PR binding for ${processId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return [];
    }
}
