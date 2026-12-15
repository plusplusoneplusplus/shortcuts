import { clone, create } from '@bufbuild/protobuf';
import { timestampNow } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { SavedEnvironmentSchema, type ProjectService, type SavedEnvironment } from '../gen/coc/v1/project_pb';

export function defaultMockEnvironments(): SavedEnvironment[] {
    return [create(SavedEnvironmentSchema, {
        id: 'env_0a1b2c3d4e5f', name: 'Node app',
        repos: [{ repoUrl: 'github.com/acme/shortcuts', command: 'npm ci', copy: ['.env.local'] }],
        variables: { NODE_ENV: 'development' }, secretNames: ['NPM_TOKEN'],
        createdAt: timestampNow(), updatedAt: timestampNow(), projectIds: [],
    })];
}

/** In memory; secret values are kept only as names, like the real server never returns them. */
type EnvironmentMethods = Pick<ServiceImpl<typeof ProjectService>,
    'listSavedEnvironments' | 'createSavedEnvironment' | 'updateSavedEnvironment' | 'deleteSavedEnvironment'>;

/** ProjectService's saved-environment methods. */
export function createMockEnvironments(environments: SavedEnvironment[]): EnvironmentMethods {
    let next = 1;
    const find = (id: string) => {
        const found = environments.find(e => e.id === id);
        if (!found) throw new ConnectError(`environment ${id} not found`, Code.NotFound);
        return found;
    };
    return {
        listSavedEnvironments: () => ({ environments: [...environments].sort((a, b) => a.name.localeCompare(b.name)).map(e => clone(SavedEnvironmentSchema, e)) }),
        createSavedEnvironment: req => {
            const name = req.environment?.name.trim() ?? '';
            if (!name) throw new ConnectError('name is required', Code.InvalidArgument);
            const environment = create(SavedEnvironmentSchema, {
                repos: req.environment?.repos ?? [], variables: { ...req.environment?.variables }, name, id: `env_${(next++).toString(16).padStart(12, '0')}`,
                secretNames: Object.keys(req.secrets), createdAt: timestampNow(), updatedAt: timestampNow(), projectIds: [],
            });
            environments.push(environment);
            return { environment: clone(SavedEnvironmentSchema, environment) };
        },
        updateSavedEnvironment: req => {
            const current = find(req.environment?.id ?? '');
            const paths = req.updateMask?.paths ?? [];
            if (paths.includes('name')) current.name = req.environment!.name;
            if (paths.includes('repos')) current.repos = req.environment!.repos;
            if (paths.includes('variables')) current.variables = { ...req.environment!.variables };
            current.secretNames = [...new Set([...current.secretNames.filter(n => !req.removeSecrets.includes(n)), ...Object.keys(req.setSecrets)])];
            current.updatedAt = timestampNow();
            return { environment: clone(SavedEnvironmentSchema, current) };
        },
        deleteSavedEnvironment: req => {
            find(req.id);
            environments.splice(environments.findIndex(e => e.id === req.id), 1);
            return {};
        },
    };
}
