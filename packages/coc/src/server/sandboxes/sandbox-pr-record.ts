/**
 * Records the pull requests a sandbox chat opened on the sandbox itself.
 *
 * The sandbox host tracks PR state (and closes the sandbox once every PR has
 * merged or closed) from `SandboxRepo.pullRequest`. Create PRs fills that in,
 * but a chat's own `create_pull_request` call or a `gh pr create` in its shell
 * did not, so those sandboxes never learned their PR merged and held their
 * slot until the idle sweep. This reads the PRs the shared detector finds in a
 * finished chat and saves them on the matching writable repo. Which repo and
 * what is saved is native (coc-native's `rust/core/src/sandboxes/pr_record.rs`).
 */

import type { ConversationTurn } from '@plusplusoneplusplus/forge';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import {
    collectToolCallsFromTurns,
    detectPullRequestsInToolGroup,
    runSandboxOpSync,
    type DetectedPullRequest,
    type NativeDatabase,
} from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace, updateSandboxRecordByWorkspace } from './sandbox-service';
import { bareTaskIdForProcess, recordPullRequestBindingForOrigin } from '../processes/record-pull-request-binding';

/** A PR to record: its URL and number, and the repo it lives in. */
export type SandboxPullRequestCandidate = Pick<DetectedPullRequest, 'url' | 'number' | 'provider' | 'owner' | 'repo' | 'organization' | 'project'>;

export interface SandboxPrRecordStore {
    getDatabase?(): NativeDatabase;
    getConversationTurns?(processId: string): Promise<ConversationTurn[]>;
}

/**
 * Save PRs on the sandbox behind `workspaceId`: per writable repo, the newest
 * (highest-numbered) PR found, unless the repo already records that one or a
 * newer one. A new PR starts `open`; the background state check corrects it.
 * Returns how many repos changed. Never throws.
 */
export function recordSandboxPullRequests(
    store: Pick<SandboxPrRecordStore, 'getDatabase'>,
    workspaceId: string | undefined,
    prs: SandboxPullRequestCandidate[],
    now: () => string = () => new Date().toISOString(),
): number {
    if (!workspaceId || !isSandboxWorkspaceId(workspaceId) || prs.length === 0) {return 0;}
    try {
        let changed = 0;
        updateSandboxRecordByWorkspace(store, workspaceId, record => {
            const saved = runSandboxOpSync<{ record?: SandboxInfo; changed: number }>('pullRequests.record', { record, prs }, { now: now() });
            changed = saved.changed;
            return saved.record;
        });
        return changed;
    } catch (err) {
        getLogger().debug(LogCategory.AI, `[Sandboxes] Could not record PRs for ${workspaceId}: ${err instanceof Error ? err.message : String(err)}`);
        return 0;
    }
}

/**
 * Save the PR a sandbox chat's `create_pull_request` call just opened on the
 * named repo, replacing an older one. Never throws.
 */
export function recordSandboxRepoPullRequest(
    store: Pick<SandboxPrRecordStore, 'getDatabase'>,
    workspaceId: string,
    repoName: string,
    pr: { url: string; id: number; draft?: boolean },
    now: () => string = () => new Date().toISOString(),
): boolean {
    try {
        return updateSandboxRecordByWorkspace(store, workspaceId, record =>
            runSandboxOpSync('pullRequests.recordOpened', { record, repo: repoName, pr }, { now: now() }));
    } catch {
        return false;
    }
}

/**
 * Backstop run when a chat finishes: detect the PRs it opened (the
 * `create_pull_request` tool or `gh pr create` and the like) and record them
 * on its sandbox. A no-op for chats outside sandboxes. Never throws.
 */
export async function recordDetectedSandboxPullRequests(
    store: SandboxPrRecordStore,
    processId: string,
    workspaceId: string | undefined,
): Promise<number> {
    if (!workspaceId || !isSandboxWorkspaceId(workspaceId)) {return 0;}
    try {
        const turns = await store.getConversationTurns?.(processId);
        if (!turns || turns.length === 0) {return 0;}
        const toolCalls = collectToolCallsFromTurns(turns);
        if (toolCalls.length === 0) {return 0;}
        return recordSandboxPullRequests(store, workspaceId, detectPullRequestsInToolGroup(toolCalls));
    } catch {
        return 0;
    }
}

/**
 * Bind the PRs a sandbox chat opened (detected in its turns, `gh pr create`
 * and the like) to that chat under the sandbox repo's origin, so PR repairs
 * (auto-fix CI & conflicts) can target it. A PR already bound to another chat
 * keeps its owner. Returns the PRs this chat owns. A no-op outside sandboxes.
 * Never throws.
 */
export async function bindDetectedSandboxPullRequests(
    store: SandboxPrRecordStore,
    processId: string,
    workspaceId: string | undefined,
): Promise<Array<{ originId: string; prId: string }>> {
    if (!workspaceId || !isSandboxWorkspaceId(workspaceId)) {return [];}
    try {
        const record = readSandboxRecordByWorkspace(store, workspaceId);
        if (!record) {return [];}
        const turns = await store.getConversationTurns?.(processId);
        if (!turns || turns.length === 0) {return [];}
        const toolCalls = collectToolCallsFromTurns(turns);
        if (toolCalls.length === 0) {return [];}
        const owned: Array<{ originId: string; prId: string }> = [];
        const prs = detectPullRequestsInToolGroup(toolCalls);
        for (const { originId, number } of runSandboxOpSync<Array<{ originId: string; number: number }>>('pullRequests.owners', { record, prs })) {
            const binding = recordPullRequestBindingForOrigin(store, originId, processId, number, true);
            if (binding && binding.taskId === bareTaskIdForProcess(processId)) {owned.push({ originId, prId: binding.prId });}
        }
        return owned;
    } catch (err) {
        getLogger().debug(LogCategory.AI, `[Sandboxes] Could not bind PRs for ${processId}: ${err instanceof Error ? err.message : String(err)}`);
        return [];
    }
}

/**
 * Startup backfill: sandboxes whose chats opened PRs before PRs were recorded
 * on the sandbox (or while this server was down) would otherwise hold their
 * slot until the idle sweep. Scans the chats of every ready sandbox that has
 * a writable repo with no PR yet and records what they opened; the next PR
 * state check then closes the ones whose PRs merged. Idempotent and cheap to
 * repeat. Returns how many repos gained a PR. Never throws.
 */
export async function backfillSandboxPullRequests(
    sandboxes: { list(): Promise<SandboxInfo[]> },
    store: SandboxPrRecordStore & { getAllProcesses(filter: { workspaceId: string; exclude: Array<'conversation' | 'toolCalls'> }): Promise<Array<{ id: string }>> },
): Promise<number> {
    let changed = 0;
    try {
        for (const record of await sandboxes.list()) {
            if (record.status !== 'ready' || !record.repos.some(repo => !repo.readOnly && !repo.pullRequest)) {continue;}
            const processes = await store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] }).catch(() => []);
            for (const proc of processes) {
                changed += await recordDetectedSandboxPullRequests(store, proc.id, record.workspaceId);
            }
        }
    } catch {
        // Best effort: the turn-end scan still records new PRs.
    }
    return changed;
}
