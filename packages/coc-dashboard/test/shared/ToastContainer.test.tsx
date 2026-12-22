import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ToastContainer } from '../../src/react/ui/Toast';
import type { ToastItem } from '../../src/react/ui/Toast';

describe('ToastContainer', () => {
    const makeToasts = (count: number): ToastItem[] =>
        Array.from({ length: count }, (_, i) => ({
            id: `toast-${i}`,
            message: `Toast ${i}`,
            type: 'info' as const,
        }));

    it('renders each toast in toasts', () => {
        const toasts = makeToasts(3);
        render(<ToastContainer toasts={toasts} removeToast={vi.fn()} />);
        expect(screen.getByText('Toast 0')).toBeDefined();
        expect(screen.getByText('Toast 1')).toBeDefined();
        expect(screen.getByText('Toast 2')).toBeDefined();
    });

    it('clicking a toast calls removeToast with its id', () => {
        const removeToast = vi.fn();
        const toasts = makeToasts(2);
        render(<ToastContainer toasts={toasts} removeToast={removeToast} />);
        fireEvent.click(screen.getByText('Toast 1'));
        expect(removeToast).toHaveBeenCalledWith('toast-1');
    });

    it('renders into document.body via createPortal', () => {
        const toasts = makeToasts(1);
        render(<ToastContainer toasts={toasts} removeToast={vi.fn()} />);
        const container = document.querySelector('.fixed.bottom-5.right-5');
        expect(container?.parentElement).toBe(document.body);
    });
});
