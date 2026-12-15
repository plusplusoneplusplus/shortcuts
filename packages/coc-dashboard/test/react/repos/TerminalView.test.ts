/**
 * Tests for TerminalView component source structure.
 * Uses the source-inspection pattern (reads .tsx source and asserts
 * structural contracts via string matching).
 */

import { rpcFetch } from '../../helpers/rpc-fetch';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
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
            onServerSessionCreated?: (session: typeof runningSession) => void;
        }) => React.createElement('div', {
            'data-testid': `mock-terminal-panel-${props.sessionId}`,
            'data-server-session-id': props.serverSessionId ?? '',
            'data-connection-mode': props.connectionMode ?? 'create',
            'data-active': String(props.isActive),
            'data-read-only': String(props.readOnly ?? false),
            onKeyDown: () => props.onRestart?.(),
        }),
    };
});

vi.mock('../../../src/react/utils/config', () => ({
    getApiBase: () => '/api',
    isRalphEnabled: () => false,
}));

const COMPONENT_PATH = path.join(
    __dirname, '..', '..', '..', 'src', 'react', 'features', 'terminal', 'TerminalView.tsx'
);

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
    let source: string;

    beforeAll(() => {
        source = fs.readFileSync(COMPONENT_PATH, 'utf-8');
    });

    afterEach(() => {
        cleanup();
        resetCloneRegistryForTests();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    describe('exports', () => {
        it('exports TerminalViewProps interface', () => {
            expect(source).toContain('export interface TerminalViewProps');
        });

        it('exports TerminalView as a named export', () => {
            expect(source).toContain('export function TerminalView');
        });
    });

    describe('props', () => {
        it('accepts workspaceId prop', () => {
            expect(source).toContain('workspaceId: string');
        });
    });

    describe('state management', () => {
        it('manages terminal tabs state', () => {
            expect(source).toContain('useState<TerminalTab[]>');
        });

        it('manages activeId state', () => {
            expect(source).toContain('activeId');
            expect(source).toContain('setActiveId');
        });

        it('does not auto-create a terminal on mount', () => {
            // No useEffect auto-creates terminals; the component starts with an empty list
            expect(source).not.toMatch(/useEffect\([^)]*terminals\.length === 0/s);
        });

        it('tracks server session ids separately from UI tab ids', () => {
            expect(source).toContain('serverSessionId?: string');
            expect(source).toContain("connectionMode: 'create' | 'attach'");
        });
    });

    describe('terminal management', () => {
        it('createTerminal generates UUID', () => {
            expect(source).toContain('crypto.randomUUID()');
        });

        it('createTerminal increments counter for default title', () => {
            expect(source).toContain('counterRef');
            expect(source).toContain('Terminal ${');
        });

        it('closeTerminal removes tab from list', () => {
            expect(source).toContain('filter');
        });

        it('closeTerminal switches active tab when closing active', () => {
            // When closing the active tab, it reassigns activeId to the last remaining tab
            expect(source).toContain('id === activeId');
            expect(source).toContain('next.length === 0');
        });

        it('closeTerminal clears activeId when last terminal is closed', () => {
            expect(source).toContain("setActiveId('')");
        });
    });

    describe('rendering', () => {
        it('renders TerminalPanel for each tab', () => {
            expect(source).toContain('<TerminalPanel');
        });

        it('uses display:none pattern for tab switching', () => {
            expect(source).toContain('display:');
            expect(source).toContain("activeId ? undefined : 'none'");
        });

        it('passes isActive prop to TerminalPanel', () => {
            expect(source).toContain('isActive={');
        });

        it('passes attach mode fields to TerminalPanel', () => {
            expect(source).toContain('serverSessionId={tab.serverSessionId}');
            expect(source).toContain('connectionMode={tab.connectionMode}');
        });

        it('passes server-created sessions back to TerminalView', () => {
            expect(source).toContain('onServerSessionCreated');
            expect(source).toContain('handleServerSessionCreated');
        });

        it('has new terminal button', () => {
            expect(source).toContain('terminal-new-btn');
        });

        it('has close button per tab', () => {
            expect(source).toContain('terminal-tab-close');
        });

        it('has data-testid terminal-view', () => {
            expect(source).toContain('data-testid="terminal-view"');
        });

        it('renders empty state when no terminals exist', () => {
            expect(source).toContain('data-testid="terminal-empty-state"');
            expect(source).toContain('No terminals open');
            expect(source).toContain('Click + to create a terminal');
        });
    });

    describe('exit handling', () => {
        it('handles onExit to mark tab as exited', () => {
            expect(source).toContain('exited');
        });

        it('handles onTitleChange', () => {
            expect(source).toContain('onTitleChange');
        });
    });

    describe('AC-06: no pin surface remains', () => {
        it('does not reference pin state, controls, or the pin endpoint', () => {
            expect(source).not.toMatch(/pinTerminal|togglePin|pinned|hydratePinnedTerminals/);
        });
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
    });
});
