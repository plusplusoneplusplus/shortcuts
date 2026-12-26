/**
 * AIEditNavigator — floating pill showing pending AI edit count with navigation.
 *
 * In narrow (chat-open) mode, shows icon-only "✦ N ↓ | Discard Keep".
 *
 * The pill floats over the editor, so it anchors away from whatever else owns the corner: the default bottom-right
 * sits above the save indicator, while 'top-right' clears the bottom-anchored Notes Chat lens.
 *
 * The dismiss action is labeled "Keep" rather than a bare ✕ so the hit target matches the rest of the pill (~28px
 * tall) and conveys that the user is accepting the AI edits as-is.
 *
 * "Discard" is the opposite of "Keep": it reverts the note to its pre-edit content. It is rendered only when the
 * caller supplies `onDiscard` — the pre-edit snapshot is in-memory, so it can legitimately be missing (e.g. after a
 * page reload) and the button must then be absent rather than a no-op. Keep stays the rightmost/primary affordance;
 * Discard is muted, not red, because it is reversible-in-spirit and not a destructive file operation.
 */

import type React from 'react';
import { tr } from '../../../../i18n';

export interface AIEditNavigatorProps {
    /** Number of pending AI edit regions currently decorated in the editor. */
    editCount: number;
    /** Advance to the next edit region (scrolls editor). */
    onNext: () => void;
    /** Dismiss all decorations and reset the count. */
    onDismiss: () => void;
    /** Revert the note to its pre-edit content, then clear the decorations. */
    onDiscard?: () => void;
    /** When true, use compact icon-only layout. */
    narrow?: boolean;
    /** Which corner of the containing editor column to anchor to. Defaults to 'bottom-right'. */
    placement?: 'bottom-right' | 'top-right';
}

export function AIEditNavigator({ editCount, onNext, onDismiss, onDiscard, narrow = false, placement = 'bottom-right' }: AIEditNavigatorProps): React.ReactElement | null {
    if (editCount === 0) return null;

    const anchor = placement === 'top-right' ? 'top-2 right-3' : 'bottom-8 right-3';

    return (
        <div
            className={`absolute ${anchor} z-10 flex items-center gap-1 bg-white dark:bg-panel-dark border border-[#c8e6c9] dark:border-[#2d4a2d] rounded-full shadow-md px-2.5 py-1 text-xs select-none`}
            data-testid="ai-edit-navigator"
            aria-live="polite"
            aria-label={tr('notes.countAiEditsApplied', { count: editCount })}
        >
            <span className="text-green-600 dark:text-green-400 font-semibold">✦</span>

            {!narrow && (
                <span className="text-[#333] dark:text-ink-dark font-medium mx-0.5">
                    {tr('notes.countAiEdits', { count: editCount })}
                </span>
            )}

            {narrow && (
                <span className="text-[#333] dark:text-ink-dark font-medium mx-0.5">{editCount}</span>
            )}

            <button
                onClick={onNext}
                className="text-accent hover:text-accent-strong dark:text-[#4fc3f7] dark:hover:text-[#81d4fa] font-bold leading-none px-1 py-0.5 rounded"
                title={tr('notes.jumpToNextAiEdit')}
                aria-label={tr('notes.jumpToNextAiEdit')}
                data-testid="ai-edit-navigator-next"
            >
                ↓
            </button>

            <span
                className="opacity-20 select-none mx-0.5"
                aria-hidden="true"
                data-testid="ai-edit-navigator-separator"
            >
                |
            </span>

            {onDiscard && (
                <button
                    onClick={onDiscard}
                    className="text-[#666] hover:text-[#222] dark:text-[#aaa] dark:hover:text-white leading-none px-1.5 py-0.5 rounded text-xs font-medium"
                    title={tr('notes.discardTheAiEditsAndRestore')}
                    aria-label={tr('notes.discardAiEditsAndRestoreThe')}
                    data-testid="ai-edit-navigator-discard"
                >
                    {tr('notes.discard')}
                </button>
            )}

            <button
                onClick={onDismiss}
                className="text-[#666] hover:text-[#222] dark:text-[#aaa] dark:hover:text-white leading-none px-1.5 py-0.5 rounded text-xs font-medium"
                title={tr('notes.dismissAiEditHighlights')}
                aria-label={tr('notes.dismissAiEditHighlights')}
                data-testid="ai-edit-navigator-dismiss"
            >
                {tr('notes.keep')}
            </button>
        </div>
    );
}
