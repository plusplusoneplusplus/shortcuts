/**
 * The Admin sub-tab strip hides its scrollbar, so overflowing tabs must stay
 * reachable through ‹ / › buttons and a vertical mouse wheel.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import React from 'react';
import { AdminSubtabRow, getSubtabOverflow } from '../../../src/react/admin/AdminSubtabRow';

function setGeometry(el: HTMLElement, { scrollWidth, clientWidth }: { scrollWidth: number; clientWidth: number }) {
    Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
}

function renderRow() {
    render(
        <AdminSubtabRow ariaLabel="Settings sections" testId="row" activeKey="a">
            <button role="tab" aria-selected="true">A</button>
            <button role="tab" aria-selected="false">B</button>
        </AdminSubtabRow>,
    );
    return screen.getByTestId('row');
}

describe('getSubtabOverflow', () => {
    it('reports no overflow when everything fits', () => {
        expect(getSubtabOverflow({ scrollLeft: 0, scrollWidth: 500, clientWidth: 500 })).toEqual({ left: false, right: false });
    });
    it('reports the hidden side(s)', () => {
        expect(getSubtabOverflow({ scrollLeft: 0, scrollWidth: 900, clientWidth: 500 })).toEqual({ left: false, right: true });
        expect(getSubtabOverflow({ scrollLeft: 200, scrollWidth: 900, clientWidth: 500 })).toEqual({ left: true, right: true });
        expect(getSubtabOverflow({ scrollLeft: 400, scrollWidth: 900, clientWidth: 500 })).toEqual({ left: true, right: false });
    });
});

describe('AdminSubtabRow', () => {
    it('renders a tablist with no scroll buttons when tabs fit', () => {
        const row = renderRow();
        expect(row.getAttribute('role')).toBe('tablist');
        expect(row.getAttribute('aria-label')).toBe('Settings sections');
        expect(screen.queryByTestId('row-scroll-left')).toBeNull();
        expect(screen.queryByTestId('row-scroll-right')).toBeNull();
    });

    it('shows scroll buttons on overflowing sides and scrolls when clicked', () => {
        const row = renderRow();
        setGeometry(row, { scrollWidth: 900, clientWidth: 400 });
        act(() => { fireEvent.scroll(row); });
        expect(screen.queryByTestId('row-scroll-left')).toBeNull();
        const right = screen.getByTestId('row-scroll-right');

        // jsdom has no scrollBy; the component falls back to scrollLeft.
        (row as unknown as { scrollBy?: unknown }).scrollBy = undefined;
        act(() => { fireEvent.click(right); });
        expect(row.scrollLeft).toBeGreaterThan(0);
        act(() => { fireEvent.scroll(row); });
        expect(screen.getByTestId('row-scroll-left')).toBeDefined();
    });

    it('turns a vertical wheel into horizontal scrolling when overflowing', () => {
        const row = renderRow();
        setGeometry(row, { scrollWidth: 900, clientWidth: 400 });
        act(() => { fireEvent.wheel(row, { deltaY: 120, deltaX: 0 }); });
        expect(row.scrollLeft).toBe(120);
    });

    it('leaves the wheel alone when tabs fit', () => {
        const row = renderRow();
        setGeometry(row, { scrollWidth: 400, clientWidth: 400 });
        act(() => { fireEvent.wheel(row, { deltaY: 120, deltaX: 0 }); });
        expect(row.scrollLeft).toBe(0);
    });
});
