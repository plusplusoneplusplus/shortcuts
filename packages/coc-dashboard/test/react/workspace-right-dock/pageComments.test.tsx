// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageComment } from '@plusplusoneplusplus/coc-shared/coc';
import type { BrowserPinsCommand, BrowserPinsReport } from '../../../src/react/shared/file-path/browser-annotation';
import { pageCommentAddress, pageCommentPage, pageCommentPins } from '../../../src/react/shared/file-path/page-comments';
import { useBrowserPageComments, type BrowserPageComments } from '../../../src/react/shared/file-path/useBrowserPageComments';
import { emitServerChange } from '../../helpers/server-changes';

const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), addReply: vi.fn(), resolve: vi.fn(), get: vi.fn() }));
vi.mock('../../../src/react/api/comments', () => ({ commentsApi: () => api }));

const comment = (over: Partial<PageComment> = {}, url = 'http://localhost:5173/settings'): PageComment => ({
    id: 'c1', number: 1, comment: 'Make it wider', status: 'open', hasImage: true, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    selection: {
        type: 'selection', kind: 'element', immediate: false, rect: { x: 1, y: 2, width: 3, height: 4 },
        page: { url, title: 'Settings', viewport: { width: 800, height: 600, devicePixelRatio: 1 } },
        element: { selector: '#save', shadowHosts: [], tag: 'button', id: 'save', classes: [], text: 'Save', outerHTML: '<button id="save">Save</button>' },
    },
    ...over,
});

describe('page identity', () => {
    it('ignores a dev server\'s port and the query, and keeps other hosts and hash routes apart', () => {
        expect(pageCommentPage('http://localhost:5173/a?x=1#top')).toBe('/a');
        expect(pageCommentPage('http://127.0.0.1:3000/a')).toBe('/a');
        expect(pageCommentPage('http://localhost/#/users')).toBe('/#/users');
        expect(pageCommentPage('https://example.com/a')).toBe('example.com/a');
        expect(pageCommentPage('not a url')).toBe('');
    });

    it('opens a comment on the dev server that runs now', () => {
        expect(pageCommentAddress('http://localhost:5173/a?x=1', 'http://127.0.0.1:4000/b')).toBe('http://127.0.0.1:4000/a?x=1');
        expect(pageCommentAddress('https://example.com/a', 'http://localhost:4000/b')).toBe('https://example.com/a');
    });

    it('pins unresolved comments of the page, areas in document coordinates', () => {
        const area = comment({ id: 'c2', number: 2, scroll: { x: 0, y: 100 }, selection: { ...comment().selection, kind: 'area', element: undefined } });
        const all = [comment(), area, comment({ id: 'c3', status: 'resolved' }), comment({ id: 'c4' }, 'http://localhost/other')];
        expect(pageCommentPins(all, '/settings', 'c1')).toEqual([
            { id: 'c1', number: 1, state: 'open', active: true, target: { selector: '#save', shadowHosts: [], tag: 'button', text: 'Save' } },
            { id: 'c2', number: 2, state: 'open', target: { x: 1, y: 102, width: 3, height: 4 } },
        ]);
    });
});

describe('saved comments in a browser tab', () => {
    const client = { options: {} } as any;
    const owner = { workspaceId: 'w', routingRef: 'w', processId: 'p' };
    const navigate = vi.fn();
    let report: BrowserPinsReport;
    let showPins: ReturnType<typeof vi.fn<(command: BrowserPinsCommand) => Promise<BrowserPinsReport>>>;
    let latest: BrowserPageComments;
    function Tab({ url = 'http://localhost:4000/settings', chat = owner as typeof owner | null }) {
        latest = useBrowserPageComments({ client, owner: chat, url, documentKey: url, shown: true, showPins, navigate });
        return <>{latest.toggle}{latest.rail}</>;
    }
    const rail = () => screen.getByTestId('page-comments-rail');
    const openRail = async () => { fireEvent.click(await screen.findByTestId('page-comments-toggle')); };

    beforeEach(() => {
        for (const mock of Object.values(api)) mock.mockReset();
        navigate.mockReset();
        report = { gone: [], clicked: [] };
        showPins = vi.fn(async () => { const now = report; report = { ...report, clicked: [] }; return now; });
        api.list.mockResolvedValue([comment()]);
    });
    afterEach(cleanup);

    it('draws pins again in a new document and shows nothing without comments', async () => {
        const view = render(<Tab />);
        await waitFor(() => expect(showPins.mock.calls.at(-1)![0].pins).toHaveLength(1));
        expect(screen.getByTestId('page-comments-toggle')).toHaveTextContent('Comments 1');
        view.rerender(<Tab url="http://localhost:4000/other" />);
        await waitFor(() => expect(showPins.mock.calls.at(-1)![0].pins).toEqual([]));

        api.list.mockResolvedValue([]);
        view.rerender(<Tab chat={{ ...owner, processId: 'q' }} />);
        await waitFor(() => expect(screen.queryByTestId('page-comments-toggle')).toBeNull());
    });

    it('opens the list at a clicked pin', async () => {
        report = { gone: [], clicked: ['c1'] };
        render(<Tab />);
        await waitFor(() => expect(rail()).toBeInTheDocument());
        await waitFor(() => expect(showPins.mock.calls.at(-1)![0].pins[0].active).toBe(true));
    });

    it('saves a new comment, and sends it alone with Send now', async () => {
        const made = comment({ id: 'c9', number: 9, comment: 'New' });
        api.create.mockResolvedValue(made);
        api.resolve.mockResolvedValue({});
        render(<Tab />);
        await screen.findByTestId('page-comments-toggle');
        api.list.mockResolvedValue([comment(), made]);
        const draft = { comment: 'New', selection: made.selection as any, image: 'data:image/png;base64,x', scroll: { x: 0, y: 5 } };
        await act(async () => { await latest.onComment!({ ...draft, sendNow: false }); });
        expect(api.create).toHaveBeenCalledWith('w', 'page', 'p', draft);
        expect(api.resolve).not.toHaveBeenCalled();
        expect(within(rail()).getByText('New')).toBeInTheDocument();
        await act(async () => { await latest.onComment!({ ...draft, sendNow: true }); });
        expect(api.resolve).toHaveBeenCalledWith('w', 'page', 'p', { commentIds: ['c9'] });
    });

    it('sends the open ones, shows a failure, and follows the agent\'s answer live', async () => {
        api.resolve.mockRejectedValueOnce(new Error('The AI session has ended.'));
        render(<Tab />);
        await openRail();
        fireEvent.click(screen.getByRole('button', { name: 'Send 1 to AI' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('The AI session has ended.');

        api.list.mockResolvedValue([comment({ status: 'fixed', replies: [{ id: 'r', author: 'AI', isAI: true, text: 'Widened it', createdAt: '2026-01-01T00:00:00Z' }] })]);
        act(() => { emitServerChange('comments', ['w'], ['p']); });
        expect(await screen.findByText('Fixed')).toBeInTheDocument();
        expect(screen.getByText('Widened it')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /to AI/ })).toBeNull();
    });

    it('goes to the comment\'s page on the running server', async () => {
        api.list.mockResolvedValue([comment({}, 'http://localhost:5173/billing')]);
        render(<Tab />);
        await openRail();
        expect(screen.getByRole('heading', { name: '/billing' })).toBeInTheDocument();
        fireEvent.click(screen.getByText('Make it wider'));
        expect(navigate).toHaveBeenCalledWith('http://localhost:4000/billing');
    });

    it('scrolls to a selected comment on this page once', async () => {
        render(<Tab />);
        await openRail();
        fireEvent.click(screen.getByText('Make it wider'));
        await waitFor(() => expect(showPins.mock.calls.filter(([c]) => c.reveal === 'c1')).toHaveLength(1));
        expect(navigate).not.toHaveBeenCalled();
    });

    it('says when the element is gone and offers its screenshot', async () => {
        report = { gone: ['c1'], clicked: [] };
        api.get.mockResolvedValue({ ...comment(), image: 'data:image/png;base64,abc' });
        render(<Tab />);
        await openRail();
        expect(await screen.findByText('Element is gone')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Show screenshot' }));
        expect(await screen.findByRole('img', { name: 'Screenshot of comment 1' })).toHaveAttribute('src', 'data:image/png;base64,abc');
    });

    it('offers no saving before the chat starts', () => {
        render(<Tab chat={null} />);
        expect(latest.onComment).toBeUndefined();
        expect(api.list).not.toHaveBeenCalled();
    });
});
