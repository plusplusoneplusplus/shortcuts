/**
 * `add_project_repo` — lets a project orchestrator add an already-registered
 * repo to its own project.
 *
 * The project id is bound by the server, never taken from the model. The repo
 * reference resolves like `send_message` `workspaceId` (an id from
 * `list_workspaces`, or a repo name), and the change goes through the same
 * server path as UpdateProject (repo-group update), which validates the member.
 * It only adds: it never removes members or registers new repos.
 */

import { defineTool, type Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { WorkspaceDirectory } from '../servers/workspace-directory';
import { isRepoGroupWorkspaceId, REPO_GROUP_DESCRIPTION_MAX_LENGTH, type RepoGroupMember } from '../workspaces/repo-group-workspace';
import type { RepoGroupMembership } from '../workspaces/repo-group-handler';
import { resolveCreateTarget } from './send-to-conversation-tool';

export const ADD_PROJECT_REPO_TOOL_NAME = 'add_project_repo';

export interface AddProjectRepoArgs {
    workspaceId: string;
    readOnly?: boolean;
    description?: string;
}

export interface AddProjectRepoResult {
    added: { workspaceId: string; name?: string };
    members: Array<Pick<RepoGroupMember, 'workspaceId' | 'name' | 'readOnly' | 'description' | 'stale'>>;
}

export function createAddProjectRepoTool(deps: {
    projectId: string;
    store: ProcessStore;
    directory: WorkspaceDirectory;
    membership: Pick<RepoGroupMembership, 'addMember'>;
}): Tool<AddProjectRepoArgs> {
    return defineTool<AddProjectRepoArgs>(ADD_PROJECT_REPO_TOOL_NAME, {
        description:
            'Add a repo to this project, so every chat and thread in the project can use it. '
            + 'Use it when the user asks to add a repo to the project, or agrees that a task needs a repo the project does not have yet. '
            + 'The repo must already be registered on this server: pass its id from `list_workspaces`, or its name. '
            + 'This tool cannot add projects, repos on other servers, or new folders, and cannot remove members. '
            + 'Returns the updated member list.',
        parameters: {
            type: 'object',
            properties: {
                workspaceId: {
                    type: 'string',
                    description: 'The repo to add: a workspace id from `list_workspaces`, or a repo name.',
                },
                readOnly: {
                    type: 'boolean',
                    description: 'Make the repo read-only in this project. Omit for read-write.',
                },
                description: {
                    type: 'string',
                    description: `Short note on what this repo is for in the project (at most ${REPO_GROUP_DESCRIPTION_MAX_LENGTH} characters).`,
                },
            },
            required: ['workspaceId'],
        },
        handler: async (args): Promise<AddProjectRepoResult | { error: string }> => {
            if (!isRepoGroupWorkspaceId(deps.projectId)) {
                return { error: 'This chat is not in a project, so there is no project to add a repo to.' };
            }
            const requested = typeof args?.workspaceId === 'string' ? args.workspaceId.trim() : '';
            if (!requested) return { error: 'workspaceId must be a non-empty string' };
            if (args.readOnly !== undefined && typeof args.readOnly !== 'boolean') return { error: 'readOnly must be a boolean' };
            if (args.description !== undefined && typeof args.description !== 'string') return { error: 'description must be a string' };
            try {
                const target = await resolveCreateTarget({ store: deps.store, directory: deps.directory, requested });
                if ('error' in target) return { error: target.error };
                if (target.kind === 'remote') {
                    return { error: `'${requested}' is on another server. Only repos registered on this server can be added to the project.` };
                }
                const members = await deps.membership.addMember(deps.projectId, target.workspaceId, {
                    ...(args.readOnly !== undefined ? { readOnly: args.readOnly } : {}),
                    ...(args.description ? { description: args.description } : {}),
                });
                const added = members.find(member => member.workspaceId === target.workspaceId);
                return {
                    added: { workspaceId: target.workspaceId, ...(added?.name ? { name: added.name } : {}) },
                    members: members.map(member => ({
                        workspaceId: member.workspaceId,
                        ...(member.name ? { name: member.name } : {}),
                        readOnly: member.readOnly,
                        ...(member.description ? { description: member.description } : {}),
                        stale: member.stale,
                    })),
                };
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
}
