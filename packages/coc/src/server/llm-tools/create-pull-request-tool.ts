/**
 * Factory for the `create_pull_request` LLM tool.
 *
 * Creates a GitHub or Azure DevOps pull request (provider REST APIs) for the
 * calling chat's repo or selected group member through the shared create-PR service, then writes the
 * chat ↔ PR binding for the calling process. The shared PR detector also reads
 * successful results for the live composer and task-completion binding backstop.
 *
 * Autopilot-only: the executor passes these deps only for write-capable turns,
 * so ask/read-only chats never see the tool.
 *
 * Per-invocation factory: the chat owner is bound at construction. An explicit
 * repository workspace must be that repo or a writable member of its group.
 * A sandbox chat's workspace is the sandbox root, not a repo: the PR targets
 * one of the sandbox's own writable repos (named by `repository` when there is
 * more than one), and the binding and Auto-fix monitor use that repo's origin.
 */

import * as os from 'os';
import * as path from 'path';
import { defineTool } from '../../agents';
import type { Tool } from '../../agents';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import {
    createPullRequest as defaultCreatePullRequest,
    CreatePullRequestError,
    type CreatePullRequestInput,
    type CreatePullRequestResult,
    type PullRequestMergeMethod,
} from '../git/create-pull-request-service';
import { type ProcessStore } from '@plusplusoneplusplus/forge';
import { pullRequestGit, type PullRequestGit } from '@plusplusoneplusplus/coc-native';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-native';
import { isRepoGroupWorkspaceId, resolveRepoGroupMembers } from '../workspaces/repo-group-workspace';
import { buildRepoGroupAccessPolicy } from '../workspaces/repo-group-access-policy';
import type { CreateTriggerFn } from '../triggers/create-trigger-service';
import {
    bareTaskIdForProcess,
    recordPullRequestBinding,
    recordPullRequestBindingForOrigin,
    type RecordPullRequestBindingResult,
    type PrBindingWriterStore,
} from '../processes/record-pull-request-binding';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';
import { authRefusalReason, clearAuthRefusal, postAuthRefusal } from './decision-tools';
import { sandboxRepoOriginId, selectSandboxPullRequestRepo } from '../sandboxes/sandbox-pr-repo';
import { recordSandboxRepoPullRequest } from '../sandboxes/sandbox-pr-record';
import { autoArmPrRepair, isProjectThreadWorkspace } from '../triggers/pr-auto-repair';

/** The process store, or undefined when the tool runs on a bare store (no chat record to mark). */
function decisionStore(deps: CreatePullRequestToolDeps) {
    const s = deps.store;
    return s.updateProcess && (s.getProcess || s.getProcessInfo) ? s as Parameters<typeof postAuthRefusal>[0] : undefined;
}

async function markAuthRefusal(deps: CreatePullRequestToolDeps, err: CreatePullRequestError): Promise<void> {
    const reason = authRefusalReason(err.refusal?.provider ?? 'github', err.refusal?.step ?? 'push');
    await postAuthRefusal(decisionStore(deps), deps.processId, reason).catch(e => logAuthMark('post', e));
}

function logAuthMark(what: string, err: unknown): void {
    getLogger().warn(LogCategory.AI, `[create_pull_request] could not ${what} the auth-refusal mark: ${err instanceof Error ? err.message : String(err)}`);
}

export const CREATE_PULL_REQUEST_TOOL_NAME = 'create_pull_request';

export interface CreatePullRequestToolDeps {
    /** The chat's workspace; the selected repository supplies the binding origin. */
    workspaceId: string;
    /** Server data directory used for live group membership/access resolution. */
    dataDir?: string;
    /** The calling chat's process id (queue-prefixed or bare). */
    processId: string;
    /** The chat's working directory. Falls back to the workspace root. */
    workingDirectory?: string;
    /** Process store used to resolve the workspace and write the binding. */
    store: PrBindingWriterStore & Partial<Pick<ProcessStore, 'getProcess' | 'getProcessInfo' | 'updateProcess'>>;
    /** Late-bound, absent when trigger infrastructure is unavailable. */
    getCreateTrigger?: () => CreateTriggerFn | undefined;
    /** Live setting: project threads get auto-fix (CI & conflicts) unless `autoFix: false`. Defaults on. */
    autoRepairProjectThreads?: () => boolean;
    /** Injectable service (tests). Defaults to the shared create-PR service. */
    createPullRequest?: (input: CreatePullRequestInput) => Promise<CreatePullRequestResult>;
    /** Reads a sandbox repo's `origin` remote (tests). Defaults to the shared PR Git operations. */
    git?: Pick<PullRequestGit, 'remoteUrl'>;
}

export interface CreatePullRequestArgs {
    repositoryWorkspaceId?: string;
    repository?: string;
    title?: string;
    body?: string;
    base?: string;
    draft?: boolean;
    autoMerge?: boolean;
    autoFix?: boolean;
    mergeMethod?: PullRequestMergeMethod;
    commits?: string | string[];
}

const MERGE_METHODS: readonly PullRequestMergeMethod[] = ['merge', 'squash', 'rebase'];

/** An empty string/list means "no commits" — current-branch mode. */
function hasCommits(commits: string | string[] | undefined): commits is string | string[] {
    if (typeof commits === 'string') return commits.trim().length > 0;
    return Array.isArray(commits) && commits.length > 0;
}

export function createCreatePullRequestTool(deps: CreatePullRequestToolDeps): { tool: Tool<CreatePullRequestArgs> } {
    const run = deps.createPullRequest ?? ((input: CreatePullRequestInput) => defaultCreatePullRequest(input, { dataDir: deps.dataDir }));

    const tool = defineTool<CreatePullRequestArgs>(CREATE_PULL_REQUEST_TOOL_NAME, {
        description:
            'Create a pull request for this chat\'s repo or a selected project member (GitHub or Azure DevOps; the provider '
            + 'comes from the origin remote). Pass `repositoryWorkspaceId` as the exact member workspace ID for projects; '
            + 'multiple members require an explicit selection. Names and paths are not selectors. In a sandbox chat, pass '
            + '`repository` as the sandbox repo\'s folder name instead (required when the sandbox has more than one writable repo). '
            + 'Use this ONLY when the user explicitly asks to create, open, or submit a '
            + 'PR — never on your own initiative. Prefer this tool; it '
            + 'is what links the PR to the chat (and, in a sandbox chat, lets CoC close the sandbox once the PR merges). Two modes: pass `commits` (a SHA, a list of SHAs, or `A..B`) to '
            + 'cherry-pick those commits onto a fresh branch off origin/<base> without touching your checkout (your checkout '
            + 'is untouched; any conflict aborts the whole run and reports the conflicting SHA — do NOT try to resolve '
            + 'it); or omit `commits` to open a PR from the current branch (pushed if needed). If the branch already '
            + 'has an open PR, that PR is returned. Uses the account connected in CoC for the remote. If it fails (for '
            + 'example `not-authorized` or `unknown-remote`), report the error. You may use an authorized CLI (gh pr create, az repos pr create), '
            + 'provider API, or another available PR creation method in the same writable repository if the tool is unavailable or fails. '
            + 'Check the remote branch and existing PRs first; never create a duplicate after an uncertain result. Preserve the requested base, '
            + 'commits and PR options; do not bypass permissions, silently switch accounts, or retry a commit-mode conflict. '
            + 'Report the actual PR URL and any unavailable chat binding or automation. When the result has `nextStep`, follow it.',
        parameters: {
            type: 'object',
            properties: {
                repositoryWorkspaceId: { type: 'string', description: 'Exact registered repository workspace ID. In a project, select a writable member; required when the project has multiple members. In a single repo, omit or use this chat’s workspace ID. Not used in sandbox chats.' },
                repository: { type: 'string', description: 'Sandbox chats only: folder name of the writable sandbox repo to submit (e.g. "shortcuts"). Required when the sandbox has more than one writable repo; omit when it has one.' },
                title: { type: 'string', description: 'PR title.' },
                body: { type: 'string', description: 'Markdown explaining what changed, why, and material validation/limitations; omit SHA manifests and internal automation bookkeeping unless requested (keep exact SHAs in tool arguments/job evidence).' },
                base: { type: 'string', description: 'Target branch. Defaults to the repo\'s default branch.' },
                draft: { type: 'boolean', description: 'Open as a draft PR. Default false.' },
                autoFix: { type: 'boolean', description: 'Opt into Auto-fix CI & conflicts: authorize validated repairs, commits and pushes to this existing PR in its owner conversation, including green-CI merge conflicts. Explicit true upgrades a CI-only monitor; false/omitted preserves its scope. Set true only with user authorization for both CI and conflict repairs; does not bypass approvals or auto-merge policy. In a project thread, omitting it turns Auto-fix CI & conflicts on by default (once per PR); pass false to opt out.' },
                autoMerge: { type: 'boolean', description: 'Turn on auto-merge. Default false. Set true only when authorized by the user, including invoking a skill with a documented auto-merge default; pass false when the user disables it. The result\'s `autoMerge.enabled` is true only when the provider shows auto-merge on after a read-back; otherwise `autoMerge.warning` and `autoMerge.reason` say why (`clean`: GitHub refused because the PR can merge now). Report that, not the request.' },
                mergeMethod: { type: 'string', enum: [...MERGE_METHODS], description: 'Auto-merge method. Default "merge".' },
                commits: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Commits mode: SHAs to submit, e.g. ["abc123"], ["abc123", "def456"], or ["A..B"] for a range. Omit to use the current branch.',
                },
            },
            required: ['title'],
        },
        handler: async (args) => {
            const a = args ?? ({} as CreatePullRequestArgs);
            const title = typeof a.title === 'string' ? a.title.trim() : '';
            if (!title) return { success: false, code: 'invalid-input', error: 'title is required' };
            if (a.autoFix !== undefined && typeof a.autoFix !== 'boolean') {
                return { success: false, code: 'invalid-input', error: 'autoFix must be a boolean' };
            }
            if (a.mergeMethod !== undefined && !MERGE_METHODS.includes(a.mergeMethod)) {
                return { success: false, code: 'invalid-input', error: `mergeMethod must be one of ${MERGE_METHODS.join(', ')}` };
            }

            if (a.repositoryWorkspaceId !== undefined
                && (typeof a.repositoryWorkspaceId !== 'string' || !a.repositoryWorkspaceId.trim())) {
                return { success: false, code: 'invalid-input', error: 'repositoryWorkspaceId must be an exact non-empty workspace ID.' };
            }
            if (a.repository !== undefined && (typeof a.repository !== 'string' || !a.repository.trim())) {
                return { success: false, code: 'invalid-input', error: 'repository must be a sandbox repo folder name.' };
            }
            const requested = a.repositoryWorkspaceId;
            if (a.repository !== undefined && !isSandboxWorkspaceId(deps.workspaceId)) {
                return { success: false, code: 'invalid-input', error: 'repository applies only to sandbox chats; use repositoryWorkspaceId.' };
            }
            const workspaces = await deps.store.getWorkspaces();
            const workspace = workspaces.find(ws => ws.id === deps.workspaceId);
            let repositoryWorkspaceId = deps.workspaceId;
            let repoRoot = deps.workingDirectory || workspace?.rootPath;
            /** Sandbox chats: the selected sandbox repo's origin, which no registered workspace carries. */
            let sandboxOriginId: string | undefined;
            let sandboxRepoName: string | undefined;
            if (isSandboxWorkspaceId(deps.workspaceId)) {
                const sandbox = await resolveSandboxTarget(deps, a.repository?.trim(), requested);
                if (!sandbox.ok) return sandbox.failure;
                // The sandbox root is a plain folder; Git runs only in the selected repo's worktree.
                repoRoot = sandbox.root;
                sandboxOriginId = sandbox.originId;
                sandboxRepoName = sandbox.repoName;
            } else if (isRepoGroupWorkspaceId(deps.workspaceId)) {
                try {
                    if (!workspace) throw new Error('The current project is not registered.');
                    const members = await resolveRepoGroupMembers(
                        deps.dataDir ?? path.join(os.homedir(), '.coc'), deps.store, deps.workspaceId, { strict: true },
                    );
                    const ids = [...new Set(members.map(member => member.workspaceId))];
                    if (requested === undefined && ids.length !== 1) {
                        return { success: false, code: 'repository-selection-required',
                            error: 'Select a target member repository using repositoryWorkspaceId.', repositoryWorkspaceIds: ids };
                    }
                    repositoryWorkspaceId = requested ?? ids[0];
                    const member = buildRepoGroupAccessPolicy(members).liveMembers
                        .find(member => member.workspaceId === repositoryWorkspaceId);
                    const target = workspaces.find(ws => ws.id === repositoryWorkspaceId);
                    if (!member || member.readOnly || !target || target.virtual || isRepoGroupWorkspaceId(target.id)) {
                        throw new Error('repositoryWorkspaceId must select an available, writable repository member of this project.');
                    }
                    // Group working directories are metadata, never Git execution roots.
                    repoRoot = member.rootPath;
                } catch (error) {
                    return { success: false, code: 'invalid-repository', error: error instanceof Error ? error.message : String(error) };
                }
            } else if (requested !== undefined && requested !== deps.workspaceId) {
                return { success: false, code: 'invalid-repository', error: 'repositoryWorkspaceId must match this chat’s repository workspace.' };
            }
            if (!repoRoot) {
                return { success: false, code: 'invalid-input', error: 'This chat has no repository working directory.' };
            }

            let result: CreatePullRequestResult;
            try {
                result = await run({
                    repoRoot,
                    title,
                    ...(typeof a.body === 'string' ? { body: a.body } : {}),
                    ...(typeof a.base === 'string' && a.base.trim() ? { base: a.base.trim() } : {}),
                    ...(typeof a.draft === 'boolean' ? { draft: a.draft } : {}),
                    ...(typeof a.autoMerge === 'boolean' ? { autoMerge: a.autoMerge } : {}),
                    ...(a.mergeMethod ? { mergeMethod: a.mergeMethod } : {}),
                    ...(hasCommits(a.commits) ? { commits: a.commits } : {}),
                });
            } catch (err) {
                if (err instanceof CreatePullRequestError) {
                    if (err.code === 'not-authorized') {
                        await markAuthRefusal(deps, err);
                    }
                    return {
                        success: false,
                        code: err.code,
                        error: err.message,
                        ...(err.commit ? { commit: err.commit } : {}),
                    };
                }
                return { success: false, code: 'command-failed', error: err instanceof Error ? err.message : String(err) };
            }

            // A push and PR that worked: the connected account can write, so the refusal no longer holds.
            await clearAuthRefusal(decisionStore(deps), deps.processId).catch(err => logAuthMark('clear', err));

            if (sandboxRepoName !== undefined) {
                // The sandbox tracks this PR's state and closes itself once it merges or closes.
                recordSandboxRepoPullRequest(deps.store, deps.workspaceId, sandboxRepoName,
                    { url: result.url, id: result.id, draft: a.draft === true });
            }

            let binding: RecordPullRequestBindingResult | undefined;
            try {
                binding = sandboxOriginId !== undefined
                    ? recordPullRequestBindingForOrigin(deps.store, sandboxOriginId, deps.processId, result.id,
                        a.autoFix === true && result.existing)
                    : await recordPullRequestBinding(deps.store, repositoryWorkspaceId, deps.processId, result.id,
                        a.autoFix === true && result.existing);
            } catch (err) {
                getLogger().warn(
                    LogCategory.AI,
                    `[create_pull_request] PR ${result.url} created but the chat binding failed: ${err instanceof Error ? err.message : String(err)}`,
                );
            }

            const autoFix: { requested: boolean; enabled: boolean; scope?: 'ci' | 'ci-and-conflicts'; triggerId?: string; warning?: string } = {
                requested: a.autoFix === true, enabled: false,
            };
            if (a.autoFix === true) {
                try {
                    const createTrigger = deps.getCreateTrigger?.();
                    if (!createTrigger) {
                        throw new Error('Triggers are unavailable.');
                    }
                    if (!binding) {
                        throw new Error('The PR could not be bound to this conversation.');
                    }
                    if (binding.taskId !== bareTaskIdForProcess(deps.processId)) {
                        throw new Error('This PR already belongs to another owner conversation; authorize Auto-fix CI & conflicts there.');
                    }
                    const trigger = await createTrigger(deps.workspaceId, {
                        processId: deps.processId,
                        event: { type: 'condition-monitor', monitor: 'ci-failure',
                            originId: binding.originId, prId: binding.prId, repairScope: 'ci-and-conflicts' },
                    }, true);
                    autoFix.enabled = trigger.status === 'active';
                    autoFix.triggerId = trigger.id;
                    if (trigger.event.monitor === 'ci-failure') autoFix.scope = trigger.event.repairScope ?? 'ci';
                } catch (err) {
                    autoFix.warning = err instanceof Error ? err.message : String(err);
                }
            } else if (a.autoFix === undefined && binding && binding.taskId === bareTaskIdForProcess(deps.processId)
                && isProjectThreadWorkspace(deps.workspaceId)) {
                // Project threads own their PRs: auto-fix CI and merge conflicts by default.
                const armed = await autoArmPrRepair({
                    getDatabase: deps.store.getDatabase?.bind(deps.store),
                    createTrigger: deps.getCreateTrigger?.(),
                    enabled: deps.autoRepairProjectThreads,
                }, deps.workspaceId, deps.processId, { originId: binding.originId, prId: binding.prId });
                if (armed.armed) {
                    autoFix.enabled = armed.trigger.status === 'active';
                    autoFix.triggerId = armed.trigger.id;
                    if (armed.trigger.event.monitor === 'ci-failure') autoFix.scope = armed.trigger.event.repairScope ?? 'ci';
                }
            }
            return {
                success: true, ...result, bound: binding?.taskId === bareTaskIdForProcess(deps.processId), autoFix,
                ...(autoFix.enabled ? { nextStep: autoFixWatchNote(autoFix.scope, result.autoMerge?.enabled === true) } : {}),
            };
        },
    });

    return { tool };
}

/**
 * What the chat should do once an Auto-fix monitor watches its PR: end the turn.
 * The `ci-failure` monitor polls the PR (about once a minute) and wakes the
 * owner chat only for a new failing check or, with the `ci-and-conflicts`
 * scope, a merge conflict. Green CI and a merge or close never wake the chat
 * (the monitor just stops), so this says so rather than promising a wake.
 */
export function autoFixWatchNote(scope: 'ci' | 'ci-and-conflicts' | undefined, autoMergeOn: boolean): string {
    const wakes = scope === 'ci-and-conflicts' ? 'a CI check fails or the PR gets a merge conflict' : 'a CI check fails';
    const after = autoMergeOn ? 'Auto-merge merges it once checks pass and reviews allow.' : 'Merging is up to the reviewer.';
    return `CoC is watching this PR and will wake this chat with a fix request if ${wakes}. `
        + `It does not wake you when CI passes or the PR merges. ${after} `
        + 'End your turn now: do not sleep, loop or poll `gh pr checks` to wait for CI.';
}

type SandboxTarget =
    | { ok: true; root: string; originId: string; repoName: string }
    | { ok: false; failure: Record<string, unknown> & { success: false } };

/**
 * The sandbox repo a sandbox chat's PR goes to. Registered workspaces (the
 * project's own checkouts included) are never targets here, and the worktree's
 * `origin` must still be the repo the sandbox cloned.
 */
async function resolveSandboxTarget(
    deps: CreatePullRequestToolDeps,
    repository: string | undefined,
    requestedWorkspaceId: string | undefined,
): Promise<SandboxTarget> {
    const record = readSandboxRecordByWorkspace(deps.store, deps.workspaceId);
    if (requestedWorkspaceId !== undefined && requestedWorkspaceId !== deps.workspaceId) {
        return { ok: false, failure: { success: false, code: 'invalid-repository',
            error: 'This chat runs in a sandbox: registered workspaces, including the project\'s own checkouts, are not PR targets here. '
                + 'Omit repositoryWorkspaceId and name the sandbox repo with `repository`.',
            repositories: (record?.repos ?? []).filter(repo => !repo.readOnly).map(repo => repo.name) } };
    }
    const selection = selectSandboxPullRequestRepo(record, repository);
    if (!selection.ok) {
        return { ok: false, failure: { success: false, code: selection.code, error: selection.error, repositories: selection.repositories } };
    }
    const { repo, root } = selection;
    let remoteUrl: string;
    try {
        remoteUrl = (await (deps.git ?? pullRequestGit).remoteUrl(root)).trim();
    } catch {
        remoteUrl = '';
    }
    if (!remoteUrl) {
        return { ok: false, failure: { success: false, code: 'unknown-remote',
            error: `The sandbox repo ${JSON.stringify(repo.name)} has no \`origin\` remote.`, repository: repo.name } };
    }
    const originId = sandboxRepoOriginId(record!, repo);
    if (resolveCanonicalOriginId({ remoteUrl, workspaceId: deps.workspaceId }) !== originId) {
        return { ok: false, failure: { success: false, code: 'invalid-repository',
            error: `The \`origin\` remote of sandbox repo ${JSON.stringify(repo.name)} no longer points at ${repo.url}.`, repository: repo.name } };
    }
    return { ok: true, root, originId, repoName: repo.name };
}
