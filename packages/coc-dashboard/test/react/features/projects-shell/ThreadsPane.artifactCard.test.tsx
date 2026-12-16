/**
 * A document in a thread opened in a project's Threads panel opens in the
 * panel's viewer, on the server the thread runs on.
 *
 * @vitest-environment jsdom
 */

import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const turnRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock('../../../../src/react/features/chat/ChatDetail', () => ({ ChatDetail: () => <div /> }));
vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...(await importOriginal<object>()),
    getRepoGroup: vi.fn().mockResolvedValue((await import('../../../helpers/project-rpc')).groupProject({ id: 'group-p', name: 'Platform', members: [], orchestratorProcessId: 'queue_o1', adoptedAt: '2026-12-01T00:00:00Z' })),
    updateProjectThreads: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../../src/react/features/projects-shell/RemoteProjectChats', async importOriginal => {
    const { sandboxThread, ts } = await import('../../../helpers/sandbox-rpc');
    const { memo } = await import('react');
    const { TurnArtifactCards, useChatArtifactLinkClick } = await import('../../../../src/react/shared/ArtifactCard');
    const base = { projectId: 'group-p', createdAt: ts('2026-12-14T00:00:00Z'), updatedAt: ts('2026-12-14T00:00:00Z') };
    const chats = [
        sandboxThread({ ...base, id: 'link1', serverId: 'local', sandboxId: 'sb1', workspaceId: 'sandbox-sb1', title: 'Local thread', chatId: 'queue_a' }),
        sandboxThread({ ...base, id: 'link2', serverId: 'srv2', baseUrl: 'http://srv2:4000', online: true, sandboxId: 'sb2', workspaceId: 'sandbox-sb2', title: 'Remote thread', chatId: 'queue_b' }),
    ];
    const workspaces: Record<string, string> = { link1: 'sandbox-sb1', link2: 'sandbox-sb2' };
    const Turn = memo(function Turn({ ws }: { ws: string }) {
        useChatArtifactLinkClick(ws, 'queue_x');
        turnRenders.count++;
        return <span data-testid="turn" />;
    });
    function Pane({ linkId }: { linkId: string }) {
        const ws = workspaces[linkId];
        const onClick = useChatArtifactLinkClick(ws, 'queue_x');
        return (
            <div onClick={onClick}>
                <Turn ws={ws} />
                <TurnArtifactCards artifacts={[{ artifactId: 'doc-1', title: 'The doc', kind: 'markdown', revision: 2 }]} content="" workspaceId={ws} chatId="queue_x" />
                <a data-testid="raw-link" href={`http://other-host:9/api/raw?root=artifact&id=${ws}&name=doc-2`}>Report</a>
            </div>
        );
    }
    return {
        ...(await importOriginal<object>()),
        useRemoteProjectChats: () => ({ chats: [...chats], error: null, reload: vi.fn() }),
        RemoteChatPane: (props: { linkId: string }) => <Pane linkId={props.linkId} />,
    };
});
vi.mock('../../../../src/react/features/projects-shell/ArtifactStrip', async importOriginal => ({
    ...(await importOriginal<object>()),
    useArtifacts: () => [],
}));
vi.mock('../../../../src/react/features/canvas/CanvasPanel', async () => {
    const { useContext } = await import('react');
    const { WorkspaceOwnerContext } = await import('../../../../src/react/repos/workspaceOwnerContext');
    return {
        CanvasPanel: (props: { workspaceId: string; canvasId: string }) => {
            const owner = useContext(WorkspaceOwnerContext);
            return <div data-testid="mock-canvas-panel" data-ws={props.workspaceId} data-canvas={props.canvasId} data-base-url={owner?.baseUrl ?? ''} />;
        },
    };
});
vi.mock('../../../../src/react/features/projects-shell/useSeenMap', () => ({ useSeenMap: () => null }));
vi.mock('../../../../src/react/features/projects-shell/useThreadPrBindings', () => ({ useThreadPrBindings: () => new Map() }));

import { AppProvider } from '../../../../src/react/contexts/AppContext';
import { ProjectView } from '../../../../src/react/features/projects-shell/ProjectView';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };

beforeEach(() => {
    window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
});
afterEach(() => cleanup());

function renderThread(linkId: string) {
    window.location.hash = `#repos/group-p/project?thread=sandbox%3A${linkId}`;
    return render(<AppProvider><ProjectView scope={{ kind: 'project', project }} chats={[]} taskId={null} choices={[]} /></AppProvider>);
}

describe('Threads panel: a thread\'s documents open in the panel viewer', () => {
    it.each([
        ['link1', 'sandbox-sb1', ''],
        ['link2', 'sandbox-sb2', 'http://srv2:4000'],
    ])('opens the reply card of %s on the server the thread runs on', async (linkId, ws, baseUrl) => {
        renderThread(linkId);
        fireEvent.click(await screen.findByTestId('artifact-card'));
        const viewer = await screen.findByTestId('mock-canvas-panel');
        expect(viewer.dataset).toMatchObject({ ws, canvas: 'doc-1', baseUrl });
        expect(screen.getByTestId('projects-panel-artifact')).toHaveTextContent('The doc');
        fireEvent.click(screen.getByTestId('projects-panel-back'));
        expect(await screen.findByTestId('artifact-card')).toBeTruthy();
    });

    it('opens a raw artifact link of the thread in the same viewer, whatever its host name', async () => {
        renderThread('link2');
        const link = await screen.findByTestId('raw-link');
        const event = new MouseEvent('click', { bubbles: true, cancelable: true });
        link.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        expect((await screen.findByTestId('mock-canvas-panel')).dataset).toMatchObject({ ws: 'sandbox-sb2', canvas: 'doc-2', baseUrl: 'http://srv2:4000' });
    });

    it('does not render the turns of the open thread again when the panel renders with new links', async () => {
        let bump: () => void = () => {};
        function Harness() {
            const [, setTick] = useState(0);
            bump = () => setTick(n => n + 1);
            return <ProjectView scope={{ kind: 'project', project }} chats={[]} taskId={null} choices={[]} />;
        }
        window.location.hash = '#repos/group-p/project?thread=sandbox%3Alink2';
        render(<AppProvider><Harness /></AppProvider>);
        await screen.findByTestId('turn');
        const again = () => act(() => bump());
        await act(async () => { await new Promise(r => setTimeout(r, 50)); });
        again();
        const before = turnRenders.count;
        again();
        expect(turnRenders.count).toBe(before);
    });
});
