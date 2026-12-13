/**
 * useDictationDraft — wire live dictation into a composer draft. The live
 * preview of the phrase being spoken sits at the end of the draft and is
 * replaced by each newer preview and finally by the phrase's transcript.
 *
 * While a recording runs, `phantomStart` is where the dictated text begins in
 * the draft, so the composer can paint it in the "phantom" style. `stop()`
 * ends dictation at once (the composer calls it when the message is sent).
 */

import { useCallback, useRef, useState } from 'react';

/** What the composer's mic button registers so the composer can end dictation. */
export interface DictationControl {
    /** End the recording now and drop phrases not yet in the draft. */
    cancel: () => void;
}
import { replaceLiveText } from './live-dictation';

/** The empty composer's placeholder while dictation runs. */
export const LISTENING_PLACEHOLDER = 'Listening…';

export function useDictationDraft(getDraft: () => string, setDraft: (next: string) => void) {
    const suffixRef = useRef('');
    const getRef = useRef(getDraft);
    getRef.current = getDraft;
    const setRef = useRef(setDraft);
    setRef.current = setDraft;
    /** The draft as read before our last write, and what we wrote. */
    const lastRef = useRef<{ read: string; wrote: string } | null>(null);

    /** The current draft; our own last write when the composer has not re-rendered since. */
    const current = useCallback(() => {
        const read = getRef.current();
        const last = lastRef.current;
        return last && read === last.read ? last.wrote : read;
    }, []);

    const write = useCallback((before: string, next: string) => {
        lastRef.current = { read: getRef.current(), wrote: next };
        if (next !== before) setRef.current(next);
    }, []);

    const [phantomStart, setPhantomStart] = useState<number | null>(null);
    const controlRef = useRef<DictationControl | null>(null);

    /** The mic button reports when dictation starts and ends. */
    const onActiveChange = useCallback((active: boolean) => {
        if (active) {
            const draft = current();
            // A separator space is added before the first phrase when needed.
            setPhantomStart(draft.length + (!draft.trim() || /\s$/.test(draft) ? 0 : 1));
        } else {
            setPhantomStart(null);
        }
    }, [current]);

    /** End dictation now, e.g. because the message was sent. */
    const stop = useCallback(() => {
        controlRef.current?.cancel();
        suffixRef.current = '';
        lastRef.current = null;
        setPhantomStart(null);
    }, []);

    const onPartial = useCallback((text: string) => {
        const before = current();
        const { draft, suffix } = replaceLiveText(before, suffixRef.current, text);
        suffixRef.current = suffix;
        write(before, draft);
    }, [current, write]);

    const onTranscript = useCallback((text: string) => {
        const before = current();
        const { draft } = replaceLiveText(before, suffixRef.current, text);
        // Committed text stays: the next phrase is appended after it.
        suffixRef.current = '';
        write(before, draft);
    }, [current, write]);

    return { onPartial, onTranscript, onActiveChange, controlRef, phantomStart, stop };
}
