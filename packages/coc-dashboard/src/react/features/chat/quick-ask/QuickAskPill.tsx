/**
 * QuickAskPill — floating "✨ Ask AI" pill shown just above a text selection inside an assistant turn.
 *
 * Actions sit in one rounded container, split by thin dividers, in this order: "↩ Reply" (`onReply`), "✨ Ask AI"
 * (`onAsk`), "📎 Attach" (`onAttach`) and a mic (`onReplyByVoice`, only when voice dictation is enabled). Each action
 * renders only when its handler is supplied.
 */

import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import { clampToViewport } from '../../../tasks/comments/viewportUtils';
import { useVoiceDictationEnabled } from '../../../hooks/feature-flags/useVoiceDictationEnabled';
import { tr } from '../../../../i18n';

export interface QuickAskPillProps {
    /** Viewport rect of the selection. */
    rect: { top: number; left: number; bottom: number; right: number };
    /** Fire the lookup. Omit to hide "Ask AI" (side-notes disabled). */
    onAsk?: () => void;
    /** Open the inline reply box for the selection. */
    onReply?: () => void;
    /** Open the inline reply box and start voice dictation. */
    onReplyByVoice?: () => void;
    /** Dismiss without asking. */
    onDismiss: () => void;
    /** Attach the selection as chat context. Omit to render the Ask-AI-only pill. */
    onAttach?: () => void;
}

/** Rough per-action widths, used for placement until the pill is measured. */
const ACTION_WIDTH = { reply: 72, ask: 92, attach: 88, mic: 32 };
const PILL_HEIGHT = 28;
const GAP = 8;

export function QuickAskPill({ rect, onAsk, onDismiss, onAttach, onReply, onReplyByVoice }: QuickAskPillProps) {
    const ref = useRef<HTMLDivElement>(null);
    const voiceEnabled = useVoiceDictationEnabled();
    const showMic = !!onReplyByVoice && voiceEnabled;
    const estimated = (onReply ? ACTION_WIDTH.reply : 0) + (onAsk ? ACTION_WIDTH.ask : 0)
        + (onAttach ? ACTION_WIDTH.attach : 0) + (showMic ? ACTION_WIDTH.mic : 0);
    const [measured, setMeasured] = useState<number | null>(null);
    const PILL_WIDTH = measured ?? estimated;
    const [mounted, setMounted] = useState(false);
    useLayoutEffect(() => {
        const w = ref.current?.offsetWidth;
        if (w && w !== measured) setMeasured(w);
    });

    // Prefer above the selection; clampToViewport nudges it back on-screen.
    const desired = { top: rect.top - PILL_HEIGHT - GAP, left: rect.left };
    const [pos, setPos] = useState(() => clampToViewport(desired, PILL_WIDTH, PILL_HEIGHT));

    useEffect(() => {
        setPos(clampToViewport({ top: rect.top - PILL_HEIGHT - GAP, left: rect.left }, PILL_WIDTH, PILL_HEIGHT));
    }, [rect.top, rect.left, PILL_WIDTH]);

    useEffect(() => {
        const id = requestAnimationFrame(() => setMounted(true));
        return () => cancelAnimationFrame(id);
    }, []);

    // Dismiss on Escape.
    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {onDismiss();}
        };
        document.addEventListener('keydown', handler);
        return () => document.removeEventListener('keydown', handler);
    }, [onDismiss]);

    // Every action's mousedown is preventDefault-ed: the handlers read the live
    // selection, which a default mousedown would collapse.
    const actions: Array<{ key: string; node: React.ReactNode }> = [];
    if (onReply) {
        actions.push({ key: 'reply', node: (
            <button
                type="button"
                data-testid="quick-reply-pill"
                onMouseDown={e => e.preventDefault()}
                onClick={onReply}
                className="inline-flex items-center gap-1 px-2.5 h-full text-[#e0e0e0] hover:bg-[#2d2d2e]"
                title={tr('chat.replyToTheSelectedText')}
            >
                <span aria-hidden="true">↩</span>
                <span>{tr('chat.reply')}</span>
            </button>
        ) });
    }
    if (onAsk) {
        actions.push({ key: 'ask', node: (
            <button
                type="button"
                data-testid="quick-ask-pill"
                onMouseDown={e => e.preventDefault()}
                onClick={onAsk}
                className="inline-flex items-center gap-1 px-2.5 h-full text-[#8577f5] hover:bg-[#2d2d2e]"
                title={tr('chat.askAiAboutTheSelectedText')}
            >
                <span aria-hidden="true">✨</span>
                <span>{tr('chat.askAi')}</span>
            </button>
        ) });
    }
    if (onAttach) {
        actions.push({ key: 'attach', node: (
            <button
                type="button"
                data-testid="quick-ask-attach-pill"
                onMouseDown={e => e.preventDefault()}
                onClick={onAttach}
                className="inline-flex items-center gap-1 px-2.5 h-full text-[#4ec9b0] hover:bg-[#2d2d2e]"
                title={tr('chat.attachSelectionAsContext')}
            >
                <span aria-hidden="true">📎</span>
                <span>{tr('chat.attach')}</span>
            </button>
        ) });
    }
    if (showMic) {
        actions.push({ key: 'mic', node: (
            <button
                type="button"
                data-testid="quick-reply-voice-pill"
                onMouseDown={e => e.preventDefault()}
                onClick={onReplyByVoice}
                className="inline-flex items-center justify-center w-8 h-full text-[#b0b0b0] hover:bg-[#2d2d2e] hover:text-[#e0e0e0]"
                title={tr('chat.replyByVoice')}
                aria-label={tr('chat.replyByVoice')}
            >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" stroke="currentColor" strokeWidth="1.3" />
                    <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                </svg>
            </button>
        ) });
    }

    return ReactDOM.createPortal(
        <div
            ref={ref}
            data-testid="quick-ask-pill-container"
            className="fixed z-[10004] inline-flex items-center h-7 rounded-full bg-[#252526] border border-[#3c3c3c] shadow-xl text-[12px] font-medium transition-all duration-150 ease-out overflow-hidden"
            style={{
                top: pos.top,
                left: pos.left,
                opacity: mounted ? 1 : 0,
                transform: mounted ? 'scale(1)' : 'scale(0.9)',
            }}
        >
            {actions.map((action, i) => (
                <Fragment key={action.key}>
                    {i > 0 && <span className="w-px h-4 bg-[#3c3c3c]" aria-hidden="true" />}
                    {action.node}
                </Fragment>
            ))}
        </div>,
        document.body,
    );
}
