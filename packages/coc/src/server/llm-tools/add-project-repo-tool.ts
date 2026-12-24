/**
 * `add_project_repo` — lets a project orchestrator add a repo or folder to its
 * own project.
 *
 * The project id is bound by the server, never taken from the model. A repo or
 * folder CoC already has is added right away. For a new one the tool adds
 * nothing: it posts a card and returns, and the server adds what the card
 * showed when the user picks Allow (see coc-native `project-access.ts`).
 * The tool is native (coc-native's `llm_tools/project_repos.rs`).
 */

import type { Tool } from '../../agents';
import { getProcessInfo, type ProcessStore } from '@plusplusoneplusplus/forge';
import type { WorkspaceDirectory } from '../servers/workspace-directory';
import type { RepoGroupMembership } from '../workspaces/repo-group-handler';
import {
    applyProjectAccess,
    isRegisteredAccess,
    resolveProjectAccess,
    type ProjectAccessApproval,
    type ProjectAccessRequest,
} from '@plusplusoneplusplus/coc-native';
import { postProjectAccessQuestion, type AskUserToolDeps } from './ask-user-tool';
import { nativeTool } from './native-tool';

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
    const { projectId, dataDir, store, directory, membership, processId, askUser } = deps;
    return nativeTool<AddProjectRepoArgs>(ADD_PROJECT_REPO_TOOL_NAME, {
        served: true,
        context: () => ({ projectId, processId, can: { ask: !!askUser && askUser.isInteractive?.() !== false } }),
        host: {
            'workspaces.registered': async (id: string) => (await store.getWorkspaces()).some(ws => ws.id === id),
            'directory.list': () => directory.list(),
            'projects.resolveAccess': (request: ProjectAccessRequest) => resolveProjectAccess(dataDir, store, projectId, request),
            'projects.isRegistered': (approval: ProjectAccessApproval) => isRegisteredAccess(store, approval),
            'projects.applyAccess': (approval: ProjectAccessApproval) => applyProjectAccess(membership, approval),
            'questions.open': async () => processId ? (await getProcessInfo(store, processId))?.pendingAskUser ?? [] : [],
            'projects.askAccess': (approval: ProjectAccessApproval) => postProjectAccessQuestion(askUser!, approval),
        },
    });
}
