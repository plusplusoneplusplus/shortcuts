/**
 * Factory for the `create_pull_request` LLM tool.
 *
 * The tool is native (coc-native's `llm_tools/pull_requests.rs`); this side
 * binds the server around it.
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
import { pullRequestGit, type LlmToolHost, type PullRequestGit } from '@plusplusoneplusplus/coc-native';
import { buildRepoGroupAccessPolicy, resolveRepoGroupMembers } from '../workspaces/repo-group-workspace';
import type { CreateTriggerFn } from '../triggers/create-trigger-service';
import {
    recordPullRequestBinding,
    recordPullRequestBindingForOrigin,
    type PrBindingWriterStore,
} from '../processes/record-pull-request-binding';
import { readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';
import { callNativeToolSync, nativeTool } from './native-tool';
import { authRefusalReason, clearAuthRefusal, postAuthRefusal } from './decision-tools';
import { selectSandboxPullRequestRepo } from '../sandboxes/sandbox-pr-repo';
import { recordSandboxRepoPullRequest } from '../sandboxes/sandbox-pr-record';
import { autoArmPrRepair } from '../triggers/pr-auto-repair';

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

type Trigger = Awaited<ReturnType<CreateTriggerFn>>;

/** What the tool asks of the server; `refused` is a `CreatePullRequestError`. */
function host(deps: CreatePullRequestToolDeps): LlmToolHost {
    const { store, workspaceId, processId } = deps;
    const run = deps.createPullRequest ?? ((input: CreatePullRequestInput) => defaultCreatePullRequest(input, { dataDir: deps.dataDir }));
    // A bare store has no chat record to mark.
    const marked = () => store.updateProcess && (store.getProcess || store.getProcessInfo) ? store as Parameters<typeof postAuthRefusal>[0] : undefined;
    const warn = (what: string) => (err: unknown) => {
        getLogger().warn(LogCategory.AI, `[create_pull_request] ${what}: ${err instanceof Error ? err.message : String(err)}`);
    };
    return {
        'workspaces.list': async () => (await store.getWorkspaces()).map(({ id, rootPath, virtual }) => ({ id, rootPath, virtual })),
        'projects.members': async () => {
            const members = await resolveRepoGroupMembers(deps.dataDir ?? path.join(os.homedir(), '.coc'), store, workspaceId, { strict: true });
            return { ids: [...new Set(members.map(member => member.workspaceId))], live: buildRepoGroupAccessPolicy(members).liveMembers };
        },
        'sandboxes.record': () => readSandboxRecordByWorkspace(store, workspaceId),
        'sandboxes.selectRepo': (name?: string) => selectSandboxPullRequestRepo(readSandboxRecordByWorkspace(store, workspaceId), name ?? undefined),
        'sandboxes.recordPullRequest': (repo: string, pr: { url: string; id: number; draft: boolean }) => { recordSandboxRepoPullRequest(store, workspaceId, repo, pr); },
        'git.remoteUrl': (root: string) => (deps.git ?? pullRequestGit).remoteUrl(root),
        'pullRequests.create': async (input: CreatePullRequestInput) => {
            try {
                return await run(input);
            } catch (err) {
                if (!(err instanceof CreatePullRequestError)) throw err;
                return { refused: { code: err.code, message: err.message, commit: err.commit, ...err.refusal } };
            }
        },
        // The PR exists by now, so a failed link is only logged.
        'pullRequests.bind': async (repositoryId: string, originId: string | null | undefined, prId: number, preserveOwner: boolean) => {
            try {
                return originId == null
                    ? await recordPullRequestBinding(store, repositoryId, processId, prId, preserveOwner)
                    : recordPullRequestBindingForOrigin(store, originId, processId, prId, preserveOwner);
            } catch (err) {
                return warn(`PR ${prId} created but the chat binding failed`)(err);
            }
        },
        'authRefusal.post': (provider: 'github' | 'ado', step: 'push' | 'pull-request') =>
            postAuthRefusal(marked(), processId, authRefusalReason(provider, step)).catch(warn('could not post the auth-refusal mark')),
        'authRefusal.clear': () => clearAuthRefusal(marked(), processId).catch(warn('could not clear the auth-refusal mark')),
        'triggers.available': () => !!deps.getCreateTrigger?.(),
        'triggers.create': (event: Trigger['event']) => deps.getCreateTrigger!()!(workspaceId, { processId, event }, true),
        // The live setting, for coc-server when it owns the watches.
        'triggers.autoArmOn': () => deps.autoRepairProjectThreads?.() ?? true,
        'triggers.autoArm': async (originId: string, prId: string) => {
            const armed = await autoArmPrRepair({
                getDatabase: store.getDatabase?.bind(store),
                createTrigger: deps.getCreateTrigger?.(),
                enabled: deps.autoRepairProjectThreads,
            }, workspaceId, processId, { originId, prId });
            return armed.armed ? armed.trigger : undefined;
        },
    };
}

export function createCreatePullRequestTool(deps: CreatePullRequestToolDeps): { tool: Tool<CreatePullRequestArgs> } {
    return {
        tool: nativeTool<CreatePullRequestArgs>(CREATE_PULL_REQUEST_TOOL_NAME, {
            context: () => ({
                workspaceId: deps.workspaceId,
                workingDirectory: deps.workingDirectory,
                processId: deps.processId,
            }),
            host: host(deps),
            served: true,
        }),
    };
}

/** What the chat should do once an Auto-fix monitor watches its PR: end the turn. */
export function autoFixWatchNote(scope: 'ci' | 'ci-and-conflicts' | undefined, autoMerge: boolean): string {
    return callNativeToolSync('pullRequests.watchNote', { scope, autoMerge });
}
