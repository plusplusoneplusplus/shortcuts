import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { useReviewFileNavigation } from './useReviewFileNavigation';
import { STATUS_LABELS, type FileChange } from './FileTree';
import { commonReviewDirectory, filterReviewFiles, groupReviewFiles, reviewFileKey, reviewFileKind, reviewFileParts, reviewFileStatus, type ReviewFileKind } from './gitReviewFiles';
import { GitReviewToolbar, type GitReviewHeader } from './GitReviewToolbar';
import { GitReviewFileMenu } from './GitReviewFileMenu';
import { useResizablePanel } from '../../../hooks/ui/useResizablePanel';
import { writePointerContextDragData } from '../../chat/sessionContextDrag';
import type { GitFileContextDragPayload } from '../../chat/sessionContextDrag';
import { buildFileTree, type FileTreeNode } from './reviewFileTree';
import { ContextMenu, type ContextMenuItem } from '../../../tasks/comments/ContextMenu';
import { ReviewContentSearchPanel, type ReviewContentSearchPanelProps } from './ReviewContentSearchPanel';
import { useReviewContentSearchShortcut } from './useReviewContentSearchShortcut';
import './git-file-review.css';
import { tr } from '../../../../i18n';
import { Tr } from '../../../../i18n/Tr';

export const NAV_DEFAULT_WIDTH = 262, NAV_MIN_WIDTH = 180, NAV_MAX_WIDTH = 560, NAV_CONTENT_MIN = 320, NAV_KEY_STEP = 16;
export const NAV_WIDTH_STORAGE_KEY = 'git-review-nav-width';

/** Metadata common to local Git and provider-backed PR files. No transport or revision assumptions. */
export type ReviewFile = FileChange;
export interface ReviewFileRenderContext {
    file: ReviewFile;
    paths: string[];
    /** Every file of the comparison, independently of navigator filters; `select` accepts any of them. */
    allPaths: string[];
    select: (path: string, target?: 'first' | 'last') => void;
    target: 'first' | 'last';
    toggleViewed: () => void;
}
export interface ReviewRowMenuAnchor { x: number; y: number; row: HTMLElement }

export interface ReviewFilesProps {
    /** Hosts key this component by the complete owner and comparison identity. */
    identity: string;
    /** Hosts own/dispose the controller and replace it on owner, comparison or refresh changes.
     * Omit for surfaces such as chat diffs that do not support full-content review search. */
    contentSearch?: Omit<ReviewContentSearchPanelProps, 'inputRef'>;
    /** Mutable comparisons can guard navigation while an editor holds unsaved text. */
    beforeNavigate?: (proceed: () => void) => void;
    retainSelection?: boolean;
    /** Mutable changes do not have persisted review progress. */
    reviewEnabled?: boolean;
    defaultView?: 'groups' | 'tree' | 'flat';
    files: ReviewFile[];
    selectedPath?: string | null;
    onSelect?: (path: string, target: 'first' | 'last') => void;
    initialHunkTarget?: 'first' | 'last';
    loading?: boolean;
    error?: string;
    onRetry?: () => void;
    reviewedFiles?: ReadonlySet<string>;
    onToggleReviewed?: (path: string) => void | Promise<void>;
    header?: GitReviewHeader;
    renderFile: (context: ReviewFileRenderContext) => ReactNode;
    renderEmpty?: ReactNode;
    rowDetails?: (file: ReviewFile) => ReactNode;
    rowDrag?: (file: ReviewFile) => GitFileContextDragPayload | null;
    /** Right-click (or Menu key / Shift+F10) actions for the clicked row; selection is unchanged. */
    rowMenu?: (file: ReviewFile, anchor: ReviewRowMenuAnchor) => ContextMenuItem[];
}

const KIND_OPTIONS = [['all', tr('common.all')], ['source', tr('git.source')], ['tests', tr('git.tests')], ['docs', tr('git.docs')]] as const;
const STATUS_OPTIONS = ['all', 'A', 'M', 'D', 'R', 'C', 'T'];
function statusOptions(suffix: '' | ':unviewed') {
    return STATUS_OPTIONS.map(code => <option key={code + suffix} value={code + suffix}>
        {suffix ? tr('git.statusValueUnviewed', { value: code === 'all' ? tr('common.all') : STATUS_LABELS[code] ?? code }) : tr('git.statusValue', { value: code === 'all' ? tr('common.all') : STATUS_LABELS[code] ?? code })}</option>);
}

export function ReviewFiles({ files, selectedPath, onSelect, loading, error, onRetry, reviewedFiles, onToggleReviewed,
    identity, contentSearch, beforeNavigate, retainSelection = false, reviewEnabled = true, defaultView = 'groups', header, initialHunkTarget, renderFile, renderEmpty, rowDetails, rowDrag, rowMenu }: ReviewFilesProps) {
    const canSearch = !!contentSearch;
    const [navigatorMode, setNavigatorMode] = useState<'files' | 'search'>('files');
    const searching = canSearch && navigatorMode === 'search';
    const contentSearchRef = useRef<HTMLInputElement>(null);
    const reviewRef = useRef<HTMLDivElement>(null);
    useReviewContentSearchShortcut(reviewRef, canSearch, () => {
        setNavigatorMode('search'); setDrawer(true);
        contentSearchRef.current?.focus(); contentSearchRef.current?.select();
    });
    useEffect(() => { if (!canSearch) setNavigatorMode('files'); }, [canSearch]);
    useEffect(() => { if (searching) contentSearchRef.current?.focus(); }, [searching]);
    const [query, setQuery] = useState('');
    const [kind, setKind] = useState<ReviewFileKind>('all');
    const [status, setStatus] = useState('all');
    const [hideViewed, setHideViewed] = useState(false);
    const [localViewed, setLocalViewed] = useState<ReadonlySet<string>>(() => new Set());
    const viewed = reviewedFiles ?? localViewed;
    const [retainedPath, setRetainedPath] = useState<string | null>(null);
    const [selection, setSelection] = useState<string | null>(selectedPath ?? null);
    // A file selected while filters hide it (e.g. a definition jump) stays shown; filters are kept.
    const [revealed, setRevealed] = useState<string | null>(null);
    const [target, setTarget] = useState<'first' | 'last'>(initialHunkTarget ?? 'first');
    const [overview, setOverview] = useState(false);
    const [drawer, setDrawer] = useState(false);
    const [viewMode, setViewMode] = useState<'groups' | 'tree' | 'flat'>(defaultView);
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
    const [menu, setMenu] = useState<{ items: ContextMenuItem[]; x: number; y: number; row: HTMLElement; keyboard: boolean } | null>(null);
    const drawerTrigger = useRef<HTMLButtonElement>(null);
    const searchRef = useRef<HTMLInputElement>(null);
    const navRef = useRef<HTMLElement>(null);
    const navId = useId();
    const bodyRef = useRef<HTMLDivElement>(null);
    const [bodyWidth, setBodyWidth] = useState(0);
    useEffect(() => {
        const body = bodyRef.current;
        if (!body || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(([entry]) => setBodyWidth(entry.contentRect.width));
        observer.observe(body);
        return () => observer.disconnect();
    }, []);
    // The container bounds the persisted preference without overwriting it, so it returns when the pane widens.
    const navMax = bodyWidth > 0 ? Math.max(NAV_MIN_WIDTH, Math.min(NAV_MAX_WIDTH, bodyWidth - NAV_CONTENT_MIN)) : NAV_MAX_WIDTH;
    const navSize = useResizablePanel({ initialWidth: NAV_DEFAULT_WIDTH, minWidth: NAV_MIN_WIDTH, maxWidth: navMax, storageKey: NAV_WIDTH_STORAGE_KEY });
    const navWidth = Math.min(navSize.width, navMax);
    function resizeNav(event: KeyboardEvent) {
        const step = event.shiftKey ? NAV_KEY_STEP * 4 : NAV_KEY_STEP;
        const next = event.key === 'ArrowLeft' ? navWidth - step : event.key === 'ArrowRight' ? navWidth + step
            : event.key === 'Home' ? NAV_MIN_WIDTH : event.key === 'End' ? navMax : null;
        if (next === null) return;
        event.preventDefault(); navSize.setSize(next);
    }
    // Category totals describe the whole comparison, independently of every navigator filter.
    const kindCounts = useMemo(() => {
        const counts = { all: files.length, source: 0, tests: 0, docs: 0 };
        for (const file of files) counts[reviewFileKind(file.path)]++;
        return counts;
    }, [files]);
    const visible = useMemo(() => filterReviewFiles(files, query, kind, status, hideViewed, viewed), [files, query, kind, status, hideViewed, viewed]);
    const groups = useMemo(() => groupReviewFiles(visible), [visible]);
    const groupRoot = useMemo(() => commonReviewDirectory(groups.map(group => group.directory)), [groups]);
    const tree = useMemo(() => buildFileTree(visible), [visible]);
    const ordered = useMemo(() => {
        function flatten(nodes: FileTreeNode[]): ReviewFile[] {
            return nodes.flatMap(node => node.kind === 'folder' ? flatten(node.children) : [node.file]);
        }
        return viewMode === 'flat' ? visible : viewMode === 'tree' ? flatten(tree) : groups.flatMap(group => group.files);
    }, [groups, visible, viewMode, tree]);
    const paths = useMemo(() => ordered.map(reviewFileKey), [ordered]);
    const allPaths = useMemo(() => files.map(reviewFileKey), [files]);
    const selected = (retainSelection ? files.find(file => reviewFileKey(file) === selection) : undefined) ?? ordered.find(file => reviewFileKey(file) === selection)
        ?? (selection && selection === revealed ? files.find(file => reviewFileKey(file) === selection) : undefined)
        ?? (hideViewed && selection && selection === retainedPath && viewed.has(selection)
            ? filterReviewFiles(files, query, kind, status, false, viewed).find(file => reviewFileKey(file) === selection) : undefined)
        ?? ordered[0];
    const index = selected ? ordered.indexOf(selected) : -1;
    const onSelectRef = useRef(onSelect);
    onSelectRef.current = onSelect;
    const viewedCount = files.filter(file => viewed.has(reviewFileKey(file))).length;
    useEffect(() => { if (selectedPath) {
        setSelection(selectedPath); setOverview(false); setTarget(initialHunkTarget ?? 'first');
        // A host echoing a revealed selection back keeps the user's filters.
        if (selectedPath !== revealed && !visible.some(file => reviewFileKey(file) === selectedPath)) clear();
        setCollapsed(previous => new Set([...previous].filter(directory => !selectedPath.startsWith(`${directory}/`))));
    } }, [selectedPath, initialHunkTarget]);
    useEffect(() => {
        if (!loading && !error && selected && reviewFileKey(selected) !== selection) {
            setSelection(reviewFileKey(selected)); setTarget('first'); onSelectRef.current?.(reviewFileKey(selected), 'first');
        }
    }, [selected && reviewFileKey(selected), selection, ordered, loading, error]);
    useEffect(() => {
        if (!drawer) return;
        const previous = document.activeElement as HTMLElement | null;
        (searching ? contentSearchRef : searchRef).current?.focus();
        return () => { (drawerTrigger.current ?? previous)?.focus(); };
    }, [drawer]);
    useEffect(() => {
        const row = navRef.current?.querySelector<HTMLElement>('[aria-current="true"]');
        row?.scrollIntoView?.({ block: 'nearest' });
    }, [selected && reviewFileKey(selected)]);
    function select(path: string, hunk: 'first' | 'last' = 'first', closeDrawer = true) {
        const proceed = () => { setRevealed(paths.includes(path) ? null : path); setSelection(path); setTarget(hunk); setOverview(false); if (closeDrawer) setDrawer(false); onSelect?.(path, hunk); };
        if (beforeNavigate) beforeNavigate(proceed); else proceed();
    }
    function clear() { setQuery(''); setKind('all'); setStatus('all'); setHideViewed(false); }
    const openContentMatch: ReviewContentSearchPanelProps['onOpenMatch'] = (file, match) => {
        const proceed = () => {
            clear();
            setSelection(file.id); setTarget('first'); setOverview(false); setDrawer(false);
            onSelect?.(file.id, 'first');
            contentSearch?.onOpenMatch(file, match);
        };
        if (beforeNavigate) beforeNavigate(proceed); else proceed();
    };
    function updateViewed(path: string) {
        if (hideViewed && path === (selected && reviewFileKey(selected)) && !viewed.has(path) && index === ordered.length - 1) setRetainedPath(path);
        if (onToggleReviewed) return onToggleReviewed(path);
        else setLocalViewed(previous => { const next = new Set(previous); if (next.has(path)) next.delete(path); else next.add(path); return next; });
    }
    const toggleViewed = useReviewFileNavigation({
        identity, selectedPath: overview || !selected ? null : reviewFileKey(selected),
        paths, reviewedFiles: viewed, toggleReviewed: updateViewed,
        navigate: select,
    });
    function row(file: ReviewFile, scan = false, showDirectory = true) {
        const { name, directory } = reviewFileParts(file.path);
        const code = reviewFileStatus(file.status);
        const payload = rowDrag?.(file);
        return <button type="button" key={reviewFileKey(file)} className={`git-review-file${(selected && reviewFileKey(selected)) === reviewFileKey(file) && !scan ? ' selected' : ''}`}
            aria-current={(selected && reviewFileKey(selected)) === reviewFileKey(file) && !scan ? 'true' : undefined} title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
            aria-label={`${file.path}${file.label ? `, ${file.label}` : ''}, ${STATUS_LABELS[code] ?? file.status}${viewed.has(reviewFileKey(file)) ? `, ${tr('git.viewedLower')}` : ""}`}
            draggable={!!payload}
            data-session-context-source={payload ? 'true' : undefined}
            data-session-context-kind={payload ? 'git-file' : undefined}
            onDragStart={payload ? event => writePointerContextDragData(event.dataTransfer, payload) : undefined}
            onClick={() => select(reviewFileKey(file))} data-file-path={reviewFileKey(file)}
            aria-haspopup={rowMenu ? 'menu' : undefined}
            onContextMenu={rowMenu ? event => {
                event.preventDefault(); event.stopPropagation();
                // Keyboard-generated events carry no pointer position; anchor those to the row.
                openMenu(file, event.currentTarget, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : null);
            } : undefined}
            onKeyDown={rowMenu ? event => {
                if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                event.preventDefault(); event.stopPropagation();
                openMenu(file, event.currentTarget, null);
            } : undefined}>
            <span className={`git-review-status status-${code}`} title={STATUS_LABELS[code] ?? file.status}>{code}</span>
            <span className="git-review-file-name"><strong>{name}</strong>{file.oldPath ? <small>{`${file.oldPath} → ${directory}`}</small> : showDirectory && <small>{directory}</small>}</span>
            <span className="git-review-counts"><span className="git-review-add">{file.additions == null ? '' : `+${file.additions}`}</span><span className="git-review-del">{file.deletions == null ? '' : `−${file.deletions}`}</span></span>
            {rowDetails?.(file)}
            {viewed.has(reviewFileKey(file)) && <span aria-label={tr('git.viewed')} className="git-review-add">✓</span>}
        </button>;
    }
    function openMenu(file: ReviewFile, row: HTMLElement, at: { x: number; y: number } | null) {
        const rect = row.getBoundingClientRect();
        const point = at ?? { x: rect.left, y: rect.bottom };
        const items = rowMenu?.(file, { ...point, row });
        if (!items?.length) return;
        setMenu({ items, row, keyboard: !at, ...point });
    }
    function closeMenu() {
        if (menu?.keyboard) menu.row.focus();
        setMenu(null);
    }
    // A keyboard-opened menu takes focus so arrows and Enter reach its items.
    useLayoutEffect(() => {
        if (menu?.keyboard) document.querySelector<HTMLElement>('[data-testid="context-menu"] [role="menuitem"]:not([disabled])')?.focus();
    }, [menu]);
    function toggleDirectory(directory: string) {
        setCollapsed(previous => { const next = new Set(previous); if (next.has(directory)) next.delete(directory); else next.add(directory); return next; });
    }
    function treeRows(nodes: FileTreeNode[], depth = 0): ReactNode {
        return nodes.map(node => node.kind === 'file' ? <div key={reviewFileKey(node.file)} style={{ paddingLeft: depth * 10 }}>{row(node.file)}</div>
            : <section key={node.path}>
                <button type="button" className="git-review-directory" style={{ paddingLeft: 7 + depth * 10 }}
                    aria-label={node.path} aria-expanded={!collapsed.has(node.path)} onClick={() => toggleDirectory(node.path)}>
                    <span>{collapsed.has(node.path) ? '▸' : '▾'}</span><span title={node.path}>{node.name}</span><small>{node.fileCount}</small>
                </button>{!collapsed.has(node.path) && treeRows(node.children, depth + 1)}
            </section>);
    }
    const viewControls = <div className="git-review-filter-row git-review-layouts" role="group" aria-label={tr('git.fileListView')}>
        {(['groups', 'tree', 'flat'] as const).map(mode => {
            const label = mode === 'groups' ? tr('git.groups') : mode === 'tree' ? tr('git.tree2') : tr('git.flat2');
            return <button type="button" key={mode} aria-label={label} title={label} aria-pressed={viewMode === mode} onClick={() => setViewMode(mode)}>
                <svg className="git-review-layout-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
                    {mode === 'groups' ? <><rect x="2" y="2" width="12" height="4" rx="1" /><rect x="2" y="10" width="12" height="4" rx="1" /></>
                        : mode === 'tree' ? <><path d="M3 2v10h4M3 5h4" /><rect x="8" y="3" width="6" height="4" rx="1" /><rect x="8" y="10" width="6" height="4" rx="1" /></>
                        : <><path d="M5 3h9M5 8h9M5 13h9" /><path d="M2 3h1M2 8h1M2 13h1" /></>}
                </svg>
                <span className="git-review-layout-label">{label}</span>
            </button>;
        })}
    </div>;
    const indexText = selected && !overview ? `${index + 1}/${ordered.length}` : tr('git.countFiles', { count: visible.length });
    return <div ref={reviewRef} className="git-file-review" data-testid="git-file-review" data-review-content-search={canSearch ? 'true' : undefined}>
        <GitReviewToolbar header={header} progress={reviewEnabled ? { viewed: viewedCount, total: files.length } : undefined}>
            <button type="button" className="git-review-drawer-trigger" ref={drawerTrigger} aria-expanded={drawer} aria-controls={navId} onClick={() => setDrawer(value => !value)}>{tr('git.filesCount', { count: files.length })}</button>
            {canSearch && <button type="button" className="git-review-icon" aria-label={tr('git.searchReviewContents')} title={tr('git.searchReviewContents')}
                aria-pressed={searching} onClick={() => { setNavigatorMode('search'); setDrawer(true); contentSearchRef.current?.focus(); }}>
                <span aria-hidden="true">⌕</span><span className="git-review-wide">{tr('common.search')}</span>
            </button>}
            <GitReviewFileMenu label={tr('git.fileReviewIndexTextValue', { indexText, value: reviewEnabled && files.length > 0 ? tr('git.viewedCountOfCountReviewed', { viewedCount, count: files.length }) : '' })} summary={<>
                <span className="git-review-muted" title={selected && !overview ? selected.path : undefined} data-testid="git-review-file-index">{indexText}</span>
                {reviewEnabled && files.length > 0 && <span className="git-review-muted git-review-md">· {viewedCount}/{files.length} ✓</span>}
            </>}>
                <button type="button" aria-pressed={overview} aria-label={overview ? tr('git.readDiff') : tr('git.overview')} onClick={() => { const proceed = () => setOverview(value => !value); if (beforeNavigate) beforeNavigate(proceed); else proceed(); }}>
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1" /><rect x="9" y="2" width="5" height="5" rx="1" /><rect x="2" y="9" width="5" height="5" rx="1" /><rect x="9" y="9" width="5" height="5" rx="1" /></svg>
                    <span>{overview ? tr('git.readDiff') : tr('git.overview')}</span>
                </button>
                <div className="git-review-file-nav" role="group" aria-label={tr('git.fileNavigation')}>
                    <button type="button" aria-label={tr('git.previousFile')} title={tr('git.previousFile')} disabled={index <= 0} onClick={() => select(reviewFileKey(ordered[index - 1]))}>← <span>{tr('common.previous')}</span></button>
                    <button type="button" aria-label={tr('git.nextFile')} title={tr('git.nextFile')} disabled={index < 0 || index >= ordered.length - 1} onClick={() => select(reviewFileKey(ordered[index + 1]))}><span>{tr('common.next')}</span> →</button>
                </div>
                {selected && !overview && <span className="git-review-change" data-testid="git-review-change-stats"
                    title={tr('git.statusLabelsAdditionsAdditionsDeletionsDeletions', { STATUS_LABELS: STATUS_LABELS[reviewFileStatus(selected.status)] ?? selected.status, additions: selected.additions ?? 0, deletions: selected.deletions ?? 0 })}>
                    <span className="git-review-status">{reviewFileStatus(selected.status)}</span>
                    <span className="git-review-counts"><span className="git-review-add">{selected.additions == null ? '' : `+${selected.additions}`}</span><span className="git-review-del">{selected.deletions == null ? '' : `−${selected.deletions}`}</span></span></span>}
                {reviewEnabled && files.length > 0 && <span className="git-review-muted git-review-reviewed" title={tr('git.viewedCountOfCountFilesReviewed', { viewedCount, count: files.length })} data-testid="git-review-reviewed-count">
                    {tr('git.viewedCountCountReviewed', { viewedCount, count: files.length })}</span>}
                {reviewEnabled && selected && <button type="button" className="git-review-viewed" aria-pressed={viewed.has(reviewFileKey(selected))} aria-label={viewed.has(reviewFileKey(selected)) ? tr('git.viewed') : tr('git.markViewed')}
                    title={viewed.has(reviewFileKey(selected)) ? tr('git.viewedClickToUnmark') : tr('git.markViewed')} onClick={() => toggleViewed(reviewFileKey(selected))}>
                    <span aria-hidden="true">{viewed.has(reviewFileKey(selected)) ? '✓' : '○'}</span><span>{viewed.has(reviewFileKey(selected)) ? tr('git.viewed') : tr('git.markViewed')}</span>
                </button>}
            </GitReviewFileMenu>
            <span className="git-review-spacer" />
        </GitReviewToolbar>
        <div className="git-review-body" ref={bodyRef} style={{ '--git-review-nav-width': `${navWidth}px` } as CSSProperties}>
            {drawer && <button type="button" className="git-review-scrim" aria-label={tr('git.closeFileNavigator')} onClick={() => setDrawer(false)} />}
            <aside id={navId} ref={navRef} className={`git-review-nav git-review-nav-compact${drawer ? ' open' : ''}`} aria-label={tr('git.changedFiles')}
                onKeyDown={event => {
                    // Menu items portal to the body but bubble here through React.
                    if (menu) return;
                    if (event.key === 'Escape' && drawer) { event.preventDefault(); setDrawer(false); }
                    if (drawer && event.key === 'Tab') {
                        const controls = Array.from(navRef.current?.querySelectorAll<HTMLElement>('button, input, select, summary') ?? [])
                            .filter(control => {
                                const details = control.closest('details');
                                return !control.closest('[hidden]') && !control.matches(':disabled')
                                    && (!details || details.open || control.tagName === 'SUMMARY');
                            });
                        const first = controls?.[0], last = controls?.[controls.length - 1];
                        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
                        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
                    }
                    if (!(event.target instanceof HTMLButtonElement) || !event.target.hasAttribute('data-file-path')) return;
                    const buttons = Array.from(navRef.current?.querySelectorAll<HTMLButtonElement>('[data-file-path]') ?? []);
                    const current = buttons.indexOf(event.target);
                    const next = event.key === 'ArrowDown' ? current + 1 : event.key === 'ArrowUp' ? current - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : -1;
                    if (next >= 0 && next < buttons.length) {
                        event.preventDefault();
                        const path = buttons[next].dataset.filePath!;
                        select(path, 'first', false); buttons[next].focus();
                    }
                }}>
                {canSearch && <div className="git-review-filter-row" role="group" aria-label={tr('git.reviewNavigator')}>
                    <button type="button" aria-pressed={!searching} onClick={() => setNavigatorMode('files')}>{tr('git.files2')}</button>
                    <button type="button" aria-pressed={searching} onClick={() => setNavigatorMode('search')}>{tr('common.search')}</button>
                    {searching && <button type="button" className="git-review-drawer-trigger" aria-label={tr('git.closeSearchNavigator')} onClick={() => setDrawer(false)}>×</button>}
                </div>}
                {canSearch && <div hidden={!searching} style={{ display: searching ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
                    <ReviewContentSearchPanel key={identity} {...contentSearch!} onOpenMatch={openContentMatch} inputRef={contentSearchRef} />
                </div>}
                <div hidden={searching} style={{ display: searching ? 'none' : 'contents' }}>
                <div className="git-review-filters">
                    <div className="git-review-filter-title">
                        <strong><span title={tr('git.changedFiles')}>{tr('git.changedFiles')}</span><span className="git-review-file-count" aria-label={tr('git.countMatchingFiles', { count: visible.length })}>{visible.length}</span></strong>
                        {viewControls}
                        <button type="button" className="git-review-drawer-trigger" aria-label={tr('git.closeFileNavigator')} onClick={() => setDrawer(false)}>×</button>
                    </div>
                    <input ref={searchRef} aria-label={tr('git.searchChangedFilesByNameOr')} placeholder={tr('git.searchFilesOrPath')} value={query} onChange={event => setQuery(event.target.value)} />
                    <div className="git-review-filter-row git-review-type-filters">
                        <select aria-label={tr('git.fileTypeFilter')} value={kind} onChange={event => setKind(event.target.value as ReviewFileKind)}>
                            {KIND_OPTIONS.map(([value, label]) => <option key={value} value={value}>{tr('git.typeLabelKindCounts', { label, kindCounts: kindCounts[value] })}</option>)}</select>
                        {/* One native select carries both filters: `<status>` or `<status>:unviewed`. */}
                        <select aria-label={tr('git.changeStatusFilter')} value={hideViewed && reviewEnabled ? `${status}:unviewed` : status}
                            onChange={event => { const [code, viewedFilter] = event.target.value.split(':'); setStatus(code); setHideViewed(viewedFilter === 'unviewed'); }}>
                            {reviewEnabled ? <><optgroup label={tr('git.allFiles')}>{statusOptions('')}</optgroup><optgroup label={tr('git.hideViewed')}>{statusOptions(':unviewed')}</optgroup></> : statusOptions('')}</select>
                    </div>
                </div>
                {selected && !overview && index < 0 && <div className="git-review-muted" role="status" data-testid="git-review-hidden-selection">
                    {tr('git.nameIsHiddenByTheCurrent', { name: reviewFileParts(selected.path).name })}{' '}<button type="button" onClick={clear}>{tr('git.clearFilters')}</button></div>}
                <div className="git-review-file-list">{viewMode === 'flat' ? visible.map(file => row(file)) : viewMode === 'tree' ? treeRows(tree) : <>{groupRoot && <div className="git-review-root" title={groupRoot} data-testid="git-review-group-root">{groupRoot}/</div>}{groups.map(group => <section key={group.directory}>
                    <button type="button" className="git-review-directory" aria-label={tr('git.directoryCountFiles', { directory: group.directory, count: group.files.length })} aria-expanded={!collapsed.has(group.directory)} onClick={() => setCollapsed(previous => { const next = new Set(previous); if (next.has(group.directory)) next.delete(group.directory); else next.add(group.directory); return next; })}>
                        <span>{collapsed.has(group.directory) ? '▸' : '▾'}</span><span title={group.directory}>{groupRoot ? group.directory.slice(groupRoot.length + 1) : group.directory}</span><small>{group.files.length}</small>
                    </button>{!collapsed.has(group.directory) && group.files.map(file => row(file, false, false))}
                </section>)}</>}{!loading && !visible.length && <div className="git-review-empty">{files.length ? tr('git.noMatchingFiles') : tr('git.noFileChanges')}<button type="button" onClick={clear}>{tr('git.clearFilters')}</button></div>}</div>
                {reviewEnabled && <div className="git-review-progress">{tr('git.viewedCountCountViewedCount2Shown', { viewedCount, count: files.length, count2: visible.length })}<progress aria-label={tr('git.filesViewed')} value={viewedCount} max={files.length || 1} /></div>}
                </div>
            </aside>
            <div className={`git-review-resizer${navSize.isDragging ? ' dragging' : ''}`} role="separator" aria-orientation="vertical" tabIndex={0}
                aria-label={tr('git.resizeChangedFilesList')} aria-controls={navId} aria-valuemin={NAV_MIN_WIDTH} aria-valuemax={navMax} aria-valuenow={navWidth}
                title={tr('git.dragToResizeDoubleClickTo')} data-testid="git-review-resizer"
                onMouseDown={navSize.handleMouseDown} onTouchStart={navSize.handleTouchStart} onDoubleClick={navSize.resetWidth} onKeyDown={resizeNav} />
            {menu && <ContextMenu position={{ x: menu.x, y: menu.y }} items={menu.items} onClose={closeMenu} />}
            <main className="git-review-content" aria-label={tr('git.focusedFileDiff')}>
                {loading ? <div role="status" className="git-review-empty">{tr('git.loadingFiles2')}</div> : error ? <div role="alert" className="git-review-empty">{error}<button type="button" onClick={onRetry}>{tr('common.retry')}</button></div> : overview ? <div className="git-review-overview">
                    <div className="git-review-overview-summary"><Tr k="git.countFilesCount2DirectoriesValueValue2" vars={{ count: visible.length, count2: groups.length, value: reviewEnabled ? tr('git.viewedCountViewed', { viewedCount }) : '', value2: visible.reduce((sum, file) => sum + (file.additions ?? 0), 0), value3: visible.reduce((sum, file) => sum + (file.deletions ?? 0), 0) }} tags={{ span: <span className="git-review-add" />, span2: <span className="git-review-del" /> }} /></div>
                    {groups.map(group => <section key={group.directory}><div className="git-review-directory">{group.directory} · {group.files.length}</div>{group.files.map(file => row(file, true))}</section>)}
                </div> : selected ? renderFile({ file: selected, paths, allPaths, select, target,
                    toggleViewed: () => toggleViewed(reviewFileKey(selected)) })
                    : renderEmpty ?? <div className="git-review-empty">{files.length ? tr('git.noMatchingFiles') : tr('git.noFileChanges')}{!!files.length && <button type="button" onClick={clear}>{tr('git.clearFilters')}</button>}</div>}
            </main>
        </div>
    </div>;
}
