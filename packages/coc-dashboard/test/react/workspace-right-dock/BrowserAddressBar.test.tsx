// @vitest-environment jsdom
import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserAddressBar } from '../../../src/react/features/repo-detail/unified-right-panel/BrowserAddressBar';
import type { BrowserHistoryResult, BrowserHistorySuggestion, DesktopBrowserHistory } from '../../../src/react/shared/file-path/browser-bridge';

afterEach(cleanup);
const entry = (url: string, title = 'Page', completion: string | null = null): BrowserHistorySuggestion => ({
    url, title, completion, lastVisited: 1000, visitCount: 2,
});
const reply = (entries: BrowserHistorySuggestion[]): BrowserHistoryResult<BrowserHistorySuggestion> => ({
    ok: true, entries, total: entries.length, recording: true, storageError: null,
});
function setup({ entries = [], url, history: supplied }: {
    entries?: BrowserHistorySuggestion[]; url?: string; history?: DesktopBrowserHistory;
} = {}) {
    const listeners = new Set<() => void>();
    const history: DesktopBrowserHistory = supplied ?? {
        suggest: vi.fn(async () => reply(entries)), query: vi.fn(), delete: vi.fn(), clear: vi.fn(), setRecording: vi.fn(),
        onChanged: callback => { listeners.add(callback); return () => { listeners.delete(callback); }; },
    };
    const props = { inputRef: createRef<HTMLInputElement>(), url, history, enabled: true, ownerKey: 'workspace-a:view-a',
        invalid: false, onEdit: vi.fn(), onOpen: vi.fn() };
    const view = render(<BrowserAddressBar {...props} />);
    return { ...view, props, history, listeners, input: screen.getByLabelText('Address') as HTMLInputElement };
}
function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

describe('desktop address history', () => {
    it.each(['', '   ', '\t '])('keeps blank focus, pointer, keyboard and history updates private for %j', async value => {
        const { input, history, listeners, props } = setup({ url: value, entries: [entry('https://example.test/', 'Example', 'example.test/')] });
        await userEvent.click(input);
        await userEvent.keyboard('{ArrowDown}{ArrowUp}{Home}{End}{ArrowLeft}{ArrowRight}{Escape}{Backspace}{Delete}');
        act(() => listeners.forEach(fn => fn()));
        act(() => input.blur());
        act(() => input.focus());
        expect(history.suggest).not.toHaveBeenCalled();
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(screen.queryByRole('option')).toBeNull();
        expect(input.value.trim()).toBe('');
        expect(input).toHaveAttribute('aria-expanded', 'false');
        expect(input).not.toHaveAttribute('aria-activedescendant');
        await userEvent.keyboard('{Enter}');
        expect(props.onOpen).toHaveBeenCalledWith(input.value);
        expect(props.onOpen).not.toHaveBeenCalledWith('https://example.test/');
    });

    describe('current-page address copy', () => {
        const url = 'https://example.test/Case?one=1&two="quoted"#Part';
        function copy(input: HTMLInputElement, setData = vi.fn()) {
            const event = new Event('copy', { bubbles: true, cancelable: true });
            Object.defineProperty(event, 'clipboardData', { value: { setData } });
            fireEvent(input, event);
            return { event, setData };
        }
        function current(title = 'Fixture <Page> & "Title"') {
            const view = setup({ url });
            const props = { ...view.props, committedPage: { url, title, revision: 1 }, onCopyError: vi.fn(), onMenuError: vi.fn() };
            view.rerender(<BrowserAddressBar {...props} />);
            act(() => view.input.focus());
            view.input.select();
            return { ...view, props };
        }

        it('writes both MIME types only on explicit copy, escaping the title and href', () => {
            const { input } = current();
            const { event, setData } = copy(input);
            expect(event.defaultPrevented).toBe(true);
            expect(setData.mock.calls).toEqual([
                ['text/plain', url],
                ['text/html', '<a href="https://example.test/Case?one=1&amp;two=&quot;quoted&quot;#Part">Fixture &lt;Page&gt; &amp; &quot;Title&quot;</a>'],
            ]);
        });

        it.each(['', ' \t\n '])('uses the URL label for a blank title %j', title => {
            const { input } = current(title);
            const { setData } = copy(input);
            expect(setData).toHaveBeenCalledWith('text/html', `<a href="https://example.test/Case?one=1&amp;two=&quot;quoted&quot;#Part">https://example.test/Case?one=1&amp;two=&quot;quoted&quot;#Part</a>`);
        });

        it.each(['partial', 'caret', 'edited', 'edited-back', 'blank', 'stale', 'missing', 'disabled', 'invalid', 'composition', 'owner', 'file', 'protocol'] as const)(
            'leaves %s copy to the native default', mode => {
                const { input, props, rerender } = current();
                if (mode === 'partial') input.setSelectionRange(1, input.value.length);
                else if (mode === 'caret') input.setSelectionRange(0, 0);
                else if (mode === 'edited' || mode === 'edited-back' || mode === 'blank') {
                    fireEvent.change(input, { target: { value: mode === 'blank' ? '' : 'https://draft.test/' } });
                    if (mode === 'edited-back') fireEvent.change(input, { target: { value: url } });
                    input.select();
                } else if (mode === 'stale') rerender(<BrowserAddressBar {...props} committedPage={{ url: 'https://other.test/', title: 'Other', revision: 1 }} />);
                else if (mode === 'missing') rerender(<BrowserAddressBar {...props} committedPage={undefined} />);
                else if (mode === 'disabled') rerender(<BrowserAddressBar {...props} enabled={false} />);
                else if (mode === 'invalid') rerender(<BrowserAddressBar {...props} invalid />);
                else if (mode === 'composition') fireEvent.compositionStart(input);
                else if (mode === 'owner') rerender(<BrowserAddressBar {...props} ownerKey="workspace-b:view-b" url="https://other.test/" committedPage={undefined} />);
                else if (mode === 'file' || mode === 'protocol') {
                    const unsafe = mode === 'file' ? 'file:///fixture.html' : 'javascript:alert(1)';
                    rerender(<BrowserAddressBar {...props} ownerKey="workspace-b:view-b" url={unsafe} committedPage={{ url: unsafe, title: 'Unsafe', revision: 1 }} />);
                    input.select();
                }
                const { event, setData } = copy(input);
                expect(event.defaultPrevented).toBe(false);
                expect(setData).not.toHaveBeenCalled();
            },
        );

        it('never intercepts cut or a copy event without writable clipboard data', () => {
            const { input } = current();
            const cut = new Event('cut', { bubbles: true, cancelable: true });
            const plainCopy = new Event('copy', { bubbles: true, cancelable: true });
            fireEvent(input, cut);
            fireEvent(input, plainCopy);
            expect(cut.defaultPrevented).toBe(false);
            expect(plainCopy.defaultPrevented).toBe(false);
        });

        it('retains ordinary selection copy and cut through the browser editing default', async () => {
            const user = userEvent.setup();
            const { input } = current();
            input.setSelectionRange(8, 15);
            const copied = await user.copy();
            expect(copied?.getData('text/plain')).toBe(url.slice(8, 15));
            expect(copied?.getData('text/html')).toBe('');
            const cut = await user.cut();
            expect(cut?.getData('text/plain')).toBe(url.slice(8, 15));
            expect(input.value).toBe(url.slice(0, 8) + url.slice(15));
            input.select();
            const draft = await user.copy();
            expect(draft?.getData('text/plain')).toBe(input.value);
            expect(draft?.getData('text/html')).toBe('');
        });

        it('copies both formats through the keyboard copy default with an isolated clipboard stub', async () => {
            const user = userEvent.setup();
            const { input } = current('Fixture');
            input.select();
            const copied = await user.copy();
            expect(copied?.getData('text/plain')).toBe(url);
            expect(copied?.getData('text/html')).toContain('>Fixture</a>');
        });

        it('reports clipboard failure without canceling the default selection copy', () => {
            const { input, props } = current();
            const { event } = copy(input, vi.fn(() => { throw new Error('Fixture unsupported format'); }));
            expect(event.defaultPrevented).toBe(false);
            expect(props.onCopyError).toHaveBeenCalledOnce();
        });

        it('does not turn a highlighted uncommitted history result into a page link, even at the current URL', async () => {
            const view = setup({ url, entries: [entry(url)] });
            view.rerender(<BrowserAddressBar {...view.props} committedPage={{ url, title: 'Fixture', revision: 1 }} />);
            act(() => view.input.focus());
            await screen.findByText('Page');
            view.input.select();
            fireEvent.keyDown(view.input, { key: 'ArrowDown' });
            view.input.select();
            expect(copy(view.input).event.defaultPrevented).toBe(false);
        });

        it('copies only the new owner pair after a tab/workspace switch and live title update', () => {
            const { input, props, rerender } = current();
            const next = { url: 'https://second.test/', title: 'Second page', revision: 1 };
            rerender(<BrowserAddressBar {...props} ownerKey="workspace-b:view-b" url={next.url} committedPage={next} />);
            input.select();
            expect(copy(input).setData.mock.calls).toEqual([
                ['text/plain', next.url], ['text/html', '<a href="https://second.test/">Second page</a>'],
            ]);
            rerender(<BrowserAddressBar {...props} ownerKey="workspace-b:view-b" url={next.url} committedPage={{ ...next, title: 'Updated' }} />);
            expect(copy(input).setData).toHaveBeenCalledWith('text/html', '<a href="https://second.test/">Updated</a>');
        });

        it('keeps a same-URL submission plain until the new document commits, then restores rich copy', () => {
            const { input, props, rerender } = current();
            props.onOpen.mockReturnValue(url);
            fireEvent.change(input, { target: { value: 'https://draft.test/' } });
            fireEvent.change(input, { target: { value: url } });
            fireEvent.submit(input.form!);
            input.select();
            expect(copy(input).event.defaultPrevented).toBe(false);
            rerender(<BrowserAddressBar {...props} committedPage={{ url, title: 'Updated old title', revision: 1 }} />);
            expect(copy(input).event.defaultPrevented).toBe(false);
            rerender(<BrowserAddressBar {...props} committedPage={{ url, title: 'New document', revision: 2 }} />);
            expect(copy(input).setData).toHaveBeenCalledWith('text/html', expect.stringContaining('>New document</a>'));
        });

        it('routes native context menu without writing clipboard or changing the selection', async () => {
            const { input, props, rerender } = current();
            const showAddressMenu = vi.fn(async () => ({ ok: true as const }));
            rerender(<BrowserAddressBar {...props} showAddressMenu={showAddressMenu} />);
            expect(fireEvent.contextMenu(input)).toBe(false);
            expect(showAddressMenu).toHaveBeenCalledWith(true);
            expect([input.selectionStart, input.selectionEnd]).toEqual([0, url.length]);
            input.setSelectionRange(2, 2);
            fireEvent.contextMenu(input);
            expect(showAddressMenu).toHaveBeenLastCalledWith(false);
            showAddressMenu.mockRejectedValueOnce(new Error('Fixture menu unavailable'));
            fireEvent.contextMenu(input);
            await waitFor(() => expect(props.onMenuError).toHaveBeenCalledOnce());
            rerender(<BrowserAddressBar {...props} />);
            expect(fireEvent.contextMenu(input)).toBe(true);
        });
    });

    it('shows nonblank results with accessible, bounded overlay placement and an eight-item limit', async () => {
        const entries = Array.from({ length: 10 }, (_, i) => entry(`https://page${i}.test/`, `Recent ${i}`));
        const { input, history } = setup({ entries, url: 'page' });
        act(() => input.focus());
        await screen.findByText('Recent 0');
        expect(history.suggest).toHaveBeenCalledWith('page');
        const list = screen.getByRole('listbox');
        expect(screen.getAllByRole('option')).toHaveLength(8);
        expect(input).toHaveAttribute('role', 'combobox');
        expect(input).toHaveAttribute('aria-autocomplete', 'both');
        expect(input).toHaveAttribute('aria-controls', list.id);
        expect(input).not.toHaveAttribute('aria-activedescendant');
        expect(list.parentElement!.parentElement).toBe(document.body);
        expect(list.parentElement).toHaveAttribute('data-native-view-overlay');
        expect(list.parentElement).toHaveClass('fixed', 'z-50');
        vi.spyOn(input, 'getBoundingClientRect').mockReturnValue({ left: 50, bottom: 70, width: 300 } as DOMRect);
        fireEvent(window, new Event('resize'));
        expect(list.parentElement!.style.left).toBe('50px');
        expect(list.parentElement!.style.top).toBe('74px');
        expect(list.parentElement!.style.width).toBe('300px');
        expect(Number.parseFloat(list.parentElement!.style.maxHeight)).toBeLessThanOrEqual(window.innerHeight - 78);
    });

    it.each(['', ' \t '])('clears populated suggestions and selection immediately for %j', async value => {
        const { input, history, props } = setup({ entries: [entry('https://example.test/', 'Example', 'example.test/')] });
        await userEvent.type(input, 'ex');
        await waitFor(() => expect(input.value).toBe('example.test/'));
        await userEvent.keyboard('{ArrowDown}');
        expect(input).toHaveAttribute('aria-activedescendant');
        const calls = vi.mocked(history.suggest).mock.calls.length;
        fireEvent.change(input, { target: { value } });
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(input).toHaveAttribute('aria-expanded', 'false');
        expect(input).not.toHaveAttribute('aria-activedescendant');
        await userEvent.keyboard('{ArrowDown}{ArrowUp}{Enter}');
        expect(props.onOpen).toHaveBeenCalledWith(value);
        expect(history.suggest).toHaveBeenCalledTimes(calls);
        expect(input.value).toBe(value);
    });

    it.each(['', '   '])('rejects an in-flight result after clearing to %j, including refocus and invalidations', async value => {
        const { input, history, listeners, props, rerender } = setup();
        const late = deferred<BrowserHistoryResult<BrowserHistorySuggestion>>();
        vi.mocked(history.suggest).mockReturnValueOnce(late.promise);
        fireEvent.change(input, { target: { value: 'ex' } });
        expect(screen.getByRole('listbox')).toHaveAttribute('aria-busy', 'true');
        fireEvent.change(input, { target: { value } });
        expect(screen.queryByRole('listbox')).toBeNull();
        act(() => listeners.forEach(fn => fn()));
        act(() => input.blur());
        act(() => input.focus());
        rerender(<BrowserAddressBar {...props} url="https://updated.test/" />);
        await act(async () => late.resolve(reply([entry('https://example.test/', 'Example', 'example.test/')])));
        expect(history.suggest).toHaveBeenCalledExactlyOnceWith('ex');
        expect(input.value).toBe(value);
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(screen.queryByText('Example')).toBeNull();
        await userEvent.keyboard('{ArrowDown}{ArrowUp}{Enter}');
        expect(props.onOpen).toHaveBeenCalledWith(value);
    });

    it('resumes nonblank suggestions after clearing and keeps blank IME completion private', async () => {
        const { input, history } = setup({ entries: [entry('https://example.test/', 'Example', 'example.test/')] });
        await userEvent.type(input, 'ex');
        await screen.findByText('Example');
        await userEvent.clear(input);
        const calls = vi.mocked(history.suggest).mock.calls.length;
        fireEvent.compositionStart(input);
        fireEvent.change(input, { target: { value: '  ' } });
        fireEvent.compositionEnd(input);
        expect(history.suggest).toHaveBeenCalledTimes(calls);
        expect(screen.queryByRole('listbox')).toBeNull();
        await userEvent.clear(input);
        await userEvent.type(input, 'ex');
        await waitFor(() => expect(input.value).toBe('example.test/'));
        expect(history.suggest).toHaveBeenLastCalledWith('ex');
    });

    it('selects only the appended suffix and accepts the case-preserving stored URL', async () => {
        const target = entry('https://Example.test/Case?Q=Value#Hash', 'Case page', 'Example.test/Case?Q=Value#Hash');
        const { input, history, props } = setup({ entries: [target] });
        expect(screen.queryByRole('listbox')).toBeNull();
        await userEvent.type(input, 'exa');
        await waitFor(() => expect(input.value).toBe('example.test/Case?Q=Value#Hash'));
        expect([input.selectionStart, input.selectionEnd]).toEqual([3, input.value.length]);
        expect(history.suggest).toHaveBeenLastCalledWith('exa');
        expect(input).not.toHaveAttribute('aria-activedescendant');
        await userEvent.keyboard('{Enter}');
        expect(props.onOpen).toHaveBeenCalledWith(target.url);
        expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('does not preselect a title match; arrows select, Escape restores typed text', async () => {
        const { input, props } = setup({ entries: [entry('https://first.test/', 'Release notes'), entry('https://second.test/', 'Release tasks')] });
        await userEvent.type(input, 'release');
        await screen.findByText('Release notes');
        expect(input.value).toBe('release');
        expect(input).not.toHaveAttribute('aria-activedescendant');
        await userEvent.keyboard('{ArrowUp}');
        expect(input.value).toBe('https://second.test/');
        expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
        expect(input).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[1].id);
        await userEvent.keyboard('{ArrowDown}');
        expect(input.value).toBe('https://first.test/');
        await userEvent.keyboard('{Escape}');
        expect(input.value).toBe('release');
        expect(screen.queryByRole('listbox')).toBeNull();
        await userEvent.keyboard('{Enter}');
        expect(props.onOpen).toHaveBeenCalledWith('release');
    });

    it('opens highlighted and clicked results while retaining input focus', async () => {
        const { input, props } = setup({ entries: [entry('https://first.test/', 'First'), entry('https://second.test/', 'Second')] });
        await userEvent.type(input, 'f');
        await screen.findByText('First');
        await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
        expect(props.onOpen).toHaveBeenLastCalledWith('https://second.test/');
        act(() => input.blur());
        act(() => input.focus());
        await userEvent.click(await screen.findByText('First'));
        expect(props.onOpen).toHaveBeenLastCalledWith('https://first.test/');
        expect(input).toHaveFocus();
        expect(screen.queryByRole('listbox')).toBeNull();
    });

    it.each(['Backspace', 'Delete'])('removes the selected suffix with %s without restoring it', async key => {
        const { input, props } = setup({ entries: [entry('https://example.test/Case', 'Example', 'example.test/Case')] });
        await userEvent.type(input, 'ex');
        await waitFor(() => expect(input.selectionStart).toBe(2));
        await userEvent.keyboard(`{${key}}`);
        await screen.findByText('Example');
        expect(input.value).toBe('ex');
        expect([input.selectionStart, input.selectionEnd]).toEqual([2, 2]);
        await userEvent.keyboard('{Enter}');
        expect(props.onOpen).toHaveBeenCalledWith('ex');
    });

    it('Escape removes inline completion and rejects its pending replacement', async () => {
        const { input } = setup({ entries: [entry('https://example.test/', 'Example', 'example.test/')] });
        await userEvent.type(input, 'ex');
        await waitFor(() => expect(input.value).toBe('example.test/'));
        await userEvent.keyboard('{Escape}');
        expect(input.value).toBe('ex');
        expect(input).toHaveAttribute('aria-expanded', 'false');
    });

    it('keeps paste and mid-string caret editing free of automatic suffix selection', async () => {
        const { input, history } = setup({ entries: [entry('https://example.test/path', 'Example', 'example.test/path')] });
        expect(screen.queryByRole('listbox')).toBeNull();
        await userEvent.paste('ex');
        await waitFor(() => expect(history.suggest).toHaveBeenLastCalledWith('ex'));
        expect(input.value).toBe('ex');
        input.setSelectionRange(1, 1);
        fireEvent.keyDown(input, { key: 'a' });
        fireEvent.change(input, { target: { value: 'eax', selectionStart: 2, selectionEnd: 2 } });
        await waitFor(() => expect(history.suggest).toHaveBeenLastCalledWith('eax'));
        expect(input.value).toBe('eax');
    });

    it('caret movement accepts completed text as an ordinary value', async () => {
        const target = entry('https://example.test/Case', 'Example', 'example.test/Case');
        const { input, props } = setup({ entries: [target] });
        await userEvent.type(input, 'ex');
        await waitFor(() => expect(input.value).toBe(target.completion));
        await userEvent.keyboard('{ArrowLeft}{Enter}');
        expect(props.onOpen).toHaveBeenCalledWith(target.completion);
    });

    it('does not query or navigate during IME composition, then queries without completing', async () => {
        const { input, history, props } = setup({ entries: [entry('https://example.test/', 'Example', 'example.test/')] });
        expect(screen.queryByRole('listbox')).toBeNull();
        const calls = vi.mocked(history.suggest).mock.calls.length;
        fireEvent.compositionStart(input);
        fireEvent.change(input, { target: { value: 'ex' } });
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
        expect(props.onOpen).not.toHaveBeenCalled();
        expect(history.suggest).toHaveBeenCalledTimes(calls);
        expect(screen.queryByRole('listbox')).toBeNull();
        fireEvent.compositionEnd(input);
        await waitFor(() => expect(history.suggest).toHaveBeenLastCalledWith('ex'));
        expect(input.value).toBe('ex');
    });

    it('rejects stale queries, including late tab/owner replies', async () => {
        const { input, history, rerender, props } = setup();
        expect(screen.queryByRole('listbox')).toBeNull();
        const old = deferred<BrowserHistoryResult<BrowserHistorySuggestion>>();
        const newer = deferred<BrowserHistoryResult<BrowserHistorySuggestion>>();
        vi.mocked(history.suggest).mockReturnValueOnce(old.promise).mockReturnValueOnce(newer.promise);
        fireEvent.change(input, { target: { value: 'old' } });
        fireEvent.change(input, { target: { value: 'new' } });
        await act(async () => newer.resolve(reply([entry('https://new.test/', 'New')])));
        await act(async () => old.resolve(reply([entry('https://old.test/', 'Old')])));
        expect(screen.getByText('New')).toBeTruthy();
        expect(screen.queryByText('Old')).toBeNull();
        const late = deferred<BrowserHistoryResult<BrowserHistorySuggestion>>();
        vi.mocked(history.suggest).mockReturnValueOnce(late.promise);
        fireEvent.change(input, { target: { value: 'late' } });
        rerender(<BrowserAddressBar {...props} ownerKey="workspace-b:view-b" url="https://other.test/" />);
        await act(async () => late.resolve(reply([entry('https://late.test/', 'Late', 'late.test/')])));
        expect(input.value).toBe('https://other.test/');
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(props.onOpen).not.toHaveBeenCalled();
    });

    it.each(['blur', 'hide', 'unmount'] as const)('dismisses on %s and ignores late replies', async action => {
        const { input, history, props, rerender, unmount, listeners } = setup();
        expect(screen.queryByRole('listbox')).toBeNull();
        const late = deferred<BrowserHistoryResult<BrowserHistorySuggestion>>();
        vi.mocked(history.suggest).mockReturnValueOnce(late.promise);
        fireEvent.change(input, { target: { value: 'ex' } });
        if (action === 'blur') fireEvent.blur(input);
        else if (action === 'hide') rerender(<BrowserAddressBar {...props} enabled={false} />);
        else { unmount(); expect(listeners.size).toBe(0); }
        await act(async () => late.resolve(reply([entry('https://example.test/', 'Example', 'example.test/')])));
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(input.value).not.toBe('example.test/');
    });

    it('refreshes cross-window mutations and removes a deleted inline target', async () => {
        const { input, history, listeners } = setup({ entries: [entry('https://example.test/', 'Example', 'example.test/')] });
        await userEvent.type(input, 'ex');
        await waitFor(() => expect(input.value).toBe('example.test/'));
        vi.mocked(history.suggest).mockResolvedValue(reply([]));
        act(() => listeners.forEach(fn => fn()));
        await screen.findByText('No history matches.');
        expect(input.value).toBe('ex');
        expect(screen.queryByText('Example')).toBeNull();
    });

    it.each(['failure', 'throw', 'storage'] as const)('shows %s errors while manual entry works', async mode => {
        const { input, history, props } = setup();
        expect(screen.queryByRole('listbox')).toBeNull();
        const suggest = vi.mocked(history.suggest);
        if (mode === 'throw') suggest.mockRejectedValue(new Error('transport'));
        else if (mode === 'failure') suggest.mockResolvedValue({ ok: false, reason: 'storage-failed', message: 'Cannot read history' });
        else suggest.mockResolvedValue({ ...reply([]), storageError: 'Cannot save history' } as BrowserHistoryResult<BrowserHistorySuggestion>);
        await userEvent.type(input, 'https://manual.test/');
        await screen.findByText(mode === 'throw' ? 'History unavailable. You can still enter a URL.' : mode === 'failure' ? 'Cannot read history' : 'Cannot save history');
        await userEvent.keyboard('{Enter}');
        expect(props.onOpen).toHaveBeenCalledWith('https://manual.test/');
    });

    it('shows loading and suppresses history UI on older hosts', async () => {
        const { props, rerender, history, input } = setup();
        expect(screen.queryByRole('listbox')).toBeNull();
        vi.mocked(history.suggest).mockReturnValue(new Promise(() => {}));
        fireEvent.change(input, { target: { value: 'pending' } });
        expect(screen.getByText('Loading history…')).toBeTruthy();
        expect(screen.getByRole('listbox')).toHaveAttribute('aria-busy', 'true');
        rerender(<BrowserAddressBar {...props} history={undefined} />);
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(input).not.toHaveAttribute('role');
        await userEvent.keyboard('{Enter}');
        expect(props.onOpen).toHaveBeenCalledWith('pending');
    });
});

describe('local page suggestions', () => {
    const rows = [
        { group: 'Repositories', title: 'tiptap-kit', detail: 'repos/tiptap-kit', url: 'coc://git/member/tiptap-kit/branch-range' },
        { group: 'Views', title: 'Branch changes', detail: '2 commits vs main', url: 'coc://git/branch-range' },
        { group: 'Commits', title: 'Fix login', detail: 'a1b2c3d', url: 'coc://git/a1b2c3d4' },
    ];
    function setupLocal() {
        const localSuggest = vi.fn((query: string) => rows.filter(row => !query || row.title.toLowerCase().includes(query.toLowerCase())));
        const props = { inputRef: createRef<HTMLInputElement>(), url: 'coc://git/branch-range', localSuggest, enabled: true,
            ownerKey: 'workspace-a:view-a', invalid: false, onEdit: vi.fn(), onOpen: vi.fn() };
        render(<BrowserAddressBar {...props} />);
        return { props, localSuggest, input: screen.getByLabelText('Address') as HTMLInputElement };
    }

    it('lists every suggestion under group headers on focus, without browser history', async () => {
        const { input, localSuggest } = setupLocal();
        await userEvent.click(input);
        expect(localSuggest).toHaveBeenLastCalledWith('');
        expect(screen.getByRole('listbox', { name: 'Address suggestions' })).toBeTruthy();
        expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
            'tiptap-kitrepos/tiptap-kit', 'Branch changes2 commits vs main', 'Fix logina1b2c3d',
        ]);
        expect(screen.getByText('Repositories')).toBeTruthy();
        expect(screen.getByText('Commits')).toBeTruthy();
        expect(input).toHaveAttribute('aria-expanded', 'true');
    });

    it('filters as you type and opens the highlighted row with Enter', async () => {
        const { input, props } = setupLocal();
        await userEvent.click(input);
        await userEvent.clear(input);
        await userEvent.type(input, 'login');
        expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Fix logina1b2c3d']);
        await userEvent.keyboard('{ArrowDown}{Enter}');
        expect(props.onOpen).toHaveBeenCalledWith('coc://git/a1b2c3d4');
    });

    it('a click opens the row; no match says so', async () => {
        const { input, props } = setupLocal();
        await userEvent.click(input);
        await userEvent.click(screen.getByText('tiptap-kit'));
        expect(props.onOpen).toHaveBeenCalledWith('coc://git/member/tiptap-kit/branch-range');
        await userEvent.click(input);
        await userEvent.clear(input);
        await userEvent.type(input, 'zzz');
        expect(screen.getByText('No matches.')).toBeTruthy();
    });
});
