/**
 * CanvasBodyRenderer — picks the render branch for the canvas body.
 *
 * Branch order matters and mirrors the panel's rules:
 *  1. loading / load error
 *  2. Installed Copilot extensions — unified desktop guest or a plain fallback
 *  3. Excalidraw scenes, Kusto canvases and image artifacts — host-rendered
 *     views, including history revisions, so their content never reaches the
 *     markdown pipeline
 *  4. Edit mode — Monaco for code and HTML artifacts, a plain textarea otherwise
 *  5. SVG code canvases — the isolated SVG render surface
 *  6. HTML artifacts — a sandboxed iframe (see HtmlArtifactView)
 *  7. everything else — the chat markdown renderer
 *
 * History views are read-only: no edit branch is reachable while
 * `viewingVersion` is set.
 */

import { useCallback, useMemo } from 'react';
import { canvasLanguageOf, canvasTypeOf, type CanvasDoc } from '../canvasRecords';
import { MarkdownFileLinkScope } from '../../../shared/file-path/MarkdownFileLinkScope';
import { MarkdownView } from '../../../shared/MarkdownView';
import { panelBrowserLinkFromClick, requestPanelBrowserTab } from '../../../shared/file-path/browser-bridge';
import { useUnifiedPanelHost } from '../../repo-detail/unified-right-panel/unifiedPanelHost';
import { chatMarkdownToHtml } from '../../chat/conversation/markdownHtml';
import { copySelectionWithInlineImages } from '../../../utils/format';
import { MonacoFileEditor } from '../../repo-detail/explorer/MonacoFileEditor';
import { ExcalidrawSceneView, parseSceneContent } from '../../diagrams';
import { KustoView } from '../KustoView';
import { SvgCanvasView } from '../SvgCanvasView';
import { HtmlArtifactView } from '../HtmlArtifactView';
import { ImageArtifactView } from '../ImageArtifactView';
import { CopilotExtensionCanvasView, parseExtensionRuntimeReload } from '../CopilotExtensionCanvasView';
import { monacoLanguageFor, previewMarkdownFor, type CanvasKind, type ViewMode } from '../canvas-panel-model';

export interface CanvasBodyRendererProps {
    allowDesktopGuest?: boolean;
    onRegisterExtensionReload?: (reload: (() => void) | null, options?: { disabled?: boolean }) => void;
    routingRef?: string | null;
    workspaceId: string;
    canvasId: string;
    loading: boolean;
    loadError: string | null;
    canvas: CanvasDoc | null;
    kind: CanvasKind;
    viewingVersion: CanvasDoc | null;
    viewingRevision: number;
    /** Content on screen — an older revision while browsing history. */
    displayedContent: string;
    mode: ViewMode;
    draft: string;
    onDraftChange: (next: string) => void;
    /** Interactive views (Kusto, extension) save through their own path. */
    onCanvasSaved: (saved: CanvasDoc) => void;
    onSelectionChange?: (text: string | null) => void;
    onImageMenu: (menu: { x: number; y: number; src: string }) => void;
    notify: (message: string, kind: 'error' | 'info') => void;
}

export function CanvasBodyRenderer({
    workspaceId, routingRef, canvasId, loading, loadError, canvas, kind, viewingVersion, viewingRevision,
    displayedContent, mode, draft, onDraftChange, onCanvasSaved, onSelectionChange, onImageMenu, notify,
    allowDesktopGuest = false, onRegisterExtensionReload,
}: CanvasBodyRendererProps) {
    const excalidrawScene = useMemo(
        () => (kind.isExcalidraw ? parseSceneContent(displayedContent) : null),
        [kind.isExcalidraw, displayedContent],
    );
    const canvasType = canvasTypeOf(canvas);
    const previewMarkdown = previewMarkdownFor(kind, canvas, displayedContent, !!viewingVersion);
    // Canvas Preview uses the chat's clean marked-based renderer so markdown
    // source markers (###, **, backticks, >, list bullets, link URL syntax) are
    // fully rendered instead of shown as faded hint spans. Diff/file/task
    // previews keep the editor-style forge renderer (useMarkdownPreview).
    // SVG fences only activate for markdown canvases; code canvases already
    // route to SvgCanvasView, and ordinary code canvases stay as source.
    const svgFenceEnabled = !kind.isCode && !kind.isExcalidraw && !kind.isHtml;
    const previewHtml = useMemo(
        () => chatMarkdownToHtml(previewMarkdown, workspaceId, { svgFenceEnabled, canvasEmbedEnabled: canvasType === 'markdown' }),
        [previewMarkdown, workspaceId, svgFenceEnabled, canvasType],
    );

    const handlePreviewMouseUp = useCallback(() => {
        const text = window.getSelection()?.toString().trim() ?? '';
        onSelectionChange?.(text.length > 0 ? text : null);
    }, [onSelectionChange]);

    // Right-clicking an inline markdown image opens a custom "Copy image" menu.
    // Images come from `dangerouslySetInnerHTML`, so there is no per-image React
    // node — detection is event-delegation based. The native browser menu is
    // suppressed only when the pointer is over an inline image; anywhere else in
    // the preview the native menu is left untouched.
    const handlePreviewContextMenu = useCallback((e: React.MouseEvent) => {
        const target = e.target as unknown;
        if (target instanceof HTMLImageElement && target.classList.contains('chat-inline-image')) {
            e.preventDefault();
            onImageMenu({ x: e.clientX, y: e.clientY, src: target.currentSrc || target.src });
        }
    }, [onImageMenu]);

    // Native Ctrl+C over the preview: when the selection includes an inline
    // image, inline it as a base64 data-URI so it survives a paste into Word /
    // Google Docs / rich email (relative proxy URLs are otherwise dropped).
    // Text-only selections fall through to the browser's native copy untouched.
    const handlePreviewCopy = useCallback((e: React.ClipboardEvent<HTMLDivElement>) => {
        const result = copySelectionWithInlineImages(
            window.getSelection(),
            e.clipboardData,
            () => e.preventDefault(),
        );
        if (result) {
            result.catch(() => notify('Failed to copy image with formatting', 'error'));
        }
    }, [notify]);

    // A plain click on a web link opens a browser tab in the hosting right
    // panel, owned by this canvas's clone and the chat the panel shows. Without
    // a panel or desktop browser view, the link keeps its normal behavior.
    const panelHost = useUnifiedPanelHost();
    const handlePreviewClick = useCallback((e: React.MouseEvent) => {
        if (!panelHost) return;
        const link = panelBrowserLinkFromClick(e.nativeEvent);
        // Absolute links back into the dashboard keep their app behavior.
        if (!link || link.origin === window.location.origin) return;
        const opened = requestPanelBrowserTab(link.getAttribute('href')!, {
            scopeWorkspaceId: panelHost.workspaceId,
            workspaceId,
            ...(routingRef === undefined ? {} : { routingRef }),
            chatId: panelHost.chatId,
        });
        if (opened) e.preventDefault();
    }, [panelHost, workspaceId, routingRef]);

    const handleEditorSelect = useCallback((e: React.SyntheticEvent<HTMLTextAreaElement>) => {
        const target = e.currentTarget;
        const text = target.value.substring(target.selectionStart ?? 0, target.selectionEnd ?? 0).trim();
        onSelectionChange?.(text.length > 0 ? text : null);
    }, [onSelectionChange]);

    if (loading) {
        return <div className="text-xs text-[#848484] py-6 text-center">Loading canvas…</div>;
    }
    if (loadError) {
        return <div className="text-xs text-red-500 py-6 text-center" data-testid="canvas-panel-error">{loadError}</div>;
    }
    if (canvas && canvasType === 'copilot-extension') {
        return <CopilotExtensionCanvasView
            workspaceId={workspaceId}
            routingRef={routingRef}
            canvasId={canvasId}
            runtimeReload={parseExtensionRuntimeReload(canvas.content)}
            allowDesktopGuest={allowDesktopGuest}
            onRegisterReload={onRegisterExtensionReload}
        />;
    }
    if (kind.isExcalidraw && excalidrawScene) {
        return (
            <ExcalidrawSceneView
                scene={excalidrawScene}
                className="h-full min-h-[200px]"
                data-testid="canvas-panel-excalidraw"
            />
        );
    }
    if (kind.isImage && canvas) {
        return <ImageArtifactView content={displayedContent} mimeType={canvas.document?.mimeType || undefined} title={canvas.name} />;
    }
    if (kind.isKusto && canvas) {
        return (
            <KustoView
                routingRef={routingRef}
                workspaceId={workspaceId}
                canvas={viewingVersion
                    ? { ...canvas, content: displayedContent, revision: viewingVersion.revision }
                    : canvas}
                onCanvasSaved={viewingVersion ? undefined : onCanvasSaved}
                readOnly={!!viewingVersion}
            />
        );
    }
    if (!viewingVersion && mode === 'edit' && (kind.isCode || kind.isHtml)) {
        return (
            <div className="h-full min-h-[200px]" data-testid="canvas-panel-code-editor">
                <MonacoFileEditor
                    value={draft}
                    language={kind.isHtml ? 'html' : monacoLanguageFor(canvasLanguageOf(canvas))}
                    onChange={onDraftChange}
                />
            </div>
        );
    }
    if (!viewingVersion && mode === 'edit') {
        return (
            <textarea
                className="w-full h-full min-h-[200px] text-xs p-3 bg-transparent resize-none font-mono outline-none"
                value={draft}
                onChange={e => onDraftChange(e.target.value)}
                onSelect={handleEditorSelect}
                data-testid="canvas-panel-editor"
            />
        );
    }
    if (kind.isSvg) {
        return (
            <SvgCanvasView
                key={`${canvasId}:${viewingRevision}`}
                source={displayedContent}
                sourceHtml={previewHtml}
            />
        );
    }
    if (kind.isHtml) {
        return (
            <HtmlArtifactView
                key={`${canvasId}:${viewingRevision}`}
                source={displayedContent}
                sourceHtml={previewHtml}
                title={canvas?.name || 'HTML artifact'}
            />
        );
    }
    return (
        <MarkdownFileLinkScope workspaceId={workspaceId} routingRef={routingRef}>
            <div
                className="canvas-mermaid-preview text-xs p-3"
                data-testid="canvas-panel-preview"
                onMouseUp={handlePreviewMouseUp}
                onClick={handlePreviewClick}
                onContextMenu={handlePreviewContextMenu}
                onCopy={handlePreviewCopy}
            >
                {previewMarkdown.trim()
                    ? <MarkdownView
                        key={JSON.stringify({ workspaceId, routingRef, canvasId })}
                        html={previewHtml}
                        tableWrapToggle
                    />
                    : <span className="italic text-[#848484]">Empty canvas.</span>}
            </div>
        </MarkdownFileLinkScope>
    );
}
