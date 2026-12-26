/**
 * CommitMobileSelectionBar — sticky header shown while mobile multi-select is active: a cancel button, the selected
 * count, and an overflow that opens the commit context menu for the selection.
 */

import { tr } from '../../../../i18n';

export function CommitMobileSelectionBar({ selectedCount, onClear, onActions }: {
    selectedCount: number;
    onClear: () => void;
    onActions: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
    return (
        <div
            className="flex items-center gap-2 px-3 py-2 bg-[#f0f9ff] dark:bg-[#1a2733] border-b border-line dark:border-line-dark sticky top-0 z-20"
            data-testid="commit-mobile-selection-bar"
        >
            <button
                type="button"
                className="w-7 h-7 rounded text-sm text-ink-soft dark:text-ink-dark hover:bg-[#e5e2fb] dark:hover:bg-[#243447]"
                aria-label={tr('git.clearCommitSelection')}
                onClick={onClear}
                data-testid="commit-mobile-selection-cancel"
            >
                ✕
            </button>
            <span className="text-xs font-medium text-ink dark:text-ink-dark" data-testid="commit-mobile-selection-count">
                {tr('git.selectedCountSelected', { selectedCount })}
            </span>
            <button
                type="button"
                className="ml-auto px-2.5 py-1.5 rounded text-xs font-medium text-accent dark:text-accent-dark hover:bg-[#e5e2fb] dark:hover:bg-[#243447]"
                onClick={onActions}
                data-testid="commit-mobile-selection-actions"
            >
                {tr('git.actions')}
            </button>
        </div>
    );
}
