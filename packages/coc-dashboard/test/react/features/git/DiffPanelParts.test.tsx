import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { DiffTruncationBanner, SearchOutsidePatchNotice } from '../../../../src/react/features/git/diff/DiffPanelParts';

describe('DiffPanelParts', () => {
    it('truncation banner shows the total and loads the full diff', () => {
        const onLoadFull = vi.fn();
        render(<DiffTruncationBanner totalLines={12345} onLoadFull={onLoadFull} />);
        expect(screen.getByTestId('diff-truncation-banner').textContent).toContain('12,345');
        fireEvent.click(screen.getByTestId('load-full-diff-btn'));
        expect(onLoadFull).toHaveBeenCalledTimes(1);
    });

    it('search notice offers the Editor view only when it can open', () => {
        const { rerender } = render(<SearchOutsidePatchNotice side="new" line={42} />);
        expect(screen.getByTestId('search-outside-patch').textContent).toContain('NEW line 42');
        expect(screen.queryByRole('button', { name: 'Open in Editor view' })).toBeNull();
        const onOpenEditor = vi.fn();
        rerender(<SearchOutsidePatchNotice side="new" line={42} onOpenEditor={onOpenEditor} />);
        fireEvent.click(screen.getByRole('button', { name: 'Open in Editor view' }));
        expect(onOpenEditor).toHaveBeenCalledTimes(1);
    });
});
