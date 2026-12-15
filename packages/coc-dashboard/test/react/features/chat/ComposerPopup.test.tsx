import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ComposerPopup, popupRowClass } from '../../../../src/react/features/chat/ComposerPopup';

function renderPopup(highlightIndex = 0) {
    const onDismiss = vi.fn();
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const view = render(
        <div>
            <button data-testid="outside">outside</button>
            <ComposerPopup visible onDismiss={onDismiss} highlightIndex={highlightIndex} minWidth={200} maxWidth={400} ariaLabel="Pick" testId="popup">
                <button data-menu-item data-testid="row-0">a</button>
                <button data-menu-item data-testid="row-1">b</button>
            </ComposerPopup>
        </div>,
    );
    return { ...view, onDismiss, scroll };
}

describe('ComposerPopup', () => {
    it('renders a labelled listbox anchored above the input', () => {
        renderPopup();
        const popup = screen.getByTestId('popup');
        expect(popup.getAttribute('role')).toBe('listbox');
        expect(popup.getAttribute('aria-label')).toBe('Pick');
        expect(popup.style.bottom).toBe('100%');
        expect(popup.style.minWidth).toBe('200px');
    });

    it('dismisses on an outside mousedown only', () => {
        const { onDismiss } = renderPopup();
        fireEvent.mouseDown(screen.getByTestId('row-0'));
        expect(onDismiss).not.toHaveBeenCalled();
        fireEvent.mouseDown(screen.getByTestId('outside'));
        expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it('scrolls the highlighted row into view', () => {
        const { scroll, rerender, onDismiss } = renderPopup(0);
        scroll.mockClear();
        rerender(
            <ComposerPopup visible onDismiss={onDismiss} highlightIndex={1} minWidth={200} maxWidth={400} testId="popup">
                <button data-menu-item>a</button>
                <button data-menu-item>b</button>
            </ComposerPopup>,
        );
        expect(scroll).toHaveBeenCalledWith({ block: 'nearest' });
    });

    it('marks the highlighted row with the sunken background', () => {
        expect(popupRowClass(true)).toContain('bg-[#f3f3f3]');
        expect(popupRowClass(false)).toContain('hover:bg-[#f3f3f3]');
        expect(popupRowClass(false, 'border-b')).toContain('border-b');
    });
});
