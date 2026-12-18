/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import {
    createWorkspaceSettingsClient, WorkspaceSettingsApiProvider, useWorkspaceSettingsClient, useWorkspaceSettingsRepos,
} from '../../../src/react/features/repo-settings/workspaceSettingsClient';
import {
    registerCloneBaseUrls, resetCloneRegistryForTests, setActiveCloneForRouting,
} from '../../../src/react/repos/cloneRegistry';
import { useCocClient } from '../../../src/react/repos/cloneRouting';
import { TasksSettingsSection } from '../../../src/react/features/repo-settings/TasksSettingsSection';
import { createNotesApi } from '../../../src/react/features/notes/notesApi';
import { WorkspaceSettingsProvider, WorkspaceSettingsSlot } from '../../../src/react/features/repo-settings/WorkspaceSettingsHost';
import { getSpaCocClientErrorMessage } from '../../../src/react/api/cocClient';
import { RepoGroupSettingsTab } from '../../../src/react/repos/RepoGroupSettingsTab';
import type { RepoData } from '../../../src/react/repos/repoGrouping';
import { getWorkspaceSettings, patchWorkspaceSettings } from '../../../src/react/api/settings';
import { getSkillSettings } from '../../../src/react/features/skills/skillExtensions';
import { tasksFiles } from '../../../src/react/tasks/tasksRpc';
import { GitService } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetOf } from '../../../src/react/api/rpc';
import { MCP_KINDS, mcpExtensions } from '../../../src/react/features/skills/mcpExtensions';
import { listLlmTools } from '../../../src/react/features/repo-settings/llmTools';
import { languageServersFor } from '../../../src/react/features/language-servers/languageServersApi';
import { repoInstructionsApi } from '../../../src/react/api/integrations';

vi.unmock('../../../src/react/api/integrations');

const WS = 'ws-shared';
const REMOTE = 'remote:server-a:ws-shared';
const BASE = 'https://server-a.example';
const OTHER = 'https://server-b.example';
const network = vi.fn<typeof fetch>();

beforeEach(() => {
    resetCloneRegistryForTests();
    network.mockReset().mockImplementation(async () => new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', network);
    registerCloneBaseUrls([
        { workspaceId: WS, serverId: 'server-a', baseUrl: BASE },
        { workspaceId: WS, serverId: 'server-b', baseUrl: OTHER },
    ]);
});
afterEach(() => {
    cleanup();
    resetCloneRegistryForTests();
    vi.unstubAllGlobals();
});

function Draft() {
    const client = useWorkspaceSettingsClient(WS);
    const hookedClient = useCocClient(WS);
    const [draft, setDraft] = useState('');
    const [error, setError] = useState('');
    return <div>
        <input aria-label="Instruction" value={draft} onChange={e => setDraft(e.target.value)} />
        <button onClick={() => {
            void repoInstructionsApi(client).save(WS, 'base', draft)
                .catch(err => setError(getSpaCocClientErrorMessage(err, 'Save failed')));
        }}>Save instruction</button>
        <span data-testid="same-client">{String(client === hookedClient)}</span>
        {error && <span role="status">{error}</span>}
    </div>;
}

describe('Settings concrete owner', () => {
    it('limits linked-repo choices to the settings server, including same-id clones', () => {
        const repos: RepoData[] = [
            { workspace: { id: WS, name: 'Local' } },
            { workspace: { id: WS, name: 'Owner', remote: { cloneKey: REMOTE }, baseUrl: BASE } },
            { workspace: { id: WS, name: 'Other', remote: { cloneKey: 'remote:server-b:ws-shared' }, baseUrl: OTHER } },
        ];
        function Choices() {
            return <div data-testid="choices">{useWorkspaceSettingsRepos(WS, repos)?.map(repo => repo.workspace.name).join(',')}</div>;
        }
        render(<WorkspaceSettingsApiProvider workspaceId={WS} selectionId={REMOTE}><Choices /></WorkspaceSettingsApiProvider>);
        expect(screen.getByTestId('choices')).toHaveTextContent(/^Owner$/);
    });

    it('routes every settings domain through one pinned owner, independently of the active bare-id alias', async () => {
        const { client } = createWorkspaceSettingsClient(REMOTE);
        setActiveCloneForRouting('remote:server-b:ws-shared');
        const notes = createNotesApi(() => client);
        await mcpExtensions(client).listExtensions({ kinds: MCP_KINDS, repoId: WS });
        await repoInstructionsApi(client).save(WS, 'base', 'Draft');
        await getSkillSettings(client, WS);
        await patchWorkspaceSettings(WS, { defaultModel: 'example-model' }, client);
        await tasksFiles(client).updateSettings(WS, { folderPaths: ['plans'] });
        await listLlmTools(client, WS);
        await languageServersFor(client).get(WS);
        await notes.listRoots(WS);
        await notes.enableAutoCommit(WS, 60000);
        await createRpcClient(GitService, rpcTargetOf(client)).getStatus({ repoId: WS, notesMirror: true });
        // enableAutoCommit reads the notesGit setting before writing it, and the
        // skill settings read the skills and the skill folders: two calls each.
        expect(network).toHaveBeenCalledTimes(12);
        expect(network.mock.calls.every(([url]) => String(url).startsWith(`${BASE}/api/`) || String(url).startsWith(`${BASE}/rpc/`))).toBe(true);
        expect(network.mock.calls.some(([url]) => String(url).includes(encodeURIComponent(REMOTE)))).toBe(false);
    });

    it('pins explicit local settings to page origin even when the same workspace id exists remotely', async () => {
        setActiveCloneForRouting('remote:server-b:ws-shared');
        const { client } = createWorkspaceSettingsClient(WS);
        await repoInstructionsApi(client).save(WS, 'base', 'Local draft');
        expect(network.mock.calls[0][0]).toBe('/rpc/coc.v1.SettingService/UpdateSettings');
    });

    it('refuses unresolved or replaced remote routes without sending anything locally or to a different endpoint', async () => {
        const { client } = createWorkspaceSettingsClient(REMOTE);
        registerCloneBaseUrls([{ workspaceId: WS, serverId: 'server-b', baseUrl: OTHER }]);
        expect(() => createWorkspaceSettingsClient(REMOTE)).toThrow('unavailable');
        await expect(getWorkspaceSettings(WS, client)).rejects.toMatchObject({ cause: expect.objectContaining({ message: expect.stringMatching(/connection changed/) }) });
        registerCloneBaseUrls([{ workspaceId: WS, serverId: 'server-a', baseUrl: OTHER }]);
        await expect(repoInstructionsApi(client).save(WS, 'base', 'Pending')).rejects.toMatchObject({ cause: expect.objectContaining({ message: expect.stringMatching(/connection changed/) }) });
        expect(network).not.toHaveBeenCalled();
    });

    it('keeps pending edits and the shared client when a remote route disappears or its alias changes', async () => {
        render(<WorkspaceSettingsApiProvider workspaceId={WS} selectionId={REMOTE}><Draft /></WorkspaceSettingsApiProvider>);
        expect(screen.getByTestId('same-client')).toHaveTextContent('true');
        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: 'Unsaved' } });
        act(() => { setActiveCloneForRouting('remote:server-b:ws-shared'); });
        fireEvent.click(screen.getByText('Save instruction'));
        await waitFor(() => expect(network).toHaveBeenCalledOnce());
        expect(network.mock.calls[0][0]).toEqual(expect.stringContaining(BASE));
        network.mockClear();
        act(() => { registerCloneBaseUrls([]); });
        expect(screen.getByRole('alert')).toHaveTextContent('original server');
        expect(screen.getByRole('textbox')).toBe(input);
        expect(input).toHaveValue('Unsaved');
        fireEvent.click(screen.getByText('Save instruction'));
        await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('connection changed'));
        expect(network).not.toHaveBeenCalled();
    });

    it('does not mount a form for an unresolved owner and opens it when that same owner resolves', async () => {
        registerCloneBaseUrls([]);
        render(<WorkspaceSettingsApiProvider workspaceId={WS} selectionId={REMOTE}><Draft /></WorkspaceSettingsApiProvider>);
        expect(screen.getByRole('alert')).toHaveTextContent('unavailable');
        expect(screen.queryByRole('textbox')).toBeNull();
        act(() => { registerCloneBaseUrls([{ workspaceId: WS, serverId: 'server-a', baseUrl: BASE }]); });
        expect(await screen.findByRole('textbox')).toHaveValue('');
        expect(network).not.toHaveBeenCalled();
    });

    it('keeps the real folder settings form and its save/error behavior across panel close/reopen on the owning server', async () => {
        network.mockImplementation(async (_url, init) => init?.method === 'PATCH'
            ? new Response(JSON.stringify({ error: 'Folder rejected' }), { status: 400 })
            : new Response(JSON.stringify({ taskRootPath: 'plans', folderPaths: [] }), { status: 200 }));
        const page = (open: boolean) => <WorkspaceSettingsProvider ownerKey={REMOTE}
            renderPage={() => <WorkspaceSettingsApiProvider workspaceId={WS} selectionId={REMOTE}>
                <TasksSettingsSection workspaceId={WS} />
            </WorkspaceSettingsApiProvider>}>
            {open && <WorkspaceSettingsSlot ownerKey={REMOTE} />}
        </WorkspaceSettingsProvider>;
        const view = render(page(true));
        await screen.findByTestId('tasks-settings-section');
        const input = screen.getByTestId('new-folder-input');
        fireEvent.change(input, { target: { value: 'extra-plans' } });
        view.rerender(page(false));
        view.rerender(page(true));
        expect(screen.getByTestId('new-folder-input')).toBe(input);
        expect(input).toHaveValue('extra-plans');
        fireEvent.click(screen.getByTestId('add-folder-btn'));
        await screen.findByTestId('tasks-settings-error');
        expect(network.mock.calls.every(([url]) => String(url).startsWith(BASE))).toBe(true);
        const write = network.mock.calls.find(([, init]) => init?.method === 'PATCH');
        expect(write?.[1]?.body).toBe(JSON.stringify({ folderPaths: ['extra-plans'] }));
    });

    it('pins group member saves to the same server as group agent settings', async () => {
        const groupId = 'group-example';
        const selectionId = `remote:server-a:${groupId}`;
        registerCloneBaseUrls([{ workspaceId: groupId, serverId: 'server-a', baseUrl: BASE }]);
        const example = { id: groupId, name: 'Example', repos: [{ id: 'member-a', name: 'Member' }] };
        network.mockImplementation(async url => new Response(JSON.stringify(/ProjectService\/(GetProject|UpdateProject)$/.test(String(url))
            ? { project: example }
            : {}), { status: 200, headers: { 'content-type': 'application/json' } }));
        render(<WorkspaceSettingsApiProvider workspaceId={groupId} selectionId={selectionId}>
            <RepoGroupSettingsTab workspaceId={groupId} selectionId={selectionId} baseUrl={BASE} />
        </WorkspaceSettingsApiProvider>);
        const input = await screen.findByTestId('repo-group-member-description-member-a');
        fireEvent.change(input, { target: { value: 'Pending group description' } });
        fireEvent.blur(input);
        await waitFor(() => expect(network.mock.calls.some(([url]) => String(url).endsWith('/rpc/coc.v1.ProjectService/UpdateProject'))).toBe(true));
        expect(network.mock.calls.every(([url]) => String(url).startsWith(BASE))).toBe(true);
        network.mockClear();
        act(() => { registerCloneBaseUrls([]); });
        fireEvent.change(input, { target: { value: 'Must not go local' } });
        fireEvent.blur(input);
        await screen.findByTestId('repo-group-member-description-error-member-a');
        expect(network).not.toHaveBeenCalled();
    });
});
