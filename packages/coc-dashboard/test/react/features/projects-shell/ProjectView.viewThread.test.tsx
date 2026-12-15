/**
 * "View thread" in a project's orchestrator chat opens the thread in the
 * Threads tab instead of leaving the project for a blank page. The link names
 * the thread's chat (`#chat-references/<server>/<workspace>/<process>`); a
 * sandbox thread's row is keyed by its link, so the lookup maps one to the other.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

vi.mock('../../../../src/react/features/chat/ChatDetail', async () => {
    const { RelayRow } = await vi.importActual<typeof import('../../../../src/react/features/chat/conversation/RelayRow')>('../../../../src/react/features/chat/conversation/RelayRow');
    return {
    ChatDetail: (props: { taskId: string }) => (
        <div data-testid={`mock-chat-detail-${props.taskId}`}>
            {props.taskId === 'queue_o1' && <>
                {/* A send to a sandbox thread whose result carried no title (it failed). */}
                <RelayRow items={[{ key: 's', kind: 'sent', target: { orchestrator: false, chatId: 'queue_linked' }, content: 'Go.', error: 'HTTP 404' }]} />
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
    getRepoGroup: vi.fn().mockResolvedValue({ id: 'group-p', name: 'Platform', members: [], orchestratorProcessId: 'queue_o1', adoptedAt: '2026-12-01T00:00:00Z' }),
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
import { ProjectView } from '../../../../src/react/features/projects-shell/ProjectView';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };

function setWide(wide: boolean) {
    window.matchMedia = ((query: string) => ({ matches: wide, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
}

beforeEach(() => {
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

function renderProject() {
    return render(<AppProvider><ProjectView scope={{ kind: 'project', project }} chats={[]} taskId={null} choices={[]} /></AppProvider>);
}

describe('Projects look — "View thread" in the orchestrator', () => {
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
        expect(clickTakenOver(screen.getByText('View unknown'))).toBe(false);
        expect(clickTakenOver(screen.getByTestId('artifact-link'))).toBe(false);
        expect(clickTakenOver(screen.getByText('View thread'))).toBe(true);
    });

    it('leaves narrow screens, where the panel is hidden, to the link itself', async () => {
        setWide(false);
        renderProject();
        await waitFor(() => expect(screen.getAllByText('Fix the export button').length).toBeGreaterThan(1));
        expect(clickTakenOver(screen.getByText('View thread'))).toBe(false);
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
