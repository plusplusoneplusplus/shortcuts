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

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ConversationTurn, ProcessCompactionState, ProcessStore } from '@plusplusoneplusplus/forge';
import { tagBlock } from '../executors/prompt-tags';
import { hasProviderCompaction } from '../executors/conversation-context-invalidation';
import { isRepoGroupWorkspaceId, projectFilesRoot, readRepoGroup, resolveRepoGroupMembers, type RepoGroupFile } from './repo-group-workspace';
import { projectFilesContextSection } from './project-files';
import { getProjectRepoClones, listProjectContext, repoPinsContextSection } from './project-context';
import { buildRepoGroupAccessPolicy } from './repo-group-access-policy';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';

/** Tag wrapping the appended member listing in the outgoing prompt. */
export const REPO_GROUP_CONTEXT_TAG = 'repo_group_context';

/** After a PR is open, CoC's Auto-fix monitor waits for CI, so the thread must not. */
export const SANDBOX_PR_WATCH_SENTENCE = 'When create_pull_request reports Auto-fix enabled, CoC watches the PR and wakes this thread if a CI check fails '
    + 'or it gets a merge conflict (not when CI passes or it merges), so do not wait for CI once the PR is open: go on with any remaining work for the task, or end your turn; never sleep or poll `gh pr checks` to wait for CI.';

export interface RepoGroupChatContext {
    /** Tagged prompt section mapping live member IDs to names, roots and descriptions. */
    promptBlock: string;
    /** Live member root paths, in membership order. */
    additionalDirectories: string[];
    /** Live member roots whose writes must be blocked by the provider sandbox. */
    readOnlyDirectories: string[];
}

/**
 * Resolve the chat context for a workspace: for a repo-group workspace with a
 * readable membership file, its live members, instructions and project files
 * folder (with pinned files); for a project sandbox, the repos it can still
 * add, its project's instructions and, when the sandbox is local, the project
 * files folder. `undefined` otherwise — callers can spread/append unconditionally.
 */
export async function resolveRepoGroupChatContext(
    store: ProcessStore,
    dataDir: string | undefined,
    workspaceId: string | undefined,
): Promise<RepoGroupChatContext | undefined> {
    if (!workspaceId) return undefined;
    const effectiveDataDir = dataDir ?? path.join(os.homedir(), '.coc');
    if (isSandboxWorkspaceId(workspaceId)) {
        const instructions = resolveSandboxInstructions(store, effectiveDataDir, workspaceId);
        const available = sandboxAvailableSection(store, workspaceId);
        // A local sandbox's chat reaches its project's files folder like the project's own chats.
        const files = localSandboxProjectFiles(store, effectiveDataDir, workspaceId);
        const sections = [
            ...(available ? [available] : []),
            ...(sandboxHasWritableRepo(store, workspaceId) ? [SANDBOX_PULL_REQUESTS_SECTION] : []),
            ...sandboxMergedPullRequestsSection(store, workspaceId),
            ...(instructions ? [instructionsSection(instructions)] : []),
            ...(files ? [files.section] : []),
        ];
        return sections.length > 0
            ? {
                promptBlock: tagBlock(REPO_GROUP_CONTEXT_TAG, sections.join('\n\n')),
                additionalDirectories: files ? [files.root] : [],
                readOnlyDirectories: [],
            }
            : undefined;
    }
    if (!isRepoGroupWorkspaceId(workspaceId)) return memberRepoReadOnlyContext(store, effectiveDataDir, workspaceId);
    let group = readRepoGroup(effectiveDataDir, workspaceId);
    if (!group) return undefined;
    // Repos added by URL get a checkout on first use when the project's chats run here.
    const unlinked = (group.remoteRepos ?? []).filter(e => !e.workspaceId);
    let cloneFailures: Array<{ name: string; error: string }> = [];
    if (unlinked.length > 0 && !group.runOn) {
        cloneFailures = await getProjectRepoClones(effectiveDataDir, store).ensure(workspaceId);
        group = readRepoGroup(effectiveDataDir, workspaceId) ?? group;
    }
    const notHere = group.runOn
        ? (group.remoteRepos ?? []).filter(e => !e.workspaceId).map(e => `- ${e.url}: not cloned on this computer; threads in sandboxes check it out`)
        : cloneFailures.map(f => `- ${f.name}: could not be cloned (${f.error})`);
    const policy = buildRepoGroupAccessPolicy(
        await resolveRepoGroupMembers(effectiveDataDir, store, workspaceId),
    );
    const live = policy.liveMembers
        .filter(m => typeof m.name === 'string');
    // Group chats run in the group folder, which holds the project files folder: no extra directory grant.
    const filesRoot = projectFilesRoot(effectiveDataDir, workspaceId);
    const listing = live
        .map(m => {
            const line = `- ${m.name} [${m.readOnly ? 'read-only' : 'read-write'}]: ${m.rootPath} [workspace_id=${m.workspaceId}]`;
            const description = typeof m.description === 'string' ? m.description.trim() : '';
            return description ? `${line} — ${description}` : line;
        })
        .join('\n');
    const repoPins = group.repoPins
        ? repoPinsContextSection(await listProjectContext(effectiveDataDir, store, workspaceId) ?? [])
        : undefined;
    const sections = [
        ...(live.length > 0 ? [`Project "${group.name}" members:\n${listing}`] : []),
        ...(notHere.length > 0 ? [`Project repos not available in this chat:\n${notHere.join('\n')}`] : []),
        ...(group.runOn ? [`New threads run in sandboxes on server \`${group.runOn.serverId}\` (the project's "Run chats on"; \`local\` is this computer).`] : []),
        ...(group.instructions ? [instructionsSection(group.instructions)] : []),
        projectFilesContextSection(filesRoot, group.pinnedFiles ?? []),
        ...(repoPins ? [repoPins] : []),
    ];
    return {
        promptBlock: tagBlock(REPO_GROUP_CONTEXT_TAG, sections.join('\n\n')),
        additionalDirectories: policy.writableDirectories,
        readOnlyDirectories: policy.readOnlyDirectories,
    };
}

/**
 * A chat opened directly in a repo that belongs to projects: the read-only
 * members of those projects stay read-only here too, so the provider sandbox
 * blocks writes to them as it does in the project's own chats. The chat's own
 * repo is never listed (it was opened to work in), and nothing else of the
 * project is granted. `undefined` when no project marks another repo read-only.
 */
async function memberRepoReadOnlyContext(
    store: ProcessStore,
    dataDir: string,
    workspaceId: string,
): Promise<RepoGroupChatContext | undefined> {
    const workspaces = await store.getWorkspaces?.() ?? [];
    if (!workspaces.some(ws => ws.id === workspaceId)) return undefined;
    const readOnly = new Map<string, string>();
    for (const ws of workspaces) {
        if (!isRepoGroupWorkspaceId(ws.id)) continue;
        const group = readRepoGroup(dataDir, ws.id);
        if (!group?.members.includes(workspaceId)) continue;
        for (const member of await resolveRepoGroupMembers(dataDir, store, ws.id)) {
            if (!member.readOnly || member.stale || member.workspaceId === workspaceId || !member.rootPath) continue;
            let root: string;
            try {
                root = fs.realpathSync.native(member.rootPath);
            } catch {
                continue;
            }
            if (!readOnly.has(root)) readOnly.set(root, member.name ?? path.basename(root));
        }
    }
    if (readOnly.size === 0) return undefined;
    const listing = [...readOnly].map(([root, name]) => `- ${name} [read-only]: ${root}`).join('\n');
    return {
        promptBlock: tagBlock(REPO_GROUP_CONTEXT_TAG, `Repos this chat must not change (read-only in this repo's project):\n${listing}`),
        additionalDirectories: [],
        readOnlyDirectories: [...readOnly.keys()],
    };
}

/** How a sandbox chat opens PRs, and what happens to the sandbox once they merge. */
export const SANDBOX_PULL_REQUESTS_SECTION = 'This chat runs in a sandbox. Before you push or open a pull request, run the repo\'s lint, typecheck and tests, '
    + 'and push only when each exits 0. Judge them by exit code: piping into `tail` or `head` returns that command\'s status, so use '
    + '`set -o pipefail` or check `${PIPESTATUS[0]}`. When you open a pull request, prefer the create_pull_request tool to link the PR to this thread. '
    + 'If unavailable or unsuccessful, you may use `gh pr create`, `az repos pr create`, the provider API or another authorized method. '
    + 'Verify no PR already exists before retrying; report the PR URL and any binding or automation limitations. Once every PR from this '
    + 'sandbox has merged or closed and the thread is idle, CoC closes the sandbox to free its slot (the branch is kept, '
    + 'and a new message brings it back). '
    + SANDBOX_PR_WATCH_SENTENCE;

function sandboxHasWritableRepo(store: ProcessStore, workspaceId: string): boolean {
    return (readSandboxRecordByWorkspace(store, workspaceId)?.repos ?? []).some(repo => !repo.readOnly);
}

/**
 * A thread once read "never add commits to the merged branch" next to a repo
 * rule "never switch branches" (AGENTS.md, or an earlier CI-fix turn) and
 * stalled, asking the user for a fresh workspace. Those rules guard a user's
 * own checkout and an open PR's branch; this switch is the expected way on.
 */
export const SANDBOX_FRESH_BRANCH_OVERRIDE = 'This branch switch is expected and needs no approval: rules that say never to switch branches '
    + '(a repo\'s AGENTS.md, or an earlier CI-fix or conflict-repair turn) protect a user\'s own checkout or an open PR\'s branch, not this '
    + 'sandbox after its PR merged. Do not stop or ask for a fresh workspace; create the branch and carry on, and open the next PR from it.';

/**
 * New work after a sandbox PR merged goes on a fresh branch from the latest
 * base: the merged branch's old commits would show up again in a new PR, or
 * conflict with their squashed copies. Listed while the repo's recorded PR is
 * the merged one, so it reaches the thread's next turn and leaves once it opens
 * another PR.
 */
function sandboxMergedPullRequestsSection(store: ProcessStore, workspaceId: string): string[] {
    const record = readSandboxRecordByWorkspace(store, workspaceId);
    const merged = (record?.repos ?? []).filter(repo => !repo.readOnly && repo.pullRequest?.state === 'merged');
    if (!record || merged.length === 0) return [];
    const rows = merged.map(repo => `- ${repo.name}: ${repo.pullRequest!.url} merged. Before any new change, run \`git fetch origin\` `
        + `and \`git switch -c <new-branch> origin/${repo.baseRef ?? 'HEAD'}\` in ${repo.path}`
        + ' (then `git submodule update --init --recursive` if it has submodules).');
    return [`Pull requests from this sandbox's branch \`${record.branch}\` have merged. Start new work on a fresh branch from the latest base; `
        + `never add commits to \`${record.branch}\` or reopen its PR:\n${rows.join('\n')}\n${SANDBOX_FRESH_BRANCH_OVERRIDE}`];
}

/** The project repos a sandbox has not checked out yet, and how to add one. */
function sandboxAvailableSection(store: ProcessStore, workspaceId: string): string | undefined {
    const record = readSandboxRecordByWorkspace(store, workspaceId);
    const available = record?.status === 'ready' ? record.available ?? [] : [];
    if (available.length === 0) return undefined;
    const here = record!.repos.map(repo => repo.name).join(', ');
    const rows = available.map(repo => `- ${repo.name}${repo.readOnly ? ' [read-only]' : ''}: ${repo.url}`).join('\n');
    return `This sandbox has checked out ${here}. The project's other repos are not checked out yet:\n${rows}\n`
        + 'Call add_sandbox_repo with a repo\'s name only when the task needs to read or change it; it lands next to the others, on the same branch.';
}

/** A local sandbox's project files folder (created on demand) and its context section. */
function localSandboxProjectFiles(store: ProcessStore, dataDir: string, workspaceId: string): { root: string; section: string } | undefined {
    const record = readSandboxRecordByWorkspace(store, workspaceId);
    const projectId = record?.local ? record.origin?.project : undefined;
    const project = projectId ? readRepoGroup(dataDir, projectId) : undefined;
    if (!projectId || !project) return undefined;
    const root = projectFilesRoot(dataDir, projectId);
    try {
        fs.mkdirSync(root, { recursive: true });
    } catch {
        return undefined;
    }
    return { root, section: projectFilesContextSection(root, project.pinnedFiles ?? []) };
}

function instructionsSection(instructions: string): string {
    return `Project instructions (the user's standing rules for every chat in this project; follow them):\n${instructions.trim()}`;
}

/**
 * A sandbox thread's project instructions: live from the project when this
 * server made the sandbox for its own project, else the copy the requesting
 * server sent when it created the sandbox.
 */
function resolveSandboxInstructions(store: ProcessStore, dataDir: string, workspaceId: string): string | undefined {
    const record = readSandboxRecordByWorkspace(store, workspaceId);
    if (!record?.origin) return undefined;
    const local = record.local && record.origin.project ? readRepoGroup(dataDir, record.origin.project) : undefined;
    return local ? local.instructions : record.origin.instructions;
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
    if (turns[lastInjectedIndex].repoGroupContext !== context.promptBlock) return true;

    for (let i = lastInjectedIndex + 1; i < turns.length; i++) {
        if (turns[i]?.role === 'assistant' && turns[i]?.displayOnly === true) return true;
        if (hasProviderCompaction(turns[i])) return true;
    }

    const compaction = check.compaction;
    if (compaction?.state === 'completed' && compaction.completedAt) {
        const completedMs = Date.parse(compaction.completedAt);
        const injectedMs = toEpochMs(turns[lastInjectedIndex].timestamp);
        if (Number.isFinite(completedMs) && (injectedMs === undefined || completedMs > injectedMs)) return true;
    }

    return false;
}

/** Epoch millis for a turn timestamp (a `Date` in memory, an ISO string once serialized). */
function toEpochMs(timestamp: unknown): number | undefined {
    const ms = timestamp instanceof Date ? timestamp.getTime() : Date.parse(String(timestamp));
    return Number.isFinite(ms) ? ms : undefined;
}

/** Append the context block to a prompt; identity when there is no context. */
export function appendRepoGroupContext(prompt: string, context: RepoGroupChatContext | undefined): string {
    return context ? `${prompt}\n\n${context.promptBlock}` : prompt;
}
