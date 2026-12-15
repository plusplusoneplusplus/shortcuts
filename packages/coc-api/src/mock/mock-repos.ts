import { clone, create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { RepoSchema, type ProjectService, type Repo } from '../gen/coc/v1/project_pb';

type RepoMethods = Pick<ServiceImpl<typeof ProjectService>, 'updateRepo' | 'reportActiveRepo'>;

const UPDATABLE = new Set(['name', 'color', 'root_path', 'remote_url', 'description']);

/**
 * Repo edits and active-repo reports over the mock's repo list.
 */
export function createMockRepos(repos: () => Repo[]): RepoMethods {
    const active = new Map<string, string>();
    return {
        updateRepo: (req) => {
            if (!req.repo?.id) {throw new ConnectError('repo.id is required', Code.InvalidArgument);}
            const target = repos().find(r => r.id === req.repo!.id);
            if (!target) {throw new ConnectError(`repo ${req.repo.id} not found`, Code.NotFound);}
            for (const path of req.updateMask?.paths ?? []) {
                if (!UPDATABLE.has(path)) {throw new ConnectError(`can't update ${path}`, Code.InvalidArgument);}
            }
            const paths = new Set(req.updateMask?.paths ?? []);
            if (paths.has('name')) {target.name = req.repo.name;}
            if (paths.has('color')) {target.color = req.repo.color;}
            if (paths.has('root_path')) {target.rootPath = req.repo.rootPath;}
            if (paths.has('remote_url')) {target.remoteUrl = req.repo.remoteUrl;}
            if (paths.has('description')) {target.description = req.repo.description;}
            return { repo: clone(RepoSchema, target) };
        },
        reportActiveRepo: (req) => {
            if (!req.clientId.trim()) {throw new ConnectError('client_id is required', Code.InvalidArgument);}
            if (req.repoId && !repos().some(r => r.id === req.repoId)) {throw new ConnectError(`repo ${req.repoId} not found`, Code.NotFound);}
            if (req.repoId) {active.set(req.clientId, req.repoId);} else {active.delete(req.clientId);}
            return { activeRepoIds: [...new Set(active.values())].sort() };
        },
    };
}

/**
 * ListRepos `discover_path` in the mock: one unregistered repo under any
 * absolute path (none under a path containing "empty").
 */
export function mockDiscoverRepos(repos: readonly Repo[], path: string): Repo[] {
    const dir = path.trim().replace(/[\\/]+$/, '');
    if (!dir) {throw new ConnectError('discover_path is required', Code.InvalidArgument);}
    if (!dir.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(dir)) {throw new ConnectError('path does not exist', Code.InvalidArgument);}
    if (dir.includes('empty')) {return [];}
    const rootPath = `${dir}/new-repo`;
    return repos.some(r => r.rootPath === rootPath) ? [] : [create(RepoSchema, { name: 'new-repo', rootPath })];
}
