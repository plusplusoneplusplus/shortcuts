/* @vitest-environment jsdom */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import React, { createRef } from 'react';
import { RichTextInput } from '../../src/react/shared/RichTextInput';
import type { RichTextInputHandle } from '../../src/react/shared/RichTextInput';

afterEach(() => {
    vi.restoreAllMocks();
});

describe('RichTextInput', () => {
    it('renders without crashing', () => {
        render(<RichTextInput onChange={vi.fn()} data-testid="rich" />);
        expect(screen.getByTestId('rich')).toBeDefined();
    });

    it('sets initial value on mount', () => {
        const ref = createRef<RichTextInputHandle>();
        render(<RichTextInput ref={ref} value="hello" onChange={vi.fn()} data-testid="rich" />);
        expect(ref.current!.getValue()).toBe('hello');
    });

    it('calls onChange with innerText on input', () => {
        const ref = createRef<RichTextInputHandle>();
        const onChange = vi.fn();
        render(<RichTextInput ref={ref} onChange={onChange} data-testid="rich" />);
        act(() => {
            ref.current!.setValue('typed text');
        });
        const div = screen.getByTestId('rich');
        fireEvent.input(div);
        expect(onChange).toHaveBeenCalledWith('typed text', expect.any(Number));
    });

    it('disabled renders contentEditable false', () => {
        render(<RichTextInput disabled onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        expect(div.getAttribute('contenteditable')).toBe('false');
    });

    it('disabled applies opacity class', () => {
        render(<RichTextInput disabled onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        expect(div.className).toContain('opacity-60');
    });

    it('enabled renders contentEditable true', () => {
        render(<RichTextInput onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        expect(div.getAttribute('contenteditable')).toBe('true');
    });

    it('paste with images: delegates to onPaste prop and stops', () => {
        const onPaste = vi.fn((e: React.ClipboardEvent) => {
            e.preventDefault();
        });
        render(<RichTextInput onPaste={onPaste} onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        const wasCancelled = !fireEvent.paste(div);
        expect(onPaste).toHaveBeenCalled();
        expect(wasCancelled).toBe(true);
    });

    it('paste without images: always prevents default for plain-text paste', () => {
        const onPaste = vi.fn(); // does NOT call preventDefault
        document.execCommand = vi.fn().mockReturnValue(true);
        render(<RichTextInput onPaste={onPaste} onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        const wasCancelled = !fireEvent.paste(div, {
            clipboardData: { getData: () => 'plain text' },
        });
        expect(onPaste).toHaveBeenCalled();
        // Now always prevented to force plain-text insertion
        expect(wasCancelled).toBe(true);
        expect(document.execCommand).toHaveBeenCalledWith('insertText', false, 'plain text');
    });

    it('imperative getValue and setValue', () => {
        const ref = createRef<RichTextInputHandle>();
        render(<RichTextInput ref={ref} onChange={vi.fn()} data-testid="rich" />);
        act(() => {
            ref.current!.setValue('test');
        });
        expect(ref.current!.getValue()).toBe('test');
    });

    it('imperative focus', () => {
        const ref = createRef<RichTextInputHandle>();
        render(<RichTextInput ref={ref} onChange={vi.fn()} data-testid="rich" />);
        act(() => {
            ref.current!.focus();
        });
        const div = screen.getByTestId('rich');
        expect(document.activeElement).toBe(div);
    });

    it('sets data-placeholder attribute', () => {
        render(<RichTextInput placeholder="Type here..." onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        expect(div.getAttribute('data-placeholder')).toBe('Type here...');
    });

    it.each(['one', 'one\ntwo', 'one\ntwo\nthree'])(
        'hides the placeholder for a restored value: %s',
        (value) => {
            render(<RichTextInput value={value} placeholder="Type here..." onChange={vi.fn()} data-testid="rich" />);
            expect(screen.getByTestId('rich').hasAttribute('data-empty')).toBe(false);
        },
    );

    it.each(['one', 'one\ntwo', 'one\ntwo\nthree'])(
        'hides the placeholder after setValue: %s',
        (value) => {
            const ref = createRef<RichTextInputHandle>();
            render(<RichTextInput ref={ref} placeholder="Type here..." onChange={vi.fn()} data-testid="rich" />);
            const div = screen.getByTestId('rich');
            expect(div.hasAttribute('data-empty')).toBe(true);
            act(() => { ref.current!.setValue(value); });
            expect(div.hasAttribute('data-empty')).toBe(false);
            act(() => { ref.current!.setValue(''); });
            expect(div.hasAttribute('data-empty')).toBe(true);
        },
    );

    it('updates the placeholder synchronously for typing, composition and deletion', () => {
        const onChange = vi.fn();
        render(<RichTextInput placeholder="Type here..." onChange={onChange} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        expect(div.hasAttribute('data-empty')).toBe(true);
        Object.defineProperty(div, 'innerText', { value: 'a', writable: true, configurable: true });
        fireEvent.compositionStart(div);
        fireEvent.input(div, { isComposing: true });
        expect(div.hasAttribute('data-empty')).toBe(false);
        fireEvent.compositionEnd(div);
        div.innerHTML = '<br>';
        div.innerText = '\n';
        fireEvent.input(div);
        expect(div.hasAttribute('data-empty')).toBe(true);
    });

    it('updates the placeholder after inserting pasted text', () => {
        render(<RichTextInput placeholder="Type here..." onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        document.execCommand = vi.fn(() => {
            div.innerText = 'pasted';
            return true;
        });
        fireEvent.paste(div, { clipboardData: { getData: (type: string) => type === 'text/plain' ? 'pasted' : '' } });
        expect(div.hasAttribute('data-empty')).toBe(false);
    });

    it('forwards onKeyDown to the div', () => {
        const onKeyDown = vi.fn();
        render(<RichTextInput onKeyDown={onKeyDown} onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        fireEvent.keyDown(div, { key: 'Enter' });
        expect(onKeyDown).toHaveBeenCalled();
    });

    it('applies custom className', () => {
        render(<RichTextInput className="my-custom" onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        expect(div.className).toContain('my-custom');
    });

    it('strips trailing newlines from onChange (Chromium contentEditable quirk)', () => {
        const ref = createRef<RichTextInputHandle>();
        const onChange = vi.fn();
        render(<RichTextInput ref={ref} onChange={onChange} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        // Simulate Chromium behavior: innerText has trailing \n
        Object.defineProperty(div, 'innerText', { value: '/\n', writable: true, configurable: true });
        fireEvent.input(div);
        expect(onChange).toHaveBeenCalledWith('/', expect.any(Number));
    });

    it('strips multiple trailing newlines from onChange', () => {
        const ref = createRef<RichTextInputHandle>();
        const onChange = vi.fn();
        render(<RichTextInput ref={ref} onChange={onChange} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        Object.defineProperty(div, 'innerText', { value: 'hello\n\n', writable: true, configurable: true });
        fireEvent.input(div);
        expect(onChange).toHaveBeenCalledWith('hello', expect.any(Number));
    });

    it('preserves interior newlines in onChange', () => {
        const ref = createRef<RichTextInputHandle>();
        const onChange = vi.fn();
        render(<RichTextInput ref={ref} onChange={onChange} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        Object.defineProperty(div, 'innerText', { value: 'line1\nline2\n', writable: true, configurable: true });
        fireEvent.input(div);
        expect(onChange).toHaveBeenCalledWith('line1\nline2', expect.any(Number));
    });

    it('passes cursor position as second argument to onChange', () => {
        const onChange = vi.fn();
        render(<RichTextInput onChange={onChange} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        Object.defineProperty(div, 'innerText', { value: 'hello', writable: true, configurable: true });
        fireEvent.input(div);
        // In jsdom, getSelection may return offset 0; in real browsers, actual cursor position
        expect(onChange).toHaveBeenCalledWith('hello', expect.any(Number));
    });

    it('falls back to text.length when getSelection is unavailable', () => {
        const origGetSelection = window.getSelection;
        window.getSelection = () => null as any;
        try {
            const onChange = vi.fn();
            render(<RichTextInput onChange={onChange} data-testid="rich2" />);
            const div = screen.getByTestId('rich2');
            Object.defineProperty(div, 'innerText', { value: '/cmd', writable: true, configurable: true });
            fireEvent.input(div);
            expect(onChange).toHaveBeenCalledWith('/cmd', 4);
        } finally {
            window.getSelection = origGetSelection;
        }
    });

    it('getValue strips trailing newlines', () => {
        const ref = createRef<RichTextInputHandle>();
        render(<RichTextInput ref={ref} onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        Object.defineProperty(div, 'innerText', { value: '/\n', writable: true, configurable: true });
        expect(ref.current!.getValue()).toBe('/');
    });

    it('setValue with cursorPos still sets innerText correctly', () => {
        const ref = createRef<RichTextInputHandle>();
        render(<RichTextInput ref={ref} onChange={vi.fn()} data-testid="rich" />);
        act(() => {
            ref.current!.setValue('/impl ', 6);
        });
        expect(ref.current!.getValue()).toBe('/impl ');
    });

    it('setValue with cursorPos does not throw when getSelection is null', () => {
        const origGetSelection = window.getSelection;
        window.getSelection = () => null as any;
        try {
            const ref = createRef<RichTextInputHandle>();
            render(<RichTextInput ref={ref} onChange={vi.fn()} data-testid="rich-gs-null" />);
            expect(() => {
                act(() => { ref.current!.setValue('/impl ', 6); });
            }).not.toThrow();
            expect(ref.current!.getValue()).toBe('/impl ');
        } finally {
            window.getSelection = origGetSelection;
        }
    });

    it('setValue with cursorPos calls getSelection and addRange', () => {
        const addRange = vi.fn();
        const removeAllRanges = vi.fn();
        const origGetSelection = window.getSelection;
        window.getSelection = () => ({ addRange, removeAllRanges, rangeCount: 0 }) as any;
        try {
            const ref = createRef<RichTextInputHandle>();
            render(<RichTextInput ref={ref} onChange={vi.fn()} data-testid="rich-sel" />);
            act(() => { ref.current!.setValue('/impl ', 6); });
            expect(removeAllRanges).toHaveBeenCalled();
            expect(addRange).toHaveBeenCalled();
        } finally {
            window.getSelection = origGetSelection;
        }
    });

    it('setValue without cursorPos does not call getSelection', () => {
        const getSelectionSpy = vi.spyOn(window, 'getSelection');
        const ref = createRef<RichTextInputHandle>();
        render(<RichTextInput ref={ref} onChange={vi.fn()} data-testid="rich-no-cur" />);
        act(() => { ref.current!.setValue('/impl '); });
        expect(getSelectionSpy).not.toHaveBeenCalled();
    });

    // Rich pastes: the text/html flavor is converted to markdown SOURCE and
    // inserted as plain text — HTML itself never reaches the contentEditable.
    it('paste with meaningful HTML inserts converted markdown text', () => {
        document.execCommand = vi.fn().mockReturnValue(true);
        render(<RichTextInput onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        const wasCancelled = !fireEvent.paste(div, {
            clipboardData: {
                getData: (type: string) => type === 'text/plain'
                    ? 'some bold text'
                    : '<p>some <b>bold</b> text</p>',
            },
        });
        expect(wasCancelled).toBe(true);
        expect(document.execCommand).toHaveBeenCalledWith('insertText', false, 'some **bold** text');
    });

    it('paste with trivial HTML wrapper falls back to the plain-text flavor', () => {
        document.execCommand = vi.fn().mockReturnValue(true);
        render(<RichTextInput onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        fireEvent.paste(div, {
            clipboardData: {
                getData: (type: string) => type === 'text/plain'
                    ? 'just plain text'
                    : '<span style="color:red">just plain text</span>',
            },
        });
        expect(document.execCommand).toHaveBeenCalledWith('insertText', false, 'just plain text');
    });

    it('paste without an HTML flavor uses the plain-text flavor unchanged', () => {
        document.execCommand = vi.fn().mockReturnValue(true);
        render(<RichTextInput onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        fireEvent.paste(div, {
            clipboardData: {
                getData: (type: string) => type === 'text/plain' ? 'plain only' : '',
            },
        });
        expect(document.execCommand).toHaveBeenCalledWith('insertText', false, 'plain only');
    });

    it('paste veto via onPaste preventDefault skips markdown conversion entirely', () => {
        document.execCommand = vi.fn().mockReturnValue(true);
        const onPaste = vi.fn((e: React.ClipboardEvent) => {
            e.preventDefault();
        });
        render(<RichTextInput onPaste={onPaste} onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        fireEvent.paste(div, {
            clipboardData: {
                getData: (type: string) => type === 'text/plain'
                    ? 'some bold text'
                    : '<p>some <b>bold</b> text</p>',
            },
        });
        expect(onPaste).toHaveBeenCalled();
        expect(document.execCommand).not.toHaveBeenCalled();
    });

    it('paste with getData throwing falls back without crashing', () => {
        document.execCommand = vi.fn().mockReturnValue(true);
        render(<RichTextInput onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        expect(() => {
            fireEvent.paste(div, {
                clipboardData: {
                    getData: (type: string) => {
                        if (type === 'text/html') throw new Error('nope');
                        return 'plain fallback';
                    },
                },
            });
        }).not.toThrow();
        expect(document.execCommand).toHaveBeenCalledWith('insertText', false, 'plain fallback');
    });

    it('paste with empty clipboard does not call execCommand', () => {
        document.execCommand = vi.fn().mockReturnValue(true);
        render(<RichTextInput onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        fireEvent.paste(div, {
            clipboardData: { getData: () => '' },
        });
        expect(document.execCommand).not.toHaveBeenCalled();
    });

    it('paste with clipboard data missing getData does not throw or call execCommand', () => {
        document.execCommand = vi.fn().mockReturnValue(true);
        render(<RichTextInput onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');

        expect(() => {
            fireEvent.paste(div, {
                clipboardData: { items: [] },
            });
        }).not.toThrow();
        expect(document.execCommand).not.toHaveBeenCalled();
    });

    it('paste with clipboard data lacking getData does not call execCommand', () => {
        const onPaste = vi.fn();
        document.execCommand = vi.fn().mockReturnValue(true);
        render(<RichTextInput onPaste={onPaste} onChange={vi.fn()} data-testid="rich" />);
        const div = screen.getByTestId('rich');
        const wasCancelled = !fireEvent.paste(div, {
            clipboardData: { items: [] },
        });
        expect(onPaste).toHaveBeenCalled();
        expect(wasCancelled).toBe(true);
        expect(document.execCommand).not.toHaveBeenCalled();
    });

    it('contentEditable div has whitespace-pre-wrap class (browser trailing-space preservation)', () => {
        render(<RichTextInput onChange={vi.fn()} data-testid="rich-ws" />);
        const div = screen.getByTestId('rich-ws');
        expect(div.className).toContain('whitespace-pre-wrap');
    });
});

describe('RichTextInput focus() caret', () => {
    function selectionOffset(div: HTMLElement): number | null {
        const sel = window.getSelection()!;
        if (!sel.rangeCount) return null;
        const range = sel.getRangeAt(0);
        if (!div.contains(range.startContainer)) return null;
        const pre = document.createRange();
        pre.selectNodeContents(div);
        pre.setEnd(range.startContainer, range.startOffset);
        return pre.toString().length;
    }

    function placeCaret(node: Node, offset: number) {
        const range = document.createRange();
        range.setStart(node, offset);
        range.collapse(true);
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
    }

    /** Mimic the user highlighting text in an assistant reply. */
    function selectOutside(): HTMLElement {
        const outside = document.createElement('p');
        outside.textContent = 'assistant reply text';
        document.body.appendChild(outside);
        const range = document.createRange();
        range.selectNodeContents(outside);
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
        return outside;
    }

    /** jsdom has no layout-backed innerText, so build the draft as a real text node. */
    function renderDraft(text: string, props: Partial<React.ComponentProps<typeof RichTextInput>> = {}) {
        const ref = createRef<RichTextInputHandle>();
        render(<RichTextInput ref={ref} onChange={vi.fn()} data-testid="rich" {...props} />);
        const div = screen.getByTestId('rich');
        div.textContent = text;
        return { ref, div, textNode: div.firstChild! };
    }

    afterEach(() => {
        window.getSelection()?.removeAllRanges();
        document.querySelectorAll('p').forEach(p => p.remove());
    });

    it('restores the last caret when the page selection moved outside the editor', () => {
        const { ref, div, textNode } = renderDraft('hello world');
        placeCaret(textNode, 5);
        act(() => { document.dispatchEvent(new Event('selectionchange')); });

        selectOutside();
        act(() => { ref.current!.focus(); });

        expect(document.activeElement).toBe(div);
        expect(selectionOffset(div)).toBe(5);
        expect(div.textContent).toBe('hello world');
    });

    it('remembers the caret on blur too', () => {
        const { ref, div, textNode } = renderDraft('hello world');
        placeCaret(textNode, 3);
        fireEvent.blur(div);

        selectOutside();
        act(() => { ref.current!.focus(); });

        expect(selectionOffset(div)).toBe(3);
    });

    it('places the caret at the end of the draft when no caret was saved', () => {
        const { ref, div } = renderDraft('draft text');

        selectOutside();
        act(() => { ref.current!.focus(); });

        expect(document.activeElement).toBe(div);
        expect(selectionOffset(div)).toBe('draft text'.length);
    });

    it('keeps a caret that is already inside the editor', () => {
        const { ref, div, textNode } = renderDraft('abcdef');
        placeCaret(textNode, 2);

        act(() => { ref.current!.focus(); });

        expect(selectionOffset(div)).toBe(2);
    });

    it('does not take focus or move the page selection when disabled', () => {
        const { ref, div } = renderDraft('draft', { disabled: true });
        const outside = selectOutside();

        act(() => { ref.current!.focus(); });

        expect(document.activeElement).not.toBe(div);
        expect(outside.contains(window.getSelection()!.getRangeAt(0).startContainer)).toBe(true);
    });
});
