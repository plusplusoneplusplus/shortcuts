/**
 * `add_project_repo` — lets a project orchestrator add a repo or folder to its
 * own project.
 *
 * The project id is bound by the server, never taken from the model. A repo or
 * folder CoC already has is added right away. For a new one the tool adds
 * nothing: it posts a card and returns, and the server adds what the card
 * showed when the user picks Allow (see coc-native `project-access.ts`).
 */

import { defineTool, type Tool } from '../../agents';
import { getProcessInfo, type ProcessStore } from '@plusplusoneplusplus/forge';
import type { WorkspaceDirectory } from '../servers/workspace-directory';
import { isRepoGroupWorkspaceId, REPO_GROUP_DESCRIPTION_MAX_LENGTH } from '../workspaces/repo-group-workspace';
import type { RepoGroupMembership } from '../workspaces/repo-group-handler';
import {
    applyProjectAccess,
    isRegisteredAccess,
    projectAccessOf,
    resolveProjectAccess,
    type ProjectAccessApproval,
} from '@plusplusoneplusplus/coc-native';
import { postProjectAccessQuestion, type AskUserToolDeps } from './ask-user-tool';
import { resolveCreateTarget } from './send-to-conversation-tool';

export const ADD_PROJECT_REPO_TOOL_NAME = 'add_project_repo';

export interface AddProjectRepoArgs {
    workspaceId?: string;
    url?: string;
    branch?: string;
    path?: string;
    readOnly?: boolean;
    description?: string;
}

export type AddProjectRepoResult = {
    status: 'added';
    added: Pick<ProjectAccessApproval, 'name' | 'location' | 'readOnly'>;
} | {
    status: 'posted';
    batchId: string;
    questionIds: string[];
    /** What the card asks about; the answered card is rebuilt from it. */
    approval: ProjectAccessApproval;
    guidance: string;
};

const POSTED_GUIDANCE =
    'The approval card is posted and nothing is added yet. Do not wait, ask again, or say it was added. '
    + 'Continue with work that does not need it, or end your turn. The answer arrives later as a new user message.';

const STRING_ARGS = ['workspaceId', 'url', 'branch', 'path', 'description'] as const;

export function createAddProjectRepoTool(deps: {
    projectId: string;
    dataDir: string;
    store: ProcessStore;
    directory: WorkspaceDirectory;
    membership: Pick<RepoGroupMembership, 'addMember' | 'addFolder' | 'addRepo'>;
    processId?: string;
    /** Posts the card; absent when this chat has no question cards. */
    askUser?: Pick<AskUserToolDeps, 'emitQuestions' | 'computeTurnIndex' | 'isInteractive'>;
}): Tool<AddProjectRepoArgs> {
    return defineTool<AddProjectRepoArgs>(ADD_PROJECT_REPO_TOOL_NAME, {
        description:
            'Add a repo or folder to this project, so every chat and thread in the project can use it. '
            + 'Use it when the user asks to add one, or a task needs one the project does not have yet. '
            + 'Pass exactly one of `workspaceId` (a repo already registered on this server), `url` (a GitHub, Azure DevOps or other git repo) '
            + 'or `path` (a folder on this server\'s computer). '
            + 'One that is already registered on this server is added right away (status `added`). '
            + 'For a new one it posts a card with Allow and Don\'t Allow and returns at once (status `posted`); nothing is added until the user allows it, and their answer arrives later as a new user message. '
            + 'It cannot add projects or repos registered on other servers, and cannot remove members.',
        parameters: {
            type: 'object',
            properties: {
                workspaceId: {
                    type: 'string',
                    description: 'A registered repo: a workspace id from `list_workspaces`, or a repo name.',
                },
                url: {
                    type: 'string',
                    description: 'A repo URL without credentials, e.g. https://github.com/owner/repo.',
                },
                branch: {
                    type: 'string',
                    description: 'With `url` only: the branch to use. Omit for the default branch.',
                },
                path: {
                    type: 'string',
                    description: 'The full path of a folder on this server\'s computer. `~` is the home folder.',
                },
                readOnly: {
                    type: 'boolean',
                    description: 'Make it read-only in this project. Omit for read-write.',
                },
                description: {
                    type: 'string',
                    description: `Short note on what it is for in the project (at most ${REPO_GROUP_DESCRIPTION_MAX_LENGTH} characters).`,
                },
            },
        },
        handler: async (args): Promise<AddProjectRepoResult | { error: string }> => {
            if (!isRepoGroupWorkspaceId(deps.projectId)) {
                return { error: 'This chat is not in a project, so there is no project to add a repo to.' };
            }
            for (const name of STRING_ARGS) {
                if (args?.[name] !== undefined && typeof args[name] !== 'string') return { error: `${name} must be a string` };
            }
            if (args?.readOnly !== undefined && typeof args.readOnly !== 'boolean') return { error: 'readOnly must be a boolean' };
            const requested = args?.workspaceId?.trim();
            const url = args?.url?.trim();
            const folder = args?.path?.trim();
            if ([requested, url, folder].filter(Boolean).length !== 1) return { error: 'Pass exactly one of workspaceId, url or path' };
            try {
                let workspaceId: string | undefined;
                if (requested) {
                    const target = await resolveCreateTarget({ store: deps.store, directory: deps.directory, requested });
                    if ('error' in target) return { error: target.error };
                    if (target.kind === 'remote') {
                        return { error: `'${requested}' is on another server. Pass the repo's url instead.` };
                    }
                    workspaceId = target.workspaceId;
                }
                const approval = await resolveProjectAccess(deps.dataDir, deps.store, deps.projectId, {
                    workspaceId, url, path: folder, branch: args.branch, readOnly: args.readOnly, note: args.description,
                });
                if (await isRegisteredAccess(deps.store, approval)) {
                    await applyProjectAccess(deps.membership, approval);
                    return { status: 'added', added: { name: approval.name, location: approval.location, readOnly: approval.readOnly } };
                }
                if (!deps.askUser || deps.askUser.isInteractive?.() === false) {
                    return { error: 'Adding something new to the project needs the user\'s approval, and nobody can answer in this run. Nothing was added.' };
                }
                const open = deps.processId ? (await getProcessInfo(deps.store, deps.processId))?.pendingAskUser ?? [] : [];
                if (open.some(question => projectAccessOf(question)?.location === approval.location)) {
                    return { error: `A card asking to add ${approval.name} is already waiting for the user. Do not ask again.` };
                }
                return { status: 'posted', ...await postProjectAccessQuestion(deps.askUser, approval), approval, guidance: POSTED_GUIDANCE };
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
}
