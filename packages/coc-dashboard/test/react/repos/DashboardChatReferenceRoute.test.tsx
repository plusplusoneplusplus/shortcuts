import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { DashboardChatReferenceRoute } from '../../../src/react/layout/DashboardChatReferenceRoute';
import { publishDashboardTopology } from '../../../src/react/shared/dashboard-discovery/topology';
import { tagRemoteWorkspaces } from '../../../src/react/repos/remoteWorkspaceAggregation';
import { buildRemoteCloneKey } from '../../../src/react/repos/cloneIdentity';
import { buildDashboardArtifactReference } from '@plusplusoneplusplus/coc-shared/coc';
import { openUnifiedPanelTab } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelOpen';
import { useWorkspaceOwner } from '../../../src/react/repos/workspaceOwnerContext';
import { useChatPrefs } from '../../../src/react/contexts/ChatPreferencesContext';

vi.mock('../../../src/react/features/chat/ChatDetail', () => ({
    ChatDetail: (props: Record<string, unknown>) => {
        const owner = useWorkspaceOwner(String(props.workspaceId));
        useChatPrefs();
        return <div data-testid="referenced-transcript">{JSON.stringify({ ...props, owner })}</div>;
    },
}));

vi.mock('../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelOpen', () => ({
    openUnifiedPanelTab: vi.fn(),
}));

const artifactPath = '/workspace/outputs/result.md';
const hash = buildDashboardArtifactReference('destination', 'same', 'chat', artifactPath);
const local = { id: 'same', name: 'Local collision' } as WorkspaceInfo;
const remote = () => tagRemoteWorkspaces({ id: 'new-alias', label: 'Owner', kind: 'ssh', serverIdentity: 'destination' },
    'http://localhost:7000', [{ id: 'same', name: 'Remote repo' } as WorkspaceInfo]);
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
function serve(preview = async () => ({ type: 'file', path: artifactPath, resolvedWorkspaceId: 'same' })) {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), 'http://localhost:4000');
        return json(url.pathname.endsWith('/GetServer') ? { server: { identity: 'destination' } }
            : url.pathname.endsWith('/files/preview') ? await preview()
                : { process: { id: 'chat', type: 'chat', metadata: { workspaceId: 'same' } } });
    });
    vi.stubGlobal('fetch', fetcher);
    return fetcher;
}
beforeEach(() => {
    window.history.replaceState(null, '', hash);
    publishDashboardTopology('viewer', [local, ...remote()], 'viewer-owner');
    vi.mocked(openUnifiedPanelTab).mockClear();
});
afterEach(() => {
    cleanup();
    publishDashboardTopology(null, []);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '#');
});

describe('qualified artifact reference navigation', () => {
    it('opens the existing read-only native file tab in the verified remote chat, never the colliding local owner', async () => {
        const fetcher = serve();
        render(<DashboardChatReferenceRoute hash={hash} />);
        await waitFor(() => expect(openUnifiedPanelTab).toHaveBeenCalledTimes(1));
        expect(openUnifiedPanelTab).toHaveBeenCalledWith('same', {
            kind: 'file', ownerWorkspaceId: 'same', ownerRoutingRef: buildRemoteCloneKey('new-alias', 'same'),
            chatId: 'chat', resourceId: '__workspace_preview__:' + artifactPath, label: 'result.md',
        });
        expect(location.hash).toBe(`#repos/${encodeURIComponent(buildRemoteCloneKey('new-alias', 'same'))}/chats/chat`);
        expect(fetcher.mock.calls.every(([url]) => new URL(String(url)).port === '7000')).toBe(true);
    });

    it('shows unavailable on file access denial and retries without changing owner', async () => {
        const preview = vi.fn().mockRejectedValueOnce(new Error('Access denied'))
            .mockResolvedValue({ type: 'file', path: artifactPath, resolvedWorkspaceId: 'same' });
        serve(preview);
        render(<DashboardChatReferenceRoute hash={hash} />);
        await screen.findByText('Referenced chat or artifact unavailable. Reconnect its server and try again.');
        expect(location.hash).toBe(hash);
        expect(openUnifiedPanelTab).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(openUnifiedPanelTab).toHaveBeenCalledTimes(1));
        expect(preview).toHaveBeenCalledTimes(2);
    });

    it.each(['navigation', 'unmount', 'topology'] as const)('does not open a late artifact after %s', async change => {
        let finish!: (value: { type: string; path: string; resolvedWorkspaceId: string }) => void;
        serve(() => new Promise(resolve => { finish = resolve; }));
        const view = render(<DashboardChatReferenceRoute hash={hash} />);
        await waitFor(() => expect(finish).toBeTypeOf('function'));
        await act(async () => {
            if (change === 'navigation') {
                window.history.replaceState(null, '', '#repos/other/chats/other');
                window.dispatchEvent(new HashChangeEvent('hashchange'));
            } else if (change === 'unmount') view.unmount();
            else publishDashboardTopology('viewer', []);
            finish({ type: 'file', path: artifactPath, resolvedWorkspaceId: 'same' });
            await Promise.resolve();
        });
        expect(openUnifiedPanelTab).not.toHaveBeenCalled();
        expect(location.hash).not.toContain('/chats/chat');
    });
});

describe('chat reference to a workspace its server no longer lists', () => {
    it.each(['local', 'remote'] as const)('cold-opens a retained %s sandbox transcript through the public hash', async kind => {
        const workspaceId = 'sandbox-released';
        const processId = 'queue_saved';
        const href = `#chat-references/destination/${workspaceId}/${processId}`;
        window.history.replaceState(null, '', href);
        // Sandbox workspaces are virtual and deliberately absent from navigation,
        // even before release; unrelated selected workspaces must not own this read.
        publishDashboardTopology('same', [local, ...remote()], kind === 'local' ? 'destination' : 'viewer-owner');
        const fetcher = serve();
        fetcher.mockImplementation(async (input: RequestInfo | URL) => {
            const url = new URL(String(input), 'http://localhost:4000');
            return json(url.pathname.endsWith('/GetServer') ? { server: { identity: 'destination' } }
                : { process: { id: processId, type: 'chat', metadata: { workspaceId } } });
        });
        render(<DashboardChatReferenceRoute hash={href} />);
        const transcript = JSON.parse((await screen.findByTestId('referenced-transcript')).textContent!);
        expect(transcript).toMatchObject({
            taskId: processId, workspaceId, readOnly: true, standalone: true, workspaceClosed: true,
            owner: { workspaceId, selectionId: kind === 'local' ? workspaceId : buildRemoteCloneKey('new-alias', workspaceId) },
        });
        expect(transcript.owner.baseUrl).toBe(kind === 'local' ? undefined : 'http://localhost:7000');
        expect(location.hash).toBe(href);
        expect(fetcher.mock.calls).toHaveLength(3);
        expect(fetcher.mock.calls.every(([url]) => kind === 'local'
            ? !String(url).includes(':7000') : String(url).includes(':7000'))).toBe(true);
    });

    it('revokes an open sandbox viewer when its endpoint changes and rejects the replacement identity', async () => {
        const href = '#chat-references/destination/sandbox-released/queue_saved';
        window.history.replaceState(null, '', href);
        const fetcher = serve();
        fetcher.mockImplementation(async (input: RequestInfo | URL) => {
            const url = new URL(String(input), 'http://localhost:4000');
            return json(url.pathname.endsWith('/GetServer')
                ? { server: { identity: url.port === '8000' ? 'replacement' : 'destination' } }
                : { process: { id: 'queue_saved', type: 'chat', metadata: { workspaceId: 'sandbox-released' } } });
        });
        render(<DashboardChatReferenceRoute hash={href} />);
        await screen.findByTestId('referenced-transcript');
        act(() => publishDashboardTopology('viewer', tagRemoteWorkspaces({
            id: 'new-alias', label: 'Owner', kind: 'ssh', serverIdentity: 'destination',
        }, 'http://localhost:8000', [{ id: 'same', name: 'Repo' } as WorkspaceInfo]), 'viewer-owner'));
        expect(screen.queryByTestId('referenced-transcript')).toBeNull();
        await screen.findByRole('button', { name: 'Retry' });
        expect(fetcher.mock.calls.filter(([url]) => String(url).includes(':8000'))).toHaveLength(1);
        expect(location.hash).toBe(href);
    });

    it.each(['missing', 'denied', 'wrong-workspace', 'replaced'] as const)('does not open a sandbox transcript for %s data', async failure => {
        const href = '#chat-references/destination/sandbox-released/queue_saved';
        window.history.replaceState(null, '', href);
        let identities = 0;
        const fetcher = serve();
        fetcher.mockImplementation(async (input: RequestInfo | URL) => {
            if (String(input).endsWith('/GetServer')) {
                return json({ server: { identity: ++identities === 2 && failure === 'replaced' ? 'other' : 'destination' } });
            }
            if (failure === 'missing' || failure === 'denied') return new Response('', { status: failure === 'missing' ? 404 : 403 });
            return json({ process: { id: 'queue_saved', type: 'chat',
                metadata: { workspaceId: failure === 'wrong-workspace' ? 'another' : 'sandbox-released' } } });
        });
        render(<DashboardChatReferenceRoute hash={href} />);
        await screen.findByRole('button', { name: 'Retry' });
        expect(screen.queryByTestId('referenced-transcript')).toBeNull();
        expect(location.hash).toBe(href);
    });

    it('says the workspace is gone right away instead of waiting for it, while its server is connected', async () => {
        const fetcher = serve();
        const gone = '#chat-references/destination/deleted-repo/queue_1';
        window.history.replaceState(null, '', gone);
        render(<DashboardChatReferenceRoute hash={gone} />);
        expect((await screen.findByTestId('chat-reference-gone')).textContent).toContain('no longer on Owner');
        // Laid out like other error states: padded, with a real Retry button.
        expect(screen.getByTestId('chat-reference-route').className).toContain('p-6');
        expect(screen.getByTestId('chat-reference-retry').className).toContain('rounded-md');
        expect(fetcher).not.toHaveBeenCalled();
        expect(location.hash).toBe(gone);
    });

    it('keeps waiting while the server itself is not known yet', async () => {
        serve();
        const unknown = '#chat-references/not-seen-yet/ws/queue_1';
        window.history.replaceState(null, '', unknown);
        render(<DashboardChatReferenceRoute hash={unknown} />);
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(screen.getByRole('status').textContent).toContain('Checking referenced chat');
    });
});
