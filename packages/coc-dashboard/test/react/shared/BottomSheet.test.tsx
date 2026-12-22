import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// No external hooks needed — BottomSheet is self-contained
import { BottomSheet } from '../../../src/react/ui/BottomSheet';

describe('BottomSheet', () => {
    let originalOverflow: string;

    beforeEach(() => {
        originalOverflow = document.body.style.overflow;
    });

    afterEach(() => {
        document.body.style.overflow = originalOverflow;
    });

    it('renders nothing when isOpen is false', () => {
        const { container } = render(
            <BottomSheet isOpen={false} onClose={vi.fn()}>
                <div>Content</div>
            </BottomSheet>
        );
        expect(container.innerHTML).toBe('');
        expect(screen.queryByTestId('bottomsheet-backdrop')).toBeNull();
    });

    it('renders backdrop, sheet, title, and children when isOpen is true', () => {
        render(
            <BottomSheet isOpen={true} onClose={vi.fn()} title="My Title">
                <div data-testid="child">Hello</div>
            </BottomSheet>
        );
        expect(screen.getByTestId('bottomsheet-backdrop')).toBeTruthy();
        expect(screen.getByTestId('bottomsheet-panel')).toBeTruthy();
        expect(screen.getByText('My Title')).toBeTruthy();
        expect(screen.getByTestId('child')).toBeTruthy();
    });

    it('clicking backdrop calls onClose', () => {
        const onClose = vi.fn();
        render(
            <BottomSheet isOpen={true} onClose={onClose}>
                <div>Content</div>
            </BottomSheet>
        );
        fireEvent.click(screen.getByTestId('bottomsheet-backdrop'));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('clicking inside the sheet does NOT call onClose', () => {
        const onClose = vi.fn();
        render(
            <BottomSheet isOpen={true} onClose={onClose}>
                <div data-testid="inner">Content</div>
            </BottomSheet>
        );
        fireEvent.click(screen.getByTestId('inner'));
        expect(onClose).not.toHaveBeenCalled();
    });

    it('pressing Escape calls onClose', () => {
        const onClose = vi.fn();
        render(
            <BottomSheet isOpen={true} onClose={onClose}>
                <div>Content</div>
            </BottomSheet>
        );
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('mousedown inside the sheet does NOT propagate to document', () => {
        const documentHandler = vi.fn();
        document.addEventListener('mousedown', documentHandler);
        render(
            <BottomSheet isOpen={true} onClose={vi.fn()}>
                <div data-testid="inner">Content</div>
            </BottomSheet>
        );
        fireEvent.mouseDown(screen.getByTestId('bottomsheet-panel'));
        document.removeEventListener('mousedown', documentHandler);
        expect(documentHandler).not.toHaveBeenCalled();
    });

    it('body gets overflow:hidden when open, restored on close', () => {
        document.body.style.overflow = '';
        const { rerender } = render(
            <BottomSheet isOpen={true} onClose={vi.fn()}>
                <div>Content</div>
            </BottomSheet>
        );
        expect(document.body.style.overflow).toBe('hidden');

        rerender(
            <BottomSheet isOpen={false} onClose={vi.fn()}>
                <div>Content</div>
            </BottomSheet>
        );
        expect(document.body.style.overflow).toBe('');
    });
});
