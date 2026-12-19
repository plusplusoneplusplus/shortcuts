/**
 * Tests for the workspace-scoped MCP inspector controller hook.
 *
 * Focus: switching workspaces never reuses another repo's detail, discovery,
 * allow-list, or OAuth state; async results that resolve after a switch are
 * dropped; mutations send the expected ExtensionService requests.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor, cleanup } from '@testing-library/react';
import type { McpServerToolsResult } from '@plusplusoneplusplus/coc-shared/coc';
import { useMcpServerInspectorController } from '../../../../src/react/features/skills/useMcpServerInspectorController';
import { McpOAuthFlowController } from '../../../../src/react/features/skills/mcpOAuthFlowController';
import { rpcError, rpcFetch } from '../../../helpers/rpc-fetch';
import { MCP_KIND, mcpToolsJson } from '../../../helpers/mcp-rpc';

/**
 * ExtensionService fakes. ListExtensions with tool discovery is
 * `discoverMcpTools(repoId, reload?)`, answering `{ servers }` (results by
 * server name); GetExtension is `getMcpServerDetail(repoId, name)`; the
 * writes get the request JSON.
 */
const discoverMcpTools = vi.fn();
const getMcpServerDetail = vi.fn();
const updateExtension = vi.fn();
const installExtension = vi.fn();
const deleteExtension = vi.fn();
const createMcpAuthRequest = vi.fn();

vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ options: {} }),
    getSpaCocClientErrorMessage: (_e: unknown, fallback: string) => fallback,
}));

const okResult: McpServerToolsResult = { status: 'ok', tools: [{ name: 'a' }, { name: 'b' }] };
/** A GetExtension answer for an MCP server whose description is `description`. */
const detailJson = (name: string, description: string) => ({ extension: { id: `mcp:${name}`, kind: MCP_KIND, name, description, mcp: { toolScope: 'all', source: 'workspace' } } });

let fetchMock: ReturnType<typeof rpcFetch>;

/** ExtensionService.CreateMcpAuthRequest answers (proto JSON). */
const started = (authorizationUrl: string) => () => ({
    request: { id: 'r1', serverName: 'srv', authorizationUrl, status: 'MCP_AUTH_STATUS_PENDING' },
});
const START = 'ExtensionService/CreateMcpAuthRequest';
const callsTo = (method: string) => fetchMock.calls.filter(c => c.method === method).map(c => c.body);

beforeEach(() => {
    discoverMcpTools.mockResolvedValue({ servers: {} });
    getMcpServerDetail.mockImplementation(async (_ws: string, name: string) => detailJson(name, 'd'));
    updateExtension.mockResolvedValue({});
    installExtension.mockResolvedValue({});
    deleteExtension.mockResolvedValue({});
    createMcpAuthRequest.mockImplementation(started('https://auth'));
    fetchMock = rpcFetch({
        'ExtensionService/ListExtensions': async req => mcpToolsJson((await discoverMcpTools(req.repoId, req.refresh ? { forceReload: true } : undefined)).servers ?? {}),
        'ExtensionService/GetExtension': req => getMcpServerDetail(req.repoId, String(req.id).replace(/^mcp:/, '')),
        'ExtensionService/UpdateExtension': req => updateExtension(req),
        'ExtensionService/InstallExtension': req => installExtension(req),
        'ExtensionService/DeleteExtension': req => deleteExtension(req),
        [START]: req => createMcpAuthRequest(req),
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(window, 'open').mockReturnValue(null);
    // Stub the real interval-based poller so no background timer survives the
    // test. Poll completion/failure/timeout is covered by the controller's own
    // unit test (mcpOAuthFlowController.test.ts).
    vi.spyOn(McpOAuthFlowController.prototype, 'startPolling').mockImplementation(() => {});
});

afterEach(() => {
    cleanup(); // unmount hooks so the controller tears down any OAuth pollers
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('useMcpServerInspectorController — discovery', () => {
    it('eagerly discovers tools for the workspace on mount', async () => {
        discoverMcpTools.mockResolvedValue({ servers: { github: okResult } });
        const { result } = renderHook(() => useMcpServerInspectorController('ws-1', {}));
        await waitFor(() => expect(result.current.discovery.github?.status).toBe('ok'));
        expect(discoverMcpTools).toHaveBeenCalledWith('ws-1', undefined);
        expect(result.current.discoveryState).toBe('loaded');
    });

    it('does not call the client without a workspace id', async () => {
        renderHook(() => useMcpServerInspectorController('', {}));
        await act(async () => { await Promise.resolve(); });
        expect(discoverMcpTools).not.toHaveBeenCalled();
    });
});

describe('useMcpServerInspectorController — workspace isolation', () => {
    it('resets detail, discovery, allow-list and expanded row on workspace switch', async () => {
        discoverMcpTools.mockImplementation((ws: string) =>
            Promise.resolve({ servers: ws === 'ws-1' ? { github: okResult } : {} }));
        getMcpServerDetail.mockImplementation(async (ws: string, name: string) => detailJson(name, `${ws}:${name}`));

        const { result, rerender } = renderHook(
            ({ ws, tools }) => useMcpServerInspectorController(ws, { enabledMcpTools: tools }),
            { initialProps: { ws: 'ws-1', tools: { github: ['a'] } as Record<string, string[]> } },
        );

        await waitFor(() => expect(result.current.discovery.github?.status).toBe('ok'));
        expect(result.current.toolsAllowList).toEqual({ github: ['a'] });

        // Load ws-1 detail for a server named "github".
        act(() => { result.current.toggleExpand('github'); });
        await waitFor(() => expect(result.current.getDetail('github')).toMatchObject({ description: 'ws-1:github' }));
        expect(result.current.expandedServer).toBe('github');

        // Switch to ws-2, which also has a server named "github" but different config.
        rerender({ ws: 'ws-2', tools: {} });

        // Prior workspace state is discarded synchronously on switch.
        expect(result.current.getDetail('github')).toBeNull();
        expect(result.current.expandedServer).toBeNull();
        expect(result.current.toolsAllowList).toEqual({});

        await waitFor(() => expect(result.current.discoveryState).toBe('loaded'));
        // ws-2 has no github discovery — the ws-1 result is never reused.
        expect(result.current.discovery.github).toBeUndefined();
        expect(discoverMcpTools).toHaveBeenCalledWith('ws-2', undefined);
    });

    it('drops a discovery result that resolves after the workspace switched', async () => {
        let resolveWs1: (v: unknown) => void = () => {};
        discoverMcpTools.mockImplementation((ws: string) => {
            if (ws === 'ws-1') return new Promise(res => { resolveWs1 = res; });
            return Promise.resolve({ servers: {} });
        });

        const { result, rerender } = renderHook(
            ({ ws }) => useMcpServerInspectorController(ws, {}),
            { initialProps: { ws: 'ws-1' } },
        );

        rerender({ ws: 'ws-2' });
        await waitFor(() => expect(result.current.discoveryState).toBe('loaded'));

        // The slow ws-1 discovery lands now — it must be ignored.
        await act(async () => { resolveWs1({ servers: { stale: okResult } }); await Promise.resolve(); });
        expect(result.current.discovery.stale).toBeUndefined();
    });

    it('clears the OAuth flow state on workspace switch', async () => {
        createMcpAuthRequest.mockImplementation(started('https://auth'));
        const { result, rerender } = renderHook(
            ({ ws }) => useMcpServerInspectorController(ws, {}),
            { initialProps: { ws: 'ws-1' } },
        );
        await act(async () => { result.current.authenticate('srv'); await new Promise(r => setTimeout(r, 0)); });
        expect(result.current.authFlow.srv?.phase).toBe('authorizing');

        rerender({ ws: 'ws-2' });
        expect(result.current.authFlow).toEqual({});
    });
});

describe('useMcpServerInspectorController — OAuth', () => {
    it('starts a flow, opens the auth url and enters the authorizing phase', async () => {
        createMcpAuthRequest.mockImplementation(started('https://auth.example'));
        const { result } = renderHook(() => useMcpServerInspectorController('ws-1', {}));

        await act(async () => { result.current.authenticate('srv'); await new Promise(r => setTimeout(r, 0)); });

        expect(result.current.authFlow.srv?.phase).toBe('authorizing');
        expect(window.open).toHaveBeenCalledWith('https://auth.example', '_blank', 'noopener,noreferrer');
        expect(callsTo(START)[0]).toEqual({
            serverName: 'srv',
            repoId: 'ws-1',
        });
    });

    it('requests a forced flow when the user explicitly re-authenticates', async () => {
        createMcpAuthRequest.mockImplementation(started('https://auth.example'));
        const { result } = renderHook(() => useMcpServerInspectorController('ws-1', {}));

        await act(async () => { result.current.authenticate('srv', true); await new Promise(r => setTimeout(r, 0)); });

        expect(callsTo(START)[0]).toEqual({
            serverName: 'srv',
            repoId: 'ws-1',
            force: true,
        });
    });

    it('rechecks tools after broker login and ignores a late pre-login 401 in the same workspace', async () => {
        let finishOldProbe!: (result: unknown) => void;
        discoverMcpTools.mockImplementationOnce(() => new Promise(resolve => { finishOldProbe = resolve; }))
            .mockResolvedValueOnce({ servers: { srv: okResult } });
        createMcpAuthRequest.mockImplementation(() => ({ alreadyAuthenticated: true }));
        const onRefresh = vi.fn();
        const { result } = renderHook(() => useMcpServerInspectorController('ws-1', { onRefresh }));
        await act(async () => { result.current.authenticate('srv'); await new Promise(r => setTimeout(r, 0)); });
        expect(discoverMcpTools).toHaveBeenLastCalledWith('ws-1', { forceReload: true });
        await act(async () => { finishOldProbe({ servers: { srv: { status: 'error', tools: [], error: 'HTTP 401' } } }); });
        expect(result.current.discovery.srv).toEqual(okResult);
        expect(result.current.authFlow.srv).toBeUndefined();
        expect(onRefresh).toHaveBeenCalledTimes(1);
    });

    it('marks the flow failed when the start request is rejected', async () => {
        createMcpAuthRequest.mockImplementation(() => { throw rpcError('internal', 'server error'); });
        const { result } = renderHook(() => useMcpServerInspectorController('ws-1', {}));
        await act(async () => { result.current.authenticate('srv'); await new Promise(r => setTimeout(r, 0)); });
        expect(result.current.authFlow.srv?.phase).toBe('failed');
    });
});

describe('useMcpServerInspectorController — mutations', () => {
    it('addServer installs the server and refreshes the parent', async () => {
        const onMutate = vi.fn();
        const onRefresh = vi.fn();
        const { result } = renderHook(() => useMcpServerInspectorController('ws-1', { onMutate, onRefresh }));
        await act(async () => { await result.current.addServer({ name: 'x', type: 'stdio', scope: 'workspace' }); });
        expect(installExtension).toHaveBeenCalledWith({
            kind: MCP_KIND, repoId: 'ws-1', extension: { name: 'x', mcp: { transport: 'stdio', source: 'workspace' } },
        });
        expect(onMutate).toHaveBeenCalledTimes(1);
        expect(onRefresh).toHaveBeenCalledTimes(1);
    });

    it('deleteServer removes the server, collapses the row and refreshes', async () => {
        const onMutate = vi.fn();
        const onRefresh = vi.fn();
        const { result } = renderHook(() => useMcpServerInspectorController('ws-1', { onMutate, onRefresh }));
        act(() => { result.current.toggleExpand('srv'); });
        await waitFor(() => expect(result.current.expandedServer).toBe('srv'));

        await act(async () => { await result.current.deleteServer('srv'); });
        expect(deleteExtension).toHaveBeenCalledWith({ id: 'mcp:srv', repoId: 'ws-1' });
        expect(result.current.expandedServer).toBeNull();
        expect(onMutate).toHaveBeenCalledTimes(1);
        expect(onRefresh).toHaveBeenCalledTimes(1);
    });

    it('updateServer and migrateServer invalidate the cached detail', async () => {
        const { result } = renderHook(() => useMcpServerInspectorController('ws-1', {}));
        act(() => { result.current.toggleExpand('srv'); });
        await waitFor(() => expect(result.current.getDetail('srv')).toMatchObject({ description: 'd' }));

        await act(async () => { await result.current.updateServer('srv', { args: ['--flag'] }); });
        expect(updateExtension).toHaveBeenCalledWith({ repoId: 'ws-1', updateMask: 'mcp.args', extension: { id: 'mcp:srv', mcp: { args: ['--flag'] } } });
        expect(result.current.getDetail('srv')).toBeNull(); // invalidated

        act(() => { result.current.toggleExpand('srv'); }); // collapse
        act(() => { result.current.toggleExpand('srv'); }); // re-open → re-fetch
        await waitFor(() => expect(result.current.getDetail('srv')).toMatchObject({ description: 'd' }));

        await act(async () => { await result.current.migrateServer('srv', 'global'); });
        expect(updateExtension).toHaveBeenLastCalledWith({ repoId: 'ws-1', updateMask: 'mcp.source', extension: { id: 'mcp:srv', mcp: { source: 'global' } } });
        expect(result.current.getDetail('srv')).toBeNull();
    });
});

describe('useMcpServerInspectorController — allow-list', () => {
    // The inspector no longer persists the allow-list. It applies the next map
    // locally for an immediate render and hands it to the policy owner's
    // tool-only command, which is what keeps a tool save from carrying — and
    // reverting — a stale `enabledMcpServers` snapshot.
    it('hands a tool toggle-off to the policy owner without writing itself', async () => {
        discoverMcpTools.mockResolvedValue({ servers: { github: okResult } });
        const onSaveTools = vi.fn();
        const { result } = renderHook(() => useMcpServerInspectorController('ws-1', { onSaveTools }));
        await waitFor(() => expect(result.current.discovery.github?.status).toBe('ok'));

        await act(async () => { result.current.toggleTool('github', 'a', false); });

        expect(onSaveTools).toHaveBeenCalledWith({ github: ['b'] });
        expect(result.current.toolsAllowList).toEqual({ github: ['b'] }); // optimistic
        expect(updateExtension).not.toHaveBeenCalled();
    });

    it('adopts the owner’s rollback when a save fails', async () => {
        discoverMcpTools.mockResolvedValue({ servers: { github: okResult } });
        const { result, rerender } = renderHook(
            ({ tools }) => useMcpServerInspectorController('ws-1', { enabledMcpTools: tools }),
            { initialProps: { tools: undefined as Record<string, string[]> | undefined } },
        );
        await waitFor(() => expect(result.current.discovery.github?.status).toBe('ok'));

        act(() => { result.current.toggleTool('github', 'a', false); });
        expect(result.current.toolsAllowList).toEqual({ github: ['b'] }); // optimistic

        // The owner's write failed and rolled its canonical state back.
        rerender({ tools: {} });
        expect(result.current.toolsAllowList).toEqual({});
    });

    it('mirrors the owner’s saving flag', async () => {
        discoverMcpTools.mockResolvedValue({ servers: {} });
        const { result } = renderHook(() => useMcpServerInspectorController('ws-1', { toolsSaving: true }));
        await waitFor(() => expect(result.current.discoveryState).toBe('loaded'));
        expect(result.current.toolsSaving).toBe(true);
    });
});
