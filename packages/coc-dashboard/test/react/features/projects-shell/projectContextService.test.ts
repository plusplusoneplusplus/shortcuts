/**
 * projectContextService over the ProjectService context RPCs: requests sent and
 * proto -> panel shape mapping.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { CheckoutState, ContextItemSchema, ContextKind, RemoteEntrySchema } from '@plusplusoneplusplus/coc-api';

const client = vi.hoisted(() => ({
    listContextItems: vi.fn(),
    createContextItems: vi.fn(),
    updateContextItem: vi.fn(),
    deleteContextItem: vi.fn(),
    listRemoteRepos: vi.fn(),
}));
const rpc = vi.hoisted(() => ({ createRpcClient: vi.fn(() => client), rpcTargetForBaseUrl: vi.fn((baseUrl?: string) => ({ apiBase: `${baseUrl ?? ''}/api` })) }));
vi.mock('../../../../src/react/api/rpc', () => rpc);

import {
    addProjectRepos, cloneProjectContextItem, listAdoOrganizations, listAdoProjects, listAdoRepos, listGitHubRepos,
    listProjectContext, pinProjectContextFile, removeProjectContextItem, updateProjectContextItem,
} from '../../../../src/react/features/projects-shell/projectContextService';
import { getSpaCocClientErrorMessage } from '../../../../src/react/api/cocClient';

const repo = create(ContextItemSchema, {
    id: 'repo:github.com/o/r', kind: ContextKind.GITHUB, name: 'o/r', url: 'https://github.com/o/r', webUrl: 'https://github.com/o/r',
    readOnly: true, note: 'API only', checkout: CheckoutState.NONE, pinnedFiles: ['docs/a.md'],
});
const folder = create(ContextItemSchema, { id: 'ws-1', kind: ContextKind.FOLDER, name: 'notes', workspaceId: 'ws-1', rootPath: '/work/notes', checkout: CheckoutState.OWN });

describe('projectContextService', () => {
    beforeEach(() => {
        for (const fn of Object.values(client)) fn.mockReset();
        for (const fn of [client.listContextItems, client.createContextItems, client.updateContextItem, client.deleteContextItem]) {
            fn.mockResolvedValue({ items: [repo, folder] });
        }
    });

    it('maps proto items to the panel shape, dropping empty fields', async () => {
        const items = await listProjectContext('group-a', 'https://box.test');
        expect(rpc.rpcTargetForBaseUrl).toHaveBeenCalledWith('https://box.test');
        expect(client.listContextItems).toHaveBeenCalledWith({ projectId: 'group-a' });
        expect(items).toEqual([
            { id: 'repo:github.com/o/r', kind: 'github', name: 'o/r', url: 'https://github.com/o/r', webUrl: 'https://github.com/o/r', readOnly: true, note: 'API only', checkout: 'none', pinnedFiles: ['docs/a.md'] },
            { id: 'ws-1', kind: 'folder', name: 'notes', workspaceId: 'ws-1', rootPath: '/work/notes', readOnly: false, checkout: 'own' },
        ]);
    });

    it('adds, updates with a field mask, removes and clones', async () => {
        await addProjectRepos('group-a', [{ url: 'https://github.com/o/r', readOnly: true }]);
        expect(client.createContextItems).toHaveBeenCalledWith({ projectId: 'group-a', repos: [{ url: 'https://github.com/o/r', readOnly: true }] });

        await updateProjectContextItem('group-a', 'ws-1', { branch: null, readOnly: false });
        expect(client.updateContextItem).toHaveBeenCalledWith({
            projectId: 'group-a', item: { id: 'ws-1', branch: '', readOnly: false, note: '' }, updateMask: { paths: ['branch', 'read_only'] },
        });

        await removeProjectContextItem('group-a', 'ws-1');
        expect(client.deleteContextItem).toHaveBeenCalledWith({ projectId: 'group-a', itemId: 'ws-1' });
        await cloneProjectContextItem('group-a', repo.id);
        expect(client.updateContextItem).toHaveBeenLastCalledWith({ projectId: 'group-a', item: { id: repo.id, checkout: CheckoutState.CLONING }, updateMask: { paths: ['checkout'] } });
    });

    it('pins and unpins by writing the whole pinned list', async () => {
        await pinProjectContextFile('group-a', repo.id, ' docs/b.md ', true);
        expect(client.updateContextItem).toHaveBeenLastCalledWith({
            projectId: 'group-a', item: { id: repo.id, pinnedFiles: ['docs/a.md', 'docs/b.md'] }, updateMask: { paths: ['pinned_files'] },
        });
        await pinProjectContextFile('group-a', repo.id, 'docs/a.md', false);
        expect(client.updateContextItem).toHaveBeenLastCalledWith({
            projectId: 'group-a', item: { id: repo.id, pinnedFiles: [] }, updateMask: { paths: ['pinned_files'] },
        });
    });

    it('lists remote repos, organizations and projects', async () => {
        client.listRemoteRepos.mockResolvedValue({ entries: [create(RemoteEntrySchema, { kind: ContextKind.GITHUB, name: 'o/r', url: 'https://github.com/o/r.git', defaultBranch: 'main', private: true })] });
        expect(await listGitHubRepos(' o/ ')).toEqual([{ name: 'o/r', url: 'https://github.com/o/r.git', defaultBranch: 'main', private: true }]);
        expect(client.listRemoteRepos).toHaveBeenLastCalledWith({ source: { case: 'github', value: { query: 'o/' } } });
        expect(await listAdoOrganizations()).toEqual(['o/r']);
        expect(client.listRemoteRepos).toHaveBeenLastCalledWith({ source: { case: 'adoOrgs', value: {} } });
        await listAdoProjects('contoso');
        expect(client.listRemoteRepos).toHaveBeenLastCalledWith({ source: { case: 'adoProjects', value: { org: 'contoso' } } });
        await listAdoRepos('contoso', 'Platform');
        expect(client.listRemoteRepos).toHaveBeenLastCalledWith({ source: { case: 'ado', value: { org: 'contoso', project: 'Platform' } } });
    });

    it('shows RPC errors in the server words', () => {
        expect(getSpaCocClientErrorMessage(new ConnectError('Connect a github.com account', Code.FailedPrecondition), 'x')).toBe('Connect a github.com account');
        expect(getSpaCocClientErrorMessage(new ConnectError('', Code.Internal), 'Could not add.')).toBe('Could not add.');
    });
});
