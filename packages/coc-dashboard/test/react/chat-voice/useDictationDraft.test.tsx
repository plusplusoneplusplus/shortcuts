import React from 'react';
import { describe, it, expect } from 'vitest';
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
});
