/**
 * Client for a project's context (ProjectService context RPCs): the folders and
 * repos every chat in the project works in, and the repo pickers' listings from
 * the accounts connected on the project's server.
 */
import type { MessageInitShape } from '@bufbuild/protobuf';
import {
    CheckoutState, ContextKind, ProjectService,
    type ContextItem, type ListRemoteReposRequestSchema, type RemoteEntry,
} from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';

export type ProjectContextKind = 'folder' | 'github' | 'ado' | 'git';
export type ProjectCheckoutState = 'own' | 'managed' | 'none' | 'cloning' | 'failed';

export interface ProjectContextItem {
    /** A member's workspace id, or `repo:<key>` for a repo with no checkout yet. */
    id: string;
    kind: ProjectContextKind;
    name: string;
    url?: string;
    webUrl?: string;
    branch?: string;
    workspaceId?: string;
    rootPath?: string;
    readOnly: boolean;
    note?: string;
    checkout: ProjectCheckoutState;
    checkoutError?: string;
    missing?: boolean;
    machine?: string;
    /** Files pinned from this item for every chat, relative to its checkout. */
    pinnedFiles?: string[];
}

export interface RemoteRepoSummary {
    /** `owner/name` on GitHub, the repo name on Azure DevOps. */
    name: string;
    url: string;
    webUrl?: string;
    defaultBranch?: string;
    private?: boolean;
}

export interface AddProjectRepoInput {
    url: string;
    branch?: string;
    readOnly?: boolean;
    note?: string;
}

export interface UpdateProjectContextInput {
    /** null goes back to the repo's default branch. */
    branch?: string | null;
    readOnly?: boolean;
    note?: string | null;
}

const KIND: Record<ContextKind, ProjectContextKind> = {
    [ContextKind.UNSPECIFIED]: 'git', [ContextKind.FOLDER]: 'folder', [ContextKind.GITHUB]: 'github', [ContextKind.ADO]: 'ado', [ContextKind.GIT]: 'git',
};
const CHECKOUT: Record<CheckoutState, ProjectCheckoutState> = {
    [CheckoutState.UNSPECIFIED]: 'none', [CheckoutState.OWN]: 'own', [CheckoutState.MANAGED]: 'managed',
    [CheckoutState.NONE]: 'none', [CheckoutState.CLONING]: 'cloning', [CheckoutState.FAILED]: 'failed',
};

/** Proto item -> the panel's shape: empty strings and lists drop out. */
export function fromContextItem(item: ContextItem): ProjectContextItem {
    return {
        id: item.id,
        kind: KIND[item.kind],
        name: item.name,
        ...(item.url ? { url: item.url } : {}),
        ...(item.webUrl ? { webUrl: item.webUrl } : {}),
        ...(item.branch ? { branch: item.branch } : {}),
        ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
        ...(item.rootPath ? { rootPath: item.rootPath } : {}),
        readOnly: item.readOnly,
        ...(item.note ? { note: item.note } : {}),
        checkout: CHECKOUT[item.checkout],
        ...(item.checkoutError ? { checkoutError: item.checkoutError } : {}),
        ...(item.missing ? { missing: true } : {}),
        ...(item.machine ? { machine: item.machine } : {}),
        ...(item.pinnedFiles.length > 0 ? { pinnedFiles: [...item.pinnedFiles] } : {}),
    };
}

function fromRemoteEntry(entry: RemoteEntry): RemoteRepoSummary {
    return {
        name: entry.name,
        url: entry.url,
        ...(entry.webUrl ? { webUrl: entry.webUrl } : {}),
        ...(entry.defaultBranch ? { defaultBranch: entry.defaultBranch } : {}),
        ...(entry.private ? { private: true } : {}),
    };
}

const projects = (baseUrl?: string) => createRpcClient(ProjectService, rpcTargetForBaseUrl(baseUrl));
const items = (res: { items: ContextItem[] }) => res.items.map(fromContextItem);

export async function listProjectContext(groupId: string, baseUrl?: string): Promise<ProjectContextItem[]> {
    return items(await projects(baseUrl).listContextItems({ projectId: groupId }));
}

export async function addProjectRepos(groupId: string, repos: AddProjectRepoInput[], baseUrl?: string): Promise<ProjectContextItem[]> {
    return items(await projects(baseUrl).createContextItems({ projectId: groupId, repos }));
}

export async function updateProjectContextItem(groupId: string, itemId: string, patch: UpdateProjectContextInput, baseUrl?: string): Promise<ProjectContextItem[]> {
    const paths = [
        ...(patch.branch !== undefined ? ['branch'] : []),
        ...(patch.readOnly !== undefined ? ['read_only'] : []),
        ...(patch.note !== undefined ? ['note'] : []),
    ];
    return items(await projects(baseUrl).updateContextItem({
        projectId: groupId,
        item: { id: itemId, branch: patch.branch ?? '', readOnly: patch.readOnly ?? false, note: patch.note ?? '' },
        updateMask: { paths },
    }));
}

export async function removeProjectContextItem(groupId: string, itemId: string, baseUrl?: string): Promise<ProjectContextItem[]> {
    return items(await projects(baseUrl).deleteContextItem({ projectId: groupId, itemId }));
}

/** Pin or unpin a file from a repo or folder (path relative to its checkout). */
export async function pinProjectContextFile(groupId: string, itemId: string, filePath: string, pinned: boolean, baseUrl?: string): Promise<ProjectContextItem[]> {
    const client = projects(baseUrl);
    const current = (await client.listContextItems({ projectId: groupId })).items.find(i => i.id === itemId)?.pinnedFiles ?? [];
    const path = filePath.trim();
    const pinnedFiles = [...current.filter(p => p !== path), ...(pinned ? [path] : [])];
    return items(await client.updateContextItem({
        projectId: groupId, item: { id: itemId, pinnedFiles }, updateMask: { paths: ['pinned_files'] },
    }));
}

/** Starts cloning a repo that has no checkout on the project's server. */
export async function cloneProjectContextItem(groupId: string, itemId: string, baseUrl?: string): Promise<ProjectContextItem[]> {
    return items(await projects(baseUrl).updateContextItem({
        projectId: groupId, item: { id: itemId, checkout: CheckoutState.CLONING }, updateMask: { paths: ['checkout'] },
    }));
}

async function listRemote(source: MessageInitShape<typeof ListRemoteReposRequestSchema>['source'], baseUrl?: string): Promise<RemoteEntry[]> {
    return (await projects(baseUrl).listRemoteRepos({ source })).entries;
}

export async function listGitHubRepos(query: string, baseUrl?: string): Promise<RemoteRepoSummary[]> {
    return (await listRemote({ case: 'github', value: { query: query.trim() } }, baseUrl)).map(fromRemoteEntry);
}

export async function listAdoOrganizations(baseUrl?: string): Promise<string[]> {
    return (await listRemote({ case: 'adoOrgs', value: {} }, baseUrl)).map(e => e.name);
}

export async function listAdoProjects(org: string, baseUrl?: string): Promise<string[]> {
    return (await listRemote({ case: 'adoProjects', value: { org } }, baseUrl)).map(e => e.name);
}

export async function listAdoRepos(org: string, project: string, baseUrl?: string): Promise<RemoteRepoSummary[]> {
    return (await listRemote({ case: 'ado', value: { org, project } }, baseUrl)).map(fromRemoteEntry);
}
