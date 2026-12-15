/**
 * `#process/<id>` in the Projects look: the shell finds the chat on the server by id
 * (real `chatReads`, fetch fake at the HTTP edge) and opens it in its project view,
 * or says plainly why it cannot.
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

vi.unmock('../../../../src/react/api/chatReads');

const world = vi.hoisted(() => ({
    workspaces: [
        { id: 'ws-1', name: 'One', rootPath: '/r/one' },
        { id: 'group-coc', name: 'CoC', rootPath: '', members: [] },
    ] as unknown[],
}));
vi.mock('../../../../src/react/contexts/AppContext', () => ({
    useApp: () => ({ state: { workspaces: world.workspaces }, dispatch: vi.fn() }),
}));
vi.mock('../../../../src/react/contexts/ReposContext', () => ({
    useRepos: () => ({ repos: [], remoteGroupWorkspaces: [], loading: false }),
}));
vi.mock('../../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' }),
}));
vi.mock('../../../../src/react/features/projects-shell/useProjectChats', () => ({
    useProjectChats: () => ({ chats: [], truncated: false, loaded: true, loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock('../../../../src/react/features/projects-shell/InboxView', async () => ({
    ...(await vi.importActual<object>('../../../../src/react/features/projects-shell/InboxView')),
    InboxView: () => null,
    useInbox: () => [],
}));
vi.mock('../../../../src/react/features/projects-shell/ProjectView', () => ({
    ProjectView: () => <div data-testid="stub-project-view">{location.hash}</div>,
}));
vi.mock('../../../../src/react/features/projects-shell/ProjectDialogs', () => ({ NewProjectDialog: () => null }));
vi.mock('../../../../src/react/features/projects-shell/AccountMenu', () => ({ AccountMenu: () => null }));

import { ProjectsShell } from '../../../../src/react/features/projects-shell/ProjectsShell';

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const parse = (init?: RequestInit) => JSON.parse(typeof init?.body === 'string' ? init.body : init?.body ? new TextDecoder().decode(init.body as Uint8Array) : '{}');
const chats: Record<string, string> = { 'repo-chat': 'ws-1', 'thread-1': 'group-coc' };
let fetchCalls = 0;

beforeEach(() => {
    fetchCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/GetChat')) fetchCalls += 1;
        if (url.endsWith('/GetChat')) {
            const id = String(parse(init).id);
            return chats[id]
                ? json({ chat: { id, createdAt: '2026-12-15T10:00:00Z', metadata: { workspaceId: chats[id] }, detail: { workspaceId: chats[id], status: 'completed', type: 'chat' } } })
                : json({ code: 'not_found', message: 'Chat not found' }, 404);
        }
        return json({ code: 'unimplemented', message: url }, 501);
    }));
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '#');
});

describe('ProjectsShell — #process/<id>', () => {
    it('opens a chat of a repo that no list has loaded', async () => {
        window.location.hash = '#process/repo-chat';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.getByTestId('process-link-route')).toBeTruthy();
        await waitFor(() => expect(location.hash).toBe('#repos/ws-1/chats/repo-chat'));
        expect(screen.queryByTestId('process-link-failure')).toBeNull();
    });

    it('opens a project thread inside the project view', async () => {
        window.location.hash = '#process/thread-1';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        await waitFor(() => expect(location.hash).toBe('#repos/group-coc/chats/thread-1'));
        expect(await screen.findByTestId('stub-project-view')).toBeTruthy();
    });

    it('says an unknown id does not exist and links back, never an empty page', async () => {
        window.location.hash = '#process/nope';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        const failure = await screen.findByTestId('process-link-failure');
        expect(failure.dataset.reason).toBe('not-found');
        expect(screen.getByTestId('process-link-back')).toBeTruthy();
    });

    it('says the server cannot be reached when it does not answer', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down'); }));
        window.location.hash = '#process/repo-chat';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        const failure = await screen.findByTestId('process-link-failure');
        expect(failure.dataset.reason).toBe('server-unreachable');
        expect(screen.getByTestId('process-link-back')).toBeTruthy();
    });

    it('reopens from the chat\'s own address after a reload without another lookup', async () => {
        window.location.hash = '#process/repo-chat';
        const first = render(<ProjectsShell onAdminOpen={vi.fn()} />);
        await waitFor(() => expect(location.hash).toBe('#repos/ws-1/chats/repo-chat'));
        first.unmount();
        fetchCalls = 0;
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.queryByTestId('process-link-route')).toBeNull();
        expect(fetchCalls).toBe(0);
    });
});
