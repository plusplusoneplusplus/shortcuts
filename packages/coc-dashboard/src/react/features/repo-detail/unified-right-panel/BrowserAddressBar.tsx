import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { BrowserHistorySuggestion, BrowserViewState, DesktopBrowserBridge, DesktopBrowserHistory } from '../../../shared/file-path/browser-bridge';
import { escapeHtml } from '../../../utils/format';
import { normalizeBrowserUrl } from './unifiedBrowserTabs';
import { nativeViewAddressField } from './NativeViewTab';
import type { AddressSuggestion } from './gitAddressSuggestions';
import { tr } from '../../../../i18n';

/** A suggestion row: a history entry or a page's own local suggestion. */
type SuggestionRow = Pick<BrowserHistorySuggestion, 'url' | 'title'> & Partial<Pick<BrowserHistorySuggestion, 'completion'> & AddressSuggestion>;

/** Editing stays local; matching, ranking and persistence belong to main. */
export function BrowserAddressBar({ inputRef, url, committedPage, history, localSuggest, enabled, ownerKey, invalid, onEdit, onOpen, onCopyError, showAddressMenu, onMenuError, leading }: {
    inputRef: RefObject<HTMLInputElement>;
    url?: string;
    committedPage?: BrowserViewState['committedPage'];
    history?: DesktopBrowserHistory;
    /** The page's own suggestions (a `coc://git` page's repos, views and commits), in place of browser history. */
    localSuggest?: (query: string) => AddressSuggestion[];
    enabled: boolean;
    ownerKey: string;
    invalid: boolean;
    onEdit(): void;
    onOpen(url: string): string | void;
    onCopyError?(): void;
    showAddressMenu?: DesktopBrowserBridge['showAddressMenu'];
    onMenuError?(): void;
    /** Controls drawn inside the pill before the address, e.g. site information. */
    leading?: ReactNode;
}) {
    const id = useId();
    const [address, setAddress] = useState(url ?? '');
    const [search, setSearch] = useState(url ?? '');
    const typed = useRef(url ?? '');
    const [open, setOpen] = useState(false);
    const [entries, setEntries] = useState<SuggestionRow[]>([]);
    const [selected, setSelected] = useState(-1);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [refresh, setRefresh] = useState(0);
    const completion = useRef<BrowserHistorySuggestion | null>(null);
    const selection = useRef<number | null>(null);
    const suppress = useRef(true);
    const composing = useRef(false);
    const edited = useRef(false);
    const submitted = useRef<{ url: string; page: typeof committedPage }>();
    const revision = useRef(0);
    const currentOwner = useRef(ownerKey);
    currentOwner.current = ownerKey;
    const currentEnabled = useRef(enabled);
    currentEnabled.current = enabled;
    const previousScope = useRef({ ownerKey, enabled });
    const [position, setPosition] = useState({ top: 0, left: 0, width: 0, maxHeight: 0 });
    const suggestive = Boolean(history || localSuggest);
    const editing = open && enabled && suggestive && previousScope.current.ownerKey === ownerKey;
    const shown = editing && (Boolean(localSuggest) || (search.trim().length > 0 && address.trim().length > 0));

    const discardCompletion = () => {
        suppress.current = true;
        completion.current = null;
        selection.current = null;
        setAddress(typed.current);
        setSelected(-1);
    };
    const dismiss = () => {
        revision.current++;
        discardCompletion();
        setOpen(false);
        setEntries([]);
        setLoading(false);
        setError(null);
    };

    useEffect(() => {
        if (previousScope.current.ownerKey === ownerKey && previousScope.current.enabled === enabled) return;
        const ownerChanged = previousScope.current.ownerKey !== ownerKey;
        previousScope.current = { ownerKey, enabled };
        dismiss();
        // Scope changes must not retain the previous tab's draft.
        if (!ownerChanged) return;
        edited.current = false;
        submitted.current = undefined;
        typed.current = url ?? '';
        setAddress(typed.current);
        setSearch(typed.current);
    }, [ownerKey, enabled]);

    useEffect(() => {
        // Live page updates do not replace an address being edited.
        if (document.activeElement === inputRef.current && editing) return;
        edited.current = false;
        typed.current = url ?? '';
        if (!typed.current.trim()) {
            dismiss();
        }
        setAddress(typed.current);
        setSearch(typed.current);
    }, [url, inputRef]);

    useEffect(() => {
        if (!submitted.current || !committedPage || submitted.current.page?.revision === committedPage.revision
            || submitted.current.url !== committedPage.url || address !== committedPage.url
            || url !== committedPage.url) return;
        edited.current = false;
        submitted.current = undefined;
    }, [committedPage, address, url]);

    useEffect(() => history?.onChanged(() => {
        revision.current++;
        discardCompletion();
        setEntries([]);
        setRefresh(value => value + 1);
    }), [history]);

    useEffect(() => {
        if (!shown || !localSuggest || composing.current) return;
        revision.current++;
        setLoading(false);
        setError(null);
        setSelected(-1);
        setEntries(localSuggest(edited.current ? search : ''));
    }, [localSuggest, shown, search, refresh, ownerKey]);

    useEffect(() => {
        if (!shown || !history || localSuggest || composing.current) return;
        const request = ++revision.current;
        const owner = ownerKey;
        const isCurrent = () => request === revision.current && currentOwner.current === owner
            && currentEnabled.current && typed.current.trim().length > 0
            && document.activeElement === inputRef.current;
        setLoading(true);
        setError(null);
        setEntries([]);
        setSelected(-1);
        void history.suggest(search).then(result => {
            if (!isCurrent()) return;
            setLoading(false);
            if (!result.ok) {
                setError(result.message ?? tr('repoDetail.historyUnavailableReason', { reason: result.reason }));
                return;
            }
            const suggestions = result.entries.slice(0, 8);
            setEntries(suggestions);
            setError(result.storageError);
            const first = suggestions[0];
            const input = inputRef.current;
            if (!suppress.current && !composing.current && first?.completion && input
                && search.length > 0 && first.completion.length > search.length
                && first.completion.toLowerCase().startsWith(search.toLowerCase())
                && input.selectionStart === search.length && input.selectionEnd === search.length) {
                completion.current = first;
                selection.current = search.length;
                setAddress(search + first.completion.slice(search.length));
            }
        }).catch(() => {
            if (!isCurrent()) return;
            setLoading(false);
            setError(tr('repoDetail.historyUnavailableYouCanStillEnter'));
        });
        return () => { revision.current++; };
    }, [history, localSuggest, shown, search, refresh, ownerKey, inputRef]);

    useLayoutEffect(() => {
        if (selection.current === null) return;
        inputRef.current?.setSelectionRange(selection.current, address.length);
        selection.current = null;
    }, [address, inputRef]);

    useLayoutEffect(() => {
        if (!shown) return;
        const update = () => {
            const rect = inputRef.current?.getBoundingClientRect();
            if (!rect) return;
            const left = Math.max(4, Math.min(rect.left, window.innerWidth - 4));
            const top = rect.bottom + 4;
            setPosition({ top, left, width: Math.max(0, Math.min(rect.width, window.innerWidth - left - 4)),
                maxHeight: Math.max(0, Math.min(window.innerHeight * 0.4, window.innerHeight - top - 4)) });
        };
        update();
        const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
        if (inputRef.current) resize?.observe(inputRef.current);
        window.addEventListener('resize', update);
        window.addEventListener('scroll', update, true);
        return () => {
            resize?.disconnect();
            window.removeEventListener('resize', update);
            window.removeEventListener('scroll', update, true);
        };
    }, [shown, inputRef]);

    useEffect(() => {
        if (selected >= 0) document.getElementById(`${id}-${selected}`)?.scrollIntoView?.({ block: 'nearest' });
    }, [id, selected]);

    const activate = (value: string) => {
        if (!currentEnabled.current || currentOwner.current !== ownerKey || composing.current) return;
        dismiss();
        edited.current = true;
        typed.current = value;
        setAddress(value);
        setSearch(value);
        const normalized = onOpen(value);
        if (typeof normalized === 'string') {
            submitted.current = { url: normalized, page: committedPage };
            typed.current = normalized;
            setAddress(normalized);
            setSearch(normalized);
        }
    };
    const submitAddress = () => activate(shown && selected >= 0 ? entries[selected].url : completion.current?.url ?? address);

    return <>
        <form
            className={`flex items-center ${nativeViewAddressField} ${leading ? 'pl-0.5' : ''} hover:border-[#c8c8c8] has-[input:focus]:border-[#5b4bdb] has-[input:focus]:ring-1 has-[input:focus]:ring-[#5b4bdb]/30 dark:hover:border-[#4a4a4a] dark:has-[input:focus]:border-[#5b4bdb] ${invalid ? '!border-[#a1260d] dark:!border-[#f48771]' : ''}`}
            onSubmit={event => { event.preventDefault(); submitAddress(); }}
            data-testid="browser-address-pill"
        >
            {leading}
            <input
                ref={inputRef}
                type="text"
                value={address}
                role={suggestive ? 'combobox' : undefined}
                aria-autocomplete={suggestive ? (localSuggest ? 'list' : 'both') : undefined}
                aria-haspopup={suggestive ? 'listbox' : undefined}
                aria-expanded={suggestive ? shown : undefined}
                aria-controls={shown ? id : undefined}
                aria-activedescendant={shown && selected >= 0 ? `${id}-${selected}` : undefined}
                onFocus={() => {
                    if (!enabled || !suggestive) return;
                    suppress.current = true;
                    setOpen(true);
                    setRefresh(value => value + 1);
                }}
                onBlur={dismiss}
                onCopy={event => {
                    const input = event.currentTarget;
                    if (!enabled || invalid || edited.current || composing.current || completion.current || selected >= 0
                        || previousScope.current.ownerKey !== ownerKey || !committedPage
                        || input.value !== url || input.value !== committedPage.url || !input.value.trim()
                        || input.selectionStart !== 0 || input.selectionEnd !== input.value.length
                        || !/^https?:\/\//i.test(committedPage.url) || !normalizeBrowserUrl(committedPage.url).ok
                        || !event.clipboardData?.setData) return;
                    try {
                        event.clipboardData.setData('text/plain', committedPage.url);
                        event.clipboardData.setData('text/html', `<a href="${escapeHtml(committedPage.url)}">${escapeHtml(committedPage.title.trim() ? committedPage.title : committedPage.url)}</a>`);
                        event.preventDefault();
                    } catch {
                        onCopyError?.();
                    }
                }}
                onContextMenu={event => {
                    if (!enabled || !showAddressMenu) return;
                    event.preventDefault();
                    const input = event.currentTarget;
                    input.focus();
                    void showAddressMenu(input.selectionStart !== input.selectionEnd).then(result => {
                        if (!result.ok && currentOwner.current === ownerKey) onMenuError?.();
                    }).catch(() => { if (currentOwner.current === ownerKey) onMenuError?.(); });
                }}
                onChange={event => {
                    edited.current = true;
                    submitted.current = undefined;
                    revision.current++;
                    const input = event.target;
                    const inputType = (event.nativeEvent as InputEvent).inputType;
                    if (inputType) suppress.current = inputType !== 'insertText';
                    typed.current = input.value;
                    completion.current = null;
                    selection.current = null;
                    setAddress(input.value);
                    setSearch(input.value);
                    setEntries([]);
                    setSelected(-1);
                    setLoading(false);
                    setError(null);
                    setOpen(!composing.current);
                    setRefresh(value => value + 1);
                    onEdit();
                }}
                onBeforeInput={event => {
                    const inputType = (event.nativeEvent as InputEvent).inputType;
                    if (inputType) suppress.current = inputType !== 'insertText';
                }}
                onPaste={() => { suppress.current = true; completion.current = null; revision.current++; }}
                onCompositionStart={() => { edited.current = true; submitted.current = undefined; composing.current = true; dismiss(); }}
                onCompositionEnd={event => {
                    composing.current = false;
                    suppress.current = true;
                    typed.current = event.currentTarget.value;
                    setSearch(typed.current);
                    setOpen(true);
                    setRefresh(value => value + 1);
                }}
                onPointerDown={() => {
                    // A click may move the caret within the completed text. Keep that
                    // text as an ordinary editable value rather than reselecting it.
                    suppress.current = true;
                    completion.current = null;
                    typed.current = address;
                    setSearch(address);
                    revision.current++;
                    setRefresh(value => value + 1);
                    if (enabled && suggestive) setOpen(true);
                }}
                onKeyDown={event => {
                    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
                        if (event.key === 'Enter') event.preventDefault();
                        return;
                    }
                    if (event.key === 'Escape' && shown) {
                        event.preventDefault();
                        event.stopPropagation();
                        dismiss();
                    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && shown && entries.length) {
                        event.preventDefault();
                        completion.current = null;
                        suppress.current = true;
                        const next = selected < 0 ? (event.key === 'ArrowDown' ? 0 : entries.length - 1)
                            : (selected + (event.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length;
                        setSelected(next);
                        setAddress(entries[next].url);
                    } else if (event.key === 'Enter') {
                        event.preventDefault();
                        submitAddress();
                    } else if (event.key === 'Backspace' || event.key === 'Delete') {
                        suppress.current = true;
                        completion.current = null;
                        revision.current++;
                    } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
                        suppress.current = true;
                        completion.current = null;
                        typed.current = address;
                        setSearch(address);
                        revision.current++;
                        setSelected(-1);
                    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
                        suppress.current = false;
                    }
                }}
                placeholder={tr('repoDetail.enterAUrl')}
                aria-label={tr('repoDetail.address')}
                aria-invalid={invalid}
                spellCheck={false}
                autoComplete="off"
                autoFocus={!url}
                className={`h-full min-w-0 flex-1 bg-transparent pr-3 outline-none placeholder:text-[#8a8a8a] ${leading ? 'pl-1' : 'pl-3'}`}
                data-testid="browser-address"
            />
        </form>
        {shown && createPortal(
            <div data-native-view-overlay style={position}
                className="fixed z-50 overflow-auto rounded border border-[#c8c8c8] bg-white text-xs text-[#1f1f1f] shadow-lg dark:border-[#3c3c3c] dark:bg-[#252526] dark:text-[#cccccc]">
                <div id={id} role="listbox" aria-label={localSuggest ? tr('repoDetail.addressSuggestions') : tr('repoDetail.browserHistorySuggestions')} aria-busy={loading}>
                    {entries.map((entry, index) => <div key={entry.url}>
                        {entry.group && entry.group !== entries[index - 1]?.group && <div role="presentation"
                            className="px-2 pb-0.5 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#616161] dark:text-[#9d9d9d]"
                            onMouseDown={event => event.preventDefault()}>{entry.group}</div>}
                        <div id={`${id}-${index}`} role="option"
                            aria-selected={selected === index}
                            className={`cursor-pointer px-2 py-1 ${selected === index ? 'bg-[#e8e8e8] dark:bg-[#37373d]' : 'hover:bg-[#e8e8e8] dark:hover:bg-[#37373d]'}`}
                            onMouseDown={event => event.preventDefault()}
                            onClick={() => activate(entry.url)}>
                            <div className="truncate">{entry.title || entry.url}</div>
                            <div className="truncate text-[#616161] dark:text-[#9d9d9d]">{entry.detail ?? entry.url}</div>
                        </div>
                    </div>)}
                </div>
                {loading && <div role="status" className="px-2 py-1">{tr('repoDetail.loadingHistory')}</div>}
                {error && <div role="status" className="px-2 py-1">{error}</div>}
                {!loading && !error && entries.length === 0 && <div role="status" className="px-2 py-1">{localSuggest ? tr('repoDetail.noMatches') : tr('repoDetail.noHistoryMatches')}</div>}
            </div>, document.body)}
    </>;
}
