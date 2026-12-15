/**
 * FileMentionMenu — autocomplete dropdown for file-path mentions in the chat
 * composer (AC-02).
 *
 * Rows come from `useFileMentionSearch`, already merged and ranked across every
 * repo in the group, so each row carries its own repo label. The Rust scorer's
 * match `indices` are highlighted with the same helpers `QuickOpen` uses, which
 * keeps "fuzzy file search" looking identical wherever it appears.
 *
 * Like `RepoMentionMenu` this component is deliberately dumb: it renders the
 * list and reports clicks. Selection state and the keyboard chain live in the
 * composer, because the file popup must sit *after* the `/`, model, and `#repo`
 * menus in key precedence (AC-05) and only the composer knows that order.
 */

import { ComposerPopup, POPUP_HINT, PopupGlyph, popupRowClass } from './ComposerPopup';
import { highlightMatches, splitIndices } from '../repo-detail/explorer/QuickOpen';
import type { FileMentionResult } from './hooks/useFileMentionSearch';

export interface FileMentionMenuProps {
    results: FileMentionResult[];
    onSelect: (result: FileMentionResult) => void;
    onDismiss: () => void;
    visible: boolean;
    highlightIndex: number;
}

/**
 * Next highlighted row for an Arrow key, wrapping at both ends.
 *
 * Exported as a pure helper so the composer's key chain and the menu's own
 * tests move the selection the same way — the menu itself holds no state.
 */
export function moveFileMentionHighlight(
    index: number,
    count: number,
    key: 'ArrowDown' | 'ArrowUp',
): number {
    if (count <= 0) return 0;
    const delta = key === 'ArrowDown' ? 1 : -1;
    return (index + delta + count) % count;
}

function fileName(p: string): string {
    const idx = p.lastIndexOf('/');
    return idx < 0 ? p : p.slice(idx + 1);
}

function dirName(p: string): string {
    const idx = p.lastIndexOf('/');
    return idx < 0 ? '' : p.slice(0, idx);
}

export function FileMentionMenu({
    results,
    onSelect,
    onDismiss,
    visible,
    highlightIndex,
}: FileMentionMenuProps) {
    if (!visible || results.length === 0) return null;

    return (
        <ComposerPopup
            visible={visible}
            onDismiss={onDismiss}
            highlightIndex={highlightIndex}
            minWidth={260}
            maxWidth={520}
            ariaLabel="Insert a file path"
            testId="file-mention-menu"
        >
            {results.map((result, i) => {
                const isHighlighted = i === highlightIndex;
                const matched = splitIndices(result.path, result.indices ?? []);
                const dir = dirName(result.path);
                return (
                    <button
                        key={`${result.workspaceId}:${result.path}`}
                        type="button"
                        role="option"
                        aria-selected={isHighlighted}
                        data-menu-item
                        data-testid={`file-mention-item-${i}`}
                        className={popupRowClass(isHighlighted)}
                        onMouseDown={e => { e.preventDefault(); onSelect(result); }}
                    >
                        <PopupGlyph className="text-[#848484] dark:text-[#999]">
                            <path d="M9 1.5H4.5A1.5 1.5 0 0 0 3 3v10a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 13 13V5.5L9 1.5Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                            <path d="M9 1.5V5.5H13" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                        </PopupGlyph>
                        <span
                            className="font-medium leading-tight truncate"
                            data-testid={`file-mention-name-${i}`}
                        >
                            {highlightMatches(fileName(result.path), matched.name)}
                        </span>
                        {dir && (
                            <span
                                className={`${POPUP_HINT} truncate min-w-0`}
                                data-testid={`file-mention-dir-${i}`}
                            >
                                {highlightMatches(dir, matched.dir)}
                            </span>
                        )}
                        <span
                            className={`${POPUP_HINT} ml-auto shrink-0`}
                            data-testid={`file-mention-repo-${i}`}
                        >
                            {result.repoName}
                        </span>
                    </button>
                );
            })}
        </ComposerPopup>
    );
}
