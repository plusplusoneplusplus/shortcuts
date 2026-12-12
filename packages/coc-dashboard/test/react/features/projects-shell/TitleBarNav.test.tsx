/**
 * TitleBarNav: sidebar toggle plus Back / Forward through the app's history.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { TitleBarNav } from '../../../../src/react/features/projects-shell/TitleBarNav';

type FakeNavigation = EventTarget & { canGoBack: boolean; canGoForward: boolean };

function setNavigation(nav: FakeNavigation | undefined) {
    (window as { navigation?: unknown }).navigation = nav;
}

function fakeNavigation(canGoBack: boolean, canGoForward: boolean): FakeNavigation {
    return Object.assign(new EventTarget(), { canGoBack, canGoForward });
}

describe('TitleBarNav', () => {
    afterEach(() => { setNavigation(undefined); vi.restoreAllMocks(); });

    it('toggles the sidebar and labels the button for the current state', () => {
        const onToggle = vi.fn();
        const { rerender } = render(<TitleBarNav collapsed={false} onToggleSidebar={onToggle} />);
        fireEvent.click(screen.getByRole('button', { name: 'Hide sidebar' }));
        expect(onToggle).toHaveBeenCalledTimes(1);
        rerender(<TitleBarNav collapsed onToggleSidebar={onToggle} />);
        expect(screen.getByRole('button', { name: 'Show sidebar' }).getAttribute('aria-expanded')).toBe('false');
    });

    it('goes back and forward through the browser history', () => {
        const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
        const forward = vi.spyOn(window.history, 'forward').mockImplementation(() => {});
        render(<TitleBarNav collapsed={false} onToggleSidebar={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: 'Back' }));
        fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
        expect(back).toHaveBeenCalledTimes(1);
        expect(forward).toHaveBeenCalledTimes(1);
    });

    it('keeps both enabled when the browser cannot tell', () => {
        render(<TitleBarNav collapsed={false} onToggleSidebar={vi.fn()} />);
        expect((screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled).toBe(false);
        expect((screen.getByRole('button', { name: 'Forward' }) as HTMLButtonElement).disabled).toBe(false);
    });

    it('disables Back / Forward from the Navigation API and follows its changes', () => {
        const nav = fakeNavigation(false, false);
        setNavigation(nav);
        render(<TitleBarNav collapsed={false} onToggleSidebar={vi.fn()} />);
        const backBtn = screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement;
        const forwardBtn = screen.getByRole('button', { name: 'Forward' }) as HTMLButtonElement;
        expect(backBtn.disabled).toBe(true);
        expect(forwardBtn.disabled).toBe(true);
        act(() => { nav.canGoBack = true; nav.dispatchEvent(new Event('currententrychange')); });
        expect(backBtn.disabled).toBe(false);
        expect(forwardBtn.disabled).toBe(true);
    });
});
