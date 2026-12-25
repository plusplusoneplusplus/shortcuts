/**
 * CoC-managed checkouts of the repos a project names by URL. The project's
 * context items, clone plans and links are native (coc-native
 * `project-context.ts`); this runs the `git clone` between them, with the
 * user's connected account.
 */

import * as os from 'os';
import * as path from 'path';
import {
    cleanFailedProjectClone, computeWorkspaceId, execGitAsync, linkProjectClone, parseContextRepoUrl, planProjectClone,
    type ParsedContextRepo, type ProjectCloneState,
} from '@plusplusoneplusplus/coc-native';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { gitAuthHeader, gitHeaderEnv } from '../accounts/git-credentials';
import { RepoGroupValidationError, readRepoGroup, redactUrlCredentials } from './repo-group-workspace';

export interface ProjectRepoClonesDeps {
    /** Runs `git clone` (tests replace it). */
    clone?: (args: string[], parentDir: string, env: Record<string, string> | undefined) => Promise<void>;
    /** The `Authorization` header for the repo, from connected accounts. */
    authHeader?: (url: string, projectId: string) => Promise<string | undefined>;
    hostname?: () => string;
}

const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err);

function tryParse(url: string): ParsedContextRepo | undefined {
    try { return parseContextRepoUrl(url); } catch { return undefined; }
}

/**
 * One clone per repo, shared by every project that names it; concurrent
 * requests for the same repo wait on one `git clone`.
 */
export class ProjectRepoClones {
    private readonly running = new Map<string, Promise<WorkspaceInfo>>();
    private readonly failures = new Map<string, string>();
    private readonly listeners = new Set<(groupId: string) => void>();

    constructor(
        private readonly dataDir: string,
        private readonly store: Pick<ProcessStore, 'getWorkspaces' | 'registerWorkspace'>,
        private readonly deps: ProjectRepoClonesDeps = {},
    ) {}

    /** Hear when a project's checkouts change (clone started, finished or failed). Returns an unsubscribe. */
    subscribe(listener: (groupId: string) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private emit(groupId: string): void {
        for (const listener of this.listeners) {
            try { listener(groupId); } catch { /* a listener never breaks a clone */ }
        }
    }

    /** Clones running now or failed last time, by repo key. */
    states(): Record<string, ProjectCloneState> {
        const failed = [...this.failures].map(([key, error]) => [key, { status: 'failed', error }] as const);
        const running = [...this.running.keys()].map(key => [key, { status: 'cloning' }] as const);
        return Object.fromEntries([...failed, ...running]);
    }

    private unlinkedUrls(groupId: string): string[] {
        return (readRepoGroup(this.dataDir, groupId)?.remoteRepos ?? []).filter(e => !e.workspaceId).map(e => e.url);
    }

    /**
     * Give every repo in the project with no checkout here one: link the
     * user's own clone when one is registered now, else clone it. Returns the
     * repos that could not be cloned, by name, with the reason.
     */
    async ensure(groupId: string): Promise<Array<{ name: string; error: string }>> {
        const failures = await Promise.all(this.unlinkedUrls(groupId).map(async url => {
            const repo = tryParse(url);
            if (!repo) return [];
            try {
                await this.cloneOne(groupId, url);
                return [];
            } catch (err) {
                return [{ name: repo.name, error: errorMessage(err) }];
            }
        }));
        return failures.flat();
    }

    /** Start {@link cloneItem} and wait for no more than its first steps; the item's checkout shows how it ends. */
    async start(groupId: string, itemId: string): Promise<void> {
        const job = this.cloneItem(groupId, itemId).then(() => undefined, () => undefined);
        await Promise.race([job, new Promise(resolve => setImmediate(resolve))]);
    }

    /** Clone one repo of the project (by item id `repo:<key>`) and link it. Throws on failure. */
    async cloneItem(groupId: string, itemId: string): Promise<WorkspaceInfo> {
        const key = itemId.replace(/^repo:/, '');
        const url = this.unlinkedUrls(groupId).find(u => tryParse(u)?.key === key);
        if (!url) throw new RepoGroupValidationError('That repo has nothing to clone');
        return this.cloneOne(groupId, url);
    }

    private async cloneOne(groupId: string, url: string): Promise<WorkspaceInfo> {
        const { key } = parseContextRepoUrl(url);
        let job = this.running.get(key);
        if (!job) {
            job = this.checkout(groupId, url).finally(() => this.running.delete(key));
            this.running.set(key, job);
            this.failures.delete(key);
            this.emit(groupId);
            job.catch(err => this.failures.set(key, errorMessage(err)));
        }
        let workspace: WorkspaceInfo;
        try {
            workspace = await job;
        } finally {
            this.emit(groupId);
        }
        await linkProjectClone(this.dataDir, groupId, key, workspace.id);
        this.emit(groupId);
        return workspace;
    }

    /** The registered checkout for a repo: the user's own clone, an earlier managed clone, or a new one. */
    private async checkout(groupId: string, url: string): Promise<WorkspaceInfo> {
        const workspaces = await this.store.getWorkspaces();
        const { workspaceId, dest, name, clone } = await planProjectClone(this.dataDir, { getWorkspaces: async () => workspaces }, groupId, url);
        if (dest && clone) {
            try {
                const header = await (this.deps.authHeader ?? (u => gitAuthHeader(this.dataDir, { remoteUrl: u, projectId: groupId })))(url, groupId);
                await (this.deps.clone ?? defaultClone)(clone, path.dirname(dest), gitHeaderEnv(url, header));
            } catch (err) {
                cleanFailedProjectClone(this.dataDir, dest);
                // Git and the network can echo a URL back; never pass credentials on.
                throw new Error(redactUrlCredentials(errorMessage(err)));
            }
        }
        const existing = workspaces.find(ws => ws.id === workspaceId);
        if (existing || !dest) return existing!;
        const workspace: WorkspaceInfo = {
            id: computeWorkspaceId((this.deps.hostname ?? os.hostname)(), dest),
            name: name!,
            rootPath: dest,
            remoteUrl: url,
        };
        await this.store.registerWorkspace(workspace);
        return workspace;
    }
}

async function defaultClone(args: string[], parentDir: string, env: Record<string, string> | undefined): Promise<void> {
    // A clone is bounded by the repo's size and the network, so no timeout (as POST /api/git/clone).
    await execGitAsync(args, parentDir, { timeout: 0, ...(env ? { env } : {}) });
}

const clonesByDataDir = new Map<string, ProjectRepoClones>();

/** One clone manager per data dir, shared by routes and chat dispatch. */
export function getProjectRepoClones(
    dataDir: string,
    store: Pick<ProcessStore, 'getWorkspaces' | 'registerWorkspace'>,
    deps?: ProjectRepoClonesDeps,
): ProjectRepoClones {
    let clones = clonesByDataDir.get(dataDir);
    if (!clones) {
        clones = new ProjectRepoClones(dataDir, store, deps);
        clonesByDataDir.set(dataDir, clones);
    }
    return clones;
}

export function resetProjectRepoClonesForTests(): void {
    clonesByDataDir.clear();
}
