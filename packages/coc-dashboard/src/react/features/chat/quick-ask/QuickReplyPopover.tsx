/**
 * QuickReplyPopover — the "Write a reply" box opened from the selection pill's
 * Reply action. It quotes the selection above a small auto-growing textarea:
 * Enter sends, Shift+Enter adds a line, Escape closes. The reply is sent as a
 * normal message into the current chat (see `formatQuotedReply`).
 *
 * The mic uses the composer's voice dictation and only renders when the
 * `voice.enabled` admin setting is on. `autoDictate` starts recording on open
 * (the pill's mic action).
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import { clampToViewport } from '../../../tasks/comments/viewportUtils';
import { VoiceDictationButton } from '../voice/VoiceDictationButton';
import { useDictationDraft } from '../voice/useDictationDraft';

export interface QuickReplyPopoverProps {
    /** Viewport rect of the selection. */
    rect: { top: number; left: number; bottom: number; right: number };
    /** The selected text, shown as the quote. */
    quote: string;
    /** Send the reply (non-empty, untrimmed). */
    onSend: (reply: string) => void;
    onCancel: () => void;
    /** Start voice dictation as soon as the popover opens. */
    autoDictate?: boolean;
}

const WIDTH = 360;
/** Initial height estimate for placement; the real height is measured after mount. */
const EST_HEIGHT = 96;
const GAP = 8;
const MAX_TEXTAREA_PX = 140;

export function QuickReplyPopover({ rect, quote, onSend, onCancel, autoDictate }: QuickReplyPopoverProps) {
    const rootRef = useRef<HTMLDivElement>(null);
    const textRef = useRef<HTMLTextAreaElement>(null);
    const [value, setValue] = useState('');
    const valueRef = useRef(value);
    valueRef.current = value;
    const [mounted, setMounted] = useState(false);
    const [height, setHeight] = useState(EST_HEIGHT);

    // Above the selection like the pill; below it when there's no room above.
    const place = useCallback((h: number) => {
        const above = rect.top - h - GAP;
        const top = above >= GAP ? above : rect.bottom + GAP;
        return clampToViewport({ top, left: rect.left }, WIDTH, h);
    }, [rect.top, rect.bottom, rect.left]);
    const pos = place(height);

    useLayoutEffect(() => {
        const h = rootRef.current?.offsetHeight;
        if (h && h !== height) setHeight(h);
    });

    useEffect(() => {
        const id = requestAnimationFrame(() => {
            setMounted(true);
            textRef.current?.focus();
        });
        return () => cancelAnimationFrame(id);
    }, []);

    // Grow the textarea with its content, up to a cap.
    useLayoutEffect(() => {
        const el = textRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_PX)}px`;
    }, [value]);

    const dictation = useDictationDraft(() => valueRef.current, setValue);

    const send = () => {
        if (!value.trim()) return;
        onSend(value);
    };

    return ReactDOM.createPortal(
        <div
            ref={rootRef}
            role="dialog"
            aria-label="Reply to selection"
            data-testid="quick-reply-popover"
            // Keep this pointer-down from counting as an outside click.
            onMouseDown={e => e.stopPropagation()}
            className="fixed z-[10004] flex flex-col gap-2 px-3 py-2.5 rounded-xl border shadow-xl bg-white border-[#e0e0e0] dark:bg-[#252526] dark:border-[#3c3c3c]"
            style={{
                top: pos.top,
                left: pos.left,
                width: WIDTH,
                opacity: mounted ? 1 : 0,
                transform: mounted ? 'scale(1)' : 'scale(0.97)',
                transition: 'opacity 150ms ease-out, transform 150ms ease-out',
            }}
        >
            <blockquote
                data-testid="quick-reply-quote"
                className="m-0 pl-2.5 border-l-2 border-[#d0d0d0] dark:border-[#555] text-[12.5px] leading-snug text-[#6b6b6b] dark:text-[#9d9d9d] line-clamp-3 whitespace-pre-wrap break-words"
                title={quote}
            >
                {quote}
            </blockquote>
            <div className="flex items-end gap-1">
                <textarea
                    ref={textRef}
                    rows={1}
                    value={value}
                    onChange={e => setValue(e.target.value)}
                    onKeyDown={e => {
                        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            send();
                        } else if (e.key === 'Escape') {
                            e.preventDefault();
                            onCancel();
                        }
                    }}
                    placeholder="Write a reply"
                    aria-label="Write a reply"
                    data-testid="quick-reply-input"
                    className="flex-1 min-w-0 resize-none bg-transparent outline-none text-[13px] leading-5 py-0.5 text-[#1e1e1e] dark:text-[#cccccc] placeholder:text-[#9a9a9a] dark:placeholder:text-[#6b6b6b]"
                />
                <VoiceDictationButton
                    testIdPrefix="quick-reply"
                    autoStart={autoDictate}
                    onTranscript={dictation.onTranscript}
                    onPartial={dictation.onPartial}
                    getContext={dictation.getContext}
                    getChatContext={dictation.getChatContext}
                    onFinal={dictation.onFinal}
                    onActiveChange={dictation.onActiveChange}
                    className="w-6 h-6 rounded-full"
                />
                <button
                    type="button"
                    data-testid="quick-reply-send"
                    onMouseDown={e => e.preventDefault()}
                    onClick={send}
                    disabled={!value.trim()}
                    className="shrink-0 inline-flex items-center justify-center w-6 h-6 rounded-full text-[#5a5a5a] dark:text-[#999] hover:bg-[#f3f3f3] dark:hover:bg-[#2d2d2e] disabled:opacity-40 disabled:hover:bg-transparent transition-colors"
                    title="Send reply (Enter)"
                    aria-label="Send reply"
                >
                    ↵
                </button>
            </div>
        </div>,
        document.body,
    );
}
