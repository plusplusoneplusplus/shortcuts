/**
 * `#process/<id>` links in the classic look: the Router holds the link, finds the
 * chat on the server by id (real `chatReads`, real client, a fetch fake at the HTTP
 * edge) and opens it at its own address, or says why it cannot.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { WorkspaceInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { QueueProvider } from '../../../src/react/contexts/QueueContext';
import { Router } from '../../../src/react/layout/Router';
import { publishDashboardTopology } from '../../../src/react/shared/dashboard-discovery/topology';
import { tagRemoteWorkspaces } from '../../../src/react/repos/remoteWorkspaceAggregation';
import { buildRemoteCloneKey } from '../../../src/react/repos/cloneIdentity';

vi.unmock('../../../src/react/api/chatReads');

const app = vi.hoisted(() => ({
    state: { activeTab: 'repos', selectedRepoId: null as string | null, repoRouteState: {}, repoTabState: {} },
    dispatch: vi.fn(),
}));
vi.mock('../../../src/react/contexts/AppContext', () => ({ useApp: () => app }));
vi.mock('../../../src/react/repos/cloneRouting', () => ({ useCocClient: () => ({ options: {} }) }));
vi.mock('../../../src/react/repos', () => ({ ReposView: () => <div data-testid="repos-view">{location.hash}</div> }));

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const parse = (init?: RequestInit) => JSON.parse(typeof init?.body === 'string' ? init.body : init?.body ? new TextDecoder().decode(init.body as Uint8Array) : '{}');
const chats: Record<string, { workspaceId: string }> = {
    'chat-9': { workspaceId: 'ws-1' },
    'remote-chat': { workspaceId: 'rws' },
};
let calls: { url: URL; body: Record<string, unknown> }[];

function serve(handler?: (url: URL) => Response | undefined) {
    calls = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost:4000');
        calls.push({ url, body: parse(init) });
        const custom = handler?.(url);
        if (custom) return custom;
        if (url.pathname.endsWith('/GetServer')) return json({ server: { identity: url.port === '7000' ? 'srv-remote' : 'srv-local' } });
        if (url.pathname.endsWith('/GetChat')) {
            const chat = chats[String(parse(init).id)];
            return chat ? json({ chat: { id: parse(init).id, createdAt: '2026-12-15T10:00:00Z', metadata: { workspaceId: chat.workspaceId }, detail: { workspaceId: chat.workspaceId, status: 'completed', type: 'chat' } } })
                : json({ code: 'not_found', message: 'Chat not found' }, 404);
        }
        return json({ code: 'unimplemented', message: url.pathname }, 501);
    }));
}
const getChats = () => calls.filter(c => c.url.pathname.endsWith('/GetChat'));
const tree = () => <QueueProvider><Router /></QueueProvider>;
const remoteServer = (offline = false) => tagRemoteWorkspaces(
    { id: 'alias', label: 'Build box', kind: 'ssh', serverIdentity: 'srv-remote' } as never,
    'http://localhost:7000', [{ id: 'rws', name: 'Remote repo' } as WorkspaceInfo], offline);

beforeEach(() => {
    window.history.replaceState(null, '', '#repos');
    publishDashboardTopology('ws-1', [{ id: 'ws-1', name: 'One' } as WorkspaceInfo], 'srv-local');
});
afterEach(() => {
    cleanup();
    publishDashboardTopology(null, []);
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '#');
});

describe('#process/<id> in the classic look', () => {
    it('opens a chat no list has loaded, at its own workspace, asking this server without a workspace', async () => {
        serve();
        window.location.hash = '#process/chat-9';
        render(tree());
        expect(screen.getByTestId('process-link-route').textContent).toContain('Opening chat');
        await waitFor(() => expect(location.hash).toBe('#repos/ws-1/chats/chat-9'));
        await screen.findByTestId('repos-view');
        expect(getChats()).toHaveLength(1);
        expect(getChats()[0].body).toMatchObject({ id: 'chat-9' });
        expect(getChats()[0].body.workspaceId ?? '').toBe('');
    });

    it('replaces the link, so Back leaves it and a reload opens the chat without another lookup', async () => {
        serve();
        window.location.hash = '#process/chat-9';
        const view = render(tree());
        await waitFor(() => expect(location.hash).toBe('#repos/ws-1/chats/chat-9'));
        await act(async () => { window.history.back(); await new Promise(r => setTimeout(r, 50)); });
        expect(location.hash).toBe('#repos');
        view.unmount();
        window.history.replaceState(null, '', '#repos/ws-1/chats/chat-9');
        calls.length = 0;
        render(tree());
        await screen.findByTestId('repos-view');
        expect(getChats()).toHaveLength(0);
    });

    it('says plainly that an unknown id does not exist, with a link back, and keeps the link for reload', async () => {
        serve();
        window.location.hash = '#process/nope';
        render(tree());
        const failure = await screen.findByTestId('process-link-failure');
        expect(failure.dataset.reason).toBe('not-found');
        expect(failure.textContent).toContain('There is no chat with the id "nope"');
        expect(screen.getByTestId('process-link-back').getAttribute('href')).toBe('#repos');
        expect(location.hash).toBe('#process/nope');
    });

    it('says the server cannot be reached when its answer fails, and Retry looks again', async () => {
        let up = false;
        serve(url => (!up && url.pathname.endsWith('/GetChat') ? json({ code: 'unavailable', message: 'down' }, 503) : undefined));
        window.location.hash = '#process/chat-9';
        render(tree());
        const failure = await screen.findByTestId('process-link-failure');
        expect(failure.dataset.reason).toBe('server-unreachable');
        expect(screen.getByTestId('process-link-back')).toBeTruthy();
        up = true;
        fireEvent.click(screen.getByTestId('process-link-retry'));
        await waitFor(() => expect(location.hash).toBe('#repos/ws-1/chats/chat-9'));
    });

    it('looks a chat on a named server up there only, never on this machine', async () => {
        serve();
        publishDashboardTopology('ws-1', [{ id: 'ws-1', name: 'One' } as WorkspaceInfo, ...remoteServer()], 'srv-local');
        window.location.hash = '#process/remote-chat?server=srv-remote';
        render(tree());
        await waitFor(() => expect(location.hash).toBe(`#repos/${encodeURIComponent(buildRemoteCloneKey('alias', 'rws'))}/chats/remote-chat`));
        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every(c => c.url.port === '7000')).toBe(true);
    });

    it('does not look a named server\'s chat up on this machine when that server is offline', async () => {
        serve();
        publishDashboardTopology('ws-1', [{ id: 'ws-1', name: 'One' } as WorkspaceInfo, ...remoteServer(true)], 'srv-local');
        window.location.hash = '#process/chat-9?server=srv-remote';
        render(tree());
        const failure = await screen.findByTestId('process-link-failure');
        expect(failure.dataset.reason).toBe('server-unreachable');
        expect(failure.textContent).toContain('Build box');
        expect(calls).toHaveLength(0);
    });
});
