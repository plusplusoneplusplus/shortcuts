/**
 * QuickSwitcher — Ctrl/Cmd+K dialog gated by the live quickSwitcher flag.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

let mockEnabled = true;
const summaries = vi.fn();

vi.mock('../../../src/react/utils/config', async () => {
    const actual = await vi.importActual<any>('../../../src/react/utils/config');
    return { ...actual, isQuickSwitcherEnabled: () => mockEnabled };
});
vi.mock('../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ processes: { summaries } }),
}));

import { QuickSwitcher } from '../../../src/react/layout/quick-switcher/QuickSwitcher';
import { publishDashboardTopology } from '../../../src/react/shared/dashboard-discovery/topology';

function pressCtrlK(target: EventTarget = document.body) {
    act(() => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    });
}

describe('QuickSwitcher', () => {
    beforeEach(() => {
        mockEnabled = true;
        window.location.hash = '';
        localStorage.clear();
        summaries.mockResolvedValue({
            summaries: [{ id: 'p1', workspaceId: 'ws-a', customTitle: 'Fix flaky test', activityAt: '2026-12-01T00:00:00Z' }],
            total: 1, limit: 200, offset: 0,
        });
        publishDashboardTopology(null, [
            { id: 'ws-a', name: 'alpha', rootPath: 'a' } as any,
            { id: 'ws-b', name: 'beta', rootPath: 'b' } as any,
        ]);
    });
    afterEach(() => { cleanup(); summaries.mockReset(); });

    it('opens on Ctrl+K and lists workspaces, chats and pages', async () => {
        render(<QuickSwitcher />);
        expect(screen.queryByTestId('quick-switcher-input')).toBeNull();
        pressCtrlK();
        expect(screen.getByTestId('quick-switcher-input')).toBeTruthy();
        await waitFor(() => expect(screen.getByText('Fix flaky test')).toBeTruthy());
        expect(screen.getAllByText('alpha').length).toBeGreaterThan(0);
        expect(screen.getByText('Settings')).toBeTruthy();
        expect(summaries).toHaveBeenCalledWith({ type: 'chat', archived: false, limit: 200 }, expect.anything());
    });

    it('filters as you type and Enter navigates to the selected item', async () => {
        render(<QuickSwitcher />);
        pressCtrlK();
        await waitFor(() => expect(screen.getByText('Fix flaky test')).toBeTruthy());
        const input = screen.getByTestId('quick-switcher-input');
        fireEvent.change(input, { target: { value: 'flaky' } });
        const items = screen.getAllByTestId('quick-switcher-item');
        expect(items).toHaveLength(1);
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(window.location.hash).toBe('#repos/ws-a/chats/p1');
        expect(screen.queryByTestId('quick-switcher-input')).toBeNull();
    });

    it('moves the selection with arrow keys', () => {
        render(<QuickSwitcher />);
        pressCtrlK();
        const input = screen.getByTestId('quick-switcher-input');
        fireEvent.change(input, { target: { value: 'a' } });
        fireEvent.keyDown(input, { key: 'ArrowDown' });
        const items = screen.getAllByTestId('quick-switcher-item');
        expect(items[1].getAttribute('aria-selected')).toBe('true');
        fireEvent.keyDown(input, { key: 'ArrowUp' });
        expect(screen.getAllByTestId('quick-switcher-item')[0].getAttribute('aria-selected')).toBe('true');
    });

    it('ignores Ctrl+K inside an editable element', () => {
        render(<QuickSwitcher />);
        const textarea = document.createElement('textarea');
        document.body.appendChild(textarea);
        pressCtrlK(textarea);
        expect(screen.queryByTestId('quick-switcher-input')).toBeNull();
        textarea.remove();
    });

    it('does nothing while the flag is off', () => {
        mockEnabled = false;
        render(<QuickSwitcher />);
        pressCtrlK();
        expect(screen.queryByTestId('quick-switcher-input')).toBeNull();
    });

    it('records visited hashes and lists them first under Recent with machine and time', async () => {
        render(<QuickSwitcher />);
        act(() => {
            window.location.hash = '#repos/ws-b/git';
            window.dispatchEvent(new HashChangeEvent('hashchange'));
        });
        pressCtrlK();
        await waitFor(() => expect(screen.getByText('Fix flaky test')).toBeTruthy());
        const sections = screen.getAllByTestId('quick-switcher-section').map(s => s.textContent);
        expect(sections[0]).toBe('Recent');
        const first = screen.getAllByTestId('quick-switcher-item')[0];
        expect(first.textContent).toContain('beta');
        expect(first.getAttribute('aria-selected')).toBe('true');
        expect(first.querySelector('[data-testid="quick-switcher-last-used"]')?.textContent).toBe('just now');
        expect(first.querySelector('[data-testid="quick-switcher-detail"]')?.textContent).toBeTruthy();
        // The chat row names its workspace on the second line.
        const chat = screen.getAllByTestId('quick-switcher-item').find(el => el.textContent?.includes('Fix flaky test'))!;
        expect(chat.querySelector('[data-testid="quick-switcher-detail"]')?.textContent).toContain('alpha');
        // Enter on the empty query reopens the last used item.
        fireEvent.keyDown(screen.getByTestId('quick-switcher-input'), { key: 'Enter' });
        expect(window.location.hash).toBe('#repos/ws-b');
    });

    it('still shows workspaces when the chat fetch fails', async () => {
        summaries.mockRejectedValue(new Error('offline'));
        render(<QuickSwitcher />);
        pressCtrlK();
        expect(screen.getByText('beta')).toBeTruthy();
    });
});
