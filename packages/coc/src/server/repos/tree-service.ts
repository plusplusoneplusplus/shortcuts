import * as fs from 'fs';
import * as path from 'path';
import type { WorkspaceInfo, ProcessStore } from '@plusplusoneplusplus/forge';
import { repoInfoFromWorkspace } from '@plusplusoneplusplus/coc-native';
import type { RepoInfo } from './types';

/** Looks up the registered repos. */
export class RepoTreeService {
    constructor(private readonly dataDir: string, private readonly store?: ProcessStore) {}

    /**
     * Resolve a repo by ID. Returns undefined if not found.
     *
     * Populates git metadata (headSha, remoteUrl) via subprocesses. Callers that
     * only need the on-disk location must use {@link resolveRepoRoot} instead.
     */
    async resolveRepo(repoId: string): Promise<RepoInfo | undefined> {
        const workspaces = await this.readWorkspaces();
        const ws = workspaces.find(w => w.id === repoId);
        return ws ? RepoTreeService.toRepoInfo(ws) : undefined;
    }

    /**
     * The registered repo's id, root and stored remote URL, without running git
     * (no head sha). For callers that only need where it lives and its origin.
     */
    async resolveRepoRecord(repoId: string): Promise<{ id: string; localPath: string; remoteUrl?: string } | undefined> {
        const workspaces = await this.readWorkspaces();
        const ws = workspaces.find(w => w.id === repoId);
        return ws ? { id: ws.id, localPath: ws.rootPath, ...(ws.remoteUrl ? { remoteUrl: ws.remoteUrl } : {}) } : undefined;
    }

    /**
     * Resolve just the on-disk root path for a repo, without spawning git.
     *
     * `resolveRepo` runs `git rev-parse` and `git remote get-url` to build a full
     * RepoInfo; file-tree operations need none of that, so they use this instead.
     * Returns undefined if the repo is not registered.
     */
    async resolveRepoRoot(repoId: string): Promise<string | undefined> {
        const workspaces = await this.readWorkspaces();
        return workspaces.find(w => w.id === repoId)?.rootPath;
    }

    /**
     * Build a RepoInfo from a WorkspaceInfo: head sha and origin URL from git,
     * shared per root for a short while (Rust `repos::git_info`).
     */
    static async toRepoInfo(workspace: WorkspaceInfo): Promise<RepoInfo> {
        return repoInfoFromWorkspace(workspace);
    }

    private async readWorkspaces(): Promise<WorkspaceInfo[]> {
        if (this.store) {
            return this.store.getWorkspaces();
        }
        const workspacesPath = path.join(this.dataDir, 'workspaces.json');
        try {
            const data = await fs.promises.readFile(workspacesPath, 'utf-8');
            return JSON.parse(data) as WorkspaceInfo[];
        } catch {
            return [];
        }
    }
}
