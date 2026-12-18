import { ConnectError } from '@connectrpc/connect';
import { RepoAccessSchema, type ListReposResponse, type RepoAccess } from '@plusplusoneplusplus/coc-api';
import { projectRpc } from './repoGroupService';

/** The exclusive-writer snapshot: `exclusiveWriter` says whether the setting is on, each repo's `access` its sharing. */
export type RepoGroupAccess = Pick<ListReposResponse, 'exclusiveWriter' | 'repos'>;

export async function getRepoGroupAccess(groupId?: string, baseUrl?: string, client?: Parameters<typeof projectRpc>[1]): Promise<RepoGroupAccess> {
    const { exclusiveWriter, repos } = await projectRpc(baseUrl, client).listRepos({ access: true, accessProjectId: groupId ?? '' });
    return { exclusiveWriter, repos };
}

/** One repo's sharing in a snapshot. */
export function repoAccessOf(access: RepoGroupAccess | undefined, repoId: string): RepoAccess | undefined {
    return access?.repos.find(repo => repo.id === repoId)?.access;
}

/** The writer conflicts a refused save names, one entry per repo. */
export function getRepoGroupWriterConflicts(error: unknown): RepoAccess[] {
    if (!(error instanceof ConnectError)) return [];
    return error.findDetails(RepoAccessSchema).filter(repo => repo.writers.length > 0);
}

/** Advisory registered-path defaults; save-time admission resolves canonical roots. */
export function getRepoGroupReadOnlyDefaults(
    members: readonly { workspaceId: string; rootPath?: string }[],
    policies: Record<string, boolean>,
    sharedIds: ReadonlySet<string>,
): Record<string, boolean> {
    const result = Object.fromEntries(members.map(member =>
        [member.workspaceId, policies[member.workspaceId] ?? sharedIds.has(member.workspaceId)]));
    const normalize = (root: string) => {
        const normalized = root.replace(/\\/g, '/').replace(/\/+$/, '');
        return /^[a-z]:\//i.test(normalized) || normalized.startsWith('//') ? normalized.toLowerCase() : normalized;
    };
    const overlaps = (left: string, right: string) => {
        const a = normalize(left), b = normalize(right);
        return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
    };
    let changed = true;
    while (changed) {
        changed = false;
        for (const member of members) {
            const rootPath = member.rootPath;
            if (policies[member.workspaceId] !== undefined || result[member.workspaceId] || !rootPath) continue;
            if (members.some(other => result[other.workspaceId] && other.rootPath && overlaps(rootPath, other.rootPath))) {
                result[member.workspaceId] = true;
                changed = true;
            }
        }
    }
    return result;
}
