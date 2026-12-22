/**
 * useDictationDraft — wire live dictation into a composer draft. The live
 * preview of the phrase being spoken sits at the end of the draft and is
 * replaced by each newer preview and finally by the phrase's transcript.
 *
 * While a recording runs, `phantomStart` is where the dictated text begins in
 * the draft, so the composer can paint it in the "phantom" style. `stop()`
 * ends dictation at once (the composer calls it when the message is sent).
 *
 * `getContext` is the draft before the dictation, sent to the speech engine
 * as context. `onFinal` swaps the recording's phrase-by-phrase text for the
 * whole-recording transcript, unless the user edited the draft meanwhile.
 * Once a recording ended, the server fixes misheard words in its text; the fix
 * is dropped if the draft changed or the message was sent meanwhile.
 * When the message is sent (`stop`), words the user corrected since the last
 * recording are reported so the server can learn them.
 */

import { useCallback, useRef, useState } from 'react';

/** What the composer's mic button registers so the composer can end dictation. */
export interface DictationControl {
    /** End the recording now and drop phrases not yet in the draft. */
    cancel: () => void;
}
import { replaceLiveText } from './live-dictation';
import { fixDictation, recordDictationFix } from './useVoiceDictation';

/** The empty composer's placeholder while dictation runs. */
export const LISTENING_PLACEHOLDER = 'Listening…';

export function useDictationDraft(getDraft: () => string, setDraft: (next: string) => void, getChatContext?: () => string) {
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
    /** Where this recording's text starts in the draft, and the draft after its last phrase. */
    const recordingRef = useRef<{ start: number; committed: string | null } | null>(null);
    /** The draft as the last finished recording left it, to compare with what is sent. */
    const dictatedRef = useRef<string | null>(null);
    const controlRef = useRef<DictationControl | null>(null);

    const getChatContextRef = useRef(getChatContext);
    getChatContextRef.current = getChatContext;

    /** Fix misheard words in the text dictated from `start` on, without holding up the composer. */
    const cleanUp = useCallback(async (start: number, dictated: string) => {
        const base = dictated.slice(0, start);
        const said = dictated.slice(start).trim();
        if (!said) return;
        const context = [getChatContextRef.current?.() ?? '', base].filter(t => t.trim()).join('\n\n');
        const fixed = await fixDictation(said, context);
        // Sent, edited, or dictating again: leave the text alone.
        if (fixed === said || recordingRef.current || dictatedRef.current !== dictated || current() !== dictated) return;
        const { draft } = replaceLiveText(base, '', fixed);
        dictatedRef.current = draft;
        write(dictated, draft);
    }, [current, write]);

    /** The mic button reports when dictation starts and ends. */
    const onActiveChange = useCallback((active: boolean) => {
        if (active) {
            const draft = current();
            recordingRef.current = { start: draft.length, committed: null };
            // A separator space is added before the first phrase when needed.
            setPhantomStart(draft.length + (!draft.trim() || /\s$/.test(draft) ? 0 : 1));
        } else {
            const rec = recordingRef.current;
            recordingRef.current = null;
            setPhantomStart(null);
            if (rec?.committed) {
                dictatedRef.current = rec.committed;
                void cleanUp(rec.start, rec.committed);
            }
        }
    }, [current, cleanUp]);

    /** The draft before this recording's text. */
    const getContext = useCallback(() => {
        const draft = current();
        return draft.slice(0, recordingRef.current?.start ?? draft.length);
    }, [current]);

    /** End dictation now, e.g. because the message was sent. */
    const stop = useCallback(() => {
        const dictated = dictatedRef.current;
        dictatedRef.current = null;
        // Sent while still dictating: the draft is as dictation left it, nothing was corrected.
        if (dictated && !recordingRef.current) {
            const sent = current();
            if (sent.trim() && sent !== dictated) recordDictationFix(dictated, sent);
        }
        controlRef.current?.cancel();
        recordingRef.current = null;
        suffixRef.current = '';
        lastRef.current = null;
        setPhantomStart(null);
    }, [current]);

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
        if (recordingRef.current) recordingRef.current.committed = draft;
    }, [current, write]);

    const onFinal = useCallback((text: string) => {
        const rec = recordingRef.current;
        const before = current();
        // Only when the draft is exactly as the last phrase left it.
        if (!rec || rec.committed === null || before !== rec.committed || suffixRef.current) return;
        const { draft } = replaceLiveText(before.slice(0, rec.start), '', text);
        rec.committed = draft;
        write(before, draft);
    }, [current, write]);

    return { onPartial, onTranscript, onFinal, getContext, getChatContext, onActiveChange, controlRef, phantomStart, stop };
}
