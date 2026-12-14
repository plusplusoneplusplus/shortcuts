import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { EnvironmentService, RepoSetupSchema, SavedEnvironmentSchema, type RepoSetup, type SavedEnvironment } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { EnvironmentError, EnvironmentStore, type EnvironmentRecord, type EnvironmentRepoSetup } from '../environments/environment-store';
import { isRepoGroupWorkspaceId, readRepoGroup, updateRepoGroup } from '../workspaces/repo-group-workspace';

export interface EnvironmentServiceDeps {
    dataDir: string;
    store: ProcessStore;
    /** Tell open dashboards a project changed (a deleted environment detaches it). */
    onProjectChanged?: (projectId: string, action: 'updated') => void;
}

const toTimestamp = (iso: string) => timestampFromDate(new Date(iso));

/** Repo setups are keyed by `host/owner/repo`; the API shows that key as the URL. */
export function toSavedEnvironment(record: EnvironmentRecord, projectIds: string[]): SavedEnvironment {
    return create(SavedEnvironmentSchema, {
        id: record.id,
        name: record.name,
        repos: Object.entries(record.repos).map(([key, setup]) => create(RepoSetupSchema, {
            repoUrl: key, command: setup.command ?? '', copy: setup.copy ?? [],
        })),
        variables: { ...record.variables },
        secretNames: [...record.secretNames],
        createdAt: toTimestamp(record.createdAt),
        updatedAt: toTimestamp(record.updatedAt),
        projectIds,
    });
}

function rethrow(err: unknown): never {
    if (err instanceof EnvironmentError) {
        throw new ConnectError(err.message, err.status === 404 ? Code.NotFound : err.status === 409 ? Code.AlreadyExists : Code.InvalidArgument);
    }
    throw err;
}

const repoMap = (repos: RepoSetup[]): Record<string, EnvironmentRepoSetup> =>
    Object.fromEntries(repos.map(repo => [repo.repoUrl, { command: repo.command, copy: repo.copy }]));

export function createEnvironmentService(deps: EnvironmentServiceDeps): ServiceImpl<typeof EnvironmentService> {
    const environments = new EnvironmentStore(deps.dataDir);

    /** Project ids by the environment they use. */
    async function usage(): Promise<Map<string, string[]>> {
        const byEnvironment = new Map<string, string[]>();
        for (const ws of await deps.store.getWorkspaces()) {
            if (!isRepoGroupWorkspaceId(ws.id)) continue;
            const id = readRepoGroup(deps.dataDir, ws.id)?.environmentId;
            if (id) byEnvironment.set(id, [...(byEnvironment.get(id) ?? []), ws.id]);
        }
        return byEnvironment;
    }

    async function load(id: string): Promise<SavedEnvironment> {
        const record = await environments.get(id);
        if (!record) throw new ConnectError(`environment ${id} not found`, Code.NotFound);
        return toSavedEnvironment(record, (await usage()).get(id) ?? []);
    }

    return {
        async listSavedEnvironments() {
            const used = await usage();
            return { environments: (await environments.list()).map(record => toSavedEnvironment(record, used.get(record.id) ?? [])) };
        },

        async getSavedEnvironment(req) {
            return { environment: await load(req.id) };
        },

        async createSavedEnvironment(req) {
            const input = req.environment;
            if (!input) throw new ConnectError('environment is required', Code.InvalidArgument);
            try {
                const record = await environments.create({
                    name: input.name,
                    repos: repoMap(input.repos),
                    variables: { ...input.variables },
                    secrets: { ...req.secrets },
                });
                return { environment: toSavedEnvironment(record, []) };
            } catch (err) {
                rethrow(err);
            }
        },

        async updateSavedEnvironment(req) {
            const input = req.environment;
            if (!input?.id) throw new ConnectError('environment.id is required', Code.InvalidArgument);
            const paths = req.updateMask?.paths ?? [];
            const unknown = paths.filter(p => !['name', 'repos', 'variables'].includes(p));
            if (unknown.length > 0) throw new ConnectError(`cannot update ${unknown.join(', ')}`, Code.InvalidArgument);
            const current = await environments.get(input.id);
            if (!current) throw new ConnectError(`environment ${input.id} not found`, Code.NotFound);
            // Whole-list/map replacement: drop what is not in the new value.
            const replace = <T>(before: Record<string, unknown>, after: Record<string, T>): Record<string, T | null> => ({
                ...Object.fromEntries(Object.keys(before).filter(key => !(key in after)).map(key => [key, null])),
                ...after,
            });
            const secrets: Record<string, string | null> = {
                ...Object.fromEntries(req.removeSecrets.map(name => [name, null])),
                ...req.setSecrets,
            };
            try {
                await environments.update(input.id, {
                    ...(paths.includes('name') ? { name: input.name } : {}),
                    ...(paths.includes('repos') ? { repos: replace(current.repos, repoMap(input.repos)) } : {}),
                    ...(paths.includes('variables') ? { variables: replace(current.variables, { ...input.variables }) } : {}),
                    ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
                });
            } catch (err) {
                rethrow(err);
            }
            return { environment: await load(input.id) };
        },

        async deleteSavedEnvironment(req) {
            const projects = (await usage()).get(req.id) ?? [];
            for (const projectId of projects) {
                await updateRepoGroup(deps.dataDir, deps.store, projectId, { environmentId: null });
                deps.onProjectChanged?.(projectId, 'updated');
            }
            if (!(await environments.remove(req.id))) throw new ConnectError(`environment ${req.id} not found`, Code.NotFound);
            return {};
        },
    };
}

export function registerEnvironmentService(router: ConnectRouter, deps: EnvironmentServiceDeps): void {
    router.service(EnvironmentService, createEnvironmentService(deps));
}
