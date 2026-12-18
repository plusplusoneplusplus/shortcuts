/**
 * The Inbox re-reads when this server signals chat or sandbox changes, and
 * polls only slowly while those signals are live.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';

const summaries = vi.fn();
vi.mock('../../../../src/react/api/cocClient', () => ({ getSpaCocClient: () => ({}) }));
vi.mock('../../../../src/react/api/chatReads', () => ({ chatReads: () => ({ summaries }) }));
vi.mock('../../../../src/react/repos/repoGroupService', () => ({ listSandboxThreads: vi.fn(async () => []) }));

import { serverChangesFake, emitServerChange } from '../../../helpers/server-changes';
import { InboxView, useInbox, type InboxReadState, INBOX_REFRESH_MS, INBOX_SIGNAL_GAP_MS, INBOX_SIGNALLED_REFRESH_MS } from '../../../../src/react/features/projects-shell/InboxView';

// Two summaries reads (recent + working) per load.
const loads = () => summaries.mock.calls.length / 2;

describe('useInbox with server change signals', () => {
    beforeEach(() => {
        summaries.mockReset();
        summaries.mockResolvedValue({ summaries: [] });
        vi.useFakeTimers();
    });
    afterEach(() => {
        serverChangesFake.reset();
        vi.useRealTimers();
    });

    it('reads on chats and sandboxes signals, spaced, and polls slowly while live', async () => {
        serverChangesFake.live = true;
        renderHook(() => useInbox([], true));
        await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_REFRESH_MS * 2); });
        expect(loads()).toBe(1);
        await act(async () => { emitServerChange('chats'); emitServerChange('sandboxes'); await vi.advanceTimersByTimeAsync(0); });
        expect(loads()).toBe(2);
        await act(async () => { emitServerChange('sandboxes'); await vi.advanceTimersByTimeAsync(INBOX_SIGNAL_GAP_MS); });
        expect(loads()).toBe(3);
        // The next poll tick at least INBOX_SIGNALLED_REFRESH_MS after the last read.
        await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_SIGNALLED_REFRESH_MS + INBOX_REFRESH_MS); });
        expect(loads()).toBe(4);
    });

    it('polls on the short interval without live signals', async () => {
        renderHook(() => useInbox([], true));
        await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_REFRESH_MS * 2); });
        expect(loads()).toBe(3);
    });

    it('does not say nothing needs you when the first read failed, and recovers on Try again', async () => {
        summaries.mockRejectedValue(new Error('Failed to fetch'));
        let read: InboxReadState | undefined;
        const { result } = renderHook(() => useInbox([], true, state => { read = state; }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(read?.status).toBe('failed');
        const view = render(<InboxView items={result.current} projects={[]} read={read} />);
        expect(screen.queryByText('Nothing needs you right now.')).toBeNull();
        expect(screen.getByTestId('projects-inbox-error').textContent).toContain('Could not load your threads.');
        summaries.mockResolvedValue({ summaries: [] });
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); await vi.advanceTimersByTimeAsync(0); });
        expect(read?.status).toBe('ready');
        view.rerender(<InboxView items={result.current} projects={[]} read={read} />);
        expect(screen.getByText('Nothing needs you right now.')).toBeTruthy();
    });

    it('shows the rest with one quiet line when a server cannot be read', () => {
        render(<InboxView items={[]} projects={[]} read={{ status: 'ready', retry: () => {} }} unreachable={['ubuntu-arm']} />);
        expect(screen.getByTestId('projects-inbox-unreachable').textContent).toBe("Can't reach ubuntu-arm, so its threads are not shown.");
        expect(screen.queryByTestId('projects-inbox-error')).toBeNull();
    });
});
