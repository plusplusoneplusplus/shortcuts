/**
 * Factory for the `create_pull_request` LLM tool.
 *
 * Creates a GitHub (`gh`) or Azure DevOps (`az repos`) pull request for the
 * calling chat's repo or selected group member through the shared create-PR service, then writes the
 * chat ↔ PR binding for the calling process. The shared PR detector also reads
 * successful results for the live composer and task-completion binding backstop.
 *
 * Autopilot-only: the executor passes these deps only for write-capable turns,
 * so ask/read-only chats never see the tool.
 *
 * Per-invocation factory: the chat owner is bound at construction. An explicit
 * repository workspace must be that repo or a writable member of its group.
 */

import * as os from 'os';
import * as path from 'path';
import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';
import type { Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-workflow';
import {
    createPullRequest as defaultCreatePullRequest,
    CreatePullRequestError,
    type CreatePullRequestInput,
    type CreatePullRequestResult,
    type PullRequestMergeMethod,
} from '../git/create-pull-request-service';
import { isRepoGroupWorkspaceId, resolveRepoGroupMembers } from '../workspaces/repo-group-workspace';
import { buildRepoGroupAccessPolicy } from '../workspaces/repo-group-access-policy';
import type { CreateTriggerFn } from '../triggers/create-trigger-service';
import type { RegisterSentinelPrOutcome } from '../triggers/sentinel-pr-outcome-service';
import { bareTaskIdForProcess, recordPullRequestBinding, type RecordPullRequestBindingResult, type PrBindingWriterStore } from '../processes/record-pull-request-binding';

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
    store: PrBindingWriterStore;
    /** Late-bound, absent when trigger infrastructure is unavailable. */
    getCreateTrigger?: () => CreateTriggerFn | undefined;
    getRegisterPrOutcome?: () => RegisterSentinelPrOutcome | undefined;
    /** Injectable service (tests). Defaults to the shared create-PR service. */
    createPullRequest?: (input: CreatePullRequestInput) => Promise<CreatePullRequestResult>;
}

export interface CreatePullRequestArgs {
    repositoryWorkspaceId?: string;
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
    const run = deps.createPullRequest ?? ((input: CreatePullRequestInput) => defaultCreatePullRequest(input));

    const tool = defineTool<CreatePullRequestArgs>(CREATE_PULL_REQUEST_TOOL_NAME, {
        description:
            'Create a pull request for this chat\'s repo or a selected group member (GitHub via `gh`, Azure DevOps via `az repos`; the provider '
            + 'comes from the origin remote). Pass `repositoryWorkspaceId` as the exact member workspace ID for repo groups; '
            + 'multiple members require an explicit selection. Names and paths are not selectors. Use this ONLY when the user explicitly asks to create, open, or submit a '
            + 'PR — never on your own initiative. Do not run `gh pr create` / `az repos pr create` yourself; this tool '
            + 'is what links the PR to the chat. Two modes: pass `commits` (a SHA, a list of SHAs, or `A..B`) to '
            + 'cherry-pick those commits onto a fresh branch off origin/<base> in a temporary worktree (your checkout '
            + 'is untouched; any conflict aborts the whole run and reports the conflicting SHA — do NOT try to resolve '
            + 'it); or omit `commits` to open a PR from the current branch (pushed if needed). If the branch already '
            + 'has an open PR, that PR is returned. Uses the user\'s existing gh/az login.',
        parameters: {
            type: 'object',
            properties: {
                repositoryWorkspaceId: { type: 'string', description: 'Exact registered repository workspace ID. In a repo group, select a writable member; required when the group has multiple members. In a single repo, omit or use this chat’s workspace ID.' },
                title: { type: 'string', description: 'PR title.' },
                body: { type: 'string', description: 'Markdown explaining what changed, why, and material validation/limitations; omit SHA manifests and internal automation bookkeeping unless requested (keep exact SHAs in tool arguments/job evidence).' },
                base: { type: 'string', description: 'Target branch. Defaults to the repo\'s default branch.' },
                draft: { type: 'boolean', description: 'Open as a draft PR. Default false.' },
                autoFix: { type: 'boolean', description: 'Opt into Auto-fix CI & conflicts: authorize validated repairs, commits and pushes to this existing PR in its owner conversation, including green-CI merge conflicts. Explicit true upgrades a CI-only monitor; false/omitted preserves its scope. Set true only with user authorization for both CI and conflict repairs; does not bypass approvals or auto-merge policy.' },
                autoMerge: { type: 'boolean', description: 'Turn on auto-merge. Default false. Set true only when authorized by the user, including invoking a skill with a documented auto-merge default; pass false when the user disables it.' },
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
            const requested = a.repositoryWorkspaceId;
            const workspaces = await deps.store.getWorkspaces();
            const workspace = workspaces.find(ws => ws.id === deps.workspaceId);
            let repositoryWorkspaceId = deps.workspaceId;
            let repoRoot = deps.workingDirectory || workspace?.rootPath;
            if (isRepoGroupWorkspaceId(deps.workspaceId)) {
                try {
                    if (!workspace) throw new Error('The current repo group is not registered.');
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
                        throw new Error('repositoryWorkspaceId must select an available, writable repository member of this group.');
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
                    return {
                        success: false,
                        code: err.code,
                        error: err.message,
                        ...(err.commit ? { commit: err.commit } : {}),
                    };
                }
                return { success: false, code: 'command-failed', error: err instanceof Error ? err.message : String(err) };
            }

            let binding: RecordPullRequestBindingResult | undefined;
            try {
                binding = await recordPullRequestBinding(deps.store, repositoryWorkspaceId, deps.processId, result.id,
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
            }
            let prOutcome;
            try {
                prOutcome = await deps.getRegisterPrOutcome?.()?.(deps.workspaceId, deps.processId, result.url);
            } catch (error) {
                prOutcome = { registered: false, warning: error instanceof Error ? error.message : String(error) };
            }
            return { success: true, ...result, bound: binding?.taskId === bareTaskIdForProcess(deps.processId), autoFix,
                ...(prOutcome ? { prOutcome } : {}) };
        },
    });

    return { tool };
}
