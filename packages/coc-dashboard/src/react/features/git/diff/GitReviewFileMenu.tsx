import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CommitDetailIcon } from '../commits/CommitDetailIcon';
import { useReviewToolbarPopover } from './useReviewToolbarPopover';
import { useDismiss } from '../../../hooks/ui/useDismiss';

/**
 * Compact review-toolbar disclosure: the trigger shows a short file summary and
 * opens a non-modal panel with the less frequent file controls (overview,
 * previous/next, viewed state). The panel stays open while those controls are
 * used; Escape, the trigger or an outside click closes it.
 */
export function GitReviewFileMenu({ summary, label, children }: {
    /** Visible trigger content. */
    summary: ReactNode;
    /** Accessible trigger name, including the summary values. */
    label: string;
    children: ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const id = useId();
    const triggerRef = useRef<HTMLButtonElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const position = useReviewToolbarPopover(open, triggerRef, panelRef, 'start');
    useDismiss(open, [panelRef, triggerRef], () => setOpen(false), { returnFocusTo: triggerRef });
    useEffect(() => { if (open) panelRef.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus(); }, [open]);
    return <>
        <button type="button" ref={triggerRef} className="git-review-file-trigger" aria-label={label} title={label}
            aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
            onClick={() => setOpen(value => !value)} data-testid="git-review-file-menu-trigger">
            {summary}<CommitDetailIcon name={open ? 'up' : 'down'} />
        </button>
        {open && createPortal(<div className="git-file-review git-review-menu-layer" style={{ width: position.width }}>
            <div ref={panelRef} id={id} role="dialog" aria-label="File review" className="git-review-popover git-review-file-panel"
                style={{ left: position.left, top: position.top }} data-testid="git-review-file-menu"
                onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); setOpen(false); triggerRef.current?.focus(); } }}>
                {children}
            </div>
        </div>, document.body)}
    </>;
}
