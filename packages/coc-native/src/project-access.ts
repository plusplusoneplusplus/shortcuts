/**
 * Adding a repo or folder to a project on the AI's request, resolved natively
 * (`rust/core/src/repo_groups/project_access.rs`).
 *
 * What CoC already has registered is added right away. For anything new,
 * `add_project_repo` adds nothing itself: it resolves what was asked for into
 * a {@link ProjectAccessApproval}, posts it as a card and returns.
 * The approval is stored with the open question, so the server adds exactly
 * what the card showed once the user picks Allow, also after a restart. Was
 * coc `server/workspaces/project-access.ts`.
 */

import * as os from 'node:os';
import type { ProjectContextKind } from './project-context';
import { repoGroupRegistrySnapshot, runRepoGroupOp, type RepoGroupRegistry } from './repo-groups';

/** What the card asks about, and all the server needs to add it. */
export interface ProjectAccessApproval {
    kind: 'project-access';
    projectId: string;
    projectName: string;
    item: ProjectContextKind;
    /** `owner/repo`, or the folder's name. */
    name: string;
    /** The repo's URL, or the full path of a folder or registered clone. */
    location: string;
    /** The computer `location` is on, when it is a path. */
    machine?: string;
    /** A repo's branch; absent = its default branch. */
    branch?: string;
    readOnly: boolean;
    note?: string;
    /** Set when it is already registered on this server. */
    workspaceId?: string;
}

export const PROJECT_ACCESS_ALLOW = 'allow';

/** Order is the display order. */
export const PROJECT_ACCESS_OPTIONS = [
    { value: PROJECT_ACCESS_ALLOW, label: 'Allow' },
    { value: 'deny', label: "Don't Allow" },
];

export interface ProjectAccessRequest {
    /** Exactly one of these three. */
    workspaceId?: string;
    url?: string;
    path?: string;
    branch?: string;
    readOnly?: boolean;
    note?: string;
}

/** The changes an approval makes; coc's project membership. */
export interface ProjectAccessTarget {
    addMember(projectId: string, workspaceId: string, options: { readOnly: boolean; description?: string }): Promise<unknown>;
    addFolder(projectId: string, folder: string, options: { readOnly: boolean; description?: string }): Promise<unknown>;
    addRepo(projectId: string, repo: { url: string; branch?: string; readOnly?: boolean; note?: string }): Promise<unknown>;
}

/** The approval stored on an open question, if it is one of these. */
export function projectAccessOf(question: object): ProjectAccessApproval | undefined {
    const approval = (question as { approval?: ProjectAccessApproval }).approval;
    return approval?.kind === 'project-access' ? approval : undefined;
}

/** The question for clients that only show text and options. */
export function projectAccessQuestion(approval: ProjectAccessApproval): string {
    return runRepoGroupOp('', { op: 'accessQuestion', approval });
}

/** Check a request and describe it for the card. Throws `RepoGroupValidationError`; changes nothing. */
export async function resolveProjectAccess(
    dataDir: string, store: RepoGroupRegistry, projectId: string, request: ProjectAccessRequest,
): Promise<ProjectAccessApproval> {
    return runRepoGroupOp(dataDir, {
        op: 'resolveAccess', groupId: projectId, request, hostname: os.hostname(), home: os.homedir(),
        workspaces: await repoGroupRegistrySnapshot(store),
    });
}

/** Whether CoC already has this repo or folder, so adding it to a project needs no approval. */
export async function isRegisteredAccess(store: RepoGroupRegistry, approval: ProjectAccessApproval): Promise<boolean> {
    return runRepoGroupOp('', { op: 'isRegisteredAccess', approval, workspaces: await repoGroupRegistrySnapshot(store) });
}

/** Add what the user allowed, or what needs no approval. Throws when it can no longer be added. */
export async function applyProjectAccess(membership: ProjectAccessTarget, approval: ProjectAccessApproval): Promise<void> {
    const { projectId, workspaceId, item, location, readOnly, branch, note } = approval;
    const options = { readOnly, ...(note ? { description: note } : {}) };
    if (workspaceId) {
        await membership.addMember(projectId, workspaceId, options);
    } else if (item === 'folder') {
        await membership.addFolder(projectId, location, options);
    } else {
        await membership.addRepo(projectId, { url: location, readOnly, ...(branch ? { branch } : {}), ...(note ? { note } : {}) });
    }
}
