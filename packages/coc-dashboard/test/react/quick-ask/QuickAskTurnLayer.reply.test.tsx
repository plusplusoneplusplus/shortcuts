import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';

const { getSelectionMock } = vi.hoisted(() => ({ getSelectionMock: vi.fn() }));

vi.mock('../../../src/react/features/chat/quick-ask/quick-ask-selection', () => ({
    getQuickAskSelection: getSelectionMock,
    deriveContext: () => ({ contextBefore: '', contextAfter: '' }),
    isSelectableText: () => true,
    MIN_SELECTION_CHARS: 2,
    CONTEXT_CHARS: 80,
}));

import { QuickAskTurnLayer } from '../../../src/react/features/chat/quick-ask/QuickAskTurnLayer';
import type { QuickAskSelection } from '../../../src/react/features/chat/quick-ask/types';
import { applyRuntimeConfigPatch } from '../../../src/react/utils/config';

const SELECTION: QuickAskSelection = {
    turnIndex: 3,
    selectedText: 'Two more PRs are in CI.',
    contextBefore: '',
    contextAfter: '',
    rect: { top: 200, left: 120, bottom: 220, right: 260 },
};

type ReplyFn = (selectedText: string, reply: string) => void;

function Harness({ onReply, askEnabled, onAttachContext }: { onReply?: ReplyFn; askEnabled?: boolean; onAttachContext?: () => void }) {
    const ref = useRef<HTMLDivElement>(null);
    return (
        <div>
            <div ref={ref}>Two more PRs are in CI.</div>
            <QuickAskTurnLayer
                containerRef={ref as unknown as React.RefObject<HTMLElement | null>}
                turnIndex={3}
                notes={[]}
                onAsk={() => {}}
                onRetry={() => {}}
                onDelete={() => {}}
                onCopy={() => {}}
                onReply={onReply}
                askEnabled={askEnabled}
                onAttachContext={onAttachContext}
            />
        </div>
    );
}

async function raisePill() {
    fireEvent.mouseUp(document);
    await waitFor(() => expect(screen.getByTestId('quick-ask-pill-container')).toBeInTheDocument());
}

beforeEach(() => {
    (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws' };
    getSelectionMock.mockReset();
    getSelectionMock.mockReturnValue(SELECTION);
});

afterEach(() => {
    applyRuntimeConfigPatch({ voiceDictationEnabled: false });
    vi.restoreAllMocks();
});

describe('QuickAskTurnLayer — ↩ Reply', () => {
    it('shows Reply first in the pill only when onReply is supplied', async () => {
        const { unmount } = render(<Harness />);
        await raisePill();
        expect(screen.queryByTestId('quick-reply-pill')).toBeNull();
        unmount();

        render(<Harness onReply={vi.fn()} onAttachContext={vi.fn()} />);
        await raisePill();
        const buttons = screen.getByTestId('quick-ask-pill-container').querySelectorAll('button');
        expect(Array.from(buttons).map(b => b.dataset.testid)).toEqual(['quick-reply-pill', 'quick-ask-pill', 'quick-ask-attach-pill']);
    });

    it('opens a popover quoting the selection; Enter sends the reply', async () => {
        const onReply = vi.fn();
        render(<Harness onReply={onReply} />);
        await raisePill();
        fireEvent.click(screen.getByTestId('quick-reply-pill'));

        expect(screen.queryByTestId('quick-ask-pill-container')).toBeNull();
        expect(screen.getByTestId('quick-reply-quote')).toHaveTextContent('Two more PRs are in CI.');
        const input = screen.getByTestId('quick-reply-input');
        fireEvent.change(input, { target: { value: 'Which two?' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(onReply).toHaveBeenCalledWith('Two more PRs are in CI.', 'Which two?');
        expect(screen.queryByTestId('quick-reply-popover')).toBeNull();
    });

    it('Shift+Enter and a blank reply do not send; Escape closes', async () => {
        const onReply = vi.fn();
        render(<Harness onReply={onReply} />);
        await raisePill();
        fireEvent.click(screen.getByTestId('quick-reply-pill'));
        const input = screen.getByTestId('quick-reply-input');

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(screen.getByTestId('quick-reply-send')).toBeDisabled();
        fireEvent.change(input, { target: { value: 'line one' } });
        fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
        expect(onReply).not.toHaveBeenCalled();

        fireEvent.keyDown(input, { key: 'Escape' });
        expect(screen.queryByTestId('quick-reply-popover')).toBeNull();
        expect(onReply).not.toHaveBeenCalled();
    });

    it('closes on an outside click, but not on a click inside', async () => {
        render(<Harness onReply={vi.fn()} />);
        await raisePill();
        fireEvent.click(screen.getByTestId('quick-reply-pill'));
        fireEvent.mouseDown(screen.getByTestId('quick-reply-input'));
        expect(screen.getByTestId('quick-reply-popover')).toBeInTheDocument();
        fireEvent.mouseDown(document.body);
        expect(screen.queryByTestId('quick-reply-popover')).toBeNull();
    });

    it('hides Ask AI when side-notes are off but keeps Reply', async () => {
        render(<Harness onReply={vi.fn()} askEnabled={false} />);
        await raisePill();
        expect(screen.getByTestId('quick-reply-pill')).toBeInTheDocument();
        expect(screen.queryByTestId('quick-ask-pill')).toBeNull();
    });

    it('shows the mic only when voice dictation is enabled', async () => {
        applyRuntimeConfigPatch({ voiceDictationEnabled: false });
        const { unmount } = render(<Harness onReply={vi.fn()} />);
        await raisePill();
        expect(screen.queryByTestId('quick-reply-voice-pill')).toBeNull();
        unmount();

        applyRuntimeConfigPatch({ voiceDictationEnabled: true });
        render(<Harness onReply={vi.fn()} />);
        await raisePill();
        expect(screen.getByTestId('quick-reply-voice-pill')).toBeInTheDocument();
    });

    it('the pill mic opens the reply box and starts dictation', async () => {
        applyRuntimeConfigPatch({ voiceDictationEnabled: true });
        const getUserMedia = vi.fn(() => new Promise<MediaStream>(() => {}));
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
        render(<Harness onReply={vi.fn()} />);
        await raisePill();
        fireEvent.click(screen.getByTestId('quick-reply-voice-pill'));

        expect(screen.getByTestId('quick-reply-popover')).toBeInTheDocument();
        expect(screen.getByTestId('quick-reply-voice-btn')).toBeInTheDocument();
        await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    });
});
