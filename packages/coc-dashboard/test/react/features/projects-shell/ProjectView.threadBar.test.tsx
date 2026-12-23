/**
 * A thread opened in a project's center column (where the project chat
 * normally is) gets a "← Project › thread title" bar; the arrow, the project
 * name and Esc go back to the project chat and open that thread in the side panel.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ShellChat } from '../../../../src/react/features/projects-shell/projectsModel';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

vi.mock('../../../../src/react/features/chat/ChatDetail', () => ({
    ChatDetail: (props: { taskId: string }) => (
        <div data-testid={`mock-chat-detail-${props.taskId}`}>
            {props.taskId === 'queue_o1' && <>
                <a data-testid="relay-view-link" href="#chat-references/srv/sandbox-sb1/queue_linked">View thread</a>
                <a data-testid="relay-view-link" href="#chat-references/srv/sandbox-sb1/queue_unknown">View unknown</a>
                <a data-testid="artifact-link" href="#chat-references/srv/sandbox-sb1/queue_linked/artifacts/a.md">Artifact</a>
            </>}
            {props.taskId !== 'queue_o1' && (
                <a data-testid="relay-view-link" href="#chat-references/srv/group-p/queue_o1">View orchestrator</a>
            )}
        </div>
    ),
}));
vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...(await importOriginal<object>()),
    getRepoGroup: vi.fn().mockResolvedValue((await import('../../../helpers/project-rpc')).groupProject({ id: 'group-p', name: 'Platform', members: [], orchestratorProcessId: 'queue_o1', adoptedAt: '2026-12-01T00:00:00Z' })),
    updateProjectThreads: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../../src/react/features/projects-shell/RemoteProjectChats', async importOriginal => {
    const { sandboxThread, ts } = await import('../../../helpers/sandbox-rpc');
    const chats = [sandboxThread({
        id: 'link1', projectId: 'group-p', serverId: 'local', sandboxId: 'sb1', workspaceId: 'sandbox-sb1',
        title: 'Fix the export button', chatId: 'queue_linked',
        createdAt: ts('2026-12-14T00:00:00Z'), updatedAt: ts('2026-12-14T00:00:00Z'),
    })];
    return {
    ...(await importOriginal<object>()),
    useRemoteProjectChats: () => ({
        chats,
        error: null,
        reload: vi.fn(),
    }),
    RemoteChatPane: (props: { linkId: string; processId?: string | null }) => (
        <div data-testid="mock-remote-chat-pane">{props.linkId}:{props.processId ?? ''}</div>
    ),
    };
});
vi.mock('../../../../src/react/features/projects-shell/ArtifactStrip', () => ({
    useArtifacts: () => [],
    ArtifactStrip: () => null,
}));
vi.mock('../../../../src/react/features/projects-shell/useSeenMap', () => ({ useSeenMap: () => null }));
vi.mock('../../../../src/react/features/projects-shell/useThreadPrBindings', () => ({ useThreadPrBindings: () => new Map() }));

import { AppProvider } from '../../../../src/react/contexts/AppContext';
import { ProjectView, centerSandboxPanelChat } from '../../../../src/react/features/projects-shell/ProjectView';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };

function setWide(wide: boolean) {
    window.matchMedia = ((query: string) => ({ matches: wide, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
}

beforeEach(() => {
    window.location.hash = '#repos/group-p/project';
    setWide(true);
});
afterEach(() => cleanup());

const chat = {
    title: 'Polish the header',
    state: 'idle',
    threads: [],
    summary: { id: 'queue_c2', startTime: '2026-12-14T00:00:00Z', status: 'completed' },
} as unknown as ShellChat;

function renderView(props: { taskId?: string | null; remoteChatId?: string | null; remoteChatProcessId?: string | null }) {
    return render(<AppProvider><ProjectView scope={{ kind: 'project', project }} chats={[chat]} taskId={props.taskId ?? null}
        remoteChatId={props.remoteChatId ?? null} remoteChatProcessId={props.remoteChatProcessId ?? null} choices={[]} /></AppProvider>);
}

describe('Projects look — thread in the center column', () => {
    it('shows no bar on the project chat itself', async () => {
        renderView({});
        await screen.findByTestId('mock-chat-detail-queue_o1');
        expect(screen.queryByTestId('projects-thread-bar')).toBeNull();
    });

    it('names the project and the open chat, and the arrow moves the thread to the side panel', async () => {
        window.location.hash = '#repos/group-p/chats/queue_c2?thread=sandbox%3Alink1';
        renderView({ taskId: 'queue_c2' });
        expect(screen.getByTestId('projects-thread-bar-title').textContent).toBe('Polish the header');
        expect(screen.getByTestId('projects-thread-bar-project').textContent).toContain('Platform');
        fireEvent.click(screen.getByTestId('projects-thread-bar-back'));
        expect(window.location.hash).toBe('#repos/group-p/project?thread=queue_c2');
    });

    it('on a narrow screen a side-panel thread in the link opens on its own page, and back goes to the project chat', async () => {
        setWide(false);
        window.location.hash = '#repos/group-p/chats/queue_c2?thread=sandbox%3Alink1';
        renderView({ taskId: 'queue_c2' });
        fireEvent.click(screen.getByTestId('projects-thread-bar-back'));
        expect(window.location.hash).toBe('#repos/group-p/project');
    });

    it('moves another chat of a sandbox to the side panel by its link and process', async () => {
        window.location.hash = '#repos/group-p/remote-chats/link1/queue_child';
        renderView({ remoteChatId: 'link1', remoteChatProcessId: 'queue_child' });
        fireEvent.click(screen.getByTestId('projects-thread-bar-back'));
        expect(window.location.hash).toBe('#repos/group-p/project?thread=sandbox%3Alink1%3Aqueue_child');
    });

    it('titles a sandbox thread by its link, and the project name goes back too', async () => {
        window.location.hash = '#repos/group-p/remote-chats/link1';
        renderView({ remoteChatId: 'link1' });
        expect(screen.getByTestId('projects-thread-bar-title').textContent).toBe('Fix the export button');
        fireEvent.click(screen.getByTestId('projects-thread-bar-project'));
        expect(window.location.hash).toBe('#repos/group-p/project?thread=sandbox%3Alink1');
    });

    it('Esc goes back, but not while typing', async () => {
        window.location.hash = '#repos/group-p/chats/queue_c2';
        renderView({ taskId: 'queue_c2' });
        const pane = screen.getByTestId('mock-chat-detail-queue_c2');
        const input = document.createElement('textarea');
        pane.appendChild(input);
        fireEvent.keyDown(input, { key: 'Escape' });
        expect(window.location.hash).toBe('#repos/group-p/chats/queue_c2');
        fireEvent.keyDown(pane, { key: 'Escape' });
        expect(window.location.hash).toBe('#repos/group-p/project?thread=queue_c2');
    });

    it('shows no bar when the open chat is the orchestrator', async () => {
        renderView({ taskId: 'queue_o1' });
        await waitFor(() => expect(screen.getAllByTestId('mock-chat-detail-queue_o1').length).toBeGreaterThan(0));
        await new Promise(r => setTimeout(r, 0));
        expect(screen.queryByTestId('projects-thread-bar')).toBeNull();
    });
});

describe('centerSandboxPanelChat', () => {
    const link = { serverId: 'local', chatId: 'queue_linked', state: 2 } as Parameters<typeof centerSandboxPanelChat>[0];
    it('follows the shown chat of a started sandbox on the project server', async () => {
        const { SandboxThreadState } = await import('@plusplusoneplusplus/coc-api');
        const started = { ...link!, state: SandboxThreadState.STARTED };
        expect(centerSandboxPanelChat(started, null)).toBe('queue_linked');
        expect(centerSandboxPanelChat(started, 'queue_child')).toBe('queue_child');
        expect(centerSandboxPanelChat({ ...started, serverId: 'srv-2' }, null)).toBeNull();
        expect(centerSandboxPanelChat({ ...started, state: SandboxThreadState.FAILED }, null)).toBeNull();
        expect(centerSandboxPanelChat(null, 'queue_child')).toBeNull();
    });
});
