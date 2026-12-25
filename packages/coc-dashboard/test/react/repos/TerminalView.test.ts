/** Tests for TerminalView. */

import { rpcFetch } from '../../helpers/rpc-fetch';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalView } from '../../../src/react/features/terminal/TerminalView';
import { registerCloneBaseUrls, resetCloneRegistryForTests } from '../../../src/react/repos/cloneRegistry';

vi.mock('../../../src/react/features/terminal/TerminalPanel', async () => {
    const React = await import('react');
    return {
        TerminalPanel: (props: {
            sessionId: string;
            serverSessionId?: string;
            connectionMode?: 'create' | 'attach';
            isActive: boolean;
            readOnly?: boolean;
            onRestart?: () => void;
            onConnected?: () => void;
            onServerSessionCreated?: (session: typeof runningSession) => void;
        }) => React.createElement('div', {
            'data-testid': `mock-terminal-panel-${props.sessionId}`,
            'data-server-session-id': props.serverSessionId ?? '',
            'data-connection-mode': props.connectionMode ?? 'create',
            'data-active': String(props.isActive),
            'data-read-only': String(props.readOnly ?? false),
            onKeyDown: () => props.onRestart?.(),
            onClick: () => props.onConnected?.(),
        }),
    };
});

vi.mock('../../../src/react/utils/config', () => ({
    getApiBase: () => '/api',
    isRalphEnabled: () => false,
}));

/** ServerService Terminals (Connect JSON). */
const runningSession = {
    id: 'sess-running',
    repoId: 'ws-123',
    cols: 80,
    rows: 24,
    pid: 1234,
    status: 'running',
    cwd: '/repo',
    title: 'bash',
};

const exitedSession = {
    ...runningSession,
    id: 'sess-exited',
    pid: 0,
    status: 'exited',
    exitCode: 0,
};

const LIST = 'ServerService/ListTerminals';
const RESTART = 'ServerService/RestartTerminal';
const DELETE = 'ServerService/DeleteTerminal';
const rpcUrl = (method: string, baseUrl = '') => `${baseUrl}/rpc/coc.v1.${method}`;
/** The calls to `method` the fake fetch saw. */
const callsTo = (fetchMock: ReturnType<typeof rpcFetch>, method: string) => fetchMock.calls.filter(c => c.method === method);

function mockFetchSessions(sessions: unknown[]) {
    const fetchMock = rpcFetch({ [LIST]: () => ({ terminals: sessions }) });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

describe('TerminalView', () => {
    afterEach(() => {
        cleanup();
        resetCloneRegistryForTests();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    describe('AC-05/AC-06: hydration lists every session', () => {
        it('restores running and exited sessions alike in attach mode', async () => {
            const fetchMock = mockFetchSessions([runningSession, exitedSession]);

            render(React.createElement(TerminalView, { workspaceId: 'ws 123' }));

            await waitFor(() => {
                expect(callsTo(fetchMock, LIST).map(c => c.body)).toContainEqual({ repoId: 'ws 123' });
            });

            const runningPanel = await screen.findByTestId('mock-terminal-panel-server-sess-running');
            expect(runningPanel.getAttribute('data-server-session-id')).toBe('sess-running');
            expect(runningPanel.getAttribute('data-connection-mode')).toBe('attach');

            const exitedPanel = await screen.findByTestId('mock-terminal-panel-server-sess-exited');
            expect(exitedPanel.getAttribute('data-connection-mode')).toBe('attach');
        });

        it('renders an exited session read-only and badged, and a live one writable', async () => {
            mockFetchSessions([runningSession, exitedSession]);

            render(React.createElement(TerminalView, { workspaceId: 'ws-123' }));
            await screen.findByTestId('mock-terminal-panel-server-sess-exited');

            expect(
                screen.getByTestId('mock-terminal-panel-server-sess-exited').getAttribute('data-read-only'),
            ).toBe('true');
            expect(
                screen.getByTestId('mock-terminal-panel-server-sess-running').getAttribute('data-read-only'),
            ).toBe('false');

            fireEvent.click(screen.getByTestId('terminal-picker-btn'));
            expect(screen.getByTestId('terminal-tab-exited-badge-server-sess-exited')).toBeTruthy();
            expect(screen.queryByTestId('terminal-tab-exited-badge-server-sess-running')).toBeNull();
            expect(screen.getByTestId('terminal-tab-restart-server-sess-exited')).toBeTruthy();
            expect(screen.queryByTestId('terminal-tab-restart-server-sess-running')).toBeNull();
        });

        it('shows a running-terminal dot only after its WebSocket has connected', async () => {
            mockFetchSessions([runningSession]);

            render(React.createElement(TerminalView, { workspaceId: 'ws-123' }));
            const panel = await screen.findByTestId('mock-terminal-panel-server-sess-running');
            const indicator = screen.getByTestId('terminal-tab-indicator-server-sess-running');
            expect(indicator.className).toContain('bg-gray-400');

            fireEvent.click(panel);
            expect(indicator.className).toContain('bg-green-500');
        });

        it('preserves the empty state when the workspace has no sessions', async () => {
            const fetchMock = mockFetchSessions([]);

            render(React.createElement(TerminalView, { workspaceId: 'ws-123' }));

            await waitFor(() => {
                expect(callsTo(fetchMock, LIST).map(c => c.body)).toContainEqual({ repoId: 'ws-123' });
            });
            expect(screen.getByTestId('terminal-empty-state')).toBeTruthy();
        });
    });

    describe('AC-05: restart shell here', () => {
        it.each([undefined, 'http://127.0.0.1:4999'])('shares Enter and manual restart admission on %s', async (baseUrl) => {
            if (baseUrl) registerCloneBaseUrls([
                { workspaceId: 'ws-123', baseUrl },
                { workspaceId: 'ws-other', baseUrl: 'http://127.0.0.1:4998' },
            ]);
            let resolveRestart!: (response: unknown) => void;
            const fetchMock = rpcFetch({
                [LIST]: () => ({ terminals: [exitedSession] }),
                [RESTART]: () => new Promise(resolve => { resolveRestart = resolve; }),
            });
            vi.stubGlobal('fetch', fetchMock);
            render(React.createElement(TerminalView, { workspaceId: 'ws-123' }));
            const panel = await screen.findByTestId('mock-terminal-panel-server-sess-exited');
            fireEvent.click(screen.getByTestId('terminal-picker-btn'));
            const restart = screen.getByTestId('terminal-tab-restart-server-sess-exited');
            act(() => {
                fireEvent.keyDown(panel, { key: 'Enter' });
                fireEvent.keyDown(panel, { key: 'Enter' });
                fireEvent.click(restart);
            });
            await waitFor(() => expect(callsTo(fetchMock, RESTART)).toHaveLength(1));
            expect(callsTo(fetchMock, RESTART)[0]).toMatchObject({
                url: rpcUrl(RESTART, baseUrl), body: { repoId: 'ws-123', id: 'sess-exited' },
            });
            await act(async () => {
                resolveRestart({ terminal: { ...runningSession, id: 'sess-new' } });
            });
            const restarted = await screen.findByTestId('mock-terminal-panel-server-sess-new');
            expect(restarted.getAttribute('data-active')).toBe('true');
            expect(restarted.getAttribute('data-connection-mode')).toBe('attach');
            expect(restarted.getAttribute('data-read-only')).toBe('false');
            expect(screen.getByTestId('terminal-tab-title-server-sess-new').textContent).toBe('Terminal sess-e');
            expect(screen.queryByTestId('terminal-count-badge')).toBeNull();
            fireEvent.keyDown(restarted, { key: 'Enter' });
            expect(callsTo(fetchMock, RESTART)).toHaveLength(1);
        });

        it('reports Enter restart failures and allows a deliberate retry', async () => {
            const fetchMock = rpcFetch({
                [LIST]: () => ({ terminals: [exitedSession] }),
                [RESTART]: () => { throw new Error('offline'); },
            });
            vi.stubGlobal('fetch', fetchMock);
            vi.spyOn(console, 'error').mockImplementation(() => {});
            render(React.createElement(TerminalView, { workspaceId: 'ws-123' }));
            const panel = await screen.findByTestId('mock-terminal-panel-server-sess-exited');
            fireEvent.keyDown(panel, { key: 'Enter' });
            await waitFor(() => expect(screen.getByTestId('terminal-notice').textContent).toBe('Failed to restart terminal.'));
            expect(panel.getAttribute('data-read-only')).toBe('true');
            fireEvent.keyDown(panel, { key: 'Enter' });
            await waitFor(() => expect(callsTo(fetchMock, RESTART)).toHaveLength(2));
            await waitFor(() => expect(screen.getByTestId('terminal-notice').textContent).toBe('Failed to restart terminal.'));
        });

        it('restarts over RestartTerminal and re-keys the tab onto the new session', async () => {
            const fetchMock = rpcFetch({
                [LIST]: () => ({ terminals: [exitedSession] }),
                [RESTART]: () => ({
                    terminal: { ...runningSession, id: 'sess-new' },
                    notice: 'Previous directory is gone; started in /repo instead.',
                }),
            });
            vi.stubGlobal('fetch', fetchMock);

            render(React.createElement(TerminalView, { workspaceId: 'ws-123' }));
            await screen.findByTestId('mock-terminal-panel-server-sess-exited');

            fireEvent.click(screen.getByTestId('terminal-picker-btn'));
            fireEvent.click(screen.getByTestId('terminal-tab-restart-server-sess-exited'));

            await waitFor(() => {
                expect(callsTo(fetchMock, RESTART).map(c => c.body)).toEqual([{ repoId: 'ws-123', id: 'sess-exited' }]);
            });

            const restarted = await screen.findByTestId('mock-terminal-panel-server-sess-new');
            expect(restarted.getAttribute('data-server-session-id')).toBe('sess-new');
            expect(restarted.getAttribute('data-connection-mode')).toBe('attach');
            expect(restarted.getAttribute('data-read-only')).toBe('false');
            expect(restarted.getAttribute('data-active')).toBe('true');
            expect(screen.queryByTestId('mock-terminal-panel-server-sess-exited')).toBeNull();
            expect(screen.getByTestId('terminal-notice').textContent).toContain('Previous directory is gone');
        });

        it('surfaces a missing session instead of silently failing', async () => {
            const fetchMock = rpcFetch({ [LIST]: () => ({ terminals: [exitedSession] }) }, async () =>
                new Response(JSON.stringify({ code: 'not_found', message: 'Terminal session not found' }), { status: 404, headers: { 'content-type': 'application/json' } }));
            vi.stubGlobal('fetch', fetchMock);
            vi.spyOn(console, 'error').mockImplementation(() => {});

            render(React.createElement(TerminalView, { workspaceId: 'ws-123' }));
            await screen.findByTestId('mock-terminal-panel-server-sess-exited');

            fireEvent.click(screen.getByTestId('terminal-picker-btn'));
            fireEvent.click(screen.getByTestId('terminal-tab-restart-server-sess-exited'));

            await waitFor(() => {
                expect(screen.getByTestId('terminal-notice').textContent).toBe('Terminal session no longer exists.');
            });
        });
    });

    describe('tab lifecycle', () => {
        it('AC-02: closing a tab kills the server session over DeleteTerminal', async () => {
            const fetchMock = rpcFetch({ [LIST]: () => ({ terminals: [runningSession] }), [DELETE]: () => ({}) });
            vi.stubGlobal('fetch', fetchMock);

            render(React.createElement(TerminalView, { workspaceId: 'ws-123' }));
            await screen.findByTestId('mock-terminal-panel-server-sess-running');

            fireEvent.click(screen.getByTestId('terminal-picker-btn'));
            fireEvent.click(screen.getByTestId('terminal-tab-close-server-sess-running'));

            await waitFor(() => {
                expect(callsTo(fetchMock, DELETE).map(c => c.body)).toEqual([{ repoId: 'ws-123', id: 'sess-running' }]);
            });
            expect(screen.queryByTestId('mock-terminal-panel-server-sess-running')).toBeNull();
        });

        it('keeps new terminal creation in create mode after hydration', async () => {
            const fetchMock = mockFetchSessions([]);
            vi.stubGlobal('crypto', { randomUUID: vi.fn(() => 'client-tab-id') });

            render(React.createElement(TerminalView, { workspaceId: 'ws-123' }));
            await waitFor(() => {
                expect(callsTo(fetchMock, LIST)).not.toHaveLength(0);
            });

            fireEvent.click(screen.getByTestId('terminal-new-btn'));

            const createdPanel = screen.getByTestId('mock-terminal-panel-client-tab-id');
            expect(createdPanel.getAttribute('data-server-session-id')).toBe('');
            expect(createdPanel.getAttribute('data-connection-mode')).toBe('create');
            expect(screen.getByTestId('terminal-tab-title-client-tab-id').textContent).toBe('Terminal 1');
        });

        it('opens a new terminal when randomUUID is unavailable', async () => {
            const fetchMock = mockFetchSessions([]);
            const getRandomValues = vi.fn((bytes: Uint8Array) => {
                bytes.fill(0x12);
                return bytes;
            });
            vi.stubGlobal('crypto', { getRandomValues });
            render(React.createElement(TerminalView, { workspaceId: 'ws-123' }));
            await waitFor(() => expect(callsTo(fetchMock, LIST)).not.toHaveLength(0));
            fireEvent.click(screen.getByTestId('terminal-new-btn'));
            expect(screen.getByTestId('mock-terminal-panel-12121212-1212-4212-9212-121212121212')).toBeTruthy();
            expect(getRandomValues).toHaveBeenCalledOnce();
        });
    });
});
