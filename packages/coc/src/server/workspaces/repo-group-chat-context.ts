/**
 * Dispatch-time chat context for repo-group workspaces.
 *
 * When a chat targets a repo-group workspace, the dispatch path grants each
 * live member's root path via `SendMessageOptions.additionalDirectories` so
 * autopilot can read/edit member repos without permission friction, and tells
 * the model which repos are in the group by appending a member listing to the
 * outgoing prompt: each member's name, workspace ID, absolute local path, a `[read-only]`
 * access marker, and - when the membership
 * carries one — its description. Stale members (workspace removed or path
 * missing on disk) are silently skipped.
 *
 * Writable roots travel through `additionalDirectories`; protected roots travel
 * through `readOnlyDirectories`, which each supported provider must enforce.
 *
 * The two halves have different cadences:
 *
 *  - `additionalDirectories` is an SDK permission option, not conversation
 *    state, so callers pass it on EVERY turn.
 *  - `promptBlock` is conversation state: once it is in the session it stays in
 *    the session, so re-appending it to every follow-up just burns tokens and
 *    repeats the same listing over and over. It is appended only when the model
 *    would otherwise not have it — see {@link shouldInjectRepoGroupContext}.
 *
 * The block rides the prompt sent to the SDK — it is never spliced into the
 * persisted user message. It is instead recorded verbatim on that user turn's
 * `repoGroupContext` field (see `persistRepoGroupContextOnUserTurn`) so the
 * chat can reveal what the model was told without polluting the transcript or
 * the history replayed back to the model on later turns. That field doubles as
 * the durable "last injected here, with this content" marker the injection
 * decision reads back, so it is written only on turns that actually carried the
 * block — a turn with no `repoGroupContext` means the model was told nothing on
 * that turn, and the UI discloses exactly that.
 */

import * as os from 'os';
import * as path from 'path';
import type { ConversationTurn, ProcessCompactionState, ProcessStore } from '@plusplusoneplusplus/forge';
import { memberRepoChatContext, projectChatContext, sandboxChatContext, type RepoGroupChatContext } from '@plusplusoneplusplus/coc-native';
import { hasCompactionSince } from '../executors/conversation-context-invalidation';
import { isRepoGroupWorkspaceId, readRepoGroup, type RepoGroupFile } from './repo-group-workspace';
import { getProjectRepoClones } from './project-repo-clones';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';

/**
 * Resolve the chat context for a workspace: for a repo-group workspace with a
 * readable membership file, its live members, instructions and project files
 * folder (with pinned files); for a project sandbox, the repos it can still
 * add, its project's instructions and, when the sandbox is local, the project
 * files folder; for a repo in a project, the project's read-only members.
 * `undefined` otherwise — callers can spread/append unconditionally.
 */
export async function resolveRepoGroupChatContext(
    store: ProcessStore,
    dataDir: string | undefined,
    workspaceId: string | undefined,
): Promise<RepoGroupChatContext | undefined> {
    if (!workspaceId) return undefined;
    const effectiveDataDir = dataDir ?? path.join(os.homedir(), '.coc');
    if (isSandboxWorkspaceId(workspaceId)) {
        const record = readSandboxRecordByWorkspace(store, workspaceId);
        return record && sandboxChatContext(effectiveDataDir, record);
    }
    if (!isRepoGroupWorkspaceId(workspaceId)) {
        const registry = { getWorkspaces: async () => await store.getWorkspaces?.() ?? [] };
        return memberRepoChatContext(effectiveDataDir, registry, workspaceId);
    }
    if (!readRepoGroup(effectiveDataDir, workspaceId)) return undefined;
    return projectChatContext(effectiveDataDir, store, workspaceId, await ensureProjectClones(store, effectiveDataDir, workspaceId));
}

/**
 * Repos added to a project by URL get a checkout on first use when its chats
 * run here. Answers those that could not be cloned; none for anything but a
 * project.
 */
export async function ensureProjectClones(store: ProcessStore, dataDir: string, workspaceId: string): Promise<Array<{ name: string; error: string }>> {
    const group = isRepoGroupWorkspaceId(workspaceId) ? readRepoGroup(dataDir, workspaceId) : undefined;
    const clone = group && !group.runOn && (group.remoteRepos ?? []).some(e => !e.workspaceId);
    return clone ? getProjectRepoClones(dataDir, store).ensure(workspaceId) : [];
}

/**
 * The local project a chat's workspace belongs to: the project itself, or the
 * project that made a local sandbox. Undefined for anything else.
 */
export function resolveOwningProject(store: ProcessStore, dataDir: string, workspaceId: string | undefined): RepoGroupFile | undefined {
    if (!workspaceId) return undefined;
    if (isRepoGroupWorkspaceId(workspaceId)) return readRepoGroup(dataDir, workspaceId);
    const record = isSandboxWorkspaceId(workspaceId) ? readSandboxRecordByWorkspace(store, workspaceId) : undefined;
    return record?.local && record.origin?.project ? readRepoGroup(dataDir, record.origin.project) : undefined;
}

/**
 * Record the injected block on the process's most recent user turn so the chat
 * UI can disclose it. Resolves the turn index from a fresh store read — the
 * user turn is written by the dispatch route (or the process-creation path)
 * before the executor computes the context, and cron/wakeup follow-ups append
 * theirs mid-execution.
 *
 * Best-effort and never throws: visibility must not be able to fail a turn.
 */
export async function persistRepoGroupContextOnUserTurn(
    store: ProcessStore,
    processId: string,
    context: RepoGroupChatContext | undefined,
): Promise<void> {
    if (!context) return;
    try {
        const process = await store.getProcess(processId);
        const turns = process?.conversationTurns ?? [];
        for (let i = turns.length - 1; i >= 0; i--) {
            if (turns[i].role === 'user') {
                await store.updateTurnRepoGroupContext?.(processId, i, context.promptBlock);
                return;
            }
        }
    } catch {
        // Ignore — the block still reaches the model either way.
    }
}

/** Inputs for {@link shouldInjectRepoGroupContext}. */
export interface RepoGroupInjectionCheck {
    /** Resolved context for this turn, or `undefined` for non-group chats. */
    context: RepoGroupChatContext | undefined;
    /** The process's persisted turns (the current user turn may or may not be present yet). */
    turns: ConversationTurn[] | undefined;
    /** `metadata.compaction` — the lifecycle of the most recent `/compact` run. */
    compaction: ProcessCompactionState | undefined;
    /**
     * False when the turn cannot resume a live SDK session and the executor
     * instead rebuilds history from persisted turns. The block is deliberately
     * not in those turns, so a rebuild loses it entirely.
     */
    canResumeSession: boolean;
}

/**
 * Decide whether this turn's outgoing prompt needs the member listing.
 *
 * The block is session state, so the default answer is "no" — a live,
 * uncompacted session already has it from an earlier turn. It is re-injected
 * only when the model provably does not have it, or has a stale copy:
 *
 *  1. **No live session to resume** (`canResumeSession === false`). Covers the
 *     very first turn and every cold-resume, where history is rebuilt from
 *     persisted turns that never contain the block.
 *  2. **Never injected before** — no earlier turn carries a `repoGroupContext`.
 *  3. **Membership drift** — the resolved listing differs from the one last
 *     injected (a member was added, removed, renamed, moved, or went stale).
 *     The block is tiny (~60 tokens for a five-repo group), so refreshing it
 *     the moment it goes wrong is cheaper than letting the model act on a bad
 *     path.
 *  4. **Compaction since the last injection** — the summarizer may have dropped
 *     the block, so the model gets it again.
 *
 * Compaction detection uses three durable records: the display-only result
 * turn the `/compact` route appends to the transcript (the only kind of
 * `displayOnly` assistant turn CoC produces), `metadata.compaction`, and the
 * 'compaction' timeline items a provider's own automatic compaction leaves on
 * the assistant turn it ran in (`onCompaction`). They can settle
 * independently, so all are checked.
 */
export function shouldInjectRepoGroupContext(check: RepoGroupInjectionCheck): boolean {
    const { context, canResumeSession } = check;
    if (!context) return false;
    if (!canResumeSession) return true;

    const turns = check.turns ?? [];
    let lastInjectedIndex = -1;
    for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i]?.repoGroupContext) {
            lastInjectedIndex = i;
            break;
        }
    }
    if (lastInjectedIndex === -1) return true;
    const { repoGroupContext, timestamp } = turns[lastInjectedIndex];
    return repoGroupContext !== context.promptBlock || hasCompactionSince(turns, lastInjectedIndex, timestamp, check.compaction);
}

/** Append the context block to a prompt; identity when there is no context. */
export function appendRepoGroupContext(prompt: string, context: RepoGroupChatContext | undefined): string {
    return context ? `${prompt}\n\n${context.promptBlock}` : prompt;
}
