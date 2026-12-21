/**
 * RepoManagementPopover — dropdown overlay wrapping the ReposGrid.
 * Opens when the hamburger button is clicked on the repos tab.
 * Closes on outside click or Escape key.
 */

import { useRef } from 'react';
import { ReposGrid } from './ReposGrid';
import type { RepoData } from './repoGrouping';
import { useDismiss } from '../hooks/ui/useDismiss';

export interface RepoManagementPopoverProps {
    open: boolean;
    onClose: () => void;
    repos: RepoData[];
    onRefresh: () => void;
}

export function RepoManagementPopover({ open, onClose, repos, onRefresh }: RepoManagementPopoverProps) {
    const containerRef = useRef<HTMLDivElement>(null);

    useDismiss(open, [containerRef], onClose, { keepOpenFor: '#hamburger-btn, [data-testid="dialog-overlay"]' });

    if (!open) return null;

    return (
        <div
            ref={containerRef}
            data-testid="repo-management-popover"
            className="fixed top-10 md:top-12 left-0 z-50 w-[320px] max-h-[70vh] overflow-y-auto rounded-md border border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#f3f3f3] dark:bg-[#252526] shadow-lg"
            role="dialog"
            aria-label="Repository management"
            aria-modal="true"
        >
            <ReposGrid repos={repos} onRefresh={onRefresh} />
        </div>
    );
}
