import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { cn } from '../../../ui/cn';
import { releaseBottomPin } from '../hooks/useStickToBottom';
import { tr } from '../../../../i18n';

const SECTIONS = '[data-conversation-section]';

/** Where a message's top lands below the top of the view: clear of the button, so it doesn't cover the first line. */
const LANDING_OFFSET = 48;

/** How far a message's top is below the top of the view: negative when it starts above it. */
function topInView(scroller: HTMLElement, section: HTMLElement): number {
    return section.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

/**
 * The nearest message that starts above the view: the one being read when its start is out of sight, otherwise the one
 * before it. While a jump to `from` is under way it is the message before `from`, so quick clicks go back one each.
 */
export function previousMessage(scroller: HTMLElement, from?: HTMLElement | null): HTMLElement | undefined {
    const sections = Array.from(scroller.querySelectorAll<HTMLElement>(SECTIONS));
    const jumpingTo = from ? sections.indexOf(from) : -1;
    if (jumpingTo >= 0) return sections[Math.max(0, jumpingTo - 1)];
    return sections.reverse().find(section => topInView(scroller, section) < -1);
}

/** The "Previous message" pill over the top of a conversation that is scrolled away from its end. */
export function PreviousMessageButton({ scrollRef, scrolledUp, firstTurnIndex }: {
    scrollRef: RefObject<HTMLElement | null>;
    scrolledUp: boolean;
    /** The oldest loaded turn: it changes when a page of older messages goes in above. */
    firstTurnIndex?: number;
}) {
    const [startsAbove, setStartsAbove] = useState(false);
    const jumpingTo = useRef<HTMLElement | null>(null);

    useEffect(() => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        const onScroll = () => {
            const first = scroller.querySelector<HTMLElement>(SECTIONS);
            setStartsAbove(!!first && topInView(scroller, first) < -1);
        };
        const endJump = () => { jumpingTo.current = null; };
        const ends = ['scrollend', 'wheel', 'touchstart', 'pointerdown', 'keydown'];
        onScroll();
        scroller.addEventListener('scroll', onScroll, { passive: true });
        for (const name of ends) scroller.addEventListener(name, endJump, { passive: true });
        return () => {
            scroller.removeEventListener('scroll', onScroll);
            for (const name of ends) scroller.removeEventListener(name, endJump);
        };
    }, [scrollRef]);

    // Back at the latest message, which can be a jump of its own (the ↓ button).
    useEffect(() => {
        if (!scrolledUp) jumpingTo.current = null;
    }, [scrolledUp]);

    const jump = useCallback((section: HTMLElement) => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        jumpingTo.current = section;
        releaseBottomPin(scroller);
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        scroller.scrollTo({
            top: Math.max(0, scroller.scrollTop + topInView(scroller, section) - LANDING_OFFSET),
            behavior: reduced ? 'auto' : 'smooth',
        });
    }, [scrollRef]);

    // Putting the reader's place back after older messages went in stops a jump: carry on to the same message.
    useEffect(() => {
        if (jumpingTo.current?.isConnected) jump(jumpingTo.current);
    }, [firstTurnIndex, jump]);

    const shown = scrolledUp && startsAbove;
    return (
        <button
            type="button"
            data-testid="previous-message-btn"
            className={cn(
                'absolute top-2 left-1/2 -translate-x-1/2 z-10 flex items-center gap-1.5 h-9 sm:h-8 px-3 rounded-full whitespace-nowrap',
                'border border-[#d0d0d0] dark:border-[#3c3c3c] bg-white dark:bg-[#252526] text-xs font-medium text-[#1f2328] dark:text-[#cccccc]',
                'shadow-md hover:bg-[#f3f3f3] dark:hover:bg-[#2d2d2d] transition-opacity',
                !shown && 'invisible pointer-events-none opacity-0',
            )}
            onClick={() => {
                const scroller = scrollRef.current;
                const target = scroller && previousMessage(scroller, jumpingTo.current);
                if (target) jump(target);
            }}
        >
            <svg aria-hidden width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
            </svg>
            {tr('chat.previousMessage')}
        </button>
    );
}
