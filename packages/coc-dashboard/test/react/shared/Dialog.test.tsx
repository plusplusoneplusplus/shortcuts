/**
 * Dialog uses useBreakpoint internally. In jsdom, matchMedia is not available,
 * so useBreakpoint falls back to desktop mode (isMobile=false). This means the
 * portal overlay is rendered with a backdrop.
 */

import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { Dialog } from '../../../src/react/ui/Dialog';

describe('Dialog', () => {
    it('renders nothing when open is false', () => {
        const { container } = render(
            <Dialog open={false} onClose={vi.fn()}>Content</Dialog>
        );
        expect(container.innerHTML).toBe('');
        expect(screen.queryByTestId('dialog-overlay')).toBeNull();
    });

    it('renders content when open is true', () => {
        render(
            <Dialog open={true} onClose={vi.fn()}>
                <span data-testid="child">Hello</span>
            </Dialog>
        );
        expect(screen.getByTestId('dialog-overlay')).toBeTruthy();
        expect(screen.getByTestId('child')).toBeTruthy();
    });

    it('renders the title when provided', () => {
        render(
            <Dialog open={true} onClose={vi.fn()} title="My Dialog">
                Content
            </Dialog>
        );
        expect(screen.getByText('My Dialog')).toBeTruthy();
    });

    it('calls onClose when Escape key is pressed', () => {
        const onClose = vi.fn();
        render(<Dialog open={true} onClose={onClose}>Content</Dialog>);
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('calls onClose when close button is clicked', () => {
        const onClose = vi.fn();
        render(<Dialog open={true} onClose={onClose} title="Test">Content</Dialog>);
        fireEvent.click(screen.getByTestId('dialog-close-btn'));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('does not call Escape handler when closed', () => {
        const onClose = vi.fn();
        render(<Dialog open={false} onClose={onClose}>Content</Dialog>);
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(onClose).not.toHaveBeenCalled();
    });

    it('renders footer when provided', () => {
        render(
            <Dialog
                open={true}
                onClose={vi.fn()}
                title="T"
                footer={<button>Save</button>}
            >
                Body
            </Dialog>
        );
        expect(screen.getByText('Save')).toBeTruthy();
    });

    it('calls onMinimize when minimize button is clicked', () => {
        const onMinimize = vi.fn();
        render(
            <Dialog open={true} onClose={vi.fn()} onMinimize={onMinimize} title="T">
                Content
            </Dialog>
        );
        fireEvent.click(screen.getByTestId('dialog-minimize-btn'));
        expect(onMinimize).toHaveBeenCalledTimes(1);
    });

    it('close button is disabled when disableClose=true', () => {
        render(
            <Dialog open={true} onClose={vi.fn()} title="T" disableClose>
                Content
            </Dialog>
        );
        const closeBtn = screen.getByTestId('dialog-close-btn');
        expect(closeBtn).toBeDisabled();
    });

    it('renderHeader replaces built-in header', () => {
        render(
            <Dialog open={true} onClose={vi.fn()} title="Ignored" renderHeader={() => (
                <div data-testid="custom-header">Custom</div>
            )}>
                Body
            </Dialog>
        );
        expect(screen.getByTestId('custom-header')).toBeTruthy();
        // Built-in title must not appear
        expect(screen.queryByText('Ignored')).toBeNull();
        // Built-in close button must not appear
        expect(screen.queryByTestId('dialog-close-btn')).toBeNull();
    });

    // Regression: the admin dialog needs an edge-to-edge panel, but the frame
    // must stay opt-in so every other dialog keeps its border + padding.
    describe('borderless (opt-in edge-to-edge panel)', () => {
        it('borderless still closes on Escape', () => {
            const onClose = vi.fn();
            render(<Dialog open={true} onClose={onClose} borderless>Body</Dialog>);
            fireEvent.keyDown(document, { key: 'Escape' });
            expect(onClose).toHaveBeenCalled();
        });
    });

    it('renderHeader suppresses built-in minimize button', () => {
        const onMinimize = vi.fn();
        render(
            <Dialog open={true} onClose={vi.fn()} onMinimize={onMinimize}
                renderHeader={() => (
                    <button data-testid="custom-minimize" onClick={onMinimize}>−</button>
                )}
            >
                Body
            </Dialog>
        );
        // Only the custom minimize button, not the built-in one
        expect(document.querySelectorAll('[data-testid="dialog-minimize-btn"]').length).toBe(0);
        expect(document.querySelectorAll('[data-testid="custom-minimize"]').length).toBe(1);
    });
});

describe('Dialog focus return', () => {
    function Harness({ removeOpener = false }: { removeOpener?: boolean }) {
        const [open, setOpen] = useState(false);
        return (
            <>
                {!(open && removeOpener) && <button data-testid="opener" onClick={() => setOpen(true)}>Open</button>}
                <Dialog open={open} onClose={() => setOpen(false)} title="T"><input data-testid="inside" /></Dialog>
            </>
        );
    }

    it('puts focus back on the element that had it when the dialog opened', () => {
        render(<Harness />);
        const opener = screen.getByTestId('opener');
        opener.focus();
        fireEvent.click(opener);
        screen.getByTestId('inside').focus();
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('dialog-overlay')).toBeNull();
        expect(opener).toHaveFocus();
    });

    it('leaves focus alone when the opener is gone', () => {
        render(<Harness removeOpener />);
        screen.getByTestId('opener').focus();
        fireEvent.click(screen.getByTestId('opener'));
        fireEvent.click(screen.getByTestId('dialog-close-btn'));
        expect(screen.queryByTestId('dialog-overlay')).toBeNull();
        expect(document.body).toHaveFocus();
    });

    function MinimizeHarness() {
        const [open, setOpen] = useState(false);
        const [hidden, setHidden] = useState(false);
        return (
            <>
                <button data-testid="opener" onClick={() => { setHidden(false); setOpen(true); }}>Open</button>
                <input data-testid="elsewhere" />
                <button data-testid="finish" onClick={() => setOpen(false)}>Finish</button>
                <Dialog open={open} hidden={hidden} onClose={() => setOpen(false)} onMinimize={() => setHidden(true)} title="T">
                    <input data-testid="inside" />
                </Dialog>
            </>
        );
    }

    it('returns focus to the opener when the dialog is minimized', () => {
        render(<MinimizeHarness />);
        screen.getByTestId('opener').focus();
        fireEvent.click(screen.getByTestId('opener'));
        screen.getByTestId('inside').focus();
        fireEvent.click(screen.getByTestId('dialog-minimize-btn'));
        expect(screen.getByTestId('opener')).toHaveFocus();
    });

    it('does not move focus when a minimized dialog closes later and the user is elsewhere', () => {
        render(<MinimizeHarness />);
        screen.getByTestId('opener').focus();
        fireEvent.click(screen.getByTestId('opener'));
        fireEvent.click(screen.getByTestId('dialog-minimize-btn'));
        screen.getByTestId('elsewhere').focus();
        fireEvent.click(screen.getByTestId('finish'));
        expect(screen.queryByTestId('dialog-overlay')).toBeNull();
        expect(screen.getByTestId('elsewhere')).toHaveFocus();
    });

    it('does not steal focus on close when the user focused another field', () => {
        render(<Harness />);
        screen.getByTestId('opener').focus();
        fireEvent.click(screen.getByTestId('opener'));
        const other = document.createElement('input');
        document.body.appendChild(other);
        other.focus();
        fireEvent.click(screen.getByTestId('dialog-close-btn'));
        expect(other).toHaveFocus();
        other.remove();
    });
});
