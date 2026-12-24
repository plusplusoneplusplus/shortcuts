/**
 * "View thread" in a project's orchestrator chat opens the thread in the
 * Threads tab instead of leaving the project for a blank page. The link names
 * the thread's chat (`#chat-references/<server>/<workspace>/<process>`); a
 * sandbox thread's row is keyed by its link, so the lookup maps one to the other.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { openWorkspaceDock } from '../../../../src/react/features/repo-detail/WorkspaceDockToggle';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';
import type { SandboxThread } from '@plusplusoneplusplus/coc-api';
import { SandboxThreadState } from '@plusplusoneplusplus/coc-api';
import { sandboxThread } from '../../../helpers/sandbox-rpc';

const newlyCreated = vi.hoisted(() => ({ active: false, links: [] as SandboxThread[] }));

vi.mock('../../../../src/react/features/chat/ChatDetail', async () => {
    const { RelayRow } = await vi.importActual<typeof import('../../../../src/react/features/chat/conversation/RelayRow')>('../../../../src/react/features/chat/conversation/RelayRow');
    const { relayItemFromToolCall } = await vi.importActual<typeof import('../../../../src/react/features/chat/conversation/relayMessages')>('../../../../src/react/features/chat/conversation/relayMessages');
    return {
    ChatDetail: (props: { taskId: string }) => (
        <div data-testid={`mock-chat-detail-${props.taskId}`}>
            {props.taskId === 'queue_o1' && <>
                {/* A send to a sandbox thread whose result carried no title (it failed). */}
                <RelayRow items={[newlyCreated.active ? relayItemFromToolCall({
                    id: 's', toolName: 'send_message', args: { title: 'New sandbox task', content: 'Go.' },
                    result: JSON.stringify({ threadId: 'rc1', state: 'preparing' }),
                })! : { key: 's', kind: 'sent', target: { orchestrator: false, chatId: 'queue_linked' }, content: 'Go.', error: 'HTTP 404' }]} />
                <a data-testid="relay-view-link" href="#chat-references/srv/sandbox-sb1/queue_linked">View thread</a>
                <a data-testid="relay-view-link" href="#chat-references/srv/sandbox-sb1/queue_unknown">View unknown</a>
                <a data-testid="artifact-link" href="#chat-references/srv/sandbox-sb1/queue_linked/artifacts/a.md">Artifact</a>
            </>}
            {props.taskId !== 'queue_o1' && (
                <a data-testid="relay-view-link" href="#chat-references/srv/group-p/queue_o1">View orchestrator</a>
            )}
        </div>
    ),
    };
});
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
        chats: newlyCreated.active ? newlyCreated.links : chats,
        error: null,
        reload: vi.fn(),
    }),
    RemoteChatPane: (props: { linkId: string; processId?: string | null }) => (
        <div data-testid="mock-remote-chat-pane">{props.linkId}:{props.processId ?? ''}</div>
    ),
    };
});
// Artifacts are proto Files; the real artifactIdOf / artifactKindOf read them.
vi.mock('../../../../src/react/features/projects-shell/ArtifactStrip', async importOriginal => ({
    ...(await importOriginal<object>()),
    useArtifacts: () => [{ path: 'art1', name: 'Plan doc', document: { format: 'markdown' } }],
    ArtifactStrip: (props: { artifacts: { path: string; name: string }[]; onOpen: (a: unknown) => void }) => (
        <div>{props.artifacts.map(a => <button key={a.path} type="button" data-testid="mock-artifact-card" onClick={() => props.onOpen(a)}>{a.name}</button>)}</div>
    ),
}));
vi.mock('../../../../src/react/features/canvas/CanvasPanel', () => ({
    CanvasPanel: (props: { canvasId: string }) => <div data-testid="mock-canvas-panel">{props.canvasId}</div>,
}));
vi.mock('../../../../src/react/features/projects-shell/useSeenMap', () => ({ useSeenMap: () => null }));
vi.mock('../../../../src/react/features/projects-shell/useThreadPrBindings', () => ({ useThreadPrBindings: () => new Map() }));

import { AppProvider } from '../../../../src/react/contexts/AppContext';
import { ProjectView } from '../../../../src/react/features/projects-shell/ProjectView';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };

function setWide(wide: boolean) {
    window.matchMedia = ((query: string) => ({ matches: wide, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
}

beforeEach(() => {
    newlyCreated.active = false;
    newlyCreated.links = [];
    window.location.hash = '#repos/group-p/project';
    setWide(true);
});
afterEach(() => cleanup());

/** Clicks `el` and says whether the project took the click over; the link itself never navigates here. */
function clickTakenOver(el: Element): boolean {
    let prevented = false;
    const onClick = (event: Event) => { prevented = event.defaultPrevented; event.preventDefault(); };
    window.addEventListener('click', onClick, { once: true });
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return prevented;
}

function renderProject(status?: { working: number; needsYou: number; queued: number }) {
    return render(<AppProvider><ProjectView scope={{ kind: 'project', project }} chats={[]} taskId={null} choices={[]} status={status} /></AppProvider>);
}

describe('Projects look — "View thread" in the orchestrator', () => {
    it('opens a linked thread even when the wide panel was closed', async () => {
        window.localStorage.setItem('coc-projects-shell-panel-open', '0');
        window.location.hash = '#repos/group-p/chats?thread=queue_missing';
        renderProject();
        await screen.findByTestId('mock-chat-detail-queue_missing');
        expect(screen.getByTestId('projects-side-panel').style.display).toBe('');
        window.localStorage.removeItem('coc-projects-shell-panel-open');
    });

    it('keeps an unlisted thread link in the panel on a narrow screen', async () => {
        setWide(false);
        window.location.hash = '#repos/group-p/chats?thread=queue_missing';
        renderProject();
        await screen.findByTestId('mock-chat-detail-queue_missing');
        expect(window.location.hash).toBe('#repos/group-p/chats?thread=queue_missing');
        expect(screen.getByTestId('projects-side-panel').style.display).toBe('');
    });

    it('opens a sandbox thread in the Threads tab and stays in the project', async () => {
        renderProject();
        const link = await screen.findByText('View thread');
        await waitFor(() => expect(screen.getAllByText('Fix the export button').length).toBeGreaterThan(1));
        fireEvent.click(link);
        expect(window.location.hash).toBe('#repos/group-p/project?thread=sandbox%3Alink1');
        await waitFor(() => expect(screen.getByTestId('mock-remote-chat-pane').textContent).toBe('link1:'));
        expect(screen.getByTestId('mock-chat-detail-queue_o1')).toBeTruthy();
    });

    it('reopens the thread from a reload of a chat-id thread param', async () => {
        window.location.hash = '#repos/group-p/project?thread=queue_linked';
        renderProject();
        await waitFor(() => expect(screen.getByTestId('mock-remote-chat-pane').textContent).toBe('link1:'));
    });

    it('lets links the project has no thread for, and artifact links, navigate as before', async () => {
        renderProject();
        await waitFor(() => expect(screen.getAllByText('Fix the export button').length).toBeGreaterThan(1));
        expect(clickTakenOver(screen.getByTestId('artifact-link'))).toBe(false);
        expect(clickTakenOver(screen.getByText('View thread'))).toBe(true);
    });

    it('opens an unlisted chat in a project sandbox on its full page, not the raw link', async () => {
        renderProject();
        await waitFor(() => expect(screen.getAllByText('Fix the export button').length).toBeGreaterThan(1));
        fireEvent.click(screen.getByText('View unknown'));
        expect(window.location.hash).toBe('#repos/group-p/remote-chats/link1/queue_unknown');
    });

    it('"View orchestrator" in an open thread returns to the project, keeping the thread open', async () => {
        window.location.hash = '#repos/group-p/chats/queue_c2?thread=sandbox%3Alink1';
        render(<AppProvider><ProjectView scope={{ kind: 'project', project }} chats={[]} taskId="queue_c2" choices={[]} /></AppProvider>);
        // The open thread shows once the project (and its orchestrator id) has loaded.
        await waitFor(() => expect(screen.getByTestId('mock-remote-chat-pane')).toBeTruthy());
        fireEvent.click(screen.getAllByText('View orchestrator')[0]);
        expect(window.location.hash).toBe('#repos/group-p/project?thread=sandbox%3Alink1');
    });

    it('names a "Sent to" chip from the project\'s threads and opens the thread on the right', async () => {
        renderProject();
        await waitFor(() => expect(screen.getByTestId('relay-thread-name').textContent).toBe('Fix the export button'));
        fireEvent.click(screen.getByTestId('relay-thread-chip'));
        expect(window.location.hash).toBe('#repos/group-p/project?thread=sandbox%3Alink1');
        await waitFor(() => expect(screen.getByTestId('mock-remote-chat-pane').textContent).toBe('link1:'));
        expect(screen.getByTestId('relay-row-summary').getAttribute('aria-expanded')).toBe('false');
    });
});

describe('newly created sandbox links', () => {
    it.each(['local', 'remote'])('opens a %s thread before its chat exists, then stays open as it becomes ready and after reload', async serverId => {
        newlyCreated.active = true;
        newlyCreated.links = [sandboxThread({ id: 'rc1', projectId: 'group-p', serverId,
            title: 'New sandbox task', state: SandboxThreadState.PREPARING })];
        const view = renderProject();
        const chip = await screen.findByRole('link', { name: 'New sandbox task' });
        fireEvent.click(chip);
        expect(window.location.hash).toBe('#repos/group-p/project?thread=sandbox%3Arc1');
        await waitFor(() => expect(screen.getByTestId('mock-remote-chat-pane').textContent).toBe('rc1:'));
        newlyCreated.links = [sandboxThread({ ...newlyCreated.links[0], state: SandboxThreadState.STARTED, chatId: 'queue_new' })];
        view.rerender(<AppProvider><ProjectView scope={{ kind: 'project', project }} chats={[]} taskId={null} choices={[]} /></AppProvider>);
        expect(screen.getByTestId('mock-remote-chat-pane').textContent).toBe('rc1:');
        view.unmount();
        renderProject();
        await waitFor(() => expect(screen.getByTestId('mock-remote-chat-pane').textContent).toBe('rc1:'));
        fireEvent.keyDown(screen.getByRole('link', { name: 'New sandbox task' }), { key: 'Enter' });
        expect(screen.getByTestId('relay-row-summary').getAttribute('aria-expanded')).toBe('false');
    });

    it('opens the project-owned thread route on narrow screens even before the listing arrives', async () => {
        setWide(false);
        newlyCreated.active = true;
        renderProject();
        fireEvent.click(await screen.findByRole('link', { name: 'New sandbox task' }));
        expect(window.location.hash).toBe('#repos/group-p/remote-chats/rc1');
    });
});

describe('Projects look — an open artifact in the Threads tab', () => {
    it('gives way when "View thread" or a thread chip opens a thread', async () => {
        renderProject();
        await waitFor(() => expect(screen.getAllByText('Fix the export button').length).toBeGreaterThan(1));
        fireEvent.click(screen.getByTestId('mock-artifact-card'));
        expect(screen.getByTestId('projects-panel-artifact')).toBeTruthy();
        fireEvent.click(screen.getByText('View thread'));
        expect(window.location.hash).toBe('#repos/group-p/project?thread=sandbox%3Alink1');
        await waitFor(() => expect(screen.queryByTestId('projects-panel-artifact')).toBeNull());
        expect(screen.getByTestId('mock-remote-chat-pane').textContent).toBe('link1:');
    });

    it('an artifact opened inside a thread returns to that thread with Back', async () => {
        window.location.hash = '#repos/group-p/project?thread=sandbox%3Alink1';
        renderProject();
        await waitFor(() => expect(screen.getByTestId('mock-remote-chat-pane')).toBeTruthy());
        fireEvent.click(screen.getByTestId('mock-artifact-card'));
        await waitFor(() => expect(screen.getByTestId('mock-canvas-panel')).toBeTruthy());
        fireEvent.click(screen.getByTestId('projects-panel-back'));
        expect(screen.queryByTestId('projects-panel-artifact')).toBeNull();
        expect(screen.getByTestId('mock-remote-chat-pane').textContent).toBe('link1:');
        expect(window.location.hash).toBe('#repos/group-p/project?thread=sandbox%3Alink1');
    });

    it('gives way when the chip asks for the thread already open under it', async () => {
        window.location.hash = '#repos/group-p/project?thread=sandbox%3Alink1';
        renderProject();
        await waitFor(() => expect(screen.getByTestId('mock-remote-chat-pane')).toBeTruthy());
        // Back to the list, open the artifact, then the chip names the same thread.
        window.location.hash = '#repos/group-p/project';
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        await waitFor(() => expect(screen.getByTestId('mock-artifact-card')).toBeTruthy());
        fireEvent.click(screen.getByTestId('mock-artifact-card'));
        await waitFor(() => expect(screen.getByTestId('mock-canvas-panel')).toBeTruthy());
        fireEvent.click(screen.getByTestId('relay-thread-chip'));
        await waitFor(() => expect(screen.queryByTestId('projects-panel-artifact')).toBeNull());
        expect(screen.getByTestId('mock-remote-chat-pane').textContent).toBe('link1:');
    });

    it('gives way when the address names a thread', async () => {
        renderProject();
        await waitFor(() => expect(screen.getByTestId('mock-artifact-card')).toBeTruthy());
        fireEvent.click(screen.getByTestId('mock-artifact-card'));
        expect(screen.getByTestId('projects-panel-artifact')).toBeTruthy();
        window.location.hash = '#repos/group-p/project?thread=sandbox%3Alink1';
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        await waitFor(() => expect(screen.queryByTestId('projects-panel-artifact')).toBeNull());
        expect(screen.getByTestId('mock-remote-chat-pane').textContent).toBe('link1:');
    });
});

describe('Projects look below 1024px, where the Threads panel is hidden', () => {
    beforeEach(() => setWide(false));

    it('"View thread" opens the sandbox thread\'s full page, as the Inbox does', async () => {
        renderProject();
        await screen.findByText('View thread');
        await waitFor(() => expect(screen.getByTestId('relay-thread-name').textContent).toBe('Fix the export button'));
        fireEvent.click(screen.getByText('View thread'));
        expect(window.location.hash).toBe('#repos/group-p/remote-chats/link1');
    });

    it('opens another chat in the same sandbox as a child of that thread', async () => {
        renderProject();
        await waitFor(() => expect(screen.getByTestId('relay-thread-name').textContent).toBe('Fix the export button'));
        fireEvent.click(screen.getByText('View unknown'));
        expect(window.location.hash).toBe('#repos/group-p/remote-chats/link1/queue_unknown');
    });

    it('a relay row chip opens the thread\'s full page', async () => {
        renderProject();
        await waitFor(() => expect(screen.getByTestId('relay-thread-name').textContent).toBe('Fix the export button'));
        fireEvent.click(screen.getByTestId('relay-thread-chip'));
        expect(window.location.hash).toBe('#repos/group-p/remote-chats/link1');
    });

    it('a ?thread= link shows that thread instead of only the project chat', async () => {
        window.location.hash = '#repos/group-p/project?thread=sandbox%3Alink1%3Aqueue_child';
        renderProject();
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-p/remote-chats/link1/queue_child'));
    });

    it('a ?thread= link naming the chat id waits for the sandbox links, then opens the sandbox thread', async () => {
        window.location.hash = '#repos/group-p/project?thread=queue_linked';
        renderProject();
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-p/remote-chats/link1'));
    });

    it('the header\'s Threads button shows the counts and opens the list full width', async () => {
        renderProject({ working: 2, needsYou: 1, queued: 0 });
        const button = await screen.findByTestId('projects-narrow-threads-open');
        expect(button.getAttribute('aria-label')).toBe('Threads, 2 working, 1 needs you');
        expect(screen.getByTestId('projects-narrow-threads-working').textContent).toBe('2');
        expect(screen.getByTestId('projects-narrow-threads-needs-you').textContent).toBe('1');
        fireEvent.click(button);
        const list = screen.getByTestId('projects-side-panel');
        expect(list.dataset.covers).toBe('true');
        expect(list.style.display).toBe('');
        await waitFor(() => expect(list.textContent).toContain('Fix the export button'));
        // A row opens the thread's full page; the list closes.
        fireEvent.click(within(list).getByText('Fix the export button'));
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-p/remote-chats/link1'));
        await waitFor(() => expect(screen.getByTestId('projects-side-panel').style.display).toBe('none'));
    });

    it('closing the full-width panel returns to the project chat', async () => {
        renderProject();
        fireEvent.click(await screen.findByTestId('projects-narrow-threads-open'));
        fireEvent.click(screen.getByTestId('unified-panel-hide'));
        expect(screen.getByTestId('projects-side-panel').style.display).toBe('none');
        expect(window.location.hash).toBe('#repos/group-p/project');
    });

    it('starts on the project chat, and a link that opens the panel covers it', async () => {
        renderProject();
        await screen.findByText('View thread');
        expect(screen.getByTestId('projects-side-panel').style.display).toBe('none');
        act(() => openWorkspaceDock('group-p'));
        expect(screen.getByTestId('projects-side-panel').style.display).toBe('');
    });
});
