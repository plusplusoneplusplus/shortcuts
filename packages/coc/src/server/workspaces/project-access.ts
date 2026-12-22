/**
 * Adding a repo or folder to a project on the AI's request.
 *
 * What CoC already has registered is added right away. For anything new,
 * `add_project_repo` adds nothing itself: it resolves what was asked for into
 * a {@link ProjectAccessApproval}, posts it as a card and returns.
 * The approval is stored with the open question, so the server adds exactly
 * what the card showed once the user picks Allow, also after a restart.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { listProjectContext, parseContextRepoUrl, type ParsedContextRepo, type ProjectContextKind } from './project-context';
import type { RepoGroupMembership } from './repo-group-handler';
import {
    REPO_GROUP_DESCRIPTION_MAX_LENGTH, RepoGroupValidationError, isSafeBranchName, readRepoGroup,
} from './repo-group-workspace';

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

/** The approval stored on an open question, if it is one of these. */
export function projectAccessOf(question: object): ProjectAccessApproval | undefined {
    const approval = (question as { approval?: ProjectAccessApproval }).approval;
    return approval?.kind === 'project-access' ? approval : undefined;
}

/** The question for clients that only show text and options. */
export function projectAccessQuestion(approval: ProjectAccessApproval): string {
    const what = approval.item === 'folder' ? 'folder' : 'repository';
    const where = [approval.location, approval.machine && `on ${approval.machine}`, approval.branch && `branch ${approval.branch}`].filter(Boolean).join(', ');
    return `Add the ${what} ${approval.name} to ${approval.projectName}?\n\n${where} (${approval.readOnly ? 'read only' : 'read and write'})`;
}

function isWithin(child: string, parent: string): boolean {
    const rel = path.relative(parent, child);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The folder's real path, so the card shows where a link leads. */
function resolveFolder(input: string, dataDir: string): string {
    const expanded = /^~(?=$|[\\/])/.test(input) ? path.join(os.homedir(), input.slice(1)) : input;
    if (!path.isAbsolute(expanded)) throw new RepoGroupValidationError('path must be the folder\'s full path');
    if (!fs.statSync(expanded, { throwIfNoEntry: false })?.isDirectory()) {
        throw new RepoGroupValidationError(`${expanded} is not a folder on ${os.hostname()}`);
    }
    const real = fs.realpathSync.native(expanded);
    const home = fs.realpathSync.native(os.homedir());
    const data = fs.existsSync(dataDir) ? fs.realpathSync.native(dataDir) : path.resolve(dataDir);
    if (isWithin(home, real) || isWithin(data, real) || isWithin(real, data)) {
        throw new RepoGroupValidationError(`${real} is too broad or holds CoC's own data; choose a folder inside it`);
    }
    return real;
}

function realPath(folder: string): string {
    try { return fs.realpathSync.native(folder); } catch { return path.resolve(folder); }
}

/** Check a request and describe it for the card. Throws {@link RepoGroupValidationError}; changes nothing. */
export async function resolveProjectAccess(
    dataDir: string,
    store: Pick<ProcessStore, 'getWorkspaces'>,
    projectId: string,
    request: ProjectAccessRequest,
): Promise<ProjectAccessApproval> {
    const group = readRepoGroup(dataDir, projectId);
    if (!group) throw new RepoGroupValidationError('Project not found');
    const note = request.note?.trim();
    if (note && note.length > REPO_GROUP_DESCRIPTION_MAX_LENGTH) {
        throw new RepoGroupValidationError(`description exceeds ${REPO_GROUP_DESCRIPTION_MAX_LENGTH} characters`);
    }
    const branch = request.branch?.trim();
    if (branch && !request.url) throw new RepoGroupValidationError('branch goes with url only');
    if (branch && !isSafeBranchName(branch)) throw new RepoGroupValidationError(`"${branch}" is not a valid branch name`);
    const common = {
        kind: 'project-access' as const, projectId, projectName: group.name,
        readOnly: request.readOnly === true, ...(note ? { note } : {}),
    };

    if (request.url) {
        const url = request.url.trim();
        const repo = parseContextRepoUrl(url);
        const items = await listProjectContext(dataDir, store, projectId) ?? [];
        if (items.some(item => item.url && tryParseRepo(item.url)?.key === repo.key)) {
            throw new RepoGroupValidationError(`${repo.name} is already in this project`);
        }
        return { ...common, item: repo.kind, name: repo.name, location: url, ...(branch ? { branch } : {}) };
    }

    const workspaces = await store.getWorkspaces();
    let workspace: WorkspaceInfo | undefined;
    let folder: string;
    if (request.path) {
        folder = resolveFolder(request.path.trim(), dataDir);
        workspace = workspaces.find(ws => !ws.virtual && ws.rootPath && realPath(ws.rootPath) === folder);
    } else {
        workspace = workspaces.find(ws => ws.id === request.workspaceId);
        if (!workspace || workspace.virtual) throw new RepoGroupValidationError(`"${request.workspaceId}" is not a repo workspace`);
        folder = workspace.rootPath;
    }
    if (workspace && group.members.includes(workspace.id)) {
        throw new RepoGroupValidationError(`"${workspace.name}" is already in this project`);
    }
    // A registered clone reads as its repo; the card still shows the folder it is in.
    const repo = workspace?.remoteUrl ? tryParseRepo(workspace.remoteUrl) : undefined;
    return {
        ...common, item: repo?.kind ?? 'folder', name: repo?.name ?? (workspace?.name || path.basename(folder)), location: folder, machine: os.hostname(),
        ...(workspace ? { workspaceId: workspace.id } : {}),
    };
}

function tryParseRepo(url: string): ParsedContextRepo | undefined {
    try { return parseContextRepoUrl(url); } catch { return undefined; }
}

/** Whether CoC already has this repo or folder, so adding it to a project needs no approval. */
export async function isRegisteredAccess(store: Pick<ProcessStore, 'getWorkspaces'>, approval: ProjectAccessApproval): Promise<boolean> {
    if (approval.workspaceId) return true;
    const key = approval.item === 'folder' ? undefined : tryParseRepo(approval.location)?.key;
    if (!key) return false;
    return (await store.getWorkspaces()).some(ws => !ws.virtual && !!ws.remoteUrl && tryParseRepo(ws.remoteUrl)?.key === key);
}

/** Add what the user allowed, or what needs no approval. Throws when it can no longer be added. */
export async function applyProjectAccess(
    membership: Pick<RepoGroupMembership, 'addMember' | 'addFolder' | 'addRepo'>,
    approval: ProjectAccessApproval,
): Promise<void> {
    const options = { readOnly: approval.readOnly, ...(approval.note ? { description: approval.note } : {}) };
    if (approval.workspaceId) {
        await membership.addMember(approval.projectId, approval.workspaceId, options);
    } else if (approval.item === 'folder') {
        await membership.addFolder(approval.projectId, approval.location, options);
    } else {
        await membership.addRepo(approval.projectId, {
            url: approval.location, readOnly: approval.readOnly,
            ...(approval.branch ? { branch: approval.branch } : {}), ...(approval.note ? { note: approval.note } : {}),
        });
    }
}
