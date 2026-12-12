import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import { useDictationDraft } from '../../../src/react/features/chat/voice/useDictationDraft';

function setup(initial: string) {
    let api!: ReturnType<typeof useDictationDraft>;
    let setValue!: (v: string) => void;
    let value = initial;
    function Composer() {
        const [draft, setDraft] = React.useState(initial);
        const ref = React.useRef(draft);
        ref.current = draft;
        value = draft;
        setValue = setDraft;
        api = useDictationDraft(() => ref.current, setDraft);
        return null;
    }
    render(<Composer />);
    return { api: () => api, value: () => value, type: (v: string) => act(() => setValue(v)) };
}

describe('useDictationDraft', () => {
    it('replaces the live preview and keeps committed phrases', () => {
        const c = setup('Note:');
        act(() => c.api().onPartial('first'));
        expect(c.value()).toBe('Note: first');
        act(() => c.api().onPartial('first phrase'));
        expect(c.value()).toBe('Note: first phrase');
        act(() => c.api().onTranscript('First phrase.'));
        expect(c.value()).toBe('Note: First phrase.');
        act(() => c.api().onPartial('second'));
        expect(c.value()).toBe('Note: First phrase. second');
        act(() => c.api().onTranscript(''));
        expect(c.value()).toBe('Note: First phrase.');
    });

    it('handles a preview and a commit before the composer re-renders', () => {
        const c = setup('');
        act(() => {
            c.api().onPartial('hel');
            c.api().onTranscript('Hello.');
        });
        expect(c.value()).toBe('Hello.');
    });

    it('appends after text the user typed while dictating', () => {
        const c = setup('');
        act(() => c.api().onPartial('hello'));
        c.type('hello there!');
        act(() => c.api().onTranscript('Hello.'));
        expect(c.value()).toBe('hello there! Hello.');
    });

    it('marks where dictated text starts while dictation runs', () => {
        const c = setup('Note:');
        expect(c.api().phantomStart).toBeNull();
        act(() => c.api().onActiveChange(true));
        // "Note:" plus the separator space the first phrase gets.
        expect(c.api().phantomStart).toBe(6);
        act(() => c.api().onPartial('hello'));
        expect(c.value().slice(c.api().phantomStart!)).toBe('hello');
        act(() => c.api().onActiveChange(false));
        expect(c.api().phantomStart).toBeNull();
    });

    it('stop() cancels the recording and clears the phantom', () => {
        const c = setup('');
        const cancel = vi.fn();
        c.api().controlRef.current = { cancel };
        act(() => c.api().onActiveChange(true));
        act(() => c.api().onPartial('hello'));
        act(() => c.api().stop());
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(c.api().phantomStart).toBeNull();
        // The draft keeps what was shown; the composer sends it.
        expect(c.value()).toBe('hello');
    });
});
