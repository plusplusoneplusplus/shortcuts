/**
 * The dashboard's workspace list and edits in the old /api/workspaces JSON
 * shapes, over ProjectService (ListRepos `all`, CreateRepo, UpdateRepo,
 * DeleteRepo, ListRepos `discover_path`, ReportActiveRepo).
 */
import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { Client } from '@connectrpc/connect';
import type { ProjectService, Repo } from './gen/coc/v1/project_pb';

/** One workspace as GET /api/workspaces listed it. */
export interface WorkspaceJson {
    id: string;
    name: string;
    rootPath: string;
    color?: string;
    remoteUrl?: string;
    description?: string;
    isGitRepo?: boolean;
    copyPath?: string;
    wsl?: { distro: string | null };
    virtual?: boolean;
    projectIcon?: string;
    projectColor?: string;
    archivedAt?: string;
    projectPinned?: boolean;
    projectSortOrder?: number;
    [key: string]: unknown;
}

export interface RegisterWorkspaceJson {
    id?: string;
    name?: string;
    rootPath?: string;
    color?: string;
    remoteUrl?: string;
}

export interface WorkspaceUpdateJson {
    name?: string;
    color?: string;
    rootPath?: string;
    remoteUrl?: string;
    description?: string;
}

/** A Repo from ListRepos `all` in the REST workspace shape; empty fields are left out. */
export function workspaceJson(r: Repo): WorkspaceJson {
    return {
        id: r.id,
        name: r.name,
        rootPath: r.rootPath,
        ...(r.color ? { color: r.color } : {}),
        ...(r.remoteUrl ? { remoteUrl: r.remoteUrl } : {}),
        ...(r.description ? { description: r.description } : {}),
        isGitRepo: r.isGitRepo,
        copyPath: r.copyPath || r.rootPath,
        ...(r.wsl ? { wsl: { distro: r.wsl.distro || null } } : {}),
        ...(r.virtual ? { virtual: true } : {}),
        ...(r.projectIcon ? { projectIcon: r.projectIcon } : {}),
        ...(r.projectColor ? { projectColor: r.projectColor } : {}),
        ...(r.archivedAt ? { archivedAt: timestampDate(r.archivedAt).toISOString() } : {}),
        ...(r.projectPinned !== undefined ? { projectPinned: r.projectPinned } : {}),
        ...(r.projectSortOrder !== undefined ? { projectSortOrder: r.projectSortOrder } : {}),
    };
}

const MASK: Record<keyof WorkspaceUpdateJson, string> = {
    name: 'name', color: 'color', rootPath: 'root_path', remoteUrl: 'remote_url', description: 'description',
};

export function createWorkspacesFacade(rpc: Client<typeof ProjectService>) {
    return {
        async list(options: { signal?: AbortSignal } = {}): Promise<{ workspaces: WorkspaceJson[] }> {
            const { repos } = await rpc.listRepos({ all: true }, options.signal ? { signal: options.signal } : undefined);
            return { workspaces: repos.map(workspaceJson) };
        },

        async register(req: RegisterWorkspaceJson): Promise<WorkspaceJson> {
            const { repo } = await rpc.createRepo({
                rootPath: req.rootPath ?? '', name: req.name ?? '', color: req.color ?? '', remoteUrl: req.remoteUrl ?? '', id: req.id ?? '',
            });
            return workspaceJson(repo!);
        },

        async update(workspaceId: string, updates: WorkspaceUpdateJson): Promise<{ workspace: WorkspaceJson }> {
            const paths = (Object.keys(MASK) as (keyof WorkspaceUpdateJson)[]).filter(k => updates[k] !== undefined);
            const { repo } = await rpc.updateRepo({
                repo: { id: workspaceId, ...Object.fromEntries(paths.map(k => [k, updates[k]])) },
                updateMask: { paths: paths.map(k => MASK[k]) },
            });
            return { workspace: workspaceJson(repo!) };
        },

        async delete(workspaceId: string): Promise<void> {
            await rpc.deleteRepo({ id: workspaceId });
        },

        async discover(path: string): Promise<{ repos: { path: string; name: string }[] }> {
            const { repos } = await rpc.listRepos({ discoverPath: path });
            return { repos: repos.map(r => ({ path: r.rootPath, name: r.name })) };
        },

        async reportActiveWorkspace(req: { clientId: string; workspaceId: string | null }): Promise<{ activeWorkspaceIds: string[] }> {
            const r = await rpc.reportActiveRepo({ clientId: req.clientId, repoId: req.workspaceId ?? '' });
            return { activeWorkspaceIds: r.activeRepoIds };
        },
    };
}

export type WorkspacesFacade = ReturnType<typeof createWorkspacesFacade>;
