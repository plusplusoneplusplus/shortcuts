import { useLayoutEffect, useState, type RefObject } from 'react';

/**
 * Fixed position for a review-toolbar popover portaled to `document.body`:
 * under `anchorRef`, aligned to its `align` edge, clamped to the viewport, and as wide as the
 * owning `.git-file-review` so its container-query tiers still apply.
 */
export function useReviewToolbarPopover(open: boolean, anchorRef: RefObject<HTMLElement | null>, popoverRef: RefObject<HTMLElement | null>, align: 'start' | 'end' = 'end') {
    const [position, setPosition] = useState({ width: 0, left: 0, top: 0 });
    useLayoutEffect(() => {
        if (!open) return;
        const review = anchorRef.current?.closest('.git-file-review');
        const update = () => {
            const anchor = anchorRef.current?.getBoundingClientRect();
            const popover = popoverRef.current?.getBoundingClientRect();
            if (!anchor || !popover) return;
            setPosition({
                width: review?.getBoundingClientRect().width ?? 0,
                left: Math.max(8, Math.min(align === 'start' ? anchor.left : anchor.right - popover.width, window.innerWidth - popover.width - 8)),
                top: Math.max(8, Math.min(anchor.bottom + 4, window.innerHeight - popover.height - 8)),
            });
        };
        update();
        const observer = new ResizeObserver(update);
        if (review) observer.observe(review);
        if (popoverRef.current) observer.observe(popoverRef.current);
        window.addEventListener('resize', update);
        window.addEventListener('scroll', update, true);
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', update);
            window.removeEventListener('scroll', update, true);
        };
    }, [open]);
    return position;
}
