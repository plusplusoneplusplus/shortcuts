/**
 * The workspace (repo) list, discovery and background git-info refresh behind
 * ProjectService.ListRepos `all`, UpdateRepo and DiscoverRepos.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { BranchService } from '@plusplusoneplusplus/forge';
import { resolvePathForHostFilesystem } from '@plusplusoneplusplus/coc-core/platform';
import { gitInfoCache, type GitInfoResult } from '../git/git-info-cache';
import { resolveHostCopyPath } from '../host-copy-path';
import { detectWslWorkspace } from '../wsl-workspace';
import { isNativeWslEnvironment } from '../endev/endev-detector';
import { isRepoGroupWorkspaceId, projectAppearance, readRepoGroup } from './repo-group-workspace';
import { projectSortOrders } from './project-order-store';

let _branchService: BranchService | undefined;
function getBranchService(): BranchService {
    if (!_branchService) { _branchService = new BranchService(); }
    return _branchService;
}

export function hasGitDirectory(rootPath: string): boolean {
    try {
        return fs.existsSync(resolvePathForHostFilesystem(rootPath, '.git'));
    } catch {
        return false;
    }
}

/**
 * Fetch git-info for a single workspace by ID.
 * Used by both the HTTP handler and the GitInfoCacheService background refresh.
 */
async function fetchOneGitInfo(workspaceId: string, store: ProcessStore) {
    const workspaces = await store.getWorkspaces();
    const ws = workspaces.find(w => w.id === workspaceId);
    if (!ws) {
        throw new Error(`Workspace ${workspaceId} not found`);
    }

    const remoteUrl = ws.remoteUrl || null;
    const recordedGitRepo = (ws as WorkspaceInfo & { isGitRepo?: boolean }).isGitRepo;
    if (recordedGitRepo === false || (recordedGitRepo !== true && !hasGitDirectory(ws.rootPath))) {
        return {
            data: { branch: null, dirty: false, isGitRepo: false, remoteUrl } satisfies GitInfoResult,
            gitProcessCount: 0,
            gitDurationMs: 0,
        };
    }

    const startedAt = Date.now();
    const status = await getBranchService().getRepositoryStatus(ws.rootPath);
    const gitDurationMs = Date.now() - startedAt;
    if (!status) {
        return {
            data: { branch: null, dirty: false, isGitRepo: false, remoteUrl } satisfies GitInfoResult,
            gitProcessCount: 1,
            gitDurationMs,
            error: true,
        };
    }

    return {
        data: {
            branch: status.branch,
            dirty: status.dirty,
            ahead: status.ahead,
            behind: status.behind,
            upstream: status.trackingBranch ?? null,
            detached: status.isDetached,
            isGitRepo: true,
            remoteUrl,
        } satisfies GitInfoResult,
        gitProcessCount: 1,
        gitDurationMs,
    };
}


/**
 * Start the git-info cache's background refresh. Only workspaces a dashboard
 * client has open (ReportActiveRepo) are refreshed; the rest load on demand.
 */
export function startWorkspaceGitInfoRefresh(store: ProcessStore, activeRepoIds: () => string[]): void {
    gitInfoCache.start(wsId => fetchOneGitInfo(wsId, store), activeRepoIds);
}

/** A workspace with the display fields ListRepos `all` sends. */
export interface WorkspaceListEntry extends WorkspaceInfo {
    isGitRepo: boolean;
    copyPath: string;
    wsl?: { distro: string | null };
    projectIcon?: string;
    projectColor?: string;
    archivedAt?: string;
    /** Projects (repo groups) only: pinned, and place in the user's order. */
    projectPinned?: boolean;
    projectSortOrder?: number;
}

/** Every workspace, with project appearance, git folder flag, copyable path and WSL marker. */
export async function listWorkspaceEntries(store: ProcessStore, dataDir: string | undefined): Promise<WorkspaceListEntry[]> {
    const workspaces = await store.getWorkspaces();
    const wslEnv = { isNativeWsl: isNativeWslEnvironment(), wslDistro: process.env.WSL_DISTRO_NAME };
    // Projects (repo groups) carry their icon, color, archive and pin state from group.json...
    const groups = new Map(dataDir
        ? workspaces.filter(ws => isRepoGroupWorkspaceId(ws.id)).flatMap(ws => {
            const group = readRepoGroup(dataDir, ws.id);
            return group ? [[ws.id, group] as const] : [];
        })
        : []);
    // ...and their place in the user's order (ProjectService.ReorderProjects).
    const sortOrders = dataDir
        ? projectSortOrders(dataDir, [...groups].map(([id, g]) => ({ id, name: g.name, pinned: !!g.pinnedAt })))
        : new Map<string, number>();
    return workspaces.map(ws => {
        const wsl = detectWslWorkspace(ws.rootPath, wslEnv);
        const group = groups.get(ws.id);
        return {
            ...ws,
            ...(group ? projectAppearance(group) : {}),
            ...(group ? { projectPinned: !!group.pinnedAt, projectSortOrder: sortOrders.get(ws.id) ?? 0 } : {}),
            isGitRepo: hasGitDirectory(ws.rootPath),
            copyPath: resolveHostCopyPath(ws.rootPath),
            ...(wsl ? { wsl } : {}),
        };
    });
}

export class DiscoverReposError extends Error {}

/** Git repos in `dirPath` (itself and direct children) that aren't registered yet. */
export async function discoverRepos(store: ProcessStore, dirPath: string): Promise<{ path: string; name: string }[]> {
    if (!dirPath.trim()) {throw new DiscoverReposError('path is required');}
    const resolvedPath = path.resolve(dirPath);
    if (!fs.existsSync(resolvedPath)) {throw new DiscoverReposError('path does not exist');}
    let entries: fs.Dirent[];
    try {
        if (!fs.statSync(resolvedPath).isDirectory()) {throw new DiscoverReposError('path is not a directory');}
        entries = fs.readdirSync(resolvedPath, { withFileTypes: true });
    } catch (error) {
        if (error instanceof DiscoverReposError) {throw error;}
        throw new DiscoverReposError('unable to read directory');
    }
    const registered = new Set((await store.getWorkspaces()).map(ws => path.resolve(ws.rootPath)));
    const repos: { path: string; name: string }[] = [];
    if (fs.existsSync(path.join(resolvedPath, '.git')) && !registered.has(resolvedPath)) {
        repos.push({ path: resolvedPath, name: path.basename(resolvedPath) });
    }
    for (const entry of entries) {
        if (!entry.isDirectory()) {continue;}
        const childPath = path.join(resolvedPath, entry.name);
        if (!fs.existsSync(path.join(childPath, '.git')) || registered.has(path.resolve(childPath))) {continue;}
        repos.push({ path: childPath, name: path.basename(childPath) });
    }
    return repos;
}

/** Write workspace fields; the cached git info is dropped since root or remote may change. */
export async function updateWorkspace(store: ProcessStore, id: string, updates: Partial<Pick<WorkspaceInfo, 'name' | 'color' | 'rootPath' | 'remoteUrl' | 'description'>>): Promise<WorkspaceInfo | undefined> {
    const updated = await store.updateWorkspace(id, updates);
    if (updated) {gitInfoCache.invalidate(id);}
    return updated;
}
