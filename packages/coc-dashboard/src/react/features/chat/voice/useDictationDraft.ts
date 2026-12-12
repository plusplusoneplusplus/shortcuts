/**
 * useDictationDraft — wire live dictation into a composer draft. The live
 * preview of the phrase being spoken sits at the end of the draft and is
 * replaced by each newer preview and finally by the phrase's transcript.
 */

import { useCallback, useRef } from 'react';
import { replaceLiveText } from './live-dictation';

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

    return { onPartial, onTranscript };
}
