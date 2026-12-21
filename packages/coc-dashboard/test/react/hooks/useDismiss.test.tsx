import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, cleanup } from '@testing-library/react';
import { useRef } from 'react';
import { useDismiss, type DismissOptions } from '../../../src/react/hooks/ui/useDismiss';

function Menu({ open, onDismiss, focusTrigger, ...options }: { open: boolean; onDismiss: (by: 'press' | 'escape') => void; focusTrigger?: boolean } & DismissOptions) {
    const panel = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    useDismiss(open, [panel, trigger], onDismiss, { ...options, ...(focusTrigger ? { returnFocusTo: trigger } : {}) });
    return (
        <div>
            <button ref={trigger}>trigger</button>
            {open && <div ref={panel}><span>item</span></div>}
            <p>elsewhere</p>
            <div className="submenu"><span>child</span></div>
        </div>
    );
}

describe('useDismiss', () => {
    afterEach(cleanup);

    it('closes on a mouse or touch press outside, not on one inside', () => {
        const onDismiss = vi.fn();
        render(<Menu open onDismiss={onDismiss} />);
        fireEvent.mouseDown(screen.getByText('item'));
        fireEvent.mouseDown(screen.getByText('trigger'));
        expect(onDismiss).not.toHaveBeenCalled();
        fireEvent.mouseDown(screen.getByText('elsewhere'));
        fireEvent.touchStart(screen.getByText('elsewhere'));
        expect(onDismiss.mock.calls).toEqual([['press'], ['press']]);
    });

    it('keeps open for a press in a pop-up that belongs to it', () => {
        const onDismiss = vi.fn();
        render(<Menu open onDismiss={onDismiss} keepOpenFor=".submenu" />);
        fireEvent.mouseDown(screen.getByText('child'));
        expect(onDismiss).not.toHaveBeenCalled();
    });

    it('closes on Escape and returns focus', () => {
        const onDismiss = vi.fn();
        render(<Menu open onDismiss={onDismiss} focusTrigger />);
        fireEvent.keyDown(document, { key: 'a' });
        expect(onDismiss).not.toHaveBeenCalled();
        // fireEvent returns false when the event's default was prevented.
        expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(false);
        expect(onDismiss.mock.calls).toEqual([['escape']]);
        expect(document.activeElement).toBe(screen.getByText('trigger'));
    });

    it('leaves Escape alone when the pop-up handles it itself', () => {
        const onDismiss = vi.fn();
        render(<Menu open onDismiss={onDismiss} escape={false} />);
        expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(true);
        expect(onDismiss).not.toHaveBeenCalled();
    });

    it('listens only while open and calls the latest handler', () => {
        const first = vi.fn();
        const second = vi.fn();
        const { rerender } = render(<Menu open={false} onDismiss={first} />);
        fireEvent.mouseDown(screen.getByText('elsewhere'));
        rerender(<Menu open onDismiss={first} />);
        rerender(<Menu open onDismiss={second} />);
        fireEvent.mouseDown(screen.getByText('elsewhere'));
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
        rerender(<Menu open={false} onDismiss={second} />);
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(second).toHaveBeenCalledTimes(1);
    });
});
