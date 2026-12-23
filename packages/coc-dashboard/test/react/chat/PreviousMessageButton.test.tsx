/** @vitest-environment jsdom */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PreviousMessageButton } from '../../../src/react/features/chat/conversation/PreviousMessageButton';

/** Three messages, starting at 0, 300 and 1000 in the transcript. */
const starts: Record<string, number> = { a: 0, b: 300, c: 1000, older: -200 };
let scrollTo: ReturnType<typeof vi.fn>;

function setup(scrollTop: number, scrolledUp = true) {
    const scrollRef = createRef<HTMLDivElement>();
    const view = (keys: string[], up = scrolledUp) => (
        <>
            <div ref={scrollRef} data-testid="scroller">
                {keys.map(key => <div key={key} data-conversation-section={key} />)}
            </div>
            <PreviousMessageButton scrollRef={scrollRef} scrolledUp={up} firstTurnIndex={keys.length === 3 ? 1 : 0} />
        </>
    );
    const { rerender } = render(view(['a', 'b', 'c']));
    const scroller = scrollRef.current!;
    scroller.scrollTo = scrollTo as unknown as typeof scroller.scrollTo;
    const moveTo = (top: number) => act(() => { scroller.scrollTop = top; fireEvent.scroll(scroller); });
    moveTo(scrollTop);
    return { scroller, moveTo, show: (keys: string[], up?: boolean) => rerender(view(keys, up)) };
}

const button = () => screen.getByTestId('previous-message-btn');
const isShown = () => !button().className.includes('invisible');
const landedOn = () => scrollTo.mock.calls.map(([options]) => options.top);

describe('PreviousMessageButton', () => {
    beforeEach(() => {
        scrollTo = vi.fn();
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
            const key = this.dataset.conversationSection;
            const top = key ? starts[key] - (this.parentElement?.scrollTop ?? 0) : 0;
            return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) };
        });
    });
    afterEach(() => vi.restoreAllMocks());

    it('shows only when scrolled up with a message starting above the view', () => {
        const { moveTo, show } = setup(500);
        expect(isShown()).toBe(true);
        moveTo(0);
        expect(isShown()).toBe(false);
        moveTo(500);
        show(['a', 'b', 'c'], false);
        expect(isShown()).toBe(false);
    });

    it('goes to the start of the message being read, clear of the button', () => {
        setup(500);
        fireEvent.click(button());
        expect(landedOn()).toEqual([300 - 48]);
    });

    it('goes to the message before once the start of this one is in view', () => {
        setup(300 - 48);
        fireEvent.click(button());
        expect(landedOn()).toEqual([0]);
    });

    it('goes one message further back per click while still scrolling', () => {
        const { moveTo } = setup(1200);
        fireEvent.click(button());
        moveTo(1100);
        fireEvent.click(button());
        moveTo(1000);
        fireEvent.click(button());
        expect(landedOn()).toEqual([1000 - 48, 300 - 48, 0]);
    });

    it('starts from the view again once the reader scrolls', () => {
        const { scroller, moveTo } = setup(1200);
        fireEvent.click(button());
        fireEvent.wheel(scroller);
        moveTo(1100);
        fireEvent.click(button());
        expect(landedOn()).toEqual([1000 - 48, 1000 - 48]);
    });

    it('starts from the view again after going to the latest message', () => {
        const { show } = setup(1200);
        fireEvent.click(button());
        show(['a', 'b', 'c'], false);
        show(['a', 'b', 'c'], true);
        fireEvent.click(button());
        expect(landedOn()).toEqual([1000 - 48, 1000 - 48]);
    });

    it('carries on to the same message when older ones go in above', () => {
        const { show } = setup(500);
        fireEvent.click(button());
        show(['older', 'a', 'b', 'c']);
        expect(landedOn()).toEqual([300 - 48, 300 - 48]);
    });
});
