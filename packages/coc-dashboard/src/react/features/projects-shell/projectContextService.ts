/**
 * Client for a project's context (`/api/repo-groups/:id/context`): the folders
 * and repos every chat in the project works in, and the repo pickers' listings
 * (`/api/context-repos/*`) from the accounts connected on the project's server.
 */
import { getCocClientFor } from '../../api/cocClient';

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

type Items = { items: ProjectContextItem[] };

function contextPath(groupId: string, suffix = ''): string {
    return `/repo-groups/${encodeURIComponent(groupId)}/context${suffix}`;
}

export async function listProjectContext(groupId: string, baseUrl?: string): Promise<ProjectContextItem[]> {
    return (await getCocClientFor(baseUrl).request<Items>(contextPath(groupId))).items;
}

export async function addProjectRepos(groupId: string, repos: AddProjectRepoInput[], baseUrl?: string): Promise<ProjectContextItem[]> {
    return (await getCocClientFor(baseUrl).request<Items>(contextPath(groupId), { method: 'POST', body: { repos } })).items;
}

export async function updateProjectContextItem(groupId: string, itemId: string, patch: UpdateProjectContextInput, baseUrl?: string): Promise<ProjectContextItem[]> {
    return (await getCocClientFor(baseUrl).request<Items>(contextPath(groupId, `/${encodeURIComponent(itemId)}`), { method: 'PATCH', body: patch })).items;
}

export async function removeProjectContextItem(groupId: string, itemId: string, baseUrl?: string): Promise<ProjectContextItem[]> {
    return (await getCocClientFor(baseUrl).request<Items>(contextPath(groupId, `/${encodeURIComponent(itemId)}`), { method: 'DELETE' })).items;
}

/** Pin or unpin a file from a repo or folder (path relative to its checkout). */
export async function pinProjectContextFile(groupId: string, itemId: string, filePath: string, pinned: boolean, baseUrl?: string): Promise<ProjectContextItem[]> {
    return (await getCocClientFor(baseUrl).request<Items>(contextPath(groupId, `/${encodeURIComponent(itemId)}/pin`), { method: 'POST', body: { path: filePath, pinned } })).items;
}

/** Starts cloning a repo that has no checkout on the project's server. */
export async function cloneProjectContextItem(groupId: string, itemId: string, baseUrl?: string): Promise<ProjectContextItem[]> {
    return (await getCocClientFor(baseUrl).request<Items>(contextPath(groupId, `/${encodeURIComponent(itemId)}/clone`), { method: 'POST', body: {} })).items;
}

export async function listGitHubRepos(query: string, baseUrl?: string): Promise<RemoteRepoSummary[]> {
    const q = query.trim();
    return (await getCocClientFor(baseUrl).request<{ repos: RemoteRepoSummary[] }>('/context-repos/github', { query: q ? { q } : undefined })).repos;
}

export async function listAdoOrganizations(baseUrl?: string): Promise<string[]> {
    return (await getCocClientFor(baseUrl).request<{ organizations: string[] }>('/context-repos/ado/orgs')).organizations;
}

export async function listAdoProjects(org: string, baseUrl?: string): Promise<string[]> {
    return (await getCocClientFor(baseUrl).request<{ projects: string[] }>('/context-repos/ado/projects', { query: { org } })).projects;
}

export async function listAdoRepos(org: string, project: string, baseUrl?: string): Promise<RemoteRepoSummary[]> {
    return (await getCocClientFor(baseUrl).request<{ repos: RemoteRepoSummary[] }>('/context-repos/ado/repos', { query: { org, project } })).repos;
}
