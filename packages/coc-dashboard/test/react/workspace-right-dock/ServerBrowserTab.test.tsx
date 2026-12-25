// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_STREAM_OFF, type BrowserStreamClientMessage, type BrowserStreamServerMessage, type PageComment } from '@plusplusoneplusplus/coc-shared/coc';
import { BrowserTab } from '../../../src/react/features/repo-detail/unified-right-panel/ServerBrowserTab';
import { UnifiedPanelHostProvider } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelHost';
import { useServerBrowserChat } from '../../../src/react/features/repo-detail/unified-right-panel/useServerBrowserChat';
import { bindServerBrowserPage, closeServerBrowserPage, shownServerBrowserChat } from '../../../src/react/features/repo-detail/unified-right-panel/serverBrowser';
import { readUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { subscribeWorkspaceDockReveal } from '../../../src/react/features/repo-detail/WorkspaceDockToggle';

const mocks = vi.hoisted(() => ({ enabled: undefined as boolean | undefined, signIns: false, apps: false, serverKind: 'ssh', shareSignIn: vi.fn() }));
const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), resolve: vi.fn() }));
vi.mock('../../../src/react/api/comments', () => ({ commentsApi: () => api }));
vi.mock('../../../src/react/api/runtimeConfig', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/react/api/runtimeConfig')>(),
    fetchRuntimeConfig: () => mocks.enabled === undefined ? new Promise(() => {}) : Promise.resolve({ features: { browserControlEnabled: true, serverBrowserEnabled: mocks.enabled, browserShareSignInEnabled: mocks.signIns, browserAppPreviewEnabled: mocks.apps } }),
}));
vi.mock('../../../src/react/api/serverChanges', () => ({ subscribeServerChanges: () => () => {}, subscribeServerConnected: () => () => {} }));
vi.mock('../../../src/react/repos/cloneRouting', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/react/repos/cloneRouting')>(),
    useCloneBaseUrl: () => 'http://127.0.0.1:4100',
}));
vi.mock('../../../src/react/repos/cloneRegistry', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/react/repos/cloneRegistry')>(),
    resolveCloneRoute: () => ({ kind: 'remote', baseUrl: 'http://127.0.0.1:4100' }),
}));
vi.mock('../../../src/react/utils/serverRegistry', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/react/utils/serverRegistry')>(),
    getRemoteServers: async () => [{ kind: mocks.serverKind, label: 'devbox', effectiveUrl: 'http://127.0.0.1:4100/' }],
}));
vi.mock('../../../src/react/shared/file-path/browser-bridge', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/react/shared/file-path/browser-bridge')>(),
    desktopBrowserBridge: () => ({ shareSignIn: mocks.shareSignIn }),
}));
vi.mock('../../../src/react/features/repo-detail/unified-right-panel/UnifiedBrowserTab', () => ({
    UnifiedBrowserTab: ({ url, openElsewhere, shareSignIn }: { url?: string; openElsewhere?: (url: string) => boolean; shareSignIn?: () => Promise<void> }) => {
        const [error, setError] = useState('');
        return (
            <>
                <button data-testid="local-tab" onClick={() => openElsewhere?.('http://localhost:3000/')}>{url}</button>
                {shareSignIn && <button onClick={() => { shareSignIn().catch((failure: Error) => setError(failure.message)); }}>Share</button>}
                <p data-testid="share-error">{error}</p>
            </>
        );
    },
}));

class FakeSocket {
    static readonly OPEN = 1;
    static all: FakeSocket[] = [];
    readyState = 1;
    sent: BrowserStreamClientMessage[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: unknown }) => void;
    onclose?: (event: { code: number }) => void;
    constructor(readonly url: string) { FakeSocket.all.push(this); }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    receive(message: BrowserStreamServerMessage) { act(() => this.onmessage?.({ data: JSON.stringify(message) })); }
    drop(code: number) { this.readyState = 3; act(() => this.onclose?.({ code })); }
}
const page = (id: string, extra = {}) => ({ id, title: 'Dev app', url: 'http://localhost:3000/', loading: false, canGoBack: false, canGoForward: false, ...extra });

function Chat({ processId = 'p' }: { processId?: string }) {
    useServerBrowserChat('ws', 'remote:srv:ws', processId);
    return null;
}
const onNavigate = vi.fn();
const onPageState = vi.fn();
const Tab = ({ viewId, url }: { viewId: string; url?: string }) => (
    <BrowserTab panelScope="scope" tabId="tab" viewId={viewId} sessionKey="ws" url={url} active visible
        onNavigate={onNavigate} onPageState={onPageState} resolveCocPage={() => 'none'} />
);
const ui = (tab: React.ReactNode, chat = <Chat />) => (
    <UnifiedPanelHostProvider host={{ workspaceId: 'scope', chatId: null }}>{chat}{tab}</UnifiedPanelHostProvider>
);
let view = 0;
let viewId: string;
const socket = async () => { await waitFor(() => expect(FakeSocket.all.length).toBeGreaterThan(0)); return FakeSocket.all.at(-1)!; };
/** The connection once the tab has taken it over. */
const tabSocket = async () => { await screen.findByTestId('server-browser-tab'); return socket(); };

beforeEach(() => {
    vi.clearAllMocks();
    api.list.mockResolvedValue([]);
    localStorage.clear();
    mocks.enabled = true;
    mocks.signIns = false;
    mocks.apps = false;
    mocks.serverKind = 'ssh';
    FakeSocket.all = [];
    viewId = `view-${++view}`;
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); closeServerBrowserPage(viewId); vi.unstubAllGlobals(); });

describe('BrowserTab with a server browser', () => {
    it('opens a local address in the browser of the chat\'s server and follows the page', async () => {
        render(ui(<Tab viewId={viewId} url="http://localhost:3000/" />));
        const ws = await tabSocket();
        expect(ws.url).toBe('ws://127.0.0.1:4100/ws/browser?workspaceId=ws&processId=p');
        expect(screen.queryByTestId('local-tab')).toBeNull();
        ws.receive({ type: 'tabs', tabs: [] });
        expect(ws.sent).toEqual([{ type: 'open', tab: viewId, url: 'http://localhost:3000/' }]);
        ws.receive({ type: 'tabs', tabs: [page(viewId, { canGoBack: true })] });
        expect(onPageState).toHaveBeenLastCalledWith('tab', { url: 'http://localhost:3000/', title: 'Dev app' });
        expect(screen.getByTestId('server-browser-view')).toBeInTheDocument();
        fireEvent.click(screen.getByLabelText('Back'));
        expect(ws.sent.at(-1)).toEqual({ type: 'nav', tab: viewId, action: 'back' });
        // Its page is not opened again when it goes away; the user decides.
        ws.receive({ type: 'tabs', tabs: [] });
        expect(ws.sent.filter(message => message.type === 'open')).toHaveLength(1);
        fireEvent.click(screen.getByText('Open again'));
        expect(ws.sent.filter(message => message.type === 'open')).toHaveLength(2);
    });

    it('keeps other addresses, and chats of servers without the setting, on this computer', async () => {
        render(ui(<Tab viewId={viewId} url="https://example.com/" />));
        await socket();
        expect(screen.getByTestId('local-tab')).toHaveTextContent('https://example.com/');
        cleanup();
        FakeSocket.all = [];
        mocks.enabled = false;
        render(ui(<Tab viewId={viewId} url="http://localhost:3000/" />));
        await waitFor(() => expect(screen.getByTestId('local-tab')).toBeInTheDocument());
        expect(FakeSocket.all).toHaveLength(0);
    });

    it('loads a local address nowhere until the owning server has answered', () => {
        mocks.enabled = undefined;
        render(ui(<Tab viewId={viewId} url="http://localhost:3000/" />));
        expect(screen.getByTestId('server-browser-pending')).toBeInTheDocument();
        expect(screen.queryByTestId('local-tab')).toBeNull();
    });

    it('shows an address notice after an initial failure, then clears it after a later success', async () => {
        vi.stubGlobal('location', { origin: 'https://ubuntu-arm.example.ts.net' });
        render(ui(<Tab viewId={viewId} url="http://localhost:3000/" />));
        const ws = await tabSocket();

        expect(screen.queryByTestId('server-browser-unavailable-at-address')).toBeNull();
        act(() => ws.onopen?.());
        expect(screen.queryByTestId('server-browser-unavailable-at-address')).toBeNull();
        vi.useFakeTimers();
        act(() => ws.drop(1006));
        expect(screen.getByTestId('server-browser-unavailable-at-address')).toHaveTextContent(
            "The browser isn't available at this address. Open CoC on the computer it runs on, at localhost.",
        );
        act(() => { vi.advanceTimersByTime(1100); });
        const retry = FakeSocket.all.at(-1)!;
        act(() => retry.onopen?.());
        retry.receive({ type: 'tabs', tabs: [] });
        vi.useRealTimers();
        expect(screen.queryByTestId('server-browser-unavailable-at-address')).toBeNull();
        expect(screen.queryByRole('status')).toBeNull();
    });

    it('moves between this computer and the server as the address changes', async () => {
        const { rerender } = render(ui(<Tab viewId={viewId} />));
        const ws = await socket();
        ws.receive({ type: 'tabs', tabs: [] });
        fireEvent.click(screen.getByTestId('local-tab'));
        expect(onNavigate).toHaveBeenCalledWith('tab', 'http://localhost:3000/');
        rerender(ui(<Tab viewId={viewId} url="http://localhost:3000/" />));
        await waitFor(() => expect(ws.sent.some(message => message.type === 'open')).toBe(true));
        ws.receive({ type: 'tabs', tabs: [page(viewId)] });
        const address = screen.getByLabelText('Address');
        fireEvent.change(address, { target: { value: 'https://example.com/' } });
        fireEvent.keyDown(address, { key: 'Enter' });
        expect(onNavigate).toHaveBeenLastCalledWith('tab', 'https://example.com/');
        expect(ws.sent.at(-1)).toEqual({ type: 'close', tab: viewId });
        expect(screen.getByTestId('local-tab')).toBeInTheDocument();
    });

    it('stays with its own chat when another chat comes on screen', async () => {
        const { rerender } = render(ui(<Tab viewId={viewId} url="http://localhost:3000/" />));
        const first = await tabSocket();
        first.receive({ type: 'tabs', tabs: [page(viewId)] });
        rerender(ui(<Tab viewId={viewId} url="http://localhost:3000/" />, <Chat processId="other" />));
        await waitFor(() => expect(FakeSocket.all).toHaveLength(2));
        expect(first.readyState).toBe(1);
        fireEvent.click(screen.getByLabelText('Reload'));
        expect(first.sent.at(-1)).toMatchObject({ type: 'nav', tab: viewId });
    });

    it('says when the server turned its browser off, and does not reconnect', async () => {
        render(ui(<Tab viewId={viewId} url="http://localhost:3000/" />));
        const ws = await tabSocket();
        ws.receive({ type: 'tabs', tabs: [page(viewId)] });
        vi.useFakeTimers();
        ws.drop(BROWSER_STREAM_OFF);
        act(() => { vi.advanceTimersByTime(60_000); });
        vi.useRealTimers();
        expect(screen.getByRole('status')).toHaveTextContent('turned off');
        expect(FakeSocket.all).toHaveLength(1);
    });

    it('reconnects after a drop without opening the page twice', async () => {
        render(ui(<Tab viewId={viewId} url="http://localhost:3000/" />));
        const ws = await tabSocket();
        ws.receive({ type: 'tabs', tabs: [page(viewId)] });
        vi.useFakeTimers();
        ws.drop(1006);
        expect(screen.getByRole('status')).toHaveTextContent('Reconnecting');
        act(() => { vi.advanceTimersByTime(1100); });
        vi.useRealTimers();
        expect(FakeSocket.all).toHaveLength(2);
        FakeSocket.all[1].receive({ type: 'tabs', tabs: [page(viewId)] });
        expect(FakeSocket.all[1].sent.filter(message => message.type === 'open')).toEqual([]);
        expect(screen.queryByRole('status')).toBeNull();
    });

    const selection = {
        type: 'selection' as const, kind: 'element' as const, immediate: false, captureId: '1', rect: { x: 1, y: 2, width: 3, height: 4 },
        page: { url: 'http://localhost:3000/', title: 'Dev app', viewport: { width: 800, height: 600, devicePixelRatio: 1 } },
        element: { selector: '#save', shadowHosts: [], tag: 'button', id: 'save', classes: [], text: 'Save', outerHTML: '<button id="save">Save</button>' },
    };
    const image = { dataUrl: 'data:image/png;base64,cG5n', width: 3, height: 4 };
    const button = () => screen.getByRole('button', { name: 'Comment on page' });

    it('saves a comment written on the streamed page and draws its pin there', async () => {
        const saved = { id: 'c1', number: 1, comment: 'Wider', status: 'open', hasImage: true, selection, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } as PageComment;
        api.create.mockImplementation(async () => { api.list.mockResolvedValue([saved]); return saved; });
        render(ui(<Tab viewId={viewId} url="http://localhost:3000/" />));
        const ws = await tabSocket();
        ws.receive({ type: 'tabs', tabs: [page(viewId)], comments: true });
        await waitFor(() => expect(button()).toBeEnabled());
        fireEvent.click(button());
        const starts = () => ws.sent.filter(message => message.type === 'annotate');
        await waitFor(() => expect(starts()).toMatchObject([{ tab: viewId, action: 'start' }]));
        const { requestId } = starts()[0];
        const tell = (event: Extract<BrowserStreamServerMessage, { type: 'annotation' }>['event']) => ws.receive({ type: 'annotation', tab: viewId, requestId, event });
        tell({ type: 'started', active: true });
        await waitFor(() => expect(button()).toHaveAttribute('aria-pressed', 'true'));
        tell({ type: 'events', events: [{ ...selection, image }] });
        tell({ type: 'events', events: [{ type: 'comment', id: '1', number: 1, comment: 'Wider', selection, scroll: { x: 0, y: 5 } }] });
        await waitFor(() => expect(api.create).toHaveBeenCalledWith('ws', 'page', 'p', { comment: 'Wider', selection, scroll: { x: 0, y: 5 }, image: image.dataUrl }));
        // The overlay's own pin makes way for the saved one.
        await waitFor(() => expect(starts().at(-1)).toMatchObject({ action: 'remove', id: '1' }));
        const drawn = () => ws.sent.filter(message => message.type === 'pins').at(-1);
        await waitFor(() => expect(drawn()).toMatchObject({ tab: viewId, command: { pins: [{ id: 'c1', number: 1, target: { selector: '#save' } }] } }));
        expect(await screen.findByText('Wider')).toBeInTheDocument();
        ws.receive({ type: 'pins', tab: viewId, report: { gone: ['c1'], clicked: [] } });
        expect(await screen.findByText('Element is gone')).toBeInTheDocument();
        // The server ends the mode with the connection.
        ws.drop(1006);
        await waitFor(() => expect(button()).toHaveAttribute('aria-pressed', 'false'));
    });

    it('offers no comments on a server without them', async () => {
        render(ui(<Tab viewId={viewId} url="http://localhost:3000/" />));
        const ws = await tabSocket();
        ws.receive({ type: 'tabs', tabs: [page(viewId)] });
        expect(screen.queryByRole('button', { name: 'Comment on page' })).toBeNull();
        expect(ws.sent.some(message => message.type === 'pins')).toBe(false);
    });
});

describe('sharing a sign-in', () => {
    const cookies = [{ name: 'sid', value: 'v', domain: 'example.com', path: '/', secure: true, httpOnly: true }];
    const local = <Tab viewId="local-view" url="https://example.com/" />;

    it('is offered only while the chat\'s server accepts sign-ins', async () => {
        render(ui(local));
        await socket();
        expect(screen.queryByText('Share')).toBeNull();
    });

    it('sends the site to the server, keeps its page there and stops on request', async () => {
        mocks.signIns = true;
        mocks.shareSignIn.mockResolvedValue({ ok: true, site: 'example.com', url: 'https://example.com/', cookies });
        const { rerender } = render(ui(local));
        fireEvent.click(await screen.findByText('Share'));
        const ws = await socket();
        ws.receive({ type: 'tabs', tabs: [] });
        await waitFor(() => expect(ws.sent.at(-1)).toMatchObject({ type: 'share', tab: 'local-view', url: 'https://example.com/', cookies }));
        expect(mocks.shareSignIn).toHaveBeenCalledWith('local-view', 'ws', 'devbox');
        const { key } = ws.sent.at(-1) as { key: string };
        const shared = page(viewId, { url: 'https://example.com/', signedIn: ['example.com'] });
        ws.receive({ type: 'tabs', tabs: [shared] });
        ws.receive({ type: 'shared', tab: 'local-view' });

        rerender(ui(<Tab key="shared" viewId={viewId} url="https://example.com/" />));
        expect(await screen.findByTestId('server-browser-signed-in')).toHaveTextContent('example.com');
        const address = screen.getByLabelText('Address');
        fireEvent.change(address, { target: { value: 'https://app.example.com/' } });
        fireEvent.keyDown(address, { key: 'Enter' });
        expect(ws.sent.at(-1)).toEqual({ type: 'navigate', tab: viewId, url: 'https://app.example.com/' });

        vi.useFakeTimers();
        ws.drop(1006);
        expect(screen.getByText('Stop sharing')).toBeDisabled();
        act(() => { vi.advanceTimersByTime(1100); });
        vi.useRealTimers();
        const next = FakeSocket.all.at(-1)!;
        act(() => next.onopen?.());
        expect(next.sent[0]).toEqual({ type: 'resume', key });
        next.receive({ type: 'tabs', tabs: [shared] });
        fireEvent.click(screen.getByText('Stop sharing'));
        expect(next.sent.at(-1)).toEqual({ type: 'stopSharing' });
        next.receive({ type: 'tabs', tabs: [] });
        expect(screen.getByRole('alert')).toHaveTextContent('Sign-in sharing ended.');
        expect(screen.queryByText('Open again')).toBeNull();
        expect(next.sent.some(message => message.type === 'open')).toBe(false);
    });

    it('sends nothing when the user cancels, over a Dev Tunnel, or after a refusal, which it shows', async () => {
        mocks.signIns = true;
        mocks.shareSignIn.mockResolvedValue({ ok: false, reason: 'cancelled' });
        render(ui(local));
        const button = await screen.findByText('Share');
        const ws = await socket();
        ws.receive({ type: 'tabs', tabs: [] });
        fireEvent.click(button);
        await waitFor(() => expect(mocks.shareSignIn).toHaveBeenCalledOnce());
        expect(screen.getByTestId('share-error')).toBeEmptyDOMElement();

        mocks.serverKind = 'devtunnel';
        fireEvent.click(button);
        await waitFor(() => expect(screen.getByTestId('share-error')).toHaveTextContent('only with a server connected over SSH'));
        expect(mocks.shareSignIn).toHaveBeenCalledOnce();
        expect(ws.sent.some(message => message.type === 'share')).toBe(false);

        mocks.serverKind = 'ssh';
        mocks.shareSignIn.mockResolvedValue({ ok: true, site: 'example.com', url: 'https://example.com/', cookies });
        fireEvent.click(button);
        await waitFor(() => expect(ws.sent.some(message => message.type === 'share')).toBe(true));
        ws.receive({ type: 'error', tab: 'local-view', message: 'Sign-in sharing is turned off.' });
        await waitFor(() => expect(screen.getByTestId('share-error')).toHaveTextContent('Sign-in sharing is turned off.'));
    });
});

describe('useServerBrowserChat', () => {
    it('runs the chat\'s app from its tab and shows its page and output', async () => {
        mocks.apps = true;
        viewId = 'app:p';
        bindServerBrowserPage(viewId, { workspaceId: 'ws', routingRef: 'remote:srv:ws', processId: 'p' });
        render(ui(<Tab viewId={viewId} />));
        const ws = await tabSocket();
        await waitFor(() => expect(shownServerBrowserChat('scope')?.apps).toBe(true));
        ws.receive({ type: 'tabs', tabs: [], comments: true, apps: true });
        expect(ws.sent).toEqual([{ type: 'app', action: 'show', tab: viewId }]);
        const command = () => screen.getByLabelText('Command that starts the app') as HTMLInputElement;
        expect(screen.getByText(/gets a free port/)).toBeInTheDocument();
        expect(screen.getByText('Run')).toBeDisabled();
        ws.receive({ type: 'app', status: 'stopped', command: 'npm start' });
        expect(command().value).toBe('npm start');
        fireEvent.change(command(), { target: { value: ' npm run dev ' } });
        fireEvent.submit(screen.getByTestId('app-preview-bar'));
        expect(ws.sent.at(-1)).toEqual({ type: 'app', action: 'start', tab: viewId, command: 'npm run dev' });

        // The output shows until the page is there.
        ws.receive({ type: 'app', status: 'starting', command: 'npm run dev' });
        ws.receive({ type: 'appOutput', text: 'one ', more: false });
        ws.receive({ type: 'appOutput', text: 'two', more: true });
        expect(screen.getByTestId('app-preview-output')).toHaveTextContent('one two');
        ws.receive({ type: 'tabs', tabs: [page(viewId)], comments: true, apps: true });
        expect(screen.queryByTestId('server-browser-view')).toBeNull();
        ws.receive({ type: 'app', status: 'running', command: 'npm run dev', url: 'http://localhost:3000/' });
        expect(screen.getByTestId('server-browser-view')).toBeInTheDocument();
        expect(screen.queryByTestId('app-preview-output')).toBeNull();
        expect(onPageState).toHaveBeenLastCalledWith('tab', { url: 'http://localhost:3000/', title: 'App' });
        expect(ws.sent.filter(message => message.type === 'open')).toEqual([]);
        fireEvent.click(screen.getByText('Output'));
        expect(screen.getByTestId('app-preview-output')).toHaveTextContent('one two');

        fireEvent.click(screen.getByText('Restart'));
        expect(ws.sent.at(-1)).toEqual({ type: 'app', action: 'start', tab: viewId });
        fireEvent.click(screen.getByText('Stop'));
        expect(ws.sent.at(-1)).toEqual({ type: 'app', action: 'stop' });
        ws.receive({ type: 'app', status: 'failed', command: 'npm run dev', error: 'The app ended: exit status: 1' });
        expect(screen.getByRole('alert')).toHaveTextContent('The app ended: exit status: 1');
        expect(screen.queryByTestId('server-browser-view')).toBeNull();
    });

    it('opens the page of an app that already runs, and says when the server runs no apps', async () => {
        viewId = 'app:p';
        bindServerBrowserPage(viewId, { workspaceId: 'ws', routingRef: 'remote:srv:ws', processId: 'p' });
        render(ui(<Tab viewId={viewId} />));
        const ws = await tabSocket();
        ws.receive({ type: 'tabs', tabs: [] });
        expect(screen.getByRole('status')).toHaveTextContent("can't run apps");
        ws.receive({ type: 'tabs', tabs: [], apps: true });
        ws.receive({ type: 'app', status: 'running', command: 'npm start', url: 'http://localhost:3000/' });
        expect(ws.sent.at(-1)).toEqual({ type: 'open', tab: viewId, url: 'http://localhost:3000/' });
    });

    it('shows pages the agent opens, quietly when they were already open', async () => {
        const [old, fresh] = [`old-${viewId}`, `new-${viewId}`];
        const reveal = vi.fn();
        const unsubscribe = subscribeWorkspaceDockReveal('scope', reveal);
        render(ui(null));
        const ws = await socket();
        ws.receive({ type: 'tabs', tabs: [page(old)] });
        const tabs = () => readUnifiedPanelState('scope').workspaceTabs.map(tab => tab.resourceId);
        expect(tabs()).toEqual([old]);
        expect(reveal).not.toHaveBeenCalled();
        ws.receive({ type: 'tabs', tabs: [page(old), page(fresh, { title: 'Second' })] });
        expect(tabs()).toEqual([old, fresh]);
        expect(reveal).toHaveBeenCalledOnce();
        unsubscribe();
        closeServerBrowserPage(fresh);
        expect(ws.sent).toEqual([{ type: 'close', tab: fresh }]);
        closeServerBrowserPage(old);
    });
});
