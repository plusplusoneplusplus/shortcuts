/**
 * CanvasSelectionToolbar — the shared Markdown selection pill and the other canvas selection actions. Comments are
 * written in the Comments rail.
 *
 * Both are absolute overlays on purpose: toggling them must not shift the canvas text underneath (regression — a
 * static bar re-flowed the preview and moved the very text the user had just selected).
 */

import type { CSSProperties, RefObject } from 'react';
import { SELECTION_ACTION_BUTTON_CLASS, SelectionActionsGroup } from '../../../shared/SelectionActionsGroup';
import { tr } from '../../../../i18n';

export interface CanvasSelectionToolbarProps {
    selection: string | null;
    floating?: boolean;
    actionsRef?: RefObject<HTMLDivElement>;
    position?: CSSProperties | null;
    onDismiss?: () => void;
    /** Hidden while browsing an older revision — history views are read-only. */
    visible: boolean;
    onAskAi?: () => void;
    onStartComment: () => void;
}

export function CanvasSelectionToolbar({
    selection, visible, floating, actionsRef, position, onDismiss, onAskAi, onStartComment,
}: CanvasSelectionToolbarProps) {
    return (
        <>
            {visible && selection && floating && position && (
                <SelectionActionsGroup ref={actionsRef} style={position} onDismiss={onDismiss ?? (() => {})}>
                    <button type="button" className={SELECTION_ACTION_BUTTON_CLASS} onClick={onStartComment} data-testid="canvas-panel-add-comment">{tr('canvas.addComment')}</button>
                    {onAskAi && <button type="button" className={SELECTION_ACTION_BUTTON_CLASS} onClick={onAskAi} data-testid="canvas-panel-attach-to-chat">{tr('canvas.attachToChat')}</button>}
                </SelectionActionsGroup>
            )}
            {visible && selection && !floating && (
                <div className="absolute top-0 inset-x-0 z-10 flex items-center gap-2 px-3 py-1.5 text-[11px] border-b border-[#e0e0e0] dark:border-[#474749] bg-[#f0f0f0] dark:bg-[#28282a]" data-testid="canvas-panel-selection-bar">
                    <span className="flex-1 truncate italic text-[#848484]">“{selection}”</span>
                    {onAskAi && (
                        <button type="button" className="underline font-semibold shrink-0 text-[#1e1e1e] dark:text-[#cccccc]" onClick={onAskAi} data-testid="canvas-panel-ask-ai">
                            {tr('canvas.askAi')}
                        </button>
                    )}
                    <button type="button" className="underline font-semibold shrink-0 text-[#1e1e1e] dark:text-[#cccccc]" onClick={onStartComment} data-testid="canvas-panel-add-comment">
                        {tr('canvas.comment')}
                    </button>
                </div>
            )}
        </>
    );
}
