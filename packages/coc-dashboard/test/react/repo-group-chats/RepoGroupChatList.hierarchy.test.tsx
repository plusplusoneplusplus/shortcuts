/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RepoGroupChatList } from '../../../src/react/repos/RepoGroupChatList';
import { buildRepoGroupChatFeedModel } from '../../../src/react/repos/repoGroupChatFeed';

const api = vi.hoisted(() => ({
    client: vi.fn(), pins: vi.fn(), groups: vi.fn(), pin: vi.fn(),
}));
vi.mock('../../../src/react/api/cocClient', async original => ({
    ...await original<typeof import('../../../src/react/api/cocClient')>(),
    getCocClientFor: api.client,
}));

function chat(id: string, ownerWorkspaceId: string, extra = {}) {
    return { id, ownerWorkspaceId, status: 'completed', type: 'chat', customTitle: `Chat ${id}`,
        endTime: '2026-10-10T00:00:00Z', ...extra };
}
function feed(history: any[], serverKey = 'local', sources = [
    { workspaceId: 'a', role: 'member' as const, name: 'Alpha', available: true },
    { workspaceId: 'b', role: 'member' as const, name: 'Beta', available: true },
]) {
    return buildRepoGroupChatFeedModel({
        groupId: 'group', membershipKey: 'members', sources, running: [], queued: [], history,
        hasMore: false, counts: { total: history.length, running: 0, queued: 0, history: history.length, byOwner: {}, partial: false },
    }, serverKey);
}
function props(model: ReturnType<typeof feed>, baseUrl?: string) {
    return { feed: { model, status: 'ready' as const, loadingMore: false, loadMore: vi.fn() },
        serverLabel: 'Server', selectedKey: null, onSelect: vi.fn(), baseUrl };
}
const RALPH = { ralph: { sessionId: 'same', phase: 'complete' } };
const CUSTOM = { taskGroup: { groupId: 'same', groupType: 'custom' } };
function group(groupId = 'same', extra = {}) {
    return { groupId, workspaceId: 'a', type: 'custom', status: 'completed', title: 'Group summary',
        createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-10T00:00:00Z', childCount: 1, children: [], ...extra };
}
beforeEach(() => {
    vi.clearAllMocks();
    api.pins.mockResolvedValue({ pins: [] });
    api.groups.mockResolvedValue([]);
    api.pin.mockResolvedValue({ pin: null });
    api.client.mockReturnValue({
        processes: { listGroupPins: api.pins, pinGroup: api.pin },
        taskGroups: { list: api.groups },
    });
});
afterEach(cleanup);

describe('rendered owner-local native hierarchy', () => {
    it('renders recursive depths, independent node expansion and cross-owner delegation links', async () => {
        const model = feed(['a', 'b'].flatMap(owner => [
            chat('root', owner),
            chat('child', owner, { parentProcessId: 'root' }),
            chat('grandchild', owner, { parentProcessId: 'child' }),
        ]).concat(chat('delegated', 'a', { parentProcessId: 'root', parentOwnerWorkspaceId: 'b' })));
        const options = props(model);
        render(<RepoGroupChatList {...options} groupSelectionId="group-ai" />);
        await waitFor(() => expect(api.pins).toHaveBeenCalledTimes(2));
        const trees = screen.getAllByTestId('spawned-tree-row');
        expect(trees).toHaveLength(2);
        expect(within(trees[0]).getAllByTestId('spawned-tree-node').map(node => node.getAttribute('data-depth')))
            .toEqual(['0', '1', '2']);
        expect(screen.getAllByTestId('repo-group-chat-row')).toHaveLength(7);
        const childRow = within(trees[0]).getAllByTestId('repo-group-chat-row')[1];
        expect(childRow.getAttribute('data-group-child')).toBe('true');
        fireEvent.click(childRow);
        expect(options.onSelect).toHaveBeenCalledWith(model.history[1]);
        fireEvent.click(within(trees[0]).getAllByTestId('spawned-tree-chevron')[1]);
        expect(within(trees[0]).getAllByTestId('spawned-tree-node').map(node => node.getAttribute('data-depth'))).toEqual(['0', '1']);
        expect(within(trees[1]).getAllByTestId('spawned-tree-node')).toHaveLength(3);
        const delegated = screen.getAllByTestId('repo-group-chat-row').find(row => row.getAttribute('data-chat-key') === 'local|a|delegated')!;
        expect(within(delegated).getByRole('link', { name: 'Delegated from' }).getAttribute('href')).toBe('#repos/group-ai/chats/member/b/root');
        fireEvent.click(within(trees[0]).getAllByTestId('spawned-tree-chevron')[1]);
        expect(screen.getAllByTestId('repo-group-chat-row')).toHaveLength(7);
    });

    it('routes parent pins and Open in owner to the concrete remote source, never child pins', async () => {
        const endpoint = 'https://remote.example';
        api.pin.mockResolvedValue({ pin: { type: 'ralph-session', groupId: 'same', pinnedAt: '2026-10-11T00:00:00Z' } });
        render(<RepoGroupChatList {...props(feed([chat('child', 'a', RALPH)], 'server-one'), endpoint)} />);
        await waitFor(() => expect(api.pins).toHaveBeenCalled());
        await act(async () => fireEvent.click(screen.getByTestId('ralph-session-pin')));
        expect(api.client).toHaveBeenCalledWith(endpoint);
        expect(api.pin).toHaveBeenCalledWith('a', 'ralph-session', 'same', true);
        expect(screen.getByTestId('ralph-session-row').getAttribute('data-pinned')).toBe('true');
        fireEvent.click(screen.getByTestId('ralph-session-more'));
        expect(window.location.hash).toBe('#repos/remote%3Aserver-one%3Aa/chats/ralph/same');
        fireEvent.click(screen.getByTestId('ralph-session-chevron'));
        expect(screen.getByTestId('repo-group-chat-row').className).not.toContain('border-l-amber-400');
    });

    it('keeps active pinned group parents under Running and selects collapsed parents as their owner-local children', async () => {
        api.groups.mockResolvedValue([group('same', { status: 'running' })]);
        api.pins.mockResolvedValue({ pins: [{ type: 'custom', groupId: 'same', pinnedAt: '2026-10-11T00:00:00Z' }] });
        render(<RepoGroupChatList {...props(feed([
            chat('one', 'a', CUSTOM),
            chat('two', 'a', CUSTOM),
        ]))} />);
        await waitFor(() => expect(within(screen.getByRole('group', { name: 'Running' })).getByTestId('task-group-run-row')).toBeTruthy());
        fireEvent.click(screen.getByText('Select chats'));
        fireEvent.click(screen.getByTestId('task-group-run-body'));
        expect(screen.getByText('2 selected')).toBeTruthy();
        fireEvent.click(screen.getByTestId('task-group-run-chevron'));
        expect(screen.getAllByTestId('repo-group-chat-row').every(row => row.getAttribute('aria-selected') === 'true')).toBe(true);
    });

    it.each([
        { type: 'ralph-session', prefix: 'ralph-session', context: { ralph: { sessionId: 'same', phase: 'complete' } } },
        { type: 'custom', prefix: 'task-group-run', context: { taskGroup: { groupId: 'same', groupType: 'custom' } } },
    ])('keeps $type group pins and parent controls independent across owners', async ({ type, prefix, context }) => {
        api.pins.mockImplementation(async owner => ({ pins: owner === 'a'
            ? [{ type, groupId: 'same', pinnedAt: '2026-10-11T00:00:00Z' }] : [] }));
        render(<RepoGroupChatList {...props(feed([chat('child', 'a', context), chat('child', 'b', context)]))} />);
        await waitFor(() => expect(within(screen.getByRole('group', { name: 'Pinned' })).getByTestId(`${prefix}-row`)).toBeTruthy());
        const pinned = within(screen.getByRole('group', { name: 'Pinned' })).getByTestId(`${prefix}-row`);
        await act(async () => fireEvent.click(within(pinned).getByTestId(`${prefix}-pin`)));
        expect(api.pin).toHaveBeenCalledWith('a', type, 'same', false);
        expect(screen.getAllByTestId(`${prefix}-row`).every(parent => parent.getAttribute('data-pinned') === null)).toBe(true);
    });
});

describe('owner summary request lifecycle', () => {
    it('preserves expansion through pin-section moves and delayed native summaries without reverting newer pins', async () => {
        let resolveGroups!: (groups: any[]) => void;
        api.groups.mockImplementation(owner => owner === 'a' ? new Promise(resolve => { resolveGroups = resolve; }) : Promise.resolve([]));
        api.pin.mockResolvedValue({ pin: { type: 'custom', groupId: 'same', pinnedAt: '2026-10-11T00:00:00Z' } });
        render(<RepoGroupChatList {...props(feed([chat('child', 'a', CUSTOM)]))} />);
        fireEvent.click(screen.getByTestId('task-group-run-chevron'));
        expect(screen.getByTestId('repo-group-chat-row')).toBeTruthy();
        await act(async () => fireEvent.click(screen.getByTestId('task-group-run-pin')));
        expect(within(screen.getByRole('group', { name: 'Pinned' })).getByTestId('repo-group-chat-row')).toBeTruthy();
        await act(async () => resolveGroups([group()]));
        expect(screen.getByText('Group summary')).toBeTruthy();
        expect(within(screen.getByRole('group', { name: 'Pinned' })).getByTestId('repo-group-chat-row')).toBeTruthy();
        expect(screen.getByTestId('task-group-run-chevron').getAttribute('aria-expanded')).toBe('true');
    });

    it('rejects unavailable-owner responses immediately and disables parent pin actions with a retained endpoint', async () => {
        let resolveGroups!: (groups: any[]) => void;
        api.groups.mockImplementation(owner => owner === 'a' ? new Promise(resolve => { resolveGroups = resolve; }) : Promise.resolve([]));
        const model = feed([chat('child', 'a', CUSTOM)], 'remote-server');
        const options = props(model, 'https://remote.example');
        const view = render(<RepoGroupChatList {...options} />);
        expect(screen.getByTestId('task-group-run-pin')).toBeTruthy();
        const offline = { ...model, sources: model.sources.map(source => ({ ...source, available: false })) };
        view.rerender(<RepoGroupChatList {...options} feed={{ ...options.feed, model: offline }} />);
        expect(screen.queryByTestId('task-group-run-pin')).toBeNull();
        await act(async () => resolveGroups([group('same', { title: 'Late unavailable summary' })]));
        expect(screen.queryByText('Late unavailable summary')).toBeNull();
        expect(api.groups).toHaveBeenCalledTimes(2);
        expect(api.pin).not.toHaveBeenCalled();
    });

    it('does not read run metadata during flat search or fall through unresolved remote owners locally', () => {
        const model = feed([chat('child', 'a', { ralph: { sessionId: 'same' } })]);
        const view = render(<RepoGroupChatList {...props(model)} filters={{ q: 'match' }} />);
        expect(screen.getAllByTestId('repo-group-chat-row')).toHaveLength(1);
        expect(screen.queryByTestId('ralph-session-row')).toBeNull();
        view.rerender(<RepoGroupChatList {...props({ ...model, serverKey: 'remote-server' })} />);
        expect(api.client).not.toHaveBeenCalled();
    });

    it('discards late responses after a server change even for colliding owner and run ids', async () => {
        let resolveGroups!: (groups: any[]) => void;
        api.groups.mockImplementation(owner => owner === 'a' ? new Promise(resolve => { resolveGroups = resolve; }) : Promise.resolve([]));
        const history = [chat('child', 'a', CUSTOM)];
        const options = props(feed(history, 'server-one'), 'https://one.example');
        const view = render(<RepoGroupChatList {...options} />);
        api.groups.mockResolvedValue([]);
        view.rerender(<RepoGroupChatList {...props(feed(history, 'server-two'), 'https://two.example')} />);
        await act(async () => resolveGroups([group('same', { title: 'Wrong server summary' })]));
        expect(screen.queryByText('Wrong server summary')).toBeNull();
        expect(api.client).toHaveBeenCalledWith('https://two.example');
    });

    it('retains owner run summaries and pins during partial read failure and offline snapshots', async () => {
        api.groups.mockResolvedValue([group()]);
        api.pins.mockResolvedValue({ pins: [{ type: 'custom', groupId: 'same', pinnedAt: '2026-10-11T00:00:00Z' }] });
        const model = feed([chat('child', 'a', CUSTOM)]);
        const options = props(model);
        const view = render(<RepoGroupChatList {...options} />);
        await waitFor(() => expect(screen.getByText('Group summary')).toBeTruthy());
        api.groups.mockRejectedValue(new Error('Summary unavailable'));
        api.pins.mockRejectedValue(new Error('Pins unavailable'));
        view.rerender(<RepoGroupChatList {...options} feed={{ ...options.feed, model: { ...model } }} />);
        await waitFor(() => expect(screen.getByText('Some owner run details could not be loaded.')).toBeTruthy());
        expect(screen.getByTestId('task-group-run-row').getAttribute('data-pinned')).toBe('true');
        expect(screen.getByText('Group summary')).toBeTruthy();
        view.rerender(<RepoGroupChatList {...options} feed={{ ...options.feed,
            model: { ...model, sources: model.sources.map(source => ({ ...source, available: false })) } }} />);
        expect(screen.getByTestId('task-group-run-row').getAttribute('data-pinned')).toBe('true');
        expect(screen.queryByTestId('task-group-run-pin')).toBeNull();
    });
});
