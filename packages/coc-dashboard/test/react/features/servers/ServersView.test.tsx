import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { GetSandboxCapacityResponseSchema, SandboxCapacityState } from '@plusplusoneplusplus/coc-api';
import { render, renderHook, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import { ServersView } from '../../../../src/react/features/servers/ServersView';
import { useServerTaskCounts } from '../../../../src/react/features/servers/useServerTaskCounts';
import type { RemoteServer } from '../../../../src/react/utils/serverRegistry';
import { useRemoteServerHealth } from '../../../../src/react/hooks/useRemoteServerHealth';

const registryMocks = vi.hoisted(() => ({
    listRemoteServers: vi.fn(),
    addRemoteServer: vi.fn(),
    updateRemoteServer: vi.fn(),
    removeRemoteServer: vi.fn(),
    testRemoteServer: vi.fn(),
    reconnectServer: vi.fn(),
    restartServer: vi.fn(),
}));

// Stable refetch spy shared by every useRemoteServerHealth mock so tests can assert
// the immediate re-poll fires after a restart (AC-05).
const healthMocks = vi.hoisted(() => ({ refetch: vi.fn() }));

vi.mock('../../../../src/react/utils/serverRegistry', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../../src/react/utils/serverRegistry')>();
    return {
        ...actual,
        listRemoteServers: registryMocks.listRemoteServers,
        addRemoteServer: registryMocks.addRemoteServer,
        updateRemoteServer: registryMocks.updateRemoteServer,
        removeRemoteServer: registryMocks.removeRemoteServer,
        testRemoteServer: registryMocks.testRemoteServer,
        reconnectServer: registryMocks.reconnectServer,
        restartServer: registryMocks.restartServer,
    };
});

// Sandbox status per server, keyed by the REST base the page asks. Unknown bases reject.
const sandboxMocks = vi.hoisted(() => ({ byApiBase: new Map<string, unknown>(), asked: [] as string[] }));
const queueMocks = vi.hoisted(() => ({ byApiBase: new Map<string, { running: number; queued: number } | null>(), asked: [] as string[], requests: [] as unknown[] }));

vi.mock('../../../../src/react/api/rpc', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../../src/react/api/rpc')>();
    const { ChatService, SandboxService } = await import('@plusplusoneplusplus/coc-api');
    return {
        ...actual,
        createRpcClient: ((service: { typeName: string }, target: { apiBase: string }) => service.typeName === ChatService.typeName
            ? {
                getQueue: async (request: unknown) => {
                    queueMocks.asked.push(target.apiBase);
                    queueMocks.requests.push(request);
                    const stats = queueMocks.byApiBase.get(target.apiBase);
                    if (stats === undefined) { throw new Error('unavailable'); }
                    if (stats === null) { return { queue: {} }; }
                    return { queue: { stats } };
                },
            }
            : service.typeName !== SandboxService.typeName
            ? actual.createRpcClient(service as never, target)
            : {
                getSandboxCapacity: async () => {
                    sandboxMocks.asked.push(target.apiBase);
                    const status = sandboxMocks.byApiBase.get(target.apiBase);
                    if (!status) { throw new Error('unavailable'); }
                    return status;
                },
            }) as typeof actual.createRpcClient,
    };
});

function sandboxStatus(over: { active: number; max: number; parked?: number; preparing?: number; state?: SandboxCapacityState; usage?: Array<{ repo: string; active: number; limit: number }> }) {
    return create(GetSandboxCapacityResponseSchema, {
        state: over.state ?? SandboxCapacityState.OK,
        enabled: true,
        max: over.max, active: over.active, preparing: over.preparing ?? 0, parked: over.parked ?? 0,
        maxPerRepo: 5, repoUsage: over.usage ?? [],
        location: '/data/sandboxes', freeBytes: BigInt(20 * 1024 ** 3), minFreeBytes: BigInt(5 * 1024 ** 3),
    });
}

vi.mock('react-dom', async (importOriginal) => {
    const actual = await importOriginal<typeof import('react-dom')>();
    return { ...actual, createPortal: (children: React.ReactNode) => children };
});

vi.mock('../../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false }),
}));

vi.mock('../../../../src/react/hooks/useRemoteServerHealth', () => ({
    useRemoteServerHealth: vi.fn((servers: RemoteServer[]) => ({
        healthStates: servers.map(s => ({
            server: s,
            kind: s.kind,
            status: 'online' as const,
            version: '1.0.0',
            effectiveUrl: s.kind === 'devtunnel' ? s.effectiveUrl : s.url,
            localPort: s.kind === 'devtunnel' ? s.localPort : undefined,
            tunnelId: s.kind === 'devtunnel' ? s.tunnelId : undefined,
        })),
        refetch: healthMocks.refetch,
    })),
}));

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const URL_REMOTE: RemoteServer = {
    id: 'a',
    kind: 'url',
    label: 'Box A',
    url: 'https://a.example.com',
    addedAt: 1,
    updatedAt: 1,
};

const TUNNEL_REMOTE: RemoteServer = {
    id: 'b',
    kind: 'devtunnel',
    label: 'Box B',
    tunnelId: 'box-b',
    effectiveUrl: 'http://127.0.0.1:4000',
    localPort: 4000,
    addedAt: 2,
    updatedAt: 2,
};

const SSH_REMOTE: RemoteServer = {
    id: 'c',
    kind: 'ssh',
    label: 'ubuntu-arm',
    host: 'ubuntu-arm',
    localPort: 4000,
    addedAt: 3,
    updatedAt: 3,
};

beforeEach(() => {
    registryMocks.listRemoteServers.mockResolvedValue([]);
    registryMocks.addRemoteServer.mockResolvedValue(URL_REMOTE);
    registryMocks.updateRemoteServer.mockResolvedValue(URL_REMOTE);
    registryMocks.removeRemoteServer.mockResolvedValue(undefined);
    registryMocks.testRemoteServer.mockResolvedValue({ serverId: 'test', kind: 'url', status: 'online', lastChecked: 1 });
    registryMocks.reconnectServer.mockResolvedValue({ serverId: 'c', kind: 'ssh', status: 'online' });
    registryMocks.restartServer.mockResolvedValue({ ok: true, message: 'Server is restarting...' });
    const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (url.endsWith('/rpc/coc.v1.ServerService/GetServer')) {
            return Promise.resolve(jsonResponse({ server: { startedAt: new Date(Date.now() - 100_000).toISOString(), chatCount: '2', version: '9.9.9' } }));
        }
        if (url.endsWith('/admin/config') || url.endsWith('/api/admin/config')) {
            return Promise.resolve(jsonResponse({ hostname: 'local-host' }));
        }
        return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);
});

const defaultHealthImpl = (servers: RemoteServer[]) => ({
    healthStates: servers.map(s => ({
        server: s,
        kind: s.kind,
        status: 'online' as const,
        version: '1.0.0',
        effectiveUrl: s.kind === 'devtunnel' ? s.effectiveUrl : s.url,
        localPort: s.kind === 'devtunnel' ? s.localPort : undefined,
        tunnelId: s.kind === 'devtunnel' ? s.tunnelId : undefined,
    })),
    refetch: healthMocks.refetch,
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.values(registryMocks).forEach(mock => mock.mockReset());
    healthMocks.refetch.mockReset();
    sandboxMocks.byApiBase.clear();
    sandboxMocks.asked.length = 0;
    queueMocks.byApiBase.clear();
    queueMocks.asked.length = 0;
    queueMocks.requests.length = 0;
    vi.mocked(useRemoteServerHealth).mockReset().mockImplementation(defaultHealthImpl);
});

function switchToGrid() {
    fireEvent.click(screen.getByTitle('grid'));
}

describe('ServersView', () => {
    it('shows zero active tasks for an idle server with many saved chats', async () => {
        queueMocks.byApiBase.set('/api', { running: 0, queued: 0 });
        vi.mocked(fetch).mockImplementation(async (url) => {
            if (String(url).endsWith('/rpc/coc.v1.ServerService/GetServer')) {
                return jsonResponse({ server: { chatCount: '1919' } });
            }
            return jsonResponse({});
        });
        render(<ServersView />);
        await waitFor(() => expect(screen.getByTestId('summary-active-tasks').textContent).toBe('Active tasks0'));
        expect(screen.getByText('1,919 chats')).toBeTruthy();
        expect(screen.getByText('Tasks running').parentElement?.textContent).toContain('0');
    });

    it('sums online counts and excludes offline servers', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE, TUNNEL_REMOTE]);
        vi.mocked(useRemoteServerHealth).mockImplementation((servers: RemoteServer[]) => ({
            healthStates: servers.map(server => ({
                server, kind: server.kind, status: server.id === 'b' ? 'offline' as const : 'online' as const,
            })),
            refetch: healthMocks.refetch,
        }));
        queueMocks.byApiBase.set('/api', { running: 1, queued: 0 });
        queueMocks.byApiBase.set('https://a.example.com/api', { running: 0, queued: 1 });
        render(<ServersView />);
        await waitFor(() => expect(screen.getByTestId('summary-active-tasks').textContent).toBe('Active tasks2'));
        expect(screen.getByText('Tasks running').parentElement?.textContent).toContain('1');
        expect(queueMocks.requests).toContainEqual({ statsOnly: true });
        expect(queueMocks.asked).not.toContain('http://127.0.0.1:4000/api');
    });

    it('shows a plus when an online server cannot provide queue counts', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        queueMocks.byApiBase.set('/api', { running: 1, queued: 2 });
        queueMocks.byApiBase.set('https://a.example.com/api', null);
        render(<ServersView />);
        await waitFor(() => expect(screen.getByTestId('summary-active-tasks').textContent).toBe('Active tasks3+'));
        fireEvent.click(screen.getByText('Box A'));
        expect(screen.getByText('Tasks running').parentElement?.textContent).toContain('—');
    });

    it('shows a dash when no online server supplies a count', async () => {
        render(<ServersView />);
        await waitFor(() => expect(queueMocks.asked).toContain('/api'));
        expect(screen.getByTestId('summary-active-tasks').textContent).toBe('Active tasks—');
    });

    it('keeps task counts stable across renders with the same sources', async () => {
        queueMocks.byApiBase.set('/api', { running: 1, queued: 0 });
        const { result, rerender } = renderHook(() => useServerTaskCounts([{ id: 'local', apiBase: '/api', fetch }]));
        await waitFor(() => expect(result.current.local?.running).toBe(1));
        const counts = result.current;
        rerender();
        expect(result.current).toBe(counts);
    });

    it('labels offline checks accurately and does not ask an offline server for its queue', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        vi.mocked(useRemoteServerHealth).mockImplementation((servers: RemoteServer[]) => ({
            healthStates: servers.map(server => ({ server, kind: server.kind, status: 'offline' as const, lastChecked: Date.now() })),
            refetch: healthMocks.refetch,
        }));
        queueMocks.byApiBase.set('/api', { running: 0, queued: 0 });
        render(<ServersView />);
        await waitFor(() => expect(screen.getByText(/last checked/)).toBeTruthy());
        fireEvent.click(screen.getByText('Box A'));
        expect(screen.getByText(/Last checked/)).toBeTruthy();
        expect(screen.queryByText(/last seen/i)).toBeNull();
        expect(queueMocks.asked).not.toContain('https://a.example.com/api');
    });

    it('defaults to split view', () => {
        render(<ServersView />);
        expect(screen.getByRole('heading', { name: 'This Server' })).toBeTruthy();
    });

    it('opens a server and returns to the list in a narrow container', async () => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(375);
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        render(<ServersView />);

        const row = await screen.findByRole('button', { name: 'View Box A details' });
        expect(screen.queryByTestId('server-detail-head')).toBeNull();
        fireEvent.click(row);
        expect(screen.getByTestId('server-detail-title').textContent).toBe('Box A');
        expect(screen.queryByRole('button', { name: 'View Box A details' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: /Back to servers/ }));
        expect(screen.queryByTestId('server-detail-head')).toBeNull();
        expect(screen.getByRole('button', { name: 'View Box A details' })).toBeTruthy();
    });

    it('opens details from the other view modes in a narrow container', async () => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(375);
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        render(<ServersView />);
        await screen.findByRole('button', { name: 'View Box A details' });

        for (const mode of ['grid', 'list']) {
            fireEvent.click(screen.getByTitle(mode));
            fireEvent.click(screen.getByRole('button', { name: 'View Box A details' }));
            expect(screen.getByTestId('server-detail-title').textContent).toBe('Box A');
            fireEvent.click(screen.getByRole('button', { name: /Back to servers/ }));
        }
    });

    it('always renders the local "This Server" card first', async () => {
        render(<ServersView />);
        switchToGrid();
        const cards = screen.getAllByTestId('server-card');
        expect(cards[0].textContent).toContain('This Server');
        await waitFor(() => expect(registryMocks.listRemoteServers).toHaveBeenCalled());
    });

    it('renders one ServerCard per remote returned by backend plus the local card', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE, TUNNEL_REMOTE]);

        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(3));
        const cards = screen.getAllByTestId('server-card');
        expect(cards[0].textContent).toContain('This Server');
        expect(cards[1].textContent).toContain('Box A');
        expect(cards[2].textContent).toContain('Box B');
        expect(cards[2].textContent).toContain('Tunnel: box-b');
    });

    it('clicking "+ Add Server" opens the AddServerDialog', () => {
        render(<ServersView />);
        switchToGrid();
        expect(screen.queryByTestId('add-server-url-input')).toBeNull();
        fireEvent.click(screen.getByTestId('servers-view-add-btn'));
        expect(screen.getByTestId('add-server-url-input')).toBeTruthy();
    });

    it('submitting Add Server calls backend add and refreshes the list', async () => {
        registryMocks.listRemoteServers
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ ...URL_REMOTE, id: 'new', label: 'New Box', url: 'https://new.example.com' }]);

        render(<ServersView />);
        switchToGrid();
        fireEvent.click(screen.getByTestId('servers-view-add-btn'));
        fireEvent.change(screen.getByTestId('add-server-url-input'), {
            target: { value: 'https://new.example.com' },
        });
        fireEvent.change(screen.getByTestId('add-server-label-input'), {
            target: { value: 'New Box' },
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('add-server-submit-btn'));
        });

        await waitFor(() => expect(registryMocks.addRemoteServer).toHaveBeenCalledWith({
            kind: 'url',
            label: 'New Box',
            url: 'https://new.example.com',
        }));
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));
        expect(screen.getAllByTestId('server-card')[1].textContent).toContain('New Box');
    });

    it('clicking Remove calls backend remove and refreshes the list', async () => {
        registryMocks.listRemoteServers
            .mockResolvedValueOnce([URL_REMOTE])
            .mockResolvedValueOnce([]);

        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('server-card-menu-btn'));
        await act(async () => {
            fireEvent.click(screen.getByTestId('server-card-menu-remove'));
        });

        expect(registryMocks.removeRemoteServer).toHaveBeenCalledWith('a');
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(1));
    });

    it('clicking Reconnect on an SSH server calls backend reconnect and refreshes', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([SSH_REMOTE]);

        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('server-card-menu-btn'));
        await act(async () => {
            fireEvent.click(screen.getByTestId('server-card-menu-reconnect'));
        });

        expect(registryMocks.reconnectServer).toHaveBeenCalledWith('c');
        await waitFor(() => expect(registryMocks.listRemoteServers).toHaveBeenCalledTimes(2));
    });

    it('clicking Restart opens a confirmation dialog with a disruption warning and sends nothing yet', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);

        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('server-card-menu-btn'));
        fireEvent.click(screen.getByTestId('server-card-menu-restart'));

        const body = screen.getByTestId('restart-confirm-body');
        expect(body.textContent).toContain('Box A');
        expect(body.textContent?.toLowerCase()).toContain('interrupt');
        expect(body.textContent?.toLowerCase()).toContain('process manager');
        expect(registryMocks.restartServer).not.toHaveBeenCalled();
    });

    it('cancelling the restart dialog sends no request and closes it', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);

        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('server-card-menu-btn'));
        fireEvent.click(screen.getByTestId('server-card-menu-restart'));
        fireEvent.click(screen.getByTestId('restart-confirm-cancel'));

        expect(registryMocks.restartServer).not.toHaveBeenCalled();
        expect(screen.queryByTestId('restart-confirm-body')).toBeNull();
    });

    it('confirming the restart dialog calls backend restart with the server id and closes', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);

        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('server-card-menu-btn'));
        fireEvent.click(screen.getByTestId('server-card-menu-restart'));
        await act(async () => {
            fireEvent.click(screen.getByTestId('restart-confirm-submit'));
        });

        expect(registryMocks.restartServer).toHaveBeenCalledWith('a');
        await waitFor(() => expect(screen.queryByTestId('restart-confirm-body')).toBeNull());
    });

    it('surfaces an inline error and keeps the dialog open when restart fails', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        registryMocks.restartServer.mockRejectedValueOnce(new Error('remote unreachable'));

        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('server-card-menu-btn'));
        fireEvent.click(screen.getByTestId('server-card-menu-restart'));
        await act(async () => {
            fireEvent.click(screen.getByTestId('restart-confirm-submit'));
        });

        expect(registryMocks.restartServer).toHaveBeenCalledWith('a');
        await waitFor(() => expect(screen.getByTestId('restart-confirm-error').textContent).toContain('remote unreachable'));
        expect(screen.getByTestId('restart-confirm-body')).toBeTruthy();
    });

    it('confirming a restart shows an optimistic "Restarting…" indicator and re-polls health immediately', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);

        render(<ServersView />);
        await waitFor(() => expect(screen.getByTestId('server-row-restart')).toBeTruthy());

        fireEvent.click(screen.getByTestId('server-row-restart'));
        await act(async () => {
            fireEvent.click(screen.getByTestId('restart-confirm-submit'));
        });

        // Optimistic transient surfaces on the row and outlives the request.
        await waitFor(() => expect(screen.getByTestId('server-row-restarting')).toBeTruthy());
        // Immediate re-poll instead of waiting for the 30s POLL_INTERVAL_MS cycle.
        expect(healthMocks.refetch).toHaveBeenCalled();
    });

    it('a failed restart neither re-polls nor leaves an optimistic "Restarting…" indicator', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        registryMocks.restartServer.mockRejectedValueOnce(new Error('remote unreachable'));

        render(<ServersView />);
        await waitFor(() => expect(screen.getByTestId('server-row-restart')).toBeTruthy());

        fireEvent.click(screen.getByTestId('server-row-restart'));
        await act(async () => {
            fireEvent.click(screen.getByTestId('restart-confirm-submit'));
        });

        await waitFor(() => expect(screen.getByTestId('restart-confirm-error').textContent).toContain('remote unreachable'));
        expect(healthMocks.refetch).not.toHaveBeenCalled();
        expect(screen.queryByTestId('server-row-restarting')).toBeNull();
    });

    it('row Restart action is enabled for an online remote server', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);

        render(<ServersView />);
        await waitFor(() => expect(screen.getByTestId('server-row-restart')).toBeTruthy());
        expect((screen.getByTestId('server-row-restart') as HTMLButtonElement).disabled).toBe(false);
    });

    it('row Restart action is disabled when the server is offline', async () => {
        vi.mocked(useRemoteServerHealth).mockImplementation(servers => ({
            healthStates: servers.map(s => ({
                server: s,
                kind: s.kind,
                status: 'offline' as const,
                effectiveUrl: s.kind === 'url' ? (s as typeof URL_REMOTE).url : undefined,
            })),
            refetch: healthMocks.refetch,
        }));
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);

        render(<ServersView />);
        await waitFor(() => expect(screen.getByTestId('server-row-restart')).toBeTruthy());
        expect((screen.getByTestId('server-row-restart') as HTMLButtonElement).disabled).toBe(true);
    });

    it('never offers a Restart action for the local-only server list', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([]);

        render(<ServersView />);
        await waitFor(() => expect(registryMocks.listRemoteServers).toHaveBeenCalled());
        expect(screen.queryByTestId('server-row-restart')).toBeNull();
    });

    it('clicking Edit server opens a prefilled edit dialog for a Direct URL server', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);

        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('server-card-menu-btn'));
        fireEvent.click(screen.getByTestId('server-card-menu-edit'));

        expect(screen.getByText('Edit Server')).toBeTruthy();
        expect((screen.getByTestId('edit-server-kind-url') as HTMLInputElement).checked).toBe(true);
        expect((screen.getByTestId('edit-server-url-input') as HTMLInputElement).value).toBe('https://a.example.com');
        expect((screen.getByTestId('edit-server-label-input') as HTMLInputElement).value).toBe('Box A');
        expect((screen.getByTestId('edit-server-submit-btn') as HTMLButtonElement).textContent).toContain('Save Changes');
    });

    it('editing an SSH server keeps it an SSH server', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([SSH_REMOTE]);

        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('server-card-menu-btn'));
        fireEvent.click(screen.getByTestId('server-card-menu-edit'));
        fireEvent.change(screen.getByTestId('edit-server-label-input'), { target: { value: 'Build box' } });
        await act(async () => {
            fireEvent.click(screen.getByTestId('edit-server-submit-btn'));
        });

        await waitFor(() => expect(registryMocks.updateRemoteServer).toHaveBeenCalledWith('c', {
            kind: 'ssh', label: 'Build box', host: 'ubuntu-arm', localPort: 4000,
        }));
    });

    it('editing a Direct URL server calls update and refreshes the list', async () => {
        registryMocks.listRemoteServers
            .mockResolvedValueOnce([URL_REMOTE])
            .mockResolvedValueOnce([{ ...URL_REMOTE, label: 'Box A Edited', url: 'https://edited.example.com' }]);

        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('server-card-menu-btn'));
        fireEvent.click(screen.getByTestId('server-card-menu-edit'));
        fireEvent.change(screen.getByTestId('edit-server-url-input'), {
            target: { value: 'https://edited.example.com/' },
        });
        fireEvent.change(screen.getByTestId('edit-server-label-input'), {
            target: { value: 'Box A Edited' },
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('edit-server-submit-btn'));
        });

        await waitFor(() => expect(registryMocks.updateRemoteServer).toHaveBeenCalledWith('a', {
            kind: 'url',
            label: 'Box A Edited',
            url: 'https://edited.example.com',
        }));
        await waitFor(() => expect(screen.queryByTestId('edit-server-url-input')).toBeNull());
        expect(screen.getAllByTestId('server-card')[1].textContent).toContain('Box A Edited');
    });

    it('editing a DevTunnel server preloads and saves the tunnel ID', async () => {
        registryMocks.listRemoteServers
            .mockResolvedValueOnce([TUNNEL_REMOTE])
            .mockResolvedValueOnce([{ ...TUNNEL_REMOTE, label: 'Box C', tunnelId: 'box-c' }]);

        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('server-card-menu-btn'));
        fireEvent.click(screen.getByTestId('server-card-menu-edit'));

        expect((screen.getByTestId('edit-server-kind-devtunnel') as HTMLInputElement).checked).toBe(true);
        expect((screen.getByTestId('edit-server-tunnel-id-input') as HTMLInputElement).value).toBe('box-b');

        fireEvent.change(screen.getByTestId('edit-server-tunnel-id-input'), {
            target: { value: 'box-c' },
        });
        fireEvent.change(screen.getByTestId('edit-server-label-input'), {
            target: { value: 'Box C' },
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('edit-server-submit-btn'));
        });

        await waitFor(() => expect(registryMocks.updateRemoteServer).toHaveBeenCalledWith('b', {
            kind: 'devtunnel',
            label: 'Box C',
            tunnelId: 'box-c',
        }));
        await waitFor(() => expect(screen.queryByTestId('edit-server-tunnel-id-input')).toBeNull());
        expect(screen.getAllByTestId('server-card')[1].textContent).toContain('Tunnel: box-c');
    });

    it('local card displays "Current — You\'re here" and no menu button', () => {
        render(<ServersView />);
        switchToGrid();
        const cards = screen.getAllByTestId('server-card');
        expect(cards[0].textContent).toContain('Current');
        expect(cards[0].querySelector('[data-testid="server-card-menu-btn"]')).toBeNull();
    });

    it('local card transitions to online after polling', async () => {
        render(<ServersView />);
        switchToGrid();
        const localCard = screen.getAllByTestId('server-card')[0];
        await waitFor(() => {
            const dot = localCard.querySelector('[data-testid="server-status-dot"]');
            expect(dot?.getAttribute('data-status')).toBe('online');
        });
    });

    it('local card shows offline only after a second failed check', async () => {
        vi.unstubAllGlobals();
        const fetchMock = vi.fn().mockRejectedValue(new Error('boom'));
        vi.stubGlobal('fetch', fetchMock);
        render(<ServersView />);
        switchToGrid();
        const localCard = screen.getAllByTestId('server-card')[0];
        const status = () => localCard.querySelector('[data-testid="server-status-dot"]')?.getAttribute('data-status');
        await waitFor(() => expect(fetchMock).toHaveBeenCalled());
        // One failed check (a busy moment or a restart) is not offline yet.
        expect(status()).not.toBe('offline');
        await waitFor(() => expect(status()).toBe('offline'), { timeout: 5000 });
    });

    it('clears the local poll timer on unmount', async () => {
        const clearSpy = vi.spyOn(global, 'clearTimeout');
        const { unmount } = render(<ServersView />);
        switchToGrid();
        await waitFor(() => {
            const localCard = screen.getAllByTestId('server-card')[0];
            const dot = localCard.querySelector('[data-testid="server-status-dot"]');
            expect(dot?.getAttribute('data-status')).toBe('online');
        });
        unmount();
        expect(clearSpy).toHaveBeenCalled();
    });

    it('re-polls the local server after the 30s interval', async () => {
        vi.useFakeTimers();
        const fetchMock = vi.fn().mockImplementation((url: string) => {
            if (url.endsWith('/rpc/coc.v1.ServerService/GetServer')) {
                return Promise.resolve(jsonResponse({ server: { startedAt: new Date(Date.now() - 1000).toISOString(), version: 'x' } }));
            }
            return Promise.resolve(jsonResponse({}));
        });
        vi.unstubAllGlobals();
        vi.stubGlobal('fetch', fetchMock);

        const { unmount } = render(<ServersView />);
        switchToGrid();
        try {
            await act(async () => { await vi.advanceTimersByTimeAsync(0); });
            const callsAfterFirstPoll = fetchMock.mock.calls.length;
            await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
            expect(fetchMock.mock.calls.length).toBeGreaterThan(callsAfterFirstPoll);
        } finally {
            unmount();
        }
    });

    // ── New UI features ──

    it('summary strip renders the five KPI labels', () => {
        render(<ServersView />);
        const strip = screen.getByTestId('summary-strip');
        expect(strip.textContent).toContain('Online');
        expect(strip.textContent).toContain('Offline');
        expect(strip.textContent).toContain('Active tasks');
        expect(strip.textContent).toContain('DevTunnels');
        expect(strip.textContent).toContain('SSH tunnels');
        expect(strip.textContent).toContain('Sandboxes');
    });

    it('filter "URL" shows only URL-kind servers', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE, TUNNEL_REMOTE]);
        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(3));

        fireEvent.click(screen.getByRole('button', { name: 'URL' }));
        expect(screen.getAllByTestId('server-card')).toHaveLength(1);
        expect(screen.getAllByTestId('server-card')[0].textContent).toContain('Box A');
    });

    it('filter "Tunnel" shows only DevTunnel servers', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE, TUNNEL_REMOTE]);
        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(3));

        fireEvent.click(screen.getByRole('button', { name: 'Tunnel' }));
        expect(screen.getAllByTestId('server-card')).toHaveLength(1);
        expect(screen.getAllByTestId('server-card')[0].textContent).toContain('Box B');
    });

    it('filter "Local" shows only the local server', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE, TUNNEL_REMOTE]);
        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(3));

        fireEvent.click(screen.getByRole('button', { name: 'Local' }));
        expect(screen.getAllByTestId('server-card')).toHaveLength(1);
        expect(screen.getAllByTestId('server-card')[0].textContent).toContain('This Server');
    });

    it('filter "All" restores the full list after narrowing', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE, TUNNEL_REMOTE]);
        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(3));

        fireEvent.click(screen.getByRole('button', { name: 'URL' }));
        expect(screen.getAllByTestId('server-card')).toHaveLength(1);

        fireEvent.click(screen.getByRole('button', { name: /^All/ }));
        expect(screen.getAllByTestId('server-card')).toHaveLength(3);
    });

    it('filter "Offline" shows only offline-status servers', async () => {
        vi.mocked(useRemoteServerHealth).mockImplementation(servers => ({
            healthStates: servers.map(s => ({
                server: s,
                kind: s.kind,
                status: 'offline' as const,
                effectiveUrl: s.kind === 'devtunnel'
                    ? (s as typeof TUNNEL_REMOTE).effectiveUrl
                    : (s as typeof URL_REMOTE).url,
                localPort: s.kind === 'devtunnel' ? (s as typeof TUNNEL_REMOTE).localPort : undefined,
                tunnelId: s.kind === 'devtunnel' ? (s as typeof TUNNEL_REMOTE).tunnelId : undefined,
            })),
            refetch: healthMocks.refetch,
        }));
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByRole('button', { name: /^Offline/ }));
        expect(screen.getAllByTestId('server-card')).toHaveLength(1);
        expect(screen.getAllByTestId('server-card')[0].textContent).toContain('Box A');
    });

    it('search by label narrows the displayed server cards', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE, TUNNEL_REMOTE]);
        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(3));

        fireEvent.change(screen.getByPlaceholderText('Search…'), { target: { value: 'Box A' } });
        expect(screen.getAllByTestId('server-card')).toHaveLength(1);
        expect(screen.getAllByTestId('server-card')[0].textContent).toContain('Box A');
    });

    it('clearing search text restores the full server list', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE, TUNNEL_REMOTE]);
        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(3));

        const input = screen.getByPlaceholderText('Search…');
        fireEvent.change(input, { target: { value: 'Box' } });
        expect(screen.getAllByTestId('server-card')).toHaveLength(2);

        fireEvent.change(input, { target: { value: '' } });
        expect(screen.getAllByTestId('server-card')).toHaveLength(3);
    });

    it('switching to list view renders server labels without server-card wrappers', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        render(<ServersView />);
        switchToGrid();
        await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(2));

        fireEvent.click(screen.getByTitle('list'));
        expect(screen.queryAllByTestId('server-card')).toHaveLength(0);
        expect(screen.getByText('This Server')).toBeTruthy();
        expect(screen.getByText('Box A')).toBeTruthy();
    });

    it('switching to grid from default split shows server cards', () => {
        render(<ServersView />);
        expect(screen.getByRole('heading', { name: 'This Server' })).toBeTruthy();
        switchToGrid();
        expect(screen.queryAllByTestId('server-card').length).toBeGreaterThan(0);
    });

    it('summary strip shows SSH tunnel count when SSH servers are registered', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([SSH_REMOTE]);
        render(<ServersView />);
        await waitFor(() => expect(registryMocks.listRemoteServers).toHaveBeenCalled());
        const strip = screen.getByTestId('summary-strip');
        expect(strip.textContent).toContain('SSH tunnels');
    });

    it('shows a load-error banner when listRemoteServers rejects', async () => {
        registryMocks.listRemoteServers.mockRejectedValue(new Error('network error'));
        render(<ServersView />);
        await waitFor(() => expect(screen.getByTestId('servers-view-load-error')).toBeTruthy());
        expect(screen.getByTestId('servers-view-load-error').textContent).toContain('network error');
    });
});

describe('ServersView — detail header layout', () => {
    // Opens the SSH server's detail panel in the default split view by clicking its row.
    async function openSshDetail() {
        registryMocks.listRemoteServers.mockResolvedValue([SSH_REMOTE]);
        render(<ServersView />);
        const row = await screen.findByText('ubuntu-arm');
        fireEvent.click(row);
        return screen.findByTestId('server-detail-head');
    }

    it('keeps the title column from collapsing so the action toolbar wraps below instead of squeezing the name', async () => {
        const head = await openSshDetail();
        // The header is a wrapping flex row.
        expect(head.className).toContain('flex-wrap');
        // The title column has a real flex-basis (not `flex-1`/basis-0), so when the
        // panel is narrow the toolbar wraps to its own line rather than collapsing the
        // title column to ~0 width.
        const titleCol = head.firstElementChild as HTMLElement;
        expect(titleCol.className).toContain('flex-[1_1_240px]');
        // The toolbar itself can wrap its buttons.
        expect(screen.getByTestId('server-detail-actions').className).toContain('flex-wrap');
    });

    it('allows long server names to wrap without breaking ordinary words', async () => {
        const head = await openSshDetail();
        const title = within(head).getByTestId('server-detail-title');
        expect(title.textContent).toBe('ubuntu-arm');
        expect(title.className).toContain('break-words');
        expect(title.className).not.toContain('break-all');
        expect(title.className).toContain('min-w-0');
        // Full name stays available on hover.
        expect(title.getAttribute('title')).toBe('ubuntu-arm');
        // The SSH kind badge sits inside the header next to the title (not hidden).
        expect(within(head).getByText('SSH')).toBeTruthy();
    });
});

describe('ServersView — sandbox usage', () => {
    it('sums sandboxes in use across servers in the summary strip and shows each row\'s count', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        sandboxMocks.byApiBase.set('/api', sandboxStatus({ active: 2, max: 10 }));
        sandboxMocks.byApiBase.set('https://a.example.com/api', sandboxStatus({ active: 5, max: 10 }));
        render(<ServersView />);

        await waitFor(() => expect(screen.getByTestId('summary-sandboxes').textContent).toContain('7/20'));
        await waitFor(() => expect(screen.getAllByTestId('server-row-sandboxes').map(el => el.textContent))
            .toEqual(['2/10 sandboxes', '5/10 sandboxes']));
    });

    it('shows a dash in the summary when no server answers', async () => {
        render(<ServersView />);
        await waitFor(() => expect(sandboxMocks.asked).toContain('/api'));
        await waitFor(() => expect(screen.getByTestId('summary-sandboxes').textContent).toContain('—'));
        expect(screen.queryByTestId('server-row-sandboxes')).toBeNull();
    });

    it('does not ask offline servers', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        vi.mocked(useRemoteServerHealth).mockImplementation(servers => ({
            healthStates: servers.map(s => ({ server: s, kind: s.kind, status: 'offline' as const, lastChecked: 1 })),
            refetch: healthMocks.refetch,
        }));
        render(<ServersView />);
        await screen.findByText('Box A');
        await waitFor(() => expect(sandboxMocks.asked).toContain('/api'));
        expect(sandboxMocks.asked).not.toContain('https://a.example.com/api');
    });

    it('detail panel lists per-repo usage, busiest first, and flags a full repo and server', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        sandboxMocks.byApiBase.set('https://a.example.com/api', sandboxStatus({
            active: 10, max: 10, parked: 3, preparing: 1,
            usage: [
                { repo: 'dev.azure.com/org/proj/_git/app', active: 2, limit: 5 },
                { repo: 'github.com/owner/shortcuts', active: 5, limit: 5 },
            ],
        }));
        render(<ServersView />);
        fireEvent.click(await screen.findByText('Box A'));

        const card = await screen.findByTestId('server-detail-sandboxes');
        await waitFor(() => expect(within(card).getAllByTestId('server-detail-sandbox-repo')).toHaveLength(2));
        const repos = within(card).getAllByTestId('server-detail-sandbox-repo').map(el => el.textContent);
        expect(repos[0]).toContain('owner/shortcuts');
        expect(repos[0]).toContain('5/5');
        expect(repos[1]).toContain('dev.azure.com/org/proj/_git/app');
        expect(card.textContent).toContain('10/10');
        expect(card.textContent).toContain('Parked');
        expect(within(card).getByTestId('server-detail-sandboxes-state').textContent).toBe('full');
    });

    it('detail panel says when a server cannot report sandbox usage', async () => {
        registryMocks.listRemoteServers.mockResolvedValue([URL_REMOTE]);
        render(<ServersView />);
        fireEvent.click(await screen.findByText('Box A'));
        expect(await screen.findByTestId('server-detail-sandboxes-error')).toBeTruthy();
    });
});
