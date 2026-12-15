/**
 * CanvasPanel — side panel rendering a chat-linked canvas.
 *
 * This is a composition root: it owns the public props, the workspace-routed
 * client, fullscreen chrome, and layout. Everything else lives in kernels:
 *
 *  - `useCanvasRecord`   — load, live `canvas-updated` reconciliation, reload
 *                          nonce, debounced revision-checked autosave, conflicts
 *  - `useCanvasVersions` — per-revision browsing and restore-as-latest
 *  - `useCanvasComments` — selection anchoring, comment CRUD, send-to-AI batch
 *  - `useCanvasExport`   — copy / download / save-to-Notes / export-as-HTML
 *  - `useCreateKustoCanvas` — AC-07 blank Kusto canvas creation
 *
 * and in the presentational pieces under `components/` (header, banners, body
 * renderer, selection toolbar, comments panel).
 *
 * The AI edits the canvas through the canvas LLM tools (live updates arrive via
 * the `canvas-updated` SSE event surfaced by `useChatSSE`); the user edits it
 * directly here in Edit mode. A 409 save conflict or a remote AI update over
 * local unsaved edits shows a banner offering to load the latest server version.
 *
 * Canvas types: markdown, `code` (Monaco + fenced preview, SVG code rendered),
 * `excalidraw` (view-only scene), `extension` (sandboxed-iframe UI over JSON
 * shared state), `copilot-extension` (desktop-only guest), and `kusto`
 * (live query + table/chart).
 *
 * The routed client stays here — every kernel receives it explicitly, so remote
 * clone workspaces keep hitting the workspace-owning server (AC-07).
 */

import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { File } from '@plusplusoneplusplus/coc-api';
import { canvasIdOf, canvasTypeOf, chatIdOf, revisionOf, type CanvasDoc } from './canvasRecords';
import { useCocClient, useUnresolvedRemoteServer } from '../../repos/cloneRouting';
import { RemoteServerPending } from './components/RemoteServerPending';
import { ContextMenu, type ContextMenuItem } from '../../tasks/comments/ContextMenu';
import { copyImageToClipboard } from '../../utils/format';
import { ToastContext } from '../../contexts/ToastContext';
import { isKustoEnabled } from '../../utils/config';
import { canvasKind, saveStatusLabel, type ViewMode } from './canvas-panel-model';
import { useCanvasRecord } from './hooks/useCanvasRecord';
import { useCanvasVersions } from './hooks/useCanvasVersions';
import { useCanvasComments } from './hooks/useCanvasComments';
import { useCanvasSelection } from './hooks/useCanvasSelection';
import { useCanvasExport } from './hooks/useCanvasExport';
import { useCreateKustoCanvas } from './hooks/useCreateKustoCanvas';
import { CanvasPanelHeader } from './components/CanvasPanelHeader';
import { CanvasPanelBanners } from './components/CanvasPanelBanners';
import { CanvasSelectionToolbar } from './components/CanvasSelectionToolbar';
import { CanvasBodyRenderer } from './components/CanvasBodyRenderer';
import { CanvasCommentsPanel } from './components/CanvasCommentsPanel';
import type { CanvasUpdatedEvent } from '../chat/hooks/useChatSSE';

export interface CanvasPanelProps {
    /** Only the unified canvas tab may attach a desktop extension guest. */
    allowDesktopGuest?: boolean;
    /** Concrete owner route; null pins this resource to the page-origin server. */
    routingRef?: string | null;
    workspaceId: string;
    canvasId: string;
    /** Latest live canvas event from the chat SSE stream (AI edits). */
    liveEvent: CanvasUpdatedEvent | null;
    onClose?: () => void;
    /** Prefills the chat composer with a selection-targeted edit prompt. */
    onAskAi?: (prompt: string) => void;
    /** Appends selection context to the owning chat's draft without sending. */
    onAttachToChat?: (context: string) => void;
    /** Sends a message to the AI through the normal follow-up path (turn-boundary delivery when busy). */
    onSendToAi?: (message: string) => Promise<void>;
    /** Notifies the host when the panel enters/exits fullscreen (for layout adjustments). */
    onFullscreenChange?: (fullscreen: boolean) => void;
    /** Opens the canvas in a standalone pop-out window. Hidden when omitted (e.g. inside the pop-out itself). */
    onPopOut?: () => void;
    /** All agent canvases linked to the current conversation, in API order. */
    availableCanvases?: File[];
    /** Switches the host panel to another linked agent canvas. */
    onSelectCanvas?: (canvasId: string) => void;
    /** Host-provided control shown right after the title (e.g. the unified panel's canvas switcher). */
    titleAccessory?: ReactNode;
    /** Notifies the host that a new canvas was created here (AC-07) so it can refresh its list. */
    onCanvasCreated?: (canvasId: string) => void;
    /** Bumping this value forces a reload from the server (used by the pop-out window on focus). */
    reloadNonce?: number;
    /** The saved title, once known, so a host can label its tab. */
    onTitleChange?: (title: string) => void;
    /**
     * Reports unsaved-edit state to the host, so a panel that hides this canvas
     * behind another tab can still show that it holds unwritten work. Reports
     * clean on unmount.
     */
    onDirtyChange?: (dirty: boolean) => void;
    /**
     * Publishes a way to flush the autosave debounce and write the draft now,
     * so a host closing this canvas can save without the user coming back to it.
     * Registers `null` on unmount.
     */
    onRegisterSave?: (save: (() => Promise<boolean>) | null) => void;
}

/**
 * A `remote:` routing reference whose server is not registered yet shows a wait
 * state: the routed client would fall back to this machine and answer 404 for a
 * workspace it does not have.
 */
export function CanvasPanel(props: CanvasPanelProps) {
    const target = props.routingRef === null ? null : props.routingRef ?? props.workspaceId;
    const pendingServer = useUnresolvedRemoteServer(target);
    if (pendingServer) return <RemoteServerPending serverId={pendingServer} />;
    return <CanvasPanelBody {...props} />;
}

function CanvasPanelBody({
    workspaceId, routingRef, canvasId, liveEvent, onClose, onAskAi, onAttachToChat, onSendToAi, onFullscreenChange,
    onPopOut, availableCanvases = [], onSelectCanvas, titleAccessory, onCanvasCreated, reloadNonce, onTitleChange,
    onDirtyChange, onRegisterSave, allowDesktopGuest = false,
}: CanvasPanelProps) {
    // AC-07: canvas get/save/versions/comments + save-to-notes target the clone.
    const [extensionReload, setExtensionReload] = useState<{ run: () => void; disabled: boolean } | null>(null);
    const registerExtensionReload = useCallback((run: (() => void) | null, options?: { disabled?: boolean }) => {
        setExtensionReload(run ? { run, disabled: !!options?.disabled } : null);
    }, []);
    const client = useCocClient(routingRef === null ? undefined : routingRef ?? workspaceId);
    const [mode, setMode] = useState<ViewMode>('preview');
    const [isFullscreen, setIsFullscreen] = useState(false);
    // Right-click "Copy image" menu for inline preview images (position + resolved src).
    const [imageMenu, setImageMenu] = useState<{ x: number; y: number; src: string } | null>(null);
    // Optional — the panel renders inside a ToastProvider in the app and pop-out
    // shells, but tests may mount it bare, so degrade gracefully when absent.
    const toast = useContext(ToastContext);
    const notify = useCallback((message: string, kind: 'error' | 'info') => {
        toast?.addToast(message, kind);
    }, [toast]);

    const record = useCanvasRecord({ client, workspaceId, canvasId, liveEvent, reloadNonce });
    const { canvas, canvasRef, loadNonce, adoptSaved } = record;
    const canvasType = canvasTypeOf(canvas);
    const isCopilotExtension = canvasType === 'copilot-extension';

    const versions = useCanvasVersions({
        client, workspaceId, canvasId, canvas, canvasRef, loadNonce: isCopilotExtension ? 0 : loadNonce,
        adoptSaved, setSaveState: record.setSaveState,
    });
    const comments = useCanvasComments({
        client, workspaceId, canvasId, canvas, canvasRef, loadNonce: isCopilotExtension ? 0 : loadNonce,
        onAskAi: canvasType === 'markdown' ? onAttachToChat ?? onAskAi : onAskAi, onSendToAi,
    });
    const exporter = useCanvasExport({ client, workspaceId, canvasRef, notify });
    const kusto = useCreateKustoCanvas({
        client, workspaceId, canvasRef, availableCanvases, onCanvasCreated, onSelectCanvas, notify,
    });

    // Host seams (unified right panel): the same contract `PreviewPane` offers —
    // report dirtiness whenever it flips plus clean on unmount, and publish one
    // stable save entry point for the life of the mount.
    const dirty = record.dirty;
    useEffect(() => {
        onDirtyChange?.(dirty);
    }, [dirty, onDirtyChange]);
    useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);

    const saveNowRef = useRef(record.saveNow);
    saveNowRef.current = record.saveNow;
    useEffect(() => {
        if (!onRegisterSave) return;
        onRegisterSave(() => saveNowRef.current());
        return () => onRegisterSave(null);
    }, [onRegisterSave]);

    const toggleFullscreen = useCallback(() => {
        setIsFullscreen(prev => {
            const next = !prev;
            onFullscreenChange?.(next);
            return next;
        });
    }, [onFullscreenChange]);

    // Exit fullscreen on Escape
    useEffect(() => {
        if (!isFullscreen) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                setIsFullscreen(false);
                onFullscreenChange?.(false);
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [isFullscreen, onFullscreenChange]);

    const { viewingVersion } = versions;
    const displayedContent = viewingVersion ? viewingVersion.content : (canvas?.content ?? '');
    const kind = canvasKind(canvas, displayedContent);
    const panelTitle = canvas?.name || availableCanvases.find(item => canvasIdOf(item) === canvasId)?.name || 'Canvas';
    useEffect(() => {
        if (canvas?.name) onTitleChange?.(canvas.name);
    }, [canvas?.name, onTitleChange]);

    const selectionContainerRef = useRef<HTMLDivElement>(null);
    const selectionContentRef = useRef<HTMLDivElement>(null);
    const selectionActionsRef = useRef<HTMLDivElement>(null);
    const markdownSelection = useCanvasSelection({
        containerRef: selectionContainerRef, contentRef: selectionContentRef, actionsRef: selectionActionsRef,
        documentKey: JSON.stringify([workspaceId, routingRef, canvasId, chatIdOf(canvas), revisionOf(canvas), record.loading, mode, record.draft, displayedContent]),
        enabled: canvasType === 'markdown' && !viewingVersion && !record.loading && !record.loadError,
        editing: mode === 'edit', onSelectionChange: comments.setSelection,
        onComment: comments.startComment, onAttach: comments.askAi,
    });

    const handleCanvasSaved = useCallback((saved: CanvasDoc) => adoptSaved(saved), [adoptSaved]);

    const imageMenuItems = useMemo((): ContextMenuItem[] => [{
        label: 'Copy image',
        icon: '🖼️',
        onClick: async () => {
            if (!imageMenu) return;
            try {
                await copyImageToClipboard(imageMenu.src);
            } catch {
                notify('Failed to copy image', 'error');
            }
        },
    }], [imageMenu, notify]);

    return (
        <div
            className={isFullscreen
                ? 'fixed inset-0 z-50 flex flex-col min-h-0 bg-[#fafafa] dark:bg-[#1e1e1e]'
                : 'flex flex-col h-full min-h-0 bg-[#fafafa] dark:bg-[#1e1e1e]'}
            data-testid="canvas-panel"
            data-fullscreen={isFullscreen ? 'true' : 'false'}
        >
            <CanvasPanelHeader
                canvas={canvas}
                canvasId={canvasId}
                title={panelTitle}
                kind={kind}
                availableCanvases={availableCanvases}
                onSelectCanvas={onSelectCanvas}
                titleAccessory={titleAccessory}
                versions={versions}
                exporter={exporter}
                saveState={record.saveState}
                statusLabel={saveStatusLabel(record.saveState, record.dirty)}
                mode={mode}
                onModeChange={setMode}
                kustoEnabled={isKustoEnabled()}
                creatingKusto={kusto.creating}
                onCreateKusto={() => void kusto.create()}
                onReloadExtension={isCopilotExtension ? extensionReload?.run : undefined}
                reloadExtensionDisabled={extensionReload?.disabled}
                onPopOut={onPopOut}
                isFullscreen={isFullscreen}
                onToggleFullscreen={toggleFullscreen}
                onClose={onClose && (() => {
                    if (isFullscreen) { setIsFullscreen(false); onFullscreenChange?.(false); }
                    onClose();
                })}
            />

            <CanvasPanelBanners
                canvas={canvas}
                viewingVersion={viewingVersion}
                dirty={record.dirty}
                restoring={versions.restoring}
                onRestore={() => void versions.restore()}
                onBackToLatest={versions.backToLatest}
                saveState={record.saveState}
                remoteUpdatePending={record.remoteUpdatePending}
                onLoadLatest={() => void record.reload()}
            />

            {/* Body — relative wrapper so the selection/comment overlays float
                above the content instead of pushing it and shifting the text. */}
            <div ref={selectionContainerRef} className="relative flex-1 min-h-0">
                <CanvasSelectionToolbar
                    selection={comments.selection}
                    visible={!viewingVersion && !isCopilotExtension}
                    actionsRef={selectionActionsRef}
                    floating={canvasType === 'markdown'}
                    position={markdownSelection.position}
                    onDismiss={markdownSelection.dismiss}
                    onAskAi={(onAskAi || onAttachToChat) && (canvasType === 'markdown' ? markdownSelection.attach : () => comments.askAi())}
                    onStartComment={canvasType === 'markdown' ? markdownSelection.comment : () => comments.startComment()}
                    commentAnchor={comments.commentAnchor}
                    commentDraft={comments.commentDraft}
                    onCommentDraftChange={comments.setCommentDraft}
                    onSubmitComment={() => void comments.submitComment()}
                    onCancelComment={comments.cancelComment}
                />

                <div ref={selectionContentRef} className="h-full overflow-y-auto">
                    <CanvasBodyRenderer
                        allowDesktopGuest={allowDesktopGuest}
                        onRegisterExtensionReload={registerExtensionReload}
                        routingRef={routingRef}
                        workspaceId={workspaceId}
                        canvasId={canvasId}
                        loading={record.loading}
                        loadError={record.loadError}
                        canvas={canvas}
                        kind={kind}
                        viewingVersion={viewingVersion}
                        viewingRevision={versions.viewingRevision}
                        displayedContent={displayedContent}
                        mode={mode}
                        draft={record.draft}
                        onDraftChange={record.editDraft}
                        onCanvasSaved={handleCanvasSaved}
                        onSelectionChange={canvasType === 'markdown' ? undefined : comments.setSelection}
                        onImageMenu={setImageMenu}
                        notify={notify}
                    />
                </div>
            </div>

            {!viewingVersion && !isCopilotExtension && (
                <CanvasCommentsPanel
                    comments={comments.comments}
                    openComments={comments.openComments}
                    sending={comments.sendingComments}
                    onSend={onSendToAi && (() => void comments.sendComments())}
                    onDelete={id => void comments.deleteComment(id)}
                    onUpdate={(id, request) => void comments.updateComment(id, request)}
                    onReply={(id, text) => void comments.replyToComment(id, text)}
                />
            )}

            {/* Right-click "Copy image" menu for inline preview images. */}
            {imageMenu && (
                <ContextMenu
                    position={{ x: imageMenu.x, y: imageMenu.y }}
                    items={imageMenuItems}
                    onClose={() => setImageMenu(null)}
                />
            )}
        </div>
    );
}
