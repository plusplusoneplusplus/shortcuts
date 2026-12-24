/**
 * ProjectService context RPCs: the folders and GitHub / Azure DevOps / git
 * repos a project's chats work on, plus the Add context pickers' listings.
 * Spread into the ProjectService impl by project-service.ts.
 */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    CheckoutState, ContextItemSchema, ContextKind, RemoteEntrySchema, type ContextItem, type ProjectService, type RemoteEntry,
} from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { AccountNotSignedInError } from '../accounts/accounts-service';
import {
    addProjectRepos,
    GitHubRateLimitError,
    listProjectContext,
    removeProjectContextItem,
    setProjectContextPins,
    updateProjectContextItem,
    type ProjectCheckoutState,
    type ProjectContextItem,
    type ProjectContextKind,
} from '@plusplusoneplusplus/coc-native';
import { getProjectRepoClones } from '../workspaces/project-repo-clones';
import {
    RemoteRepoListingError, listAdoOrganizations, listAdoProjects, listGitHubRepos, pageAdoRepos,
    type RemoteRepoListingDeps, type RemoteRepoSummary,
} from '../workspaces/remote-repo-listing';
import { RepoGroupValidationError, readRepoGroup } from '../workspaces/repo-group-workspace';

export interface ProjectContextServiceDeps {
    dataDir: string;
    store: ProcessStore;
    /** Tell open dashboards the project changed. */
    onProjectChanged?: (projectId: string, action: 'updated') => void;
    listingDeps?: RemoteRepoListingDeps;
}

type ContextMethods = Pick<ServiceImpl<typeof ProjectService>,
    'listContextItems' | 'createContextItems' | 'updateContextItem' | 'deleteContextItem' | 'listRemoteRepos'>;

const MAX_REPOS_PER_ADD = 50;
const UPDATABLE = new Set(['branch', 'read_only', 'note', 'pinned_files', 'checkout']);

const KIND: Record<ProjectContextKind, ContextKind> = {
    folder: ContextKind.FOLDER, github: ContextKind.GITHUB, ado: ContextKind.ADO, git: ContextKind.GIT,
};
const CHECKOUT: Record<ProjectCheckoutState, CheckoutState> = {
    own: CheckoutState.OWN, managed: CheckoutState.MANAGED, none: CheckoutState.NONE, cloning: CheckoutState.CLONING, failed: CheckoutState.FAILED,
};

export function toContextItem(item: ProjectContextItem): ContextItem {
    return create(ContextItemSchema, {
        id: item.id,
        kind: KIND[item.kind],
        name: item.name,
        url: item.url ?? '',
        webUrl: item.webUrl ?? '',
        branch: item.branch ?? '',
        workspaceId: item.workspaceId ?? '',
        rootPath: item.rootPath ?? '',
        readOnly: item.readOnly,
        note: item.note ?? '',
        checkout: CHECKOUT[item.checkout],
        checkoutError: item.checkoutError ?? '',
        missing: item.missing === true,
        machine: item.machine ?? '',
        pinnedFiles: item.pinnedFiles ?? [],
    });
}

function rethrow(err: unknown): never {
    if (err instanceof ConnectError) throw err;
    if (err instanceof GitHubRateLimitError) throw new ConnectError(err.message, Code.ResourceExhausted);
    if (err instanceof RepoGroupValidationError) throw new ConnectError(err.message, Code.InvalidArgument);
    if (err instanceof AccountNotSignedInError) throw new ConnectError(err.message, Code.FailedPrecondition);
    if (err instanceof RemoteRepoListingError) {
        const code = err.status === 400 ? Code.InvalidArgument : err.status === 409 ? Code.FailedPrecondition : err.status === 504 ? Code.DeadlineExceeded : Code.Unavailable;
        throw new ConnectError(err.message, code);
    }
    throw err;
}

export function createProjectContextMethods(deps: ProjectContextServiceDeps): ContextMethods {
    const { dataDir, store } = deps;
    const listingDeps = deps.listingDeps ?? {};
    const clones = getProjectRepoClones(dataDir, store);
    // A clone finishes (or fails) after its RPC answered: tell open dashboards then.
    clones.subscribe(id => deps.onProjectChanged?.(id, 'updated'));

    function checkProject(projectId: string): void {
        if (!projectId || !readRepoGroup(dataDir, projectId)) throw new ConnectError(`project ${projectId} not found`, Code.NotFound);
    }

    async function items(projectId: string): Promise<{ items: ContextItem[] }> {
        const list = await listProjectContext(dataDir, store, projectId, clones);
        if (!list) throw new ConnectError(`project ${projectId} not found`, Code.NotFound);
        return { items: list.map(toContextItem) };
    }

    /** Run a change, then answer with the whole list; `false`/`undefined` from the change is a missing item/project. */
    async function change(projectId: string, itemId: string, run: () => Promise<boolean | undefined>) {
        checkProject(projectId);
        let found: boolean | undefined;
        try {
            found = await run();
        } catch (err) {
            rethrow(err);
        }
        if (found === undefined) throw new ConnectError(`project ${projectId} not found`, Code.NotFound);
        if (!found) throw new ConnectError(`context item ${itemId} not found`, Code.NotFound);
        deps.onProjectChanged?.(projectId, 'updated');
        return items(projectId);
    }

    const entry = (kind: ContextKind, repo: RemoteRepoSummary): RemoteEntry => create(RemoteEntrySchema, {
        kind, name: repo.name, url: repo.url, webUrl: repo.webUrl ?? '', defaultBranch: repo.defaultBranch ?? '', private: repo.private === true,
    });
    const named = (name: string): RemoteEntry => create(RemoteEntrySchema, { kind: ContextKind.ADO, name });

    /** Start cloning an item with no checkout here; answer once the clone started (the item's checkout shows the end). */
    async function startClone(projectId: string, itemId: string): Promise<{ items: ContextItem[] }> {
        checkProject(projectId);
        let job: Promise<unknown>;
        try {
            job = clones.cloneItem(projectId, itemId);
        } catch (err) {
            rethrow(err);
        }
        job.catch(() => { /* the failure shows on the item */ });
        await Promise.race([job.then(() => undefined, () => undefined), new Promise(resolve => setImmediate(resolve))]);
        return items(projectId);
    }

    return {
        async listContextItems(req) {
            checkProject(req.projectId);
            return items(req.projectId);
        },

        async createContextItems(req) {
            checkProject(req.projectId);
            if (req.repos.length === 0 || req.repos.length > MAX_REPOS_PER_ADD) {
                throw new ConnectError(`repos must hold 1 to ${MAX_REPOS_PER_ADD} repos`, Code.InvalidArgument);
            }
            try {
                await addProjectRepos(dataDir, store, req.projectId, req.repos.map(r => ({
                    url: r.url,
                    ...(r.branch ? { branch: r.branch } : {}),
                    ...(r.readOnly ? { readOnly: true } : {}),
                    ...(r.note ? { note: r.note } : {}),
                })));
            } catch (err) {
                rethrow(err);
            }
            deps.onProjectChanged?.(req.projectId, 'updated');
            return items(req.projectId);
        },

        async updateContextItem(req) {
            const paths = req.updateMask?.paths ?? [];
            if (!req.item) throw new ConnectError('item is required', Code.InvalidArgument);
            if (paths.length === 0) throw new ConnectError('update_mask names no fields', Code.InvalidArgument);
            const unknown = paths.filter(p => !UPDATABLE.has(p));
            if (unknown.length > 0) throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);
            const item = req.item;
            const itemId = item.id;
            if (!itemId) throw new ConnectError('item.id is required', Code.InvalidArgument);
            if (paths.includes('checkout')) {
                if (paths.length > 1) throw new ConnectError('checkout is updated on its own', Code.InvalidArgument);
                if (item.checkout !== CheckoutState.CLONING) throw new ConnectError('checkout can only be set to CHECKOUT_STATE_CLONING', Code.InvalidArgument);
                return startClone(req.projectId, itemId);
            }
            return change(req.projectId, itemId, async () => {
                const fields = paths.filter(p => p !== 'pinned_files');
                if (fields.length > 0) {
                    const found = await updateProjectContextItem(dataDir, req.projectId, itemId, {
                        ...(paths.includes('branch') ? { branch: item.branch || null } : {}),
                        ...(paths.includes('read_only') ? { readOnly: item.readOnly } : {}),
                        ...(paths.includes('note') ? { note: item.note || null } : {}),
                    }, await store.getWorkspaces());
                    if (!found) return found;
                }
                if (paths.includes('pinned_files')) {
                    return setProjectContextPins(dataDir, store, req.projectId, itemId, item.pinnedFiles);
                }
                return true;
            });
        },

        async deleteContextItem(req) {
            return change(req.projectId, req.itemId,
                async () => removeProjectContextItem(dataDir, req.projectId, req.itemId, await store.getWorkspaces()));
        },

        async listRemoteRepos(req) {
            const login = req.login || undefined;
            try {
                switch (req.source.case) {
                    case 'github': {
                        const repos = await listGitHubRepos(dataDir, { host: req.source.value.host || undefined, login, query: req.source.value.query || undefined }, listingDeps);
                        return { entries: repos.map(r => entry(ContextKind.GITHUB, r)) };
                    }
                    case 'ado': {
                        const { org, project, query, pageSize, pageToken } = req.source.value;
                        const page = await pageAdoRepos(dataDir, {
                            login, org, project, query: query || undefined, pageSize, pageToken: pageToken || undefined,
                        }, listingDeps);
                        return { entries: page.repos.map(r => entry(ContextKind.ADO, r)), nextPageToken: page.nextPageToken ?? '', totalCount: page.total };
                    }
                    case 'adoOrgs':
                        return { entries: (await listAdoOrganizations(dataDir, { login }, listingDeps)).map(named) };
                    case 'adoProjects':
                        return { entries: (await listAdoProjects(dataDir, { login, org: req.source.value.org }, listingDeps)).map(named) };
                    default:
                        throw new ConnectError('source is required', Code.InvalidArgument);
                }
            } catch (err) {
                rethrow(err);
            }
        },
    };
}
