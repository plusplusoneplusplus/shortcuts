import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create, toJson, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
    CreateSavedEnvironmentResponseSchema, ListSavedEnvironmentsResponseSchema, SavedEnvironmentSchema, UpdateSavedEnvironmentResponseSchema,
    type SavedEnvironment,
} from '@plusplusoneplusplus/coc-api';
import { EnvironmentsCard, draftFromEnvironment, draftToRequest, environmentSummary } from '../../../src/react/admin/EnvironmentsCard';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), server: {} as { fetch: typeof fetch; apiBase: string; isRemote: boolean } }));
vi.mock('../../../src/react/admin/adminTarget', () => ({
    useAdminServer: () => mocks.server,
}));

function env(over: MessageInitShape<typeof SavedEnvironmentSchema> = {}): SavedEnvironment {
    return create(SavedEnvironmentSchema, {
        id: 'env_0a1b2c', name: 'Node app',
        repos: [{ repoUrl: 'github.com/acme/app', command: 'npm ci', copy: ['.env.local'] }],
        variables: { NODE_ENV: 'development' }, secretNames: ['NPM_TOKEN'], projectIds: ['group-shop'],
        createdAt: timestampFromDate(new Date('2026-12-13T00:00:00Z')), updatedAt: timestampFromDate(new Date('2026-12-13T00:00:00Z')),
        ...over,
    });
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const calls = (method: string) => mocks.fetch.mock.calls.filter(([url]) => String(url).endsWith(`/coc.v1.EnvironmentService/${method}`));
const bodyOf = (method: string, i = 0) => {
    const body = (calls(method)[i][1] as RequestInit).body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};

describe('EnvironmentsCard helpers', () => {
    it('summarizes and round-trips a draft without sending unchanged secrets', () => {
        const e = env();
        expect(environmentSummary(e)).toBe('1 repo · 1 variable · 1 secret');
        const draft = draftFromEnvironment(e);
        expect(draft.secrets).toEqual([{ name: 'NPM_TOKEN', value: '', existing: true, removed: false }]);
        expect(draftToRequest(draft)).toEqual({
            environment: { id: 'env_0a1b2c', name: 'Node app', repos: [{ repoUrl: 'github.com/acme/app', command: 'npm ci', copy: ['.env.local'] }], variables: { NODE_ENV: 'development' } },
            setSecrets: {}, removeSecrets: [],
        });
        draft.secrets[0].removed = true;
        draft.secrets.push({ name: 'API_KEY', value: 'k', existing: false, removed: false });
        expect(draftToRequest(draft)).toMatchObject({ setSecrets: { API_KEY: 'k' }, removeSecrets: ['NPM_TOKEN'] });
    });
});

describe('EnvironmentsCard', () => {
    let rows: SavedEnvironment[];

    beforeEach(() => {
        rows = [env()];
        mocks.fetch.mockReset();
        mocks.server = { fetch: mocks.fetch as unknown as typeof fetch, apiBase: 'https://m.test/api', isRemote: false };
        mocks.fetch.mockImplementation(async (url: string) => {
            if (url.endsWith('/ListSavedEnvironments')) return json(toJson(ListSavedEnvironmentsResponseSchema, create(ListSavedEnvironmentsResponseSchema, { environments: rows })));
            if (url.endsWith('/CreateSavedEnvironment')) return json(toJson(CreateSavedEnvironmentResponseSchema, create(CreateSavedEnvironmentResponseSchema, { environment: env({ id: 'env_new', name: 'Py' }) })));
            if (url.endsWith('/UpdateSavedEnvironment')) return json(toJson(UpdateSavedEnvironmentResponseSchema, create(UpdateSavedEnvironmentResponseSchema, { environment: rows[0] })));
            if (url.endsWith('/DeleteSavedEnvironment')) return json({});
            throw new Error(`unexpected ${url}`);
        });
    });

    it('lists environments with what they hold and who uses them', async () => {
        render(<EnvironmentsCard />);
        await waitFor(() => expect(screen.getAllByTestId('environment-row')).toHaveLength(1));
        expect(calls('ListSavedEnvironments')[0][0]).toBe('https://m.test/rpc/coc.v1.EnvironmentService/ListSavedEnvironments');
        expect(screen.getByText('1 repo · 1 variable · 1 secret · used by 1 project')).toBeInTheDocument();
    });

    it('creates an environment with a variable and a secret', async () => {
        rows = [];
        render(<EnvironmentsCard />);
        await waitFor(() => expect(screen.getByTestId('environments-empty')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('environment-new'));
        fireEvent.change(screen.getByTestId('environment-name'), { target: { value: 'Py' } });
        fireEvent.click(screen.getByTestId('environment-add-variable'));
        fireEvent.change(screen.getByLabelText('Variable name'), { target: { value: 'STAGE' } });
        fireEvent.change(screen.getByLabelText('Variable value'), { target: { value: 'ci' } });
        fireEvent.click(screen.getByTestId('environment-add-secret'));
        fireEvent.change(screen.getByLabelText('Secret name'), { target: { value: 'TOKEN' } });
        fireEvent.change(screen.getByLabelText('Secret value'), { target: { value: 'shh' } });
        fireEvent.click(screen.getByTestId('environment-save'));
        await waitFor(() => expect(calls('CreateSavedEnvironment')).toHaveLength(1));
        expect(bodyOf('CreateSavedEnvironment')).toEqual({ environment: { name: 'Py', variables: { STAGE: 'ci' } }, secrets: { TOKEN: 'shh' } });
    });

    it('edits an environment, replacing a secret without ever showing it, and deletes with a confirm', async () => {
        render(<EnvironmentsCard />);
        await waitFor(() => expect(screen.getByTestId('environment-edit')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('environment-edit'));
        const secret = screen.getByLabelText('Secret value') as HTMLInputElement;
        expect(secret.value).toBe('');
        expect(secret.type).toBe('password');
        fireEvent.change(secret, { target: { value: 'new-token' } });
        fireEvent.click(screen.getByTestId('environment-save'));
        await waitFor(() => expect(calls('UpdateSavedEnvironment')).toHaveLength(1));
        expect(bodyOf('UpdateSavedEnvironment')).toMatchObject({ setSecrets: { NPM_TOKEN: 'new-token' }, updateMask: 'name,repos,variables' });

        await waitFor(() => expect(screen.getByTestId('environment-edit')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('environment-edit'));
        fireEvent.click(screen.getByTestId('environment-delete'));
        fireEvent.click(screen.getByTestId('environment-delete-confirm'));
        await waitFor(() => expect(calls('DeleteSavedEnvironment')).toHaveLength(1));
        expect(bodyOf('DeleteSavedEnvironment')).toEqual({ id: 'env_0a1b2c' });
    });
});
