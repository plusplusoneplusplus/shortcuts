import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueueProvider } from '../../src/react/contexts/QueueContext';
import { PendingTaskInfoPanel } from '../../src/react/queue/PendingTaskInfoPanel';
import { QueuedTaskProvider } from '../../src/react/queue/QueuedTaskProvider';
import { registerCloneBaseUrls, setActiveCloneForRouting } from '../../src/react/repos/cloneRegistry';
import { WorkspaceOwnerContext } from '../../src/react/repos/workspaceOwnerContext';
import { getSpaCocClient, resetSpaCocClientForTests } from '../../src/react/api/cocClient';
import { readQueueTask } from '../../src/react/queue/queueRpc';

// The real queueRpc: these tests check which server its ChatService calls reach.
vi.unmock('../../src/react/queue/queueRpc');

const task = { id: 'job', repoId: 'owner', type: 'chat', status: 'queued',
    payload: { kind: 'chat', mode: 'ask', prompt: 'Task', context: { autoProviderRouting: { requested: true } } },
    config: { afterEffortTier: 'medium' } };
let fetchMock: ReturnType<typeof vi.fn>;
function response(data: unknown, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}
const updatedTask = { ...task, provider: 'codex', payload: { ...task.payload, provider: 'codex', context: {} }, config: { model: 'new-model' } };
const GET_CHAT = '/rpc/coc.v1.ChatService/GetChat';
const UPDATE_CHAT = '/rpc/coc.v1.ChatService/UpdateChat';
/** The JSON body of a fetch request (Connect sends bytes). */
const parse = (body: unknown) => JSON.parse(typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}');
const bodyOf = (call: unknown[]) => parse((call[1] as RequestInit | undefined)?.body);
/** Calls that read choices or write the provider (not the task read after a write). */
const providerCalls = () => fetchMock.mock.calls.filter(call => String(call[0]).endsWith(UPDATE_CHAT) || bodyOf(call).includeQueueProviders);
beforeEach(() => {
    registerCloneBaseUrls([]);
    setActiveCloneForRouting(null);
    resetSpaCocClientForTests();
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        const body = parse(init?.body);
        if (url.endsWith(UPDATE_CHAT)) return response({ chat: { id: body.chat.id } });
        if (body.includeQueueProviders) return response({ chat: { id: body.id, queue: { id: 'job', providerChoices: ['auto', 'copilot', 'codex'] } } });
        return response({ chat: { id: body.id, queue: { id: 'job', details: updatedTask } } });
    });
    vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); registerCloneBaseUrls([]); setActiveCloneForRouting(null); });

async function open() {
    fireEvent.click(screen.getByRole('button', { name: 'Change queued job provider' }));
    return screen.findByRole('combobox', { name: 'Queued job provider' });
}
function renderPanel(overrides = {}) {
    return render(<QueueProvider><PendingTaskInfoPanel task={task} workspaceId="owner" onCancel={vi.fn()} onMoveToTop={vi.fn()} {...overrides} /></QueueProvider>);
}

describe('queued provider editing', () => {
    it('preserves a real not-found response without treating an offline server as missing', async () => {
        fetchMock.mockResolvedValueOnce(response({ code: 'not_found', message: 'Chat not found' }, 404));
        await expect(readQueueTask(getSpaCocClient(), 'job')).rejects.toMatchObject({ status: 404 });
        fetchMock.mockResolvedValueOnce(response({ code: 'unavailable', message: 'Server offline' }, 503));
        await expect(readQueueTask(getSpaCocClient(), 'job')).rejects.not.toHaveProperty('status', 404);
    });

    it('opens choices from the badge, saves selection, and refreshes badge and model', async () => {
        renderPanel();
        expect(screen.getByTestId('provider-badge').textContent).toContain('Auto (pending)');
        const select = await open();
        expect(screen.getByRole('option', { name: 'Auto' })).toBeTruthy();
        expect(screen.queryByRole('option', { name: 'Claude' })).toBeNull();
        fireEvent.change(select, { target: { value: 'codex' } });
        await waitFor(() => expect(screen.getByTestId('provider-badge').textContent).toBe('Codex'));
        expect(screen.getByText('new-model')).toBeTruthy();
        const write = fetchMock.mock.calls.find(call => String(call[0]) === UPDATE_CHAT)!;
        expect(bodyOf(write)).toEqual({ chat: { id: 'queue_job', queue: { provider: 'codex' } }, updateMask: 'queue.provider' });
    });
    it('can select Auto from a concrete provider', async () => {
        const updated = vi.fn();
        render(<QueuedTaskProvider task={task} workspaceId="owner" provider="codex" onUpdated={updated} />);
        fireEvent.change(await open(), { target: { value: 'auto' } });
        await waitFor(() => expect(updated).toHaveBeenCalled());
        expect(bodyOf(providerCalls().at(-1)!)).toMatchObject({ chat: { queue: { provider: 'auto' } } });
    });
    it('allows jobs with implicit defaults to choose a provider', async () => {

        renderPanel({ task: { ...task, payload: { kind: 'chat', prompt: 'Task' } } });
        expect(await open()).toBeTruthy();
    });
    it('routes reads and writes to the exact remote clone when workspace IDs collide', async () => {
        registerCloneBaseUrls([
            { workspaceId: 'owner', serverId: 'remote-a', baseUrl: 'https://a.example' },
            { workspaceId: 'owner', serverId: 'remote-b', baseUrl: 'https://b.example' },
        ]);
        setActiveCloneForRouting('remote:remote-b:owner');
        renderPanel({ sourceSelectionId: 'remote:remote-a:owner' });
        fireEvent.change(await open(), { target: { value: 'codex' } });
        await waitFor(() => expect(screen.getByTestId('provider-badge').textContent).toBe('Codex'));
        expect(fetchMock.mock.calls.every(([url]) => url.startsWith('https://a.example/'))).toBe(true);
        const calls = providerCalls();
        expect(calls.map(([url]) => url)).toEqual([`https://a.example${GET_CHAT}`, `https://a.example${UPDATE_CHAT}`]);
    });
    it('keeps explicit local ownership despite an active remote with the same workspace ID', async () => {
        registerCloneBaseUrls([{ workspaceId: 'owner', serverId: 'remote-a', baseUrl: 'https://a.example' }]);
        setActiveCloneForRouting('remote:remote-a:owner');
        renderPanel({ sourceSelectionId: 'owner' });
        await open();
        expect(providerCalls().at(-1)![0]).toBe(GET_CHAT);
    });
    it('uses the scoped owner ahead of a conflicting source or active clone', async () => {
        const { unmount } = render(<WorkspaceOwnerContext.Provider value={{ workspaceId: 'owner', selectionId: 'owner' }}>
            <QueuedTaskProvider task={task} workspaceId="owner" sourceBaseUrl="https://wrong.example" provider="codex" onUpdated={vi.fn()} />
        </WorkspaceOwnerContext.Provider>);
        await open();
        expect(providerCalls().at(-1)![0]).toBe(GET_CHAT);
        unmount();
        render(<WorkspaceOwnerContext.Provider value={{ workspaceId: 'owner', selectionId: 'remote:a:owner', baseUrl: 'https://owner.example' }}>
            <QueuedTaskProvider task={task} workspaceId="owner" sourceSelectionId="owner" provider="codex" onUpdated={vi.fn()} />
        </WorkspaceOwnerContext.Provider>);
        await open();
        expect(providerCalls().at(-1)![0]).toBe(`https://owner.example${GET_CHAT}`);
    });
    it('fails an unresolved remote owner without a local request', async () => {
        const updated = vi.fn();
        render(<QueuedTaskProvider task={task} workspaceId="owner" sourceSelectionId="remote:missing:owner" provider="auto-pending" onUpdated={updated} />);
        fireEvent.click(screen.getByRole('button'));
        expect(await screen.findByRole('alert')).toBeTruthy();
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it('shows a start-race rejection without changing the displayed provider', async () => {
        renderPanel();
        const select = await open();
        fetchMock.mockResolvedValueOnce(response({ code: 'failed_precondition', message: 'Task is no longer queued' }, 400));
        fireEvent.change(select, { target: { value: 'codex' } });
        expect((await screen.findByRole('alert')).textContent).toBe('Task is no longer queued');
        expect(screen.getByTestId('provider-badge').textContent).toContain('Auto (pending)');
    });
    it('does not show an editor for running jobs or follow-ups', () => {
        const { unmount } = renderPanel({ task: { ...task, status: 'running', provider: 'codex' } });
        expect(screen.queryByRole('button', { name: 'Change queued job provider' })).toBeNull();
        unmount();
        renderPanel({ task: { ...task, payload: { ...task.payload, processId: 'existing' }, provider: 'codex' } });
        expect(screen.queryByRole('button', { name: 'Change queued job provider' })).toBeNull();
    });
    it('discards late writes after the owner changes', async () => {
        let complete!: (response: Response) => void;
        const updated = vi.fn();
        const props = { task, workspaceId: 'owner', sourceSelectionId: 'owner', provider: 'auto-pending' as const, onUpdated: updated };
        const { rerender } = render(<QueuedTaskProvider {...props} />);
        const select = await open();
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { complete = resolve; }));
        fireEvent.change(select, { target: { value: 'codex' } });
        rerender(<QueuedTaskProvider {...props} task={{ ...task, id: 'next' }} />);
        await act(async () => { complete(response({ chat: { id: 'queue_job' } })); });
        expect(screen.queryByRole('status')).toBeNull();
        expect(updated).not.toHaveBeenCalled();
    });
});
