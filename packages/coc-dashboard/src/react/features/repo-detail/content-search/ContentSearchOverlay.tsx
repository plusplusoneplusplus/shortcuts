/**
 * ContentSearchOverlay — the centered, keyboard-first dialog behind Ctrl/Cmd+Shift+F.
 *
 * It owns the dialog chrome, the query field, the search controls and the keyboard model. Matches arrive as a flat,
 * ordered list of rows and are drawn as a collapsible repository -> file -> match tree, so nothing here knows how a
 * match was produced or which server answered.
 *
 * The keyboard model is a single roving selection with `-1` meaning "the query field has focus":
 *
 *  - ArrowDown/ArrowUp walk the matches that are actually on screen — a collapsed repository or file drops out of the
 *    walk as well as the view — and walking back off the top returns to the query rather than trapping the user in
 *    the list;
 *  - Enter opens the selected match, or submits the query when the selection is still on the query field or on one of
 *    the search controls;
 *  - Escape closes, and the host restores focus to whatever invoked the overlay.
 *
 * Selection belongs to the current result set rather than DOM focus: a new answer clears it before a stale row can
 * trigger a source read.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../../../ui/cn';
import { usePortalContainer } from '../../../ui/usePortalContainer';
import type { ContentSearchScope } from './contentSearchShortcut';
import {
    DEFAULT_CONTENT_SEARCH_CONTROLS,
    type ContentSearchControls,
} from './contentSearchControls';
import {
    groupOverlayMatches,
    INITIAL_MATCH_LIMIT,
    toggleCollapsed,
    visibleMatches,
    type ContentSearchRepoGroup,
} from './contentSearchGrouping';
import { splitMatchText } from '../explorer/contentSearchMatchText';
import {
    ContentSearchSourcePreview,
    type ContentSearchPreviewLoader,
} from './ContentSearchSourcePreview';
import { tr } from '../../../../i18n';

/** One selectable row. Carries the owner identity the open path needs. */
export interface ContentSearchOverlayMatch {
    /** Stable within a result set; used for React keys and test selection. */
    id: string;
    /** Member workspace the match belongs to — a group result spans several. */
    workspaceId: string;
    /** Concrete clone owner for the follow-up read, when the member is a clone. */
    routingRef?: string | null;
    /** Member label, shown only in a group scope. */
    repoLabel?: string | null;
    /** Repo-relative path. Never an absolute filesystem root. */
    path: string;
    /** One-based line number of the match. */
    line: number;
    /** The matching line, already trimmed by the server. */
    preview: string;
    /** UTF-16 offset of the exact server match within `preview`. */
    startColumn: number;
    /** UTF-16 offset one past the exact server match within `preview`. */
    endColumn: number;
}

/**
 * A group member that could not contribute to the current answer. Lives with the row type because both are what the
 * dialog draws; the request layer re-exports it.
 */
export interface ContentSearchOverlayFailure {
    workspaceId: string;
    /** Display label; absent when the workspace itself is gone. */
    repoLabel?: string;
    reason: 'stale' | 'unavailable' | 'error';
    message: string;
}

export interface ContentSearchOverlayProps {
    open: boolean;
    /** Decides the dialog's accessible name and whether member labels show. */
    scope: ContentSearchScope;
    query: string;
    onQueryChange: (query: string) => void;
    /** Enter from the query or the search controls — the only thing that searches. */
    onSubmit: () => void;
    onClose: () => void;
    matches: ContentSearchOverlayMatch[];
    onOpenMatch: (match: ContentSearchOverlayMatch) => void;
    loadPreview?: ContentSearchPreviewLoader;
    /** A search is in flight. */
    busy?: boolean;
    /** The server capped the answer; the overlay says so above the results. */
    truncated?: boolean;
    /**
     * Group members that dropped out of the current answer. Listed by name
     * above the results so a partial answer never reads like a complete one.
     */
    failures?: readonly ContentSearchOverlayFailure[];
    /** Status line under the query: no results, errors, truncation notices. */
    status?: ReactNode;
    /**
     * Match-case / whole-word / regex, the glob boxes and the untracked toggle. Changing any of them only edits this
     * object — searching is Enter's job alone, so nothing here calls `onSubmit`.
     */
    controls?: ContentSearchControls;
    onControlsChange?: (
        update: (current: ContentSearchControls) => ContentSearchControls,
    ) => void;
    /**
     * Bump to pull focus back into the query and select it. A counter, not a boolean, because repeating the shortcut
     * while the overlay is already up has to re-focus an overlay that never unmounted.
     */
    focusToken?: number;
}

const QUERY_SELECTION = -1;

/** Stable identities so an absent prop cannot retrigger effects every render. */
const EMPTY_FAILURES: readonly ContentSearchOverlayFailure[] = [];
const EMPTY_COLLAPSED: ReadonlySet<string> = new Set<string>();

/** Marks the expand/collapse buttons, which own Enter instead of the dialog. */
const TOGGLE_ATTRIBUTE = 'data-content-search-toggle';

/** Why a member is missing, in words the user can act on. */
function describeFailure(failure: ContentSearchOverlayFailure): string {
    const name = failure.repoLabel || failure.workspaceId;
    switch (failure.reason) {
        case 'stale':
            return tr('repoDetail.nameIsNoLongerPartOf', { name });
        case 'unavailable':
            return tr('repoDetail.nameIsNotAGitRepository', { name });
        case 'error':
            return tr('repoDetail.nameCouldNotBeSearchedMessage', { name, message: failure.message });
    }
}

/** The three mode toggles, with VS Code's glyphs. */
const MODE_CONTROLS: { id: keyof ContentSearchControls['modes']; label: string; glyph: string }[] = [
    { id: 'caseSensitive', label: tr('repoDetail.matchCase'), glyph: tr('repoDetail.aa') },
    { id: 'wholeWord', label: tr('repoDetail.matchWholeWord'), glyph: 'ab' },
    { id: 'regex', label: tr('repoDetail.useRegularExpression'), glyph: '.*' },
];

export function ContentSearchOverlay(props: ContentSearchOverlayProps) {
    const {
        open,
        scope,
        query,
        onQueryChange,
        onSubmit,
        onClose,
        matches,
        onOpenMatch,
        loadPreview,
        busy,
        truncated = false,
        failures = EMPTY_FAILURES,
        status,
        controls = DEFAULT_CONTENT_SEARCH_CONTROLS,
        onControlsChange,
        focusToken = 0,
    } = props;
    const portalContainer = usePortalContainer(open);
    const queryRef = useRef<HTMLTextAreaElement | null>(null);
    const backRef = useRef<HTMLButtonElement | null>(null);
    const rowRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const [selection, setSelection] = useState({ index: QUERY_SELECTION, matches });
    const selected = selection.matches === matches ? selection.index : QUERY_SELECTION;
    const setSelected = useCallback((update: SetStateAction<number>) => {
        setSelection(current => {
            const index = current.matches === matches ? current.index : QUERY_SELECTION;
            return {
                matches,
                index: typeof update === 'function' ? update(index) : update,
            };
        });
    }, [matches]);
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(EMPTY_COLLAPSED);
    const [revealed, setRevealed] = useState<ReadonlySet<string>>(EMPTY_COLLAPSED);
    const [mobileView, setMobileView] = useState<'results' | 'preview'>('results');

    const repos = useMemo(() => groupOverlayMatches(matches), [matches]);
    // The keyboard model walks only what is drawn, so collapsing a group
    // removes its matches from the selectable list as well as from the view.
    const rows = useMemo(() => visibleMatches(repos, collapsed, revealed), [repos, collapsed, revealed]);
    // A fresh result set starts fully expanded: the keys in `collapsed` belong
    // to the previous answer's groups and must not silently hide new ones.
    useEffect(() => {
        setCollapsed(EMPTY_COLLAPSED);
        setRevealed(EMPTY_COLLAPSED);
        setMobileView('results');
        setSelected(QUERY_SELECTION);
    }, [matches, setSelected]);

    // Opening, and every repeat of the shortcut, puts the caret in the query with the previous term selected so
    // typing replaces it. A passive effect, not a layout one: the portal container is attached by
    // `usePortalContainer` in its own effect, and focusing a detached input is a no-op.
    useEffect(() => {
        if (!open) return;
        setSelected(QUERY_SELECTION);
        const input = queryRef.current;
        if (input === null) return;
        input.focus();
        input.select();
    }, [open, focusToken, setSelected]);

    // A smaller visible list — a new result set, or a group the user just
    // collapsed — must not leave the selection pointing past the end.
    useEffect(() => {
        setSelected((current) => (current >= rows.length ? rows.length - 1 : current));
    }, [rows, setSelected]);

    // Move DOM focus to follow the selection, so screen readers and the browser agree with the highlighted row.
    useEffect(() => {
        if (!open) return;
        if (selected === QUERY_SELECTION) return;
        rowRefs.current[selected]?.focus();
    }, [open, selected]);

    useEffect(() => {
        if (!open || window.innerWidth >= 800) return;
        if (mobileView === 'preview') {
            backRef.current?.focus();
        } else if (selected >= 0) {
            rowRefs.current[selected]?.focus({ preventScroll: true });
        }
    }, [mobileView, open]);

    const onKeyDown = useCallback(
        (event: React.KeyboardEvent<HTMLDivElement>) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
                return;
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                if (mobileView === 'preview' && window.innerWidth < 800) return;
                if (event.target instanceof HTMLInputElement) return;
            }
            if (event.key === 'ArrowDown') {
                if (rows.length === 0) return;
                event.preventDefault();
                setSelected((current) => Math.min(current + 1, rows.length - 1));
                return;
            }
            if (event.key === 'ArrowUp') {
                if (rows.length === 0) return;
                event.preventDefault();
                setSelected((current) => {
                    const next = current - 1;
                    if (next < QUERY_SELECTION) return QUERY_SELECTION;
                    if (next === QUERY_SELECTION) {
                        queryRef.current?.focus();
                    }
                    return next;
                });
                return;
            }
            if (event.key === 'Enter' && !event.shiftKey) {
                // An expand/collapse button keeps its own Enter: pressing it is
                // a toggle, not a search and not an open.
                const target = event.target;
                if (
                    target instanceof HTMLElement
                    && target.closest(`[${TOGGLE_ATTRIBUTE}]`) !== null
                ) {
                    return;
                }
                if (target instanceof HTMLElement
                    && target.closest('[data-content-search-action]') !== null) return;
                event.preventDefault();
                const match = target instanceof HTMLInputElement || target === queryRef.current || (
                    target instanceof HTMLButtonElement && !target.matches('[role="treeitem"]')
                ) ? undefined : selected >= 0 ? rows[selected] : undefined;
                if (match) onOpenMatch(match);
                else onSubmit();
            }
        },
        [mobileView, rows, onClose, onOpenMatch, onSubmit, selected, setSelected],
    );

    const onToggleGroup = useCallback((key: string) => {
        setCollapsed((current) => toggleCollapsed(current, key));
    }, []);

    if (!open || portalContainer === null) return null;

    const title = scope === 'group' ? tr('repoDetail.searchProject') : tr('repoDetail.searchRepository');

    return createPortal(
        <div
            className="fixed inset-0 z-[10002] flex items-start justify-center bg-black/40 dark:bg-black/60 pt-[10vh]"
            data-testid="content-search-overlay-backdrop"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) onClose();
            }}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-label={title}
                data-testid="content-search-overlay"
                className="content-search-overlay-dialog max-w-6xl flex flex-col rounded-lg border border-[#c8c8c8] dark:border-line-dark-strong bg-white dark:bg-panel-dark shadow-xl overflow-hidden"
                onKeyDown={onKeyDown}
            >
                <div className="flex flex-wrap items-center gap-2 p-3">
                    <textarea
                        ref={queryRef}
                        rows={Math.min(3, query.split('\n').length)}
                        aria-label={tr('repoDetail.searchQuery')}
                        data-testid="content-search-overlay-query"
                        placeholder={tr('repoDetail.searchTrackedFiles')}
                        className="flex-1 min-w-[12rem] resize-none px-2 py-1 text-sm bg-transparent border border-[#c8c8c8] dark:border-line-dark-strong rounded outline-none focus:border-accent"
                        value={query}
                        onChange={(event) => onQueryChange(event.target.value)}
                    />
                    {MODE_CONTROLS.map(mode => (
                        <button
                            key={mode.id}
                            type="button"
                            aria-label={mode.label}
                            aria-pressed={controls.modes[mode.id]}
                            data-testid={`content-search-overlay-mode-${mode.id}`}
                            className={cn(
                                'px-1.5 py-0.5 rounded border border-transparent font-mono text-xs',
                                controls.modes[mode.id]
                                    && 'border-accent bg-hover dark:bg-[#37373d]',
                            )}
                            onClick={() => onControlsChange?.(current => ({
                                ...current,
                                modes: { ...current.modes, [mode.id]: !current.modes[mode.id] },
                            }))}
                        >
                            {mode.glyph}
                        </button>
                    ))}
                    <button
                        type="button"
                        data-content-search-action="submit"
                        className="px-3 py-1 rounded bg-[#3165d7] text-white text-sm"
                        onClick={onSubmit}
                    >
                        {tr('common.search')}
                    </button>
                    <button
                        type="button"
                        data-content-search-action="close"
                        aria-label={tr('repoDetail.closeSearch')}
                        data-testid="content-search-overlay-close"
                        className="px-2 text-ink-soft dark:text-ink-dark"
                        onClick={onClose}
                    >
                        ✕
                    </button>
                </div>
                <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-xs border-b border-[#e5e5e5] dark:border-line-dark">
                    <input
                        type="text"
                        aria-label={tr('repoDetail.filesToInclude')}
                        data-testid="content-search-overlay-include"
                        placeholder={tr('repoDetail.filesToInclude2')}
                        className="w-32 px-2 py-0.5 bg-transparent border border-[#c8c8c8] dark:border-line-dark-strong rounded outline-none focus:border-accent"
                        value={controls.include}
                        onChange={event => {
                            const include = event.target.value;
                            onControlsChange?.(current => ({ ...current, include }));
                        }}
                    />
                    <input
                        type="text"
                        aria-label={tr('repoDetail.filesToExclude')}
                        data-testid="content-search-overlay-exclude"
                        placeholder={tr('repoDetail.filesToExclude2')}
                        className="w-32 px-2 py-0.5 bg-transparent border border-[#c8c8c8] dark:border-line-dark-strong rounded outline-none focus:border-accent"
                        value={controls.exclude}
                        onChange={event => {
                            const exclude = event.target.value;
                            onControlsChange?.(current => ({ ...current, exclude }));
                        }}
                    />
                    <label className="flex items-center gap-1">
                        <input
                            type="checkbox"
                            data-testid="content-search-overlay-untracked"
                            checked={controls.includeUntracked}
                            onChange={event => {
                                const includeUntracked = event.target.checked;
                                onControlsChange?.(current => ({ ...current, includeUntracked }));
                            }}
                        />
                        {tr('repoDetail.includeUntrackedFiles')}
                    </label>
                </div>
                <div
                    role="status"
                    aria-live="polite"
                    data-testid="content-search-overlay-status"
                    className="px-3 py-1 text-xs text-ink-soft dark:text-ink-dark-soft min-h-[1.5rem]"
                >
                    {busy ? tr('repoDetail.searching') : status}
                </div>
                {truncated ? (
                    <div
                        data-testid="content-search-overlay-truncated"
                        className="px-3 py-1 text-xs text-[#9a6700] dark:text-[#d7a72a]"
                    >
                        {tr('repoDetail.tooManyMatchesShowingTheFirst')}
                    </div>
                ) : null}
                {failures.length > 0 ? (
                    <ul
                        data-testid="content-search-overlay-failures"
                        aria-label={tr('repoDetail.repositoriesThatCouldNotBeSearched')}
                        className="px-3 py-1 text-xs text-[#a1260d] dark:text-danger-dark space-y-0.5"
                    >
                        {failures.map((failure) => (
                            <li
                                key={failure.workspaceId}
                                data-testid={`content-search-overlay-failure-${failure.workspaceId}`}
                            >
                                {describeFailure(failure)}
                            </li>
                        ))}
                    </ul>
                ) : null}
                <div className="content-search-overlay-body min-h-0 flex-1" data-view={mobileView}>
                    <div className="content-search-overlay-results-pane min-w-0 flex flex-col">
                        <div className="flex items-center justify-between px-3 py-2 border-b border-[#e5e5e5] dark:border-line-dark">
                            <strong className="text-sm">{tr('repoDetail.results')}</strong>
                            <button
                                type="button"
                                data-content-search-action="preview"
                                className="content-search-overlay-mobile text-sm text-accent-strong dark:text-[#a69cf8] disabled:opacity-50"
                                disabled={selected < 0 || !rows[selected]}
                                onClick={() => setMobileView('preview')}
                            >
                                {tr('repoDetail.preview')}
                            </button>
                        </div>
                        <div
                            role="tree"
                            aria-label={tr('repoDetail.searchResults')}
                            data-testid="content-search-overlay-results"
                            className="flex-1 min-h-0 overflow-auto"
                        >
                            {renderGroups({
                                repos,
                                scope,
                                collapsed,
                                revealed,
                                selected,
                                rowRefs,
                                onToggleGroup,
                                onReveal: key => setRevealed(current => new Set(current).add(key)),
                                onSelect: setSelected,
                                onOpenMatch,
                            })}
                        </div>
                    </div>
                    <section
                        aria-label={tr('repoDetail.sourcePreview')}
                        data-testid="content-search-overlay-preview"
                        className="content-search-overlay-preview-pane min-w-0 flex flex-col"
                    >
                        <div className="flex items-center gap-2 px-3 py-2 border-b border-[#e5e5e5] dark:border-line-dark">
                            <button
                                ref={backRef}
                                type="button"
                                data-content-search-action="back"
                                className="content-search-overlay-mobile text-sm text-accent-strong dark:text-[#a69cf8]"
                                onClick={() => setMobileView('results')}
                            >
                                {tr('common.back')}
                            </button>
                            <strong className="text-sm">{tr('repoDetail.preview')}</strong>
                        </div>
                        {loadPreview ? (
                            <ContentSearchSourcePreview
                                match={selected >= 0 ? rows[selected] ?? null : null}
                                load={loadPreview}
                                onOpen={onOpenMatch}
                            />
                        ) : (
                            <p className="p-4 text-sm text-ink-soft dark:text-ink-dark-soft">
                                {selected >= 0 && rows[selected]
                                    ? `${rows[selected].repoLabel || rows[selected].workspaceId} / ${rows[selected].path}`
                                    : tr('repoDetail.selectAMatchToPreviewIts')}
                            </p>
                        )}
                    </section>
                </div>
            </div>
        </div>,
        portalContainer,
    );
}

interface RenderGroupsArgs {
    repos: readonly ContentSearchRepoGroup[];
    scope: ContentSearchScope;
    collapsed: ReadonlySet<string>;
    revealed: ReadonlySet<string>;
    selected: number;
    rowRefs: React.MutableRefObject<Array<HTMLButtonElement | null>>;
    onToggleGroup: (key: string) => void;
    onReveal: (key: string) => void;
    onSelect: (index: number) => void;
    onOpenMatch: (match: ContentSearchOverlayMatch) => void;
}

/**
 * Draw the repository/file/match tree.
 *
 * The tree is flattened: every row is a direct `treeitem` child of the tree and says where it sits with `aria-level`,
 * rather than nesting `role="group"` wrappers. That keeps one linear DOM order — the same order `visibleMatches`
 * produces — so the selection index, the ref array and what a screen reader walks can never drift apart.
 */
function renderGroups(args: RenderGroupsArgs): ReactNode[] {
    const { repos, scope, collapsed, revealed, selected, rowRefs, onToggleGroup, onReveal, onSelect, onOpenMatch }
        = args;
    const showRepoLevel = scope === 'group';
    const fileLevel = showRepoLevel ? 2 : 1;
    const nodes: ReactNode[] = [];
    let rowIndex = 0;

    for (const repo of repos) {
        const repoExpanded = !collapsed.has(repo.key);
        if (showRepoLevel) {
            const label = repo.repoLabel || repo.workspaceId;
            nodes.push(
                <button
                    key={`repo:${repo.key}`}
                    type="button"
                    role="treeitem"
                    aria-level={1}
                    aria-expanded={repoExpanded}
                    aria-label={tr('repoDetail.labelCountResults', { count: repo.matchCount, label })}
                    tabIndex={0}
                    {...{ [TOGGLE_ATTRIBUTE]: 'repo' }}
                    data-testid={`content-search-overlay-repo-${repo.workspaceId}`}
                    className="w-full flex items-baseline gap-2 px-2 py-1 text-left text-xs font-medium"
                    onClick={() => onToggleGroup(repo.key)}
                >
                    <span aria-hidden="true">{repoExpanded ? '▾' : '▸'}</span>
                    <span className="truncate">{label}</span>
                    <span className="rounded-full bg-[#edf3ff] dark:bg-[#37373d] px-1.5 text-[#4e617d] dark:text-ink-dark">
                        {repo.matchCount}
                    </span>
                </button>,
            );
        }
        if (!repoExpanded) continue;

        for (const file of repo.files) {
            const fileExpanded = !collapsed.has(file.key);
            nodes.push(
                <button
                    key={`file:${file.key}`}
                    type="button"
                    role="treeitem"
                    aria-level={fileLevel}
                    aria-expanded={fileExpanded}
                    aria-label={tr('repoDetail.pathCountResults', { count: file.matches.length, path: file.path })}
                    tabIndex={0}
                    {...{ [TOGGLE_ATTRIBUTE]: 'file' }}
                    data-testid={`content-search-overlay-file-${file.key}`}
                    className={cn(
                        'w-full flex items-baseline gap-2 py-0.5 text-left text-xs',
                        showRepoLevel ? 'pl-6 pr-2' : 'px-2',
                    )}
                    onClick={() => onToggleGroup(file.key)}
                >
                    <span aria-hidden="true">{fileExpanded ? '▾' : '▸'}</span>
                    <span className="truncate">{file.path}</span>
                    <span className="rounded-full bg-[#edf3ff] dark:bg-[#37373d] px-1.5 text-[#4e617d] dark:text-ink-dark">
                        {file.matches.length}
                    </span>
                </button>,
            );
            if (!fileExpanded) continue;

            for (const match of revealed.has(file.key)
                ? file.matches
                : file.matches.slice(0, INITIAL_MATCH_LIMIT)) {
                const index = rowIndex;
                rowIndex += 1;
                const { before, hit, after } = splitMatchText({
                    text: match.preview,
                    startColumn: match.startColumn,
                    endColumn: match.endColumn,
                });
                nodes.push(
                    <button
                        key={match.id}
                        ref={(node) => {
                            rowRefs.current[index] = node;
                        }}
                        type="button"
                        role="treeitem"
                        aria-level={fileLevel + 1}
                        aria-selected={index === selected}
                        tabIndex={index === selected ? 0 : -1}
                        data-testid={`content-search-overlay-match-${match.id}`}
                        className={cn(
                            'w-full flex items-baseline gap-2 py-0.5 text-left text-xs border-l-2 border-transparent focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#3165d7]',
                            showRepoLevel ? 'pl-10 pr-2' : 'pl-6 pr-2',
                            index === selected && 'border-l-[#3165d7] bg-[#e7efff] dark:bg-[#293448] font-medium',
                        )}
                        onClick={() => {
                            onSelect(index);
                        }}
                        onDoubleClick={() => onOpenMatch(match)}
                    >
                        <span className="shrink-0 tabular-nums text-ink-soft dark:text-ink-dark-soft">
                            {match.line}
                        </span>
                        <span className="truncate font-mono">
                            {before}
                            <mark className="bg-[#fff2a8] dark:bg-[#623315] text-inherit rounded-sm">
                                {hit}
                            </mark>
                            {after}
                        </span>
                    </button>,
                );
            }
            if (file.matches.length > INITIAL_MATCH_LIMIT && !revealed.has(file.key)) {
                nodes.push(
                    <button
                        key={`reveal:${file.key}`}
                        type="button"
                        role="treeitem"
                        aria-level={fileLevel + 1}
                        {...{ [TOGGLE_ATTRIBUTE]: 'reveal' }}
                        data-testid={`content-search-overlay-reveal-${file.key}`}
                        className={cn(
                            'w-full py-1 text-left text-xs text-accent-strong dark:text-[#a69cf8] hover:underline',
                            showRepoLevel ? 'pl-10 pr-2' : 'pl-6 pr-2',
                        )}
                        onClick={() => onReveal(file.key)}
                    >
                        {tr('repoDetail.showRemainingCount', { count: file.matches.length - INITIAL_MATCH_LIMIT })}
                    </button>,
                );
            }
        }
    }

    return nodes;
}
