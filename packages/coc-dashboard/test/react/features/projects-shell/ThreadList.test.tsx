/**
 * Tests for the Projects look's thread list: view options (group by status,
 * date or none; sort by updated or created), pinned threads on top, the
 * row ⋯ menu, and selecting several threads for a bulk Resolve or Archive.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import {
    DEFAULT_THREAD_VIEW,
    PINNED_GROUP,
    ThreadList,
    dateGroup,
    groupThreads,
    readThreadView,
    threadMenuItems,
    withLivePullRequestStates,
    writeThreadView,
    type ThreadActions,
    type ThreadItem,
} from '../../../../src/react/features/projects-shell/ThreadList';

const NOW = Date.parse('2026-12-12T18:00:00');
const items: ThreadItem[] = [
    { id: 'a', title: 'Fix export', subtitle: '', state: 'done', activityAt: '2026-12-12T17:00:00', startedAt: '2026-12-01T10:00:00' },
    { id: 'b', title: 'Speed up', subtitle: '', state: 'working', activityAt: '2026-12-11T09:00:00', startedAt: '2026-12-11T08:00:00' },
    { id: 'c', title: 'Old notes', subtitle: '', state: 'done', activityAt: '2026-10-01T09:00:00', startedAt: '2026-10-01T09:00:00', resolved: true },
    { id: 'sandbox:s', linkId: 's', title: 'Sandbox job', subtitle: '', state: 'failed', activityAt: '2026-12-08T09:00:00' },
];

describe('withLivePullRequestStates', () => {
    const pr = (url: string, state?: 'open' | 'merged') => ({ name: 'shortcuts', url, ...(state ? { state } : {}) });
    const row: ThreadItem = { id: 'sandbox:p', linkId: 'p', title: 'Palette', subtitle: '', state: 'done', pullRequests: [pr('https://github.com/o/r/pull/1287'), pr('https://github.com/o/r/pull/9', 'open')] };

    it('takes the state this dashboard read over the stored one, so a merged PR leaves Ready for review', () => {
        const live = withLivePullRequestStates([row], url => (url.endsWith('/1287') || url.endsWith('/9') ? 'merged' : undefined));
        expect(live[0].pullRequests?.map(p => p.state)).toEqual(['merged', 'merged']);
        expect(groupThreads(live, '').map(g => g.label)).toEqual(['Idle']);
        expect(groupThreads([row], '').map(g => g.label)).toEqual(['Ready for review']);
    });

    it('shows a merged PR with the purple merge icon', () => {
        render(<ThreadList items={[{ ...row, pullRequests: [pr('https://github.com/o/r/pull/1287', 'merged')] }]} taskId={null} actions={{ onOpen: vi.fn() }} />);
        const chip = screen.getByTestId('projects-thread-pr');
        expect(chip.getAttribute('data-state')).toBe('merged');
        expect(chip.querySelector('.text-\\[\\#8250df\\] svg')).not.toBeNull();
        expect(chip.textContent).toContain('#1287');
    });

    it('keeps the same array when nothing changes', () => {
        const list = [row];
        expect(withLivePullRequestStates(list, () => undefined)).toBe(list);
        expect(withLivePullRequestStates(list, url => (url.endsWith('/9') ? 'open' : undefined))).toBe(list);
    });
});

describe('dateGroup', () => {
    it('buckets by calendar day', () => {
        expect(dateGroup('2026-12-12T00:30:00', NOW)).toBe('Today');
        expect(dateGroup('2026-12-11T23:59:00', NOW)).toBe('Yesterday');
        expect(dateGroup('2026-12-07T12:00:00', NOW)).toBe('Previous 7 days');
        expect(dateGroup('2026-11-20T12:00:00', NOW)).toBe('Previous 30 days');
        expect(dateGroup('2026-01-01T12:00:00', NOW)).toBe('Older');
        expect(dateGroup(undefined, NOW)).toBe('Older');
    });
});

describe('groupThreads', () => {
    it('keeps genuine failures separate from waiting and offline live runs', () => {
        const rows: ThreadItem[] = [
            { id: 'failed', title: 'Failure', subtitle: '', state: 'failed', hostState: 'offline' },
            { id: 'question', title: 'Question', subtitle: '', state: 'needs-you', hostState: 'offline' },
            { id: 'running', title: 'Running', subtitle: '', state: 'working', hostState: 'offline' },
        ];
        expect(groupThreads(rows, '').map(g => [g.label, g.items.map(i => i.id)])).toEqual([
            ['Failed', ['failed']], ['Waiting on you', ['question']], ['Offline', ['running']],
        ]);
    });

    it('separates failed runs from threads waiting for an answer', () => {
        const rows: ThreadItem[] = [
            { id: 'failed', title: 'Unavailable model', state: 'failed', subtitle: '' },
            { id: 'waiting', title: 'Question', state: 'needs-you', subtitle: '' },
        ];
        expect(groupThreads(rows, '').map(g => [g.label, g.items.map(i => i.id)])).toEqual([
            ['Failed', ['failed']], ['Waiting on you', ['waiting']],
        ]);
        render(<ThreadList items={rows} taskId={null} actions={{ onOpen: vi.fn() }} />);
        expect(screen.getByRole('img', { name: 'Failed' })).toHaveAttribute('data-thread-stage', 'failed');
        expect(screen.getByRole('img', { name: 'Waiting on you' })).toHaveAttribute('data-thread-stage', 'waiting');
    });

    it('lists a usage-limit wait as Waiting, calmly, after Failed', () => {
        const rows: ThreadItem[] = [
            { id: 'wait', title: 'Limited', state: 'limited', subtitle: 'Retries at 9:07 AM' },
            { id: 'failed', title: 'Broken', state: 'failed', subtitle: '' },
        ];
        expect(groupThreads(rows, '').map(g => [g.label, g.items.map(i => i.id)])).toEqual([
            ['Failed', ['failed']], ['Waiting', ['wait']],
        ]);
        render(<ThreadList items={[rows[0]]} taskId={null} actions={{ onOpen: vi.fn() }} />);
        expect(screen.getByRole('img', { name: 'Waiting' })).toHaveAttribute('data-thread-stage', 'limited');
        expect(screen.getByText('Retries at 9:07 AM')).toBeInTheDocument();
    });

    it('groups by date, newest first', () => {
        expect(groupThreads(items, '', { groupBy: 'date', sortBy: 'updated' }, NOW).map(g => [g.label, g.items.map(i => i.id)])).toEqual([
            ['Today', ['a']],
            ['Yesterday', ['b']],
            ['Previous 7 days', ['sandbox:s']],
            ['Older', ['c']],
        ]);
    });

    it('lists everything in one unlabeled group, sorted by creation time', () => {
        const groups = groupThreads(items, '', { groupBy: 'none', sortBy: 'created' }, NOW);
        expect(groups).toHaveLength(1);
        expect(groups[0].label).toBe('');
        // A thread with no start time sorts by its last activity.
        expect(groups[0].items.map(i => i.id)).toEqual(['b', 'sandbox:s', 'a', 'c']);
    });

    it('keeps status grouping by default and filters by the query', () => {
        expect(groupThreads(items, 'speed').map(g => g.label)).toEqual(['Working']);
    });

    describe('pinned threads', () => {
        const pinned: ThreadItem[] = [
            { ...items[0], pinnedAt: '2026-12-10T10:00:00Z' },
            items[1],
            { ...items[2], pinnedAt: '2026-12-11T10:00:00Z' },
            { ...items[3], pinnedAt: '2026-12-09T10:00:00Z' },
        ];

        it('lists them first under Pinned, newest pin first, and only there', () => {
            expect(groupThreads(pinned, '').map(g => [g.label, g.items.map(i => i.id)])).toEqual([
                [PINNED_GROUP, ['c', 'a', 'sandbox:s']], ['Working', ['b']],
            ]);
        });

        it('keeps Pinned on top when grouped by date', () => {
            expect(groupThreads(pinned, '', { groupBy: 'date', sortBy: 'updated' }, NOW).map(g => [g.label, g.items.map(i => i.id)])).toEqual([
                [PINNED_GROUP, ['c', 'a', 'sandbox:s']], ['Yesterday', ['b']],
            ]);
        });

        it('leads the one list with no grouping', () => {
            expect(groupThreads(pinned, '', { groupBy: 'none', sortBy: 'updated' }, NOW)[0].items.map(i => i.id)).toEqual(['c', 'a', 'sandbox:s', 'b']);
        });

        it('takes a set-aside thread out of Reminder set while pinned', () => {
            const rows: ThreadItem[] = [{ ...items[0], remindAt: '2026-12-20T00:00:00Z', pinnedAt: '2026-12-10T10:00:00Z' }];
            expect(groupThreads(rows, '').map(g => g.label)).toEqual([PINNED_GROUP]);
        });

        it('searches pinned threads too', () => {
            expect(groupThreads(pinned, 'notes').map(g => [g.label, g.items.map(i => i.id)])).toEqual([[PINNED_GROUP, ['c']]]);
        });
    });
});

describe('thread view storage', () => {
    it('round-trips and ignores unknown values', () => {
        const store = new Map<string, string>();
        const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
        expect(readThreadView(storage)).toEqual(DEFAULT_THREAD_VIEW);
        writeThreadView({ groupBy: 'date', sortBy: 'created' }, storage);
        expect(readThreadView(storage)).toEqual({ groupBy: 'date', sortBy: 'created' });
        store.set('coc-projects-thread-view', JSON.stringify({ groupBy: 'weird', sortBy: 1 }));
        expect(readThreadView(storage)).toEqual(DEFAULT_THREAD_VIEW);
        store.set('coc-projects-thread-view', '{not json');
        expect(readThreadView(storage)).toEqual(DEFAULT_THREAD_VIEW);
    });
});

describe('threadMenuItems', () => {
    const all: Omit<ThreadActions, 'onOpen'> = { onMark: vi.fn(), onPopOut: vi.fn(), onRename: vi.fn(), onArchive: vi.fn(), onPin: vi.fn() };

    it('offers every action on a finished local chat', () => {
        expect(threadMenuItems(items[0], all).map(i => i.label)).toEqual(['Open in new window', 'Rename', 'Pin', 'Resolve', 'Archive']);
        expect(threadMenuItems({ ...items[2], pinnedAt: '2026-12-01T00:00:00Z' }, all).map(i => i.label)).toEqual(['Open in new window', 'Rename', 'Unpin', 'Reopen', 'Archive']);
    });

    it('offers Pin and Resolve on a sandbox thread, and nothing to resolve while working', () => {
        expect(threadMenuItems(items[3], all).map(i => i.id)).toEqual(['pin', 'resolve']);
        expect(threadMenuItems({ ...items[3], pinnedAt: '2026-12-01T00:00:00Z' }, all).map(i => i.label)).toEqual(['Unpin', 'Resolve']);
        expect(threadMenuItems(items[1], all).map(i => i.id)).not.toContain('resolve');
    });

    it('offers Mark as read or unread only where read state applies', () => {
        const withRead = { ...all, onMarkRead: vi.fn() };
        expect(threadMenuItems({ ...items[0], unread: true }, withRead).map(i => i.label)).toContain('Mark as read');
        expect(threadMenuItems({ ...items[0], unread: false }, withRead).map(i => i.label)).toContain('Mark as unread');
        expect(threadMenuItems(items[1], withRead).map(i => i.id)).not.toContain('read');
    });

    it('offers only Pin for a remote project', () => {
        expect(threadMenuItems(items[0], { onPin: vi.fn() }).map(i => i.id)).toEqual(['pin']);
        expect(threadMenuItems(items[0], {})).toEqual([]);
    });
});

describe('ThreadList', () => {
    beforeEach(() => window.localStorage.clear());

    function setup(overrides: Partial<ThreadActions> = {}) {
        const actions: ThreadActions = {
            onOpen: vi.fn(),
            onMark: vi.fn(),
            onPopOut: vi.fn(),
            onRename: vi.fn().mockResolvedValue(undefined),
            onArchive: vi.fn(),
            onPin: vi.fn(),
            ...overrides,
        };
        render(<ThreadList items={items} taskId={null} actions={actions} />);
        return { actions };
    }

    const row = (title: string) => screen.getAllByTestId('projects-panel-thread-item').find(el => el.textContent?.includes(title))!;

    it('opens a thread on click', () => {
        const { actions } = setup();
        fireEvent.click(within(row('Fix export')).getByTestId('projects-panel-thread-row'));
        expect(actions.onOpen).toHaveBeenCalledWith('a');
    });

    it('reserves touch space for the menu and disables its hidden desktop hit area', () => {
        setup();
        const thread = row('Fix export');
        const link = within(thread).getByTestId('projects-panel-thread-row');
        const menu = within(thread).getByTestId('projects-thread-menu-btn');
        expect(link).toHaveClass('[@media(hover:none)]:pr-12', '[@media(pointer:coarse)]:pr-12');
        expect(menu.parentElement).toHaveClass('pointer-events-none');
        expect(menu).toHaveClass('pointer-events-auto', '[@media(hover:hover)_and_(pointer:fine)]:pointer-events-none', 'group-hover/thread:pointer-events-auto', 'focus-visible:pointer-events-auto');
        expect(menu).toHaveClass('[@media(hover:none)]:h-9', '[@media(pointer:coarse)]:w-9');
        // The open menu sits inside that click-through area, so it has to take clicks itself.
        fireEvent.click(menu);
        expect(within(thread).getByTestId('projects-thread-menu')).toHaveClass('pointer-events-auto');
    });

    it('runs row menu actions', () => {
        const { actions } = setup();
        const open = () => fireEvent.click(within(row('Fix export')).getByTestId('projects-thread-menu-btn'));
        open();
        fireEvent.click(screen.getByTestId('projects-thread-menu-pin'));
        expect(actions.onPin).toHaveBeenCalledWith('a', true);
        open();
        fireEvent.click(screen.getByTestId('projects-thread-menu-popout'));
        expect(actions.onPopOut).toHaveBeenCalledWith('a');
        open();
        fireEvent.click(screen.getByTestId('projects-thread-menu-resolve'));
        expect(actions.onMark).toHaveBeenCalledWith('a', true);
        open();
        fireEvent.click(screen.getByTestId('projects-thread-menu-archive'));
        expect(actions.onArchive).toHaveBeenCalledWith(['a']);
    });

    it('pins a sandbox thread from its menu, and unpins a pinned one', () => {
        const onPin = vi.fn();
        render(<ThreadList items={[items[3], { ...items[0], pinnedAt: '2026-12-12T10:00:00Z' }]} taskId={null} actions={{ onOpen: vi.fn(), onPin }} />);
        fireEvent.click(within(row('Sandbox job')).getByTestId('projects-thread-menu-btn'));
        fireEvent.click(screen.getByTestId('projects-thread-menu-pin'));
        expect(onPin).toHaveBeenCalledWith('sandbox:s', true);
        fireEvent.click(within(row('Fix export')).getByTestId('projects-thread-menu-btn'));
        expect(screen.getByTestId('projects-thread-menu-pin').textContent).toContain('Unpin');
        fireEvent.click(screen.getByTestId('projects-thread-menu-pin'));
        expect(onPin).toHaveBeenCalledWith('a', false);
    });

    it('shows pinned threads under Pinned, on top, with a pin mark', () => {
        render(<ThreadList items={[items[1], { ...items[0], pinnedAt: '2026-12-12T10:00:00Z' }]} taskId={null} actions={{ onOpen: vi.fn() }} />);
        const groups = screen.getAllByTestId('projects-panel-group');
        expect(groups[0].textContent).toContain(`${PINNED_GROUP} · 1`);
        expect(within(groups[0]).getByText('Fix export')).toBeTruthy();
        expect(within(row('Fix export')).getByTestId('projects-thread-pinned')).toBeTruthy();
        expect(within(row('Speed up')).queryByTestId('projects-thread-pinned')).toBeNull();
    });

    it('renames inline: Enter saves, an unchanged title does nothing', async () => {
        const { actions } = setup();
        fireEvent.click(within(row('Fix export')).getByTestId('projects-thread-menu-btn'));
        fireEvent.click(screen.getByTestId('projects-thread-menu-rename'));
        const input = screen.getByTestId('projects-thread-rename-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: '  Fix Safari export  ' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        await vi.waitFor(() => expect(actions.onRename).toHaveBeenCalledWith('a', 'Fix Safari export'));
        await vi.waitFor(() => expect(screen.queryByTestId('projects-thread-rename-input')).toBeNull());
    });

    it('shows only the state dot on a row, no select checkbox, and a click opens the thread', () => {
        const { actions } = setup();
        expect(screen.queryByTestId('projects-thread-select')).toBeNull();
        expect(screen.queryByRole('checkbox')).toBeNull();
        fireEvent.click(within(row('Speed up')).getByTestId('projects-panel-thread-row'));
        expect(actions.onOpen).toHaveBeenCalledTimes(1);
    });

    it('shows a dot on unread threads and marks them read from the menu', () => {
        const onMarkRead = vi.fn();
        render(<ThreadList items={[{ ...items[0], unread: true }, { ...items[1] }]} taskId={null} actions={{ onOpen: vi.fn(), onMarkRead }} />);
        expect(within(row('Fix export')).getByTestId('projects-thread-unread')).toBeTruthy();
        expect(within(row('Speed up')).queryByTestId('projects-thread-unread')).toBeNull();
        fireEvent.click(within(row('Fix export')).getByTestId('projects-thread-menu-btn'));
        fireEvent.click(screen.getByTestId('projects-thread-menu-read'));
        expect(onMarkRead).toHaveBeenCalledWith('a', true);
    });

    it('switches grouping from the view options and remembers it', () => {
        setup();
        fireEvent.click(screen.getByTestId('projects-thread-view-btn'));
        fireEvent.click(screen.getByTestId('projects-thread-group-none'));
        expect(screen.getAllByTestId('projects-panel-group')).toHaveLength(1);
        expect(readThreadView().groupBy).toBe('none');
        fireEvent.click(screen.getByTestId('projects-thread-view-reset'));
        expect(readThreadView()).toEqual(DEFAULT_THREAD_VIEW);
    });

    it('shows five rows a group, then Show more and Show less', () => {
        const many: ThreadItem[] = Array.from({ length: 7 }, (_, i) => ({
            id: `w${i}`, title: `Working ${i}`, subtitle: '', state: 'working', activityAt: `2026-12-12T1${i}:00:00`,
        }));
        render(<ThreadList items={many} taskId={null} actions={{ onOpen: vi.fn() }} />);
        expect(screen.getAllByTestId('projects-panel-thread-item')).toHaveLength(5);
        expect(screen.getByText('Working 6')).toBeTruthy();
        fireEvent.click(screen.getByTestId('projects-thread-show-more'));
        expect(screen.getAllByTestId('projects-panel-thread-item')).toHaveLength(7);
        expect(screen.getByTestId('projects-thread-show-more').textContent).toBe('Show less');
        fireEvent.click(screen.getByTestId('projects-thread-show-more'));
        expect(screen.getAllByTestId('projects-panel-thread-item')).toHaveLength(5);
    });

    it('shows up to three artifact tiles on a row and opens the one clicked', () => {
        const onOpenArtifact = vi.fn();
        const withArtifacts: ThreadItem[] = [{ ...items[0], artifacts: [{ id: 'x1', title: 'Plan', kind: 'markdown' }, { id: 'x2', title: '' }] }];
        render(<ThreadList items={withArtifacts} taskId={null} actions={{ onOpen: vi.fn(), onOpenArtifact }} />);
        const tiles = within(screen.getByTestId('projects-thread-artifacts')).getAllByRole('listitem');
        expect(tiles.map(el => el.textContent)).toEqual(['Plan', 'Untitled']);
        expect(screen.getAllByTestId('artifact-thumbnail')).toHaveLength(2);
        expect(screen.queryByTestId('projects-thread-artifacts-more')).toBeNull();
        fireEvent.click(screen.getByTestId('projects-thread-artifact-tile-x2'));
        expect(onOpenArtifact).toHaveBeenCalledWith({ id: 'x2', title: '' });
    });

    it('puts artifacts past three behind a +N tile whose card lists them all', () => {
        vi.useFakeTimers();
        try {
            const onOpen = vi.fn();
            const onOpenArtifact = vi.fn();
            const artifacts = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, title: id.toUpperCase() }));
            render(<ThreadList items={[{ ...items[0], artifacts }]} taskId={null} actions={{ onOpen, onOpenArtifact }} />);
            expect(within(screen.getByTestId('projects-thread-artifacts')).getAllByRole('listitem')).toHaveLength(3);
            const more = screen.getByTestId('projects-thread-artifacts-more');
            expect(more.textContent).toBe('+2');
            expect(more.getAttribute('aria-label')).toBe('5 artifacts');
            fireEvent.mouseEnter(screen.getByTestId('projects-thread-artifacts-trigger'));
            act(() => { vi.advanceTimersByTime(400); });
            const card = screen.getByTestId('projects-thread-artifacts-card');
            expect(within(card).getAllByRole('button').map(el => el.textContent)).toEqual(['A', 'B', 'C', 'D', 'E']);
            fireEvent.click(within(card).getByTestId('projects-thread-artifact-e'));
            expect(onOpenArtifact).toHaveBeenCalledWith({ id: 'e', title: 'E' });
            expect(onOpen).not.toHaveBeenCalled();
            expect(screen.queryByTestId('projects-thread-artifacts-card')).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps the +N artifacts card open while its long list scrolls, and closes on a page scroll', () => {
        vi.useFakeTimers();
        try {
            const artifacts = Array.from({ length: 18 }, (_, i) => ({ id: `x${i}`, title: `Shot ${i}` }));
            render(<ThreadList items={[{ ...items[0], artifacts }]} taskId={null} actions={{ onOpen: vi.fn(), onOpenArtifact: vi.fn() }} />);
            const trigger = screen.getByTestId('projects-thread-artifacts-trigger');
            fireEvent.mouseEnter(trigger);
            act(() => { vi.advanceTimersByTime(400); });
            const list = screen.getByTestId('projects-thread-artifacts-list');
            expect(list.className).toContain('max-h-[260px]');
            expect(list.className).toContain('overflow-y-auto');
            expect(list.className).toContain('overscroll-contain');
            const floating = screen.getByRole('tooltip');
            expect(floating.className).toContain('overflow-y-auto');
            expect(floating.style.maxHeight).not.toBe('');
            // Moving from the tile into the card keeps it open.
            fireEvent.mouseLeave(trigger);
            fireEvent.mouseEnter(floating);
            act(() => { vi.advanceTimersByTime(1000); });
            fireEvent.scroll(list);
            expect(screen.getByTestId('projects-thread-artifacts-card')).toBeTruthy();
            fireEvent.scroll(window);
            expect(screen.queryByTestId('projects-thread-artifacts-card')).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('shows PR chips for sandbox and bound PRs, and no artifact chip without an open action', () => {
        const withPrs: ThreadItem[] = [{
            ...items[0],
            pullRequests: [{ name: 'app', url: 'https://github.com/o/r/pull/7' }],
            boundPrs: [{ workspaceId: 'ws', number: '9' }],
            artifacts: [{ id: 'x1', title: 'Plan' }],
        }];
        render(<ThreadList items={withPrs} taskId={null} actions={{ onOpen: vi.fn() }} />);
        const prs = screen.getAllByTestId('projects-thread-pr');
        expect(prs.map(el => el.textContent)).toEqual(['#7Unknown', '#9Unknown']);
        expect(prs[0].getAttribute('href')).toBe('https://github.com/o/r/pull/7');
        expect(screen.queryByTestId('projects-thread-artifacts')).toBeNull();
    });

    it('has no Show more for five rows or fewer', () => {
        setup();
        expect(screen.queryByTestId('projects-thread-show-more')).toBeNull();
    });

    it('shows no menu for a remote project', () => {
        render(<ThreadList items={items} taskId={null} actions={{ onOpen: vi.fn() }} />);
        expect(screen.queryByTestId('projects-thread-menu-btn')).toBeNull();
    });
});

describe('searching threads', () => {
    it('opens the Resolved group when matches are inside it, and keeps it closed again after the search', () => {
        render(<ThreadList items={items} taskId={null} actions={{ onOpen: vi.fn() }} />);
        const resolvedHeader = () => screen.getByText(/^Resolved ·/).closest('button')!;
        expect(resolvedHeader().getAttribute('aria-expanded')).toBe('false');
        expect(screen.queryByText('Old notes')).toBeNull();

        fireEvent.change(screen.getByTestId('projects-panel-search'), { target: { value: 'old' } });
        expect(resolvedHeader().getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByText('Old notes')).toBeTruthy();
        // Closing it during the search still works.
        fireEvent.click(resolvedHeader());
        expect(screen.queryByText('Old notes')).toBeNull();

        fireEvent.change(screen.getByTestId('projects-panel-search'), { target: { value: '' } });
        expect(resolvedHeader().getAttribute('aria-expanded')).toBe('false');
        fireEvent.change(screen.getByTestId('projects-panel-search'), { target: { value: 'notes' } });
        expect(screen.getByText('Old notes')).toBeTruthy();
    });
});
