/**
 * A chat link to a project's own chat (old `#repos/<project>/chats/<id>`
 * links, Search results) opens the project page, which shows that chat under
 * the project's header. The link's params carry over; other chats still open
 * as chats. Local and remote projects read the own-chat id from their owning
 * server.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { projectHash, type ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';
import { openUnifiedPanelTab } from '../../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelOpen';
import { clearUnifiedPanelState, readUnifiedPanelState } from '../../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { useProjectPageLinks } from '../../../../src/react/features/projects-shell/projectPageLinks';
import { buildWorkResourceHash } from '../../../../src/react/layout/workResourceRoute';

const chatProps = vi.hoisted(() => [] as { taskId: string; targetTurnIndex?: number; sourceBaseUrl?: string }[]);
vi.mock('../../../../src/react/features/chat/ChatDetail', () => ({
    ChatDetail: (props: { taskId: string; targetTurnIndex?: number; sourceBaseUrl?: string }) => {
        chatProps.push(props);
        return <div data-testid={`mock-chat-detail-${props.taskId}`} />;
    },
}));
vi.mock('../../../../src/react/features/chat/NewChatArea', () => ({
    NewChatArea: () => <div data-testid="mock-new-chat-area" />,
}));
const getRepoGroup = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...(await importOriginal<object>()),
    getRepoGroup: async (...args: unknown[]) => (await import('../../../helpers/project-rpc')).groupProject(await getRepoGroup(...args)),
    updateProjectThreads: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../../src/react/features/projects-shell/RemoteProjectChats', async importOriginal => ({
    ...(await importOriginal<object>()),
    useRemoteProjectChats: () => ({ chats: [], error: null, reload: vi.fn() }),
}));
vi.mock('../../../../src/react/features/projects-shell/ArtifactStrip', () => ({ useArtifacts: () => [], ArtifactStrip: () => null }));
vi.mock('../../../../src/react/features/projects-shell/useSeenMap', () => ({ useSeenMap: () => null }));
vi.mock('../../../../src/react/features/projects-shell/useThreadPrBindings', () => ({ useThreadPrBindings: () => new Map() }));
vi.mock('../../../../src/react/features/repo-detail/unified-right-panel/UnifiedWorkResourceTab', () => ({
    UnifiedWorkResourceTab: ({ tab }: { tab: { workPath?: string } }) => <div data-testid="mock-pr-detail">{tab.workPath}</div>,
}));

import { AppProvider } from '../../../../src/react/contexts/AppContext';
import { ProjectView } from '../../../../src/react/features/projects-shell/ProjectView';

const local: ShellProject = { selectionId: 'group-coc', workspaceId: 'group-coc', name: 'CoC', kind: 'group' };
const remote: ShellProject = {
    selectionId: 'remote:srv1:group-coc', workspaceId: 'group-coc', name: 'CoC remote', kind: 'group',
    baseUrl: 'http://remote.test', serverLabel: 'Box', serverId: 'srv1',
};

function renderAt(project: ShellProject, hash: string, taskId: string | null) {
    window.location.hash = hash;
    return render(<AppProvider><ProjectView scope={{ kind: 'project', project }} chats={[]} taskId={taskId} choices={[]} /></AppProvider>);
}

beforeEach(() => {
    clearUnifiedPanelState();
    chatProps.length = 0;
    getRepoGroup.mockReset();
    getRepoGroup.mockResolvedValue({ id: 'group-coc', name: 'CoC', members: [], orchestratorProcessId: 'queue_own', adoptedAt: '2026-12-01T00:00:00Z' });
    window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
});
afterEach(() => { cleanup(); window.location.hash = ''; });

describe('Projects look — direct PR links', () => {
    it.each([
        ['repo', false], ['repo', true], ['group', false], ['group', true],
    ] as const)('opens a direct PR link on a %s project page (phone: %s)', async (kind, phone) => {
        window.matchMedia = ((query: string) => ({
            matches: query === '(min-width: 1024px)' ? !phone : phone && query === '(max-width: 767px)',
            media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false,
        })) as typeof window.matchMedia;
        const project: ShellProject = kind === 'group' ? local : { selectionId: 'ws1', workspaceId: 'ws1', name: 'Repo', kind: 'repo' };
        window.history.replaceState(null, '', buildWorkResourceHash(project.selectionId, 'pull-requests', 'ws1', '42/overview'));
        function LinkedProject() {
            useProjectPageLinks(vi.fn(), { selectionId: project.selectionId, ready: true });
            return <ProjectView scope={{ kind: 'project', project }} chats={[]} taskId={null} choices={[]} />;
        }
        const view = render(<AppProvider><LinkedProject /></AppProvider>);
        await waitFor(() => expect(screen.getByTestId('mock-pr-detail')).toBeVisible());
        expect(screen.getByTestId('mock-pr-detail')).toHaveTextContent('42/overview');
        expect(screen.getByTestId('projects-side-panel')).toBeVisible();
        expect(screen.getByTestId('projects-side-panel').getAttribute('data-covers')).toBe(phone ? 'true' : null);
        expect(window.location.hash).toBe(projectHash(project.selectionId));
        expect(readUnifiedPanelState(project.workspaceId).workspaceTabs).toEqual([
            expect.objectContaining({ kind: 'pull-requests', ownerWorkspaceId: 'ws1', workPath: '42/overview' }),
        ]);
        view.unmount();
        render(<AppProvider><LinkedProject /></AppProvider>);
        await waitFor(() => expect(screen.getByTestId('mock-pr-detail')).toBeVisible());
        expect(screen.getByTestId('mock-pr-detail')).toHaveTextContent('42/overview');
        expect(screen.getByTestId('projects-side-panel')).toBeVisible();
    });
});

describe('Projects look — links to a project\'s own chat', () => {
    it.each([local, remote])('restores project previews on $selectionId while removing settings file tabs', async project => {
        const routing = project.baseUrl ? project.selectionId : null;
        for (const resourceId of ['settings.json', '__workspace_preview__:/data/repos/group-coc/files/report.md']) {
            openUnifiedPanelTab(project.workspaceId, {
                kind: 'file', ownerWorkspaceId: project.workspaceId, ownerRoutingRef: routing,
                chatId: 'queue_own', resourceId, label: resourceId,
            });
        }
        renderAt(project, projectHash(project.selectionId), null);
        await waitFor(() => expect(screen.getByTestId('mock-chat-detail-queue_own')).toBeTruthy());
        const tabs = readUnifiedPanelState(project.workspaceId).chatTabs.queue_own;
        expect(tabs.map(tab => tab.resourceId)).toEqual(['__workspace_preview__:/data/repos/group-coc/files/report.md']);
        expect(tabs[0].ownerRoutingRef).toBe(routing);
    });

    it('opens a local project\'s own chat on the project page, keeping the link params', async () => {
        renderAt(local, '#repos/group-coc/chats/queue_own?thread=queue_t1&turnIndex=3', 'queue_own');
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-coc/project?thread=queue_t1&turnIndex=3'));
        expect(getRepoGroup).toHaveBeenCalledWith('group-coc', undefined);
        expect(screen.getByTestId('projects-orchestrator-header').textContent).toContain('CoC');
        // The project page's chat jumps to the linked turn (it can render once
        // more after the hash settles, so wait for the last render).
        await waitFor(() => {
            expect(chatProps.filter(p => p.taskId === 'queue_own').at(-1)).toMatchObject({ taskId: 'queue_own', targetTurnIndex: 3 });
            const thread = chatProps.filter(p => p.taskId === 'queue_t1').at(-1);
            expect(thread).toBeDefined();
            expect(thread?.targetTurnIndex).toBeUndefined();
        });
    });

    it('opens a remote project\'s own chat on that project\'s page, read from its own server', async () => {
        renderAt(remote, '#repos/remote%3Asrv1%3Agroup-coc/chats/queue_own', 'queue_own');
        await waitFor(() => expect(window.location.hash).toBe(projectHash(remote.selectionId)));
        expect(getRepoGroup).toHaveBeenCalledWith('group-coc', 'http://remote.test');
        expect(screen.getByTestId('projects-orchestrator-header').textContent).toContain('CoC remote');
        await waitFor(() => expect(chatProps.at(-1)).toMatchObject({ taskId: 'queue_own', sourceBaseUrl: 'http://remote.test', targetTurnIndex: undefined }));
    });

    it('keeps other chats on their own chat page', async () => {
        renderAt(local, '#repos/group-coc/chats/queue_other', 'queue_other');
        await waitFor(() => expect(getRepoGroup).toHaveBeenCalled());
        await Promise.resolve();
        expect(window.location.hash).toBe('#repos/group-coc/chats/queue_other');
        expect(screen.getByTestId('mock-chat-detail-queue_other')).toBeTruthy();
        expect(screen.queryByTestId('projects-orchestrator-header')).toBeNull();
    });

    it('leaves the project page as it is (no redirect loop)', async () => {
        renderAt(local, '#repos/group-coc/project', null);
        await waitFor(() => expect(screen.getByTestId('mock-chat-detail-queue_own')).toBeTruthy());
        expect(window.location.hash).toBe('#repos/group-coc/project');
    });

    it('does not redirect a link to another project\'s own chat', async () => {
        getRepoGroup.mockResolvedValue({ id: 'group-coc', name: 'CoC', members: [], orchestratorProcessId: 'queue_other_project' });
        renderAt(local, '#repos/group-coc/chats/queue_own', 'queue_own');
        await waitFor(() => expect(getRepoGroup).toHaveBeenCalled());
        await Promise.resolve();
        expect(window.location.hash).toBe('#repos/group-coc/chats/queue_own');
    });
});
