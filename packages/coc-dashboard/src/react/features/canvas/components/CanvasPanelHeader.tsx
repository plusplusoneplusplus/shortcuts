/**
 * CanvasPanelHeader — the panel's top chrome: title (with the multi-canvas switcher), type badge, version stepper,
 * save status, Preview/Edit toggle, Export menu, "New Kusto query" (Kusto canvases only), the Comments toggle,
 * pop-out, fullscreen, and close.
 *
 * The only local state is the open/closed state of the two menus it owns.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { File } from '@plusplusoneplusplus/coc-api';
import { canvasIdOf, canvasLanguageOf, canvasTypeOf, type CanvasDoc } from '../canvasRecords';
import type { CanvasKind, SaveState, ViewMode } from '../canvas-panel-model';
import type { CanvasExport } from '../hooks/useCanvasExport';
import type { CanvasVersions } from '../hooks/useCanvasVersions';
import { ChatHeaderOverflowMenu, type OverflowMenuItem } from '../../chat/ChatHeaderOverflowMenu';
import { useNarrowPanel } from '../hooks/useNarrowPanel';
import { ChevronDownIcon, CloseIcon, CollapseIcon, CommentIcon, ExpandIcon, ICON_BTN_CLASS, PopOutIcon } from './icons';
import { useDismiss } from '../../../hooks/ui/useDismiss';
import { tr } from '../../../../i18n';

export interface CanvasPanelHeaderProps {
    canvas: CanvasDoc | null;
    canvasId: string;
    title: string;
    kind: CanvasKind;
    availableCanvases: File[];
    onSelectCanvas?: (canvasId: string) => void;
    /** Host-provided control rendered right after the title. */
    titleAccessory?: ReactNode;
    versions: CanvasVersions;
    exporter: CanvasExport;
    saveState: SaveState;
    statusLabel: string;
    mode: ViewMode;
    onModeChange: (mode: ViewMode) => void;
    kustoEnabled: boolean;
    creatingKusto: boolean;
    onCreateKusto: () => void;
    /** The Share control (`inMenu`: as a row of the "…" menu); omitted where the record can't be shared. */
    share?: (inMenu: boolean) => ReactNode;
    /** The host names the artifact itself on a phone (below the dashboard's `md` breakpoint), so a narrow panel hides its title there. */
    hostShowsTitleWhenNarrow?: boolean;
    onPopOut?: () => void;
    onReloadExtension?: () => void;
    reloadExtensionDisabled?: boolean;
    /** Comments rail toggle; omitted where the record takes no comments. */
    comments?: { open: boolean; unresolved: number; onToggle: () => void };
    isFullscreen: boolean;
    onToggleFullscreen: () => void;
    onClose?: () => void;
}

export function CanvasPanelHeader({
    canvas, canvasId, title, kind, availableCanvases, onSelectCanvas, titleAccessory, versions, exporter,
    saveState, statusLabel, mode, onModeChange, kustoEnabled, creatingKusto, onCreateKusto,
    onPopOut, onReloadExtension, reloadExtensionDisabled, comments, share, hostShowsTitleWhenNarrow, isFullscreen, onToggleFullscreen, onClose,
}: CanvasPanelHeaderProps) {
    const rootRef = useRef<HTMLDivElement | null>(null);
    const narrow = useNarrowPanel(rootRef);
    const [titleSwitcherOpen, setTitleSwitcherOpen] = useState(false);
    const titleSwitcherButtonRef = useRef<HTMLButtonElement | null>(null);
    const titleSwitcherMenuRef = useRef<HTMLDivElement | null>(null);
    const { viewingVersion, viewingRevision, olderMeta, newerMeta } = versions;

    useDismiss(titleSwitcherOpen, [titleSwitcherMenuRef, titleSwitcherButtonRef], () => setTitleSwitcherOpen(false));


    useEffect(() => {
        setTitleSwitcherOpen(false);
    }, [canvasId]);

    const canSwitchCanvas = availableCanvases.length >= 2 && !!onSelectCanvas;
    const isCopilotExtension = canvasTypeOf(canvas) === 'copilot-extension';

    // On a phone-sized panel every button is at least 40 px, like the dashboard's other phone buttons.
    const tap = narrow ? 'max-md:min-h-10 max-md:min-w-10 max-md:inline-flex max-md:items-center max-md:justify-center' : '';
    const iconBtn = narrow ? `${ICON_BTN_CLASS} ${tap}` : ICON_BTN_CLASS;
    const canExport = !!canvas && !isCopilotExtension;
    const canShare = !!share && !viewingVersion;
    const menuItems: OverflowMenuItem[] = [];
    if (narrow && canExport) {
        if (!kind.isImage) menuItems.push({ key: 'export-copy', label: tr('canvas.copyContent'), group: 'export', onClick: () => void exporter.copyContent() });
        menuItems.push({ key: 'export-download', label: tr('canvas.downloadFile'), group: 'export', onClick: exporter.download });
        if (canvasTypeOf(canvas) !== 'kusto' && !kind.isHtml && !kind.isImage) {
            menuItems.push({ key: 'export-html', label: tr('canvas.exportAsHtml'), group: 'export', onClick: () => void exporter.exportHtml() });
        }
        if (canvasTypeOf(canvas) === 'markdown') {
            menuItems.push({ key: 'export-notes', label: tr('canvas.saveToNotes'), group: 'export', onClick: () => void exporter.saveToNotes() });
        }
    }
    if (narrow && canShare) menuItems.push({ key: 'share', label: tr('canvas.share'), group: 'share', onClick: () => {}, render: () => share!(true) });

    const heading = (<>
            <div className={titleAccessory ? 'relative min-w-0' : 'relative flex-1 min-w-0'}>
                {canSwitchCanvas ? (
                    <>
                        <button
                            ref={titleSwitcherButtonRef}
                            type="button"
                            className={`group flex max-w-full items-center gap-1 rounded px-1 py-0.5 -ml-1 text-left text-xs font-semibold text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d] focus:outline-none focus:ring-1 focus:ring-[#5b4bdb] ${tap}`}
                            title={title}
                            data-testid="canvas-panel-title"
                            aria-haspopup="menu"
                            aria-expanded={titleSwitcherOpen ? 'true' : 'false'}
                            onClick={() => setTitleSwitcherOpen(open => !open)}
                        >
                            <span className="truncate">{title}</span>
                            <span className="shrink-0 text-[#848484] group-hover:text-[#1e1e1e] dark:group-hover:text-[#cccccc]" data-testid="canvas-panel-title-chevron">
                                <ChevronDownIcon />
                            </span>
                        </button>
                        {titleSwitcherOpen && (
                            <div
                                ref={titleSwitcherMenuRef}
                                role="menu"
                                className="absolute left-0 top-full z-30 mt-1 min-w-[200px] max-w-[320px] rounded-md border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#252526] shadow-lg py-1"
                                data-testid="canvas-panel-title-menu"
                            >
                                {availableCanvases.map(item => {
                                    const itemId = canvasIdOf(item);
                                    const active = itemId === canvasId;
                                    return (
                                        <button
                                            key={itemId}
                                            type="button"
                                            role="menuitem"
                                            aria-current={active ? 'true' : undefined}
                                            className={`block w-full px-3 py-2 text-left text-[12px] truncate ${active ? 'bg-[#f2f1fd] dark:bg-[#2b2752] text-[#4a3bcc] dark:text-[#9cdcfe] font-semibold' : 'text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]'}`}
                                            data-testid="canvas-panel-title-option"
                                            data-canvas-id={itemId}
                                            title={item.name}
                                            onClick={() => { setTitleSwitcherOpen(false); onSelectCanvas?.(itemId); }}
                                        >
                                            {item.name}
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </>
                ) : (
                    <span className="block text-xs font-semibold truncate text-[#1e1e1e] dark:text-[#cccccc]" title={title} data-testid="canvas-panel-title">
                        {title}
                    </span>
                )}
            </div>
            {titleAccessory && <div className="flex flex-1 min-w-0 items-center">{titleAccessory}</div>}
            {kind.isCode && (
                <span className="text-[9px] uppercase px-1 py-0.5 rounded border border-[#e0e0e0] dark:border-[#474749] text-[#848484] shrink-0" data-testid="canvas-panel-language">
                    {canvasLanguageOf(canvas) ?? tr('canvas.code')}
                </span>
            )}
            {isCopilotExtension && (
                <span className="text-[9px] uppercase px-1 py-0.5 rounded border border-violet-300 dark:border-violet-700 text-violet-600 dark:text-violet-300 shrink-0" data-testid="canvas-panel-extension-badge">
                    {tr('canvas.extension')}
                </span>
            )}
            {kind.isExcalidraw && (
                <span className="text-[9px] uppercase px-1 py-0.5 rounded border border-sky-300 dark:border-sky-700 text-sky-600 dark:text-sky-300 shrink-0" data-testid="canvas-panel-excalidraw-badge">
                    {tr('canvas.diagram')}
                </span>
            )}
            {(kind.isHtml || kind.isImage) && (
                <span className="text-[9px] uppercase px-1 py-0.5 rounded border border-amber-300 dark:border-amber-700 text-amber-600 dark:text-amber-300 shrink-0" data-testid="canvas-panel-kind-badge">
                    {kind.isHtml ? tr('canvas.html') : tr('canvas.image')}
                </span>
            )}
            {kind.isKusto && (
                <span className="text-[9px] uppercase px-1 py-0.5 rounded border border-emerald-300 dark:border-emerald-700 text-emerald-600 dark:text-emerald-300 shrink-0" data-testid="canvas-panel-kusto-badge">
                    {tr('canvas.kusto')}
                </span>
            )}
    </>);
    return (
        <div ref={rootRef} data-narrow={narrow ? 'true' : 'false'}
            className={narrow
                ? 'flex flex-wrap items-center gap-x-1 gap-y-1 px-2 py-1.5 border-b border-[#e0e0e0] dark:border-[#474749] shrink-0'
                : 'flex items-center gap-2 px-3 py-2 border-b border-[#e0e0e0] dark:border-[#474749] shrink-0'}>
            {narrow
                ? <div className={`flex basis-full min-w-0 items-center gap-2 px-1 ${hostShowsTitleWhenNarrow ? 'max-md:hidden' : ''}`} data-testid="canvas-panel-heading">{heading}</div>
                : heading}
            {canvas && !isCopilotExtension && (
                <span className="flex items-center gap-0.5 text-[10px] text-[#848484] shrink-0">
                    <button
                        type="button"
                        className={`px-1 rounded disabled:opacity-30 enabled:hover:bg-[#e8e8e8] dark:enabled:hover:bg-[#2d2d2d] ${tap}`}
                        disabled={!olderMeta}
                        onClick={() => olderMeta && versions.openVersion(olderMeta)}
                        aria-label={tr('canvas.viewOlderVersion')}
                        data-testid="canvas-panel-version-older"
                    >
                        ‹
                    </button>
                    <span data-testid="canvas-panel-revision">{tr('canvas.revViewingRevision', { viewingRevision })}</span>
                    <button
                        type="button"
                        className={`px-1 rounded disabled:opacity-30 enabled:hover:bg-[#e8e8e8] dark:enabled:hover:bg-[#2d2d2d] ${tap}`}
                        disabled={!viewingVersion}
                        onClick={() => newerMeta ? versions.openVersion(newerMeta) : versions.backToLatest()}
                        aria-label={tr('canvas.viewNewerVersion')}
                        data-testid="canvas-panel-version-newer"
                    >
                        ›
                    </button>
                </span>
            )}
            {statusLabel && !viewingVersion && !isCopilotExtension && (
                <span
                    className={`text-[10px] shrink-0 ${saveState === 'conflict' || saveState === 'error' ? 'text-red-500' : 'text-[#848484]'}`}
                    data-testid="canvas-panel-save-state"
                >
                    {statusLabel}
                </span>
            )}
            {/* Excalidraw, Kusto and image records have their own view — no Edit affordance. */}
            {!viewingVersion && !kind.isExcalidraw && !kind.isKusto && !kind.isImage && !isCopilotExtension && (
                <div className="flex rounded-md border border-[#e0e0e0] dark:border-[#3c3c3c] overflow-hidden shrink-0">
                    <button
                        type="button"
                        className={`px-2 py-0.5 text-[11px] transition-colors ${tap} ${mode === 'preview' ? 'bg-[#5b4bdb] text-white font-medium' : 'text-[#616161] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]'}`}
                        onClick={() => onModeChange('preview')}
                        data-testid="canvas-panel-mode-preview"
                    >
                        {tr('canvas.preview')}
                    </button>
                    <button
                        type="button"
                        className={`px-2 py-0.5 text-[11px] transition-colors ${tap} ${mode === 'edit' ? 'bg-[#5b4bdb] text-white font-medium' : 'text-[#616161] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]'}`}
                        onClick={() => onModeChange('edit')}
                        data-testid="canvas-panel-mode-edit"
                    >
                        {tr('common.edit')}
                    </button>
                </div>
            )}
            {narrow && canExport && exporter.exportStatus && (
                <span className="text-[10px] text-[#848484] px-1" data-testid="canvas-panel-export-status">{exporter.exportStatus}</span>
            )}
            {!narrow && canExport && (
                <div className="relative shrink-0">
                    {exporter.exportStatus ? (
                        <span className="text-[10px] text-[#848484] px-1" data-testid="canvas-panel-export-status">{exporter.exportStatus}</span>
                    ) : (
                        <button
                            type="button"
                            className="px-2 py-0.5 text-[11px] rounded text-[#616161] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d] transition-colors"
                            onClick={() => exporter.setExportOpen(open => !open)}
                            data-testid="canvas-panel-export"
                        >
                            {tr('canvas.export')}
                        </button>
                    )}
                    {exporter.exportOpen && (
                        <div className="absolute right-0 top-6 z-20 min-w-[150px] rounded-md border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#252526] shadow-md py-1" data-testid="canvas-panel-export-menu">
                            {!kind.isImage && (
                                <button type="button" className="block w-full text-left px-3 py-1.5 text-[12px] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]" onClick={() => void exporter.copyContent()} data-testid="canvas-panel-export-copy">
                                    {tr('canvas.copyContent')}
                                </button>
                            )}
                            <button type="button" className="block w-full text-left px-3 py-1.5 text-[12px] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]" onClick={exporter.download} data-testid="canvas-panel-export-download">
                                {tr('canvas.downloadFile')}
                            </button>
                            {canvasTypeOf(canvas) !== 'kusto' && !kind.isHtml && !kind.isImage && (
                                <button
                                    type="button"
                                    className="block w-full text-left px-3 py-1.5 text-[12px] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]"
                                    onClick={() => void exporter.exportHtml()}
                                    data-testid="canvas-panel-export-html"
                                >
                                    {tr('canvas.exportAsHtml')}
                                </button>
                            )}
                            {canvasTypeOf(canvas) === 'markdown' && (
                                <button type="button" className="block w-full text-left px-3 py-1.5 text-[12px] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]" onClick={() => void exporter.saveToNotes()} data-testid="canvas-panel-export-notes">
                                    {tr('canvas.saveToNotes')}
                                </button>
                            )}
                        </div>
                    )}
                </div>
            )}
            {!viewingVersion && !narrow && share?.(false)}
            {/* Kusto-only: creating a query from a markdown/extension/excalidraw
                canvas is unrelated to what the user is looking at. */}
            {kustoEnabled && kind.isKusto && (
                <button
                    type="button"
                    className="px-2 py-0.5 text-[11px] rounded text-[#616161] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d] transition-colors disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
                    onClick={onCreateKusto}
                    disabled={creatingKusto}
                    title={tr('canvas.createANewBlankKustoQuery')}
                    data-testid="canvas-panel-new-kusto"
                >
                    {creatingKusto ? tr('canvas.creating') : tr('canvas.newKustoQuery')}
                </button>
            )}
            {onReloadExtension && (
                <button type="button" className={iconBtn} onClick={onReloadExtension}
                    disabled={reloadExtensionDisabled}
                    aria-label={tr('canvas.reloadCanvasExtension')} title={tr('canvas.reloadCanvasExtension')}
                    data-testid="canvas-panel-reload-extension">
                    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="M13 6a5 5 0 10.1 4M13 2v4H9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                </button>
            )}
            {comments && (
                <button
                    type="button"
                    className={`${iconBtn} w-auto px-1 gap-0.5 ${comments.open ? 'text-[#5b4bdb] dark:text-[#8577f5] bg-[#efedfc] dark:bg-[#2d2a45]' : ''}`}
                    onClick={comments.onToggle}
                    aria-label={comments.open ? tr('canvas.hideComments') : tr('canvas.showComments')}
                    aria-pressed={comments.open}
                    title={tr('canvas.comments')}
                    data-testid="canvas-panel-comments-toggle"
                >
                    <CommentIcon />
                    {comments.unresolved > 0 && <span className="text-[11px] font-semibold tabular-nums">{comments.unresolved}</span>}
                </button>
            )}
            {onPopOut && !isFullscreen && !isCopilotExtension && (
                <button
                    type="button"
                    className={iconBtn}
                    onClick={onPopOut}
                    aria-label={tr('canvas.openCanvasInANewWindow')}
                    title={tr('canvas.popOutToNewWindow')}
                    data-testid="canvas-panel-popout"
                >
                    <PopOutIcon />
                </button>
            )}
            <button
                type="button"
                className={iconBtn}
                onClick={onToggleFullscreen}
                aria-label={isFullscreen ? tr('canvas.exitFullscreen') : tr('canvas.expandCanvasToFullscreen')}
                title={isFullscreen ? tr('canvas.exitFullscreenEsc') : tr('canvas.fullscreen')}
                data-testid="canvas-panel-fullscreen"
            >
                {isFullscreen ? <CollapseIcon /> : <ExpandIcon />}
            </button>
            {menuItems.length > 0 && <ChatHeaderOverflowMenu items={menuItems} ariaLabel={tr('chat.moreActions')} triggerClassName={tap} />}
            {onClose && (
                <button
                    type="button"
                    className={iconBtn}
                    onClick={onClose}
                    aria-label={tr('canvas.closeCanvasPanel')}
                    title={tr('common.close')}
                    data-testid="canvas-panel-close"
                >
                    <CloseIcon />
                </button>
            )}
        </div>
    );
}
