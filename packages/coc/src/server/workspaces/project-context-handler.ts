/**
 * Project context REST API: the typed list of what a project's chats work on
 * (folders, GitHub / Azure DevOps / git repos) and the pickers' repo listings.
 *
 *   GET    /api/repo-groups/:id/context                 { items }
 *   POST   /api/repo-groups/:id/context                 { repos: [{ url, branch?, readOnly?, note? }] } -> { items }
 *   PATCH  /api/repo-groups/:id/context/:itemId         { branch?, readOnly?, note? } -> { items }
 *   DELETE /api/repo-groups/:id/context/:itemId         -> { items }
 *   POST   /api/repo-groups/:id/context/:itemId/pin     { path, pinned } pin a file from the item (path relative to its checkout) -> { items }
 *   POST   /api/repo-groups/:id/context/:itemId/clone   start cloning a repo with no checkout here -> 202 { items }
 *   GET    /api/context-repos/github?host=&login=&q=    { repos }
 *   GET    /api/context-repos/ado/orgs?login=           { organizations }
 *   GET    /api/context-repos/ado/projects?org=&login=  { projects }
 *   GET    /api/context-repos/ado/repos?org=&project=&login=&q=  { repos }
 *
 * Folders are still added with PATCH /api/repo-groups/:id `members`.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { sendJSON } from '../core/api-handler';
import { badRequest, handleAPIError, notFound } from '../errors';
import { parseBodyOrReject } from '../shared/handler-utils';
import type { Route } from '../types';
import { AccountNotSignedInError } from '../accounts/accounts-service';
import { RepoGroupValidationError, readRepoGroup } from './repo-group-workspace';
import {
    addProjectRepos,
    getProjectRepoClones,
    listProjectContext,
    removeProjectContextItem,
    setProjectContextPin,
    updateProjectContextItem,
    type AddProjectRepoInput,
} from './project-context';
import {
    RemoteRepoListingError,
    listAdoOrganizations,
    listAdoProjects,
    listAdoRepos,
    listGitHubRepos,
    type RemoteRepoListingDeps,
} from './remote-repo-listing';

const MAX_REPOS_PER_ADD = 50;

export function registerProjectContextRoutes(
    routes: Route[],
    store: ProcessStore,
    dataDir: string,
    /** Tell dashboards the project changed. */
    onChanged: (groupId: string) => void = () => {},
    listingDeps: RemoteRepoListingDeps = {},
): void {
    const clones = getProjectRepoClones(dataDir, store);
    clones.subscribe(onChanged);
    const base = String.raw`^\/api\/repo-groups\/([^/]+)\/context`;

    function fail(res: Parameters<Route['handler']>[1], err: unknown): void {
        if (err instanceof RepoGroupValidationError) return handleAPIError(res, badRequest(err.message));
        if (err instanceof AccountNotSignedInError) return sendJSON(res, 409, { error: err.message });
        if (err instanceof RemoteRepoListingError) return sendJSON(res, err.status === 400 || err.status === 409 ? err.status : 502, { error: err.message });
        handleAPIError(res, err);
    }

    async function items(id: string) {
        const list = await listProjectContext(dataDir, store, id, clones);
        if (!list) throw notFound('Project');
        return list;
    }

    function projectId(raw: string): string {
        const id = decodeURIComponent(raw);
        if (!readRepoGroup(dataDir, id)) throw notFound('Project');
        return id;
    }

    function query(req: { url?: string }): URLSearchParams {
        return new URL(req.url ?? '', 'http://localhost').searchParams;
    }

    routes.push({
        method: 'GET',
        pattern: new RegExp(`${base}$`),
        handler: async (_req, res, match) => {
            try {
                sendJSON(res, 200, { items: await items(projectId(match![1])) });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: new RegExp(`${base}$`),
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            try {
                const id = projectId(match![1]);
                const repos = body.repos;
                if (!Array.isArray(repos) || repos.length === 0 || repos.length > MAX_REPOS_PER_ADD) {
                    throw new RepoGroupValidationError(`repos must be a list of 1 to ${MAX_REPOS_PER_ADD} { url } objects`);
                }
                const inputs: AddProjectRepoInput[] = repos.map((raw, i) => {
                    const repo = raw as Record<string, unknown> | null;
                    if (!repo || typeof repo.url !== 'string') throw new RepoGroupValidationError(`repos[${i}].url must be a string`);
                    if (repo.branch !== undefined && repo.branch !== null && typeof repo.branch !== 'string') throw new RepoGroupValidationError(`repos[${i}].branch must be a string`);
                    if (repo.note !== undefined && repo.note !== null && typeof repo.note !== 'string') throw new RepoGroupValidationError(`repos[${i}].note must be a string`);
                    return {
                        url: repo.url,
                        ...(typeof repo.branch === 'string' ? { branch: repo.branch } : {}),
                        ...(repo.readOnly === true ? { readOnly: true } : {}),
                        ...(typeof repo.note === 'string' ? { note: repo.note } : {}),
                    };
                });
                await addProjectRepos(dataDir, store, id, inputs);
                onChanged(id);
                sendJSON(res, 200, { items: await items(id) });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'PATCH',
        pattern: new RegExp(`${base}\\/([^/]+)$`),
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            try {
                const id = projectId(match![1]);
                const itemId = decodeURIComponent(match![2]);
                for (const field of ['branch', 'note'] as const) {
                    if (body[field] !== undefined && body[field] !== null && typeof body[field] !== 'string') {
                        throw new RepoGroupValidationError(`${field} must be a string or null`);
                    }
                }
                if (body.readOnly !== undefined && typeof body.readOnly !== 'boolean') throw new RepoGroupValidationError('readOnly must be a boolean');
                const found = await updateProjectContextItem(dataDir, id, itemId, {
                    branch: body.branch as string | null | undefined,
                    note: body.note as string | null | undefined,
                    readOnly: body.readOnly as boolean | undefined,
                }, await store.getWorkspaces());
                if (!found) throw notFound('Context item');
                onChanged(id);
                sendJSON(res, 200, { items: await items(id) });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'DELETE',
        pattern: new RegExp(`${base}\\/([^/]+)$`),
        handler: async (_req, res, match) => {
            try {
                const id = projectId(match![1]);
                const found = await removeProjectContextItem(dataDir, id, decodeURIComponent(match![2]), await store.getWorkspaces());
                if (!found) throw notFound('Context item');
                onChanged(id);
                sendJSON(res, 200, { items: await items(id) });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: new RegExp(`${base}\\/([^/]+)\\/pin$`),
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            try {
                const id = projectId(match![1]);
                if (typeof body.path !== 'string') throw new RepoGroupValidationError('path must be a string');
                if (typeof body.pinned !== 'boolean') throw new RepoGroupValidationError('pinned must be a boolean');
                const found = await setProjectContextPin(dataDir, store, id, decodeURIComponent(match![2]), body.path, body.pinned);
                if (!found) throw notFound('Context item');
                onChanged(id);
                sendJSON(res, 200, { items: await items(id) });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: new RegExp(`${base}\\/([^/]+)\\/clone$`),
        handler: async (_req, res, match) => {
            try {
                const id = projectId(match![1]);
                const itemId = decodeURIComponent(match![2]);
                const job = clones.cloneItem(id, itemId);
                // A clone takes as long as the repo is big: answer once it started, report the end by broadcast.
                job.catch(() => { /* the failure shows on the item */ });
                await Promise.race([job.then(() => undefined, () => undefined), new Promise(resolve => setImmediate(resolve))]);
                sendJSON(res, 202, { items: await items(id) });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: '/api/context-repos/github',
        handler: async (req, res) => {
            try {
                const q = query(req);
                const repos = await listGitHubRepos(dataDir, {
                    host: q.get('host') ?? undefined, login: q.get('login') ?? undefined, query: q.get('q') ?? undefined,
                }, listingDeps);
                sendJSON(res, 200, { repos });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: '/api/context-repos/ado/orgs',
        handler: async (req, res) => {
            try {
                sendJSON(res, 200, { organizations: await listAdoOrganizations(dataDir, { login: query(req).get('login') ?? undefined }, listingDeps) });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: '/api/context-repos/ado/projects',
        handler: async (req, res) => {
            try {
                const q = query(req);
                sendJSON(res, 200, { projects: await listAdoProjects(dataDir, { login: q.get('login') ?? undefined, org: q.get('org') ?? undefined }, listingDeps) });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: '/api/context-repos/ado/repos',
        handler: async (req, res) => {
            try {
                const q = query(req);
                const repos = await listAdoRepos(dataDir, {
                    login: q.get('login') ?? undefined, org: q.get('org') ?? undefined,
                    project: q.get('project') ?? undefined, query: q.get('q') ?? undefined,
                }, listingDeps);
                sendJSON(res, 200, { repos });
            } catch (err) {
                fail(res, err);
            }
        },
    });
}
