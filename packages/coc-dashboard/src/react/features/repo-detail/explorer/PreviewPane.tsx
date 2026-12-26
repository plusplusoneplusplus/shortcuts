/**
 * PreviewPane — the Explorer's file preview: a full-bleed viewer plus a floating close/save toolbar.
 *
 * Composition only.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Spinner, Button } from '../../../ui';
import { FileViewer } from '../../../shared/file-viewer/FileViewer';
import { FileSaveConflict } from '../../../shared/file-viewer/FileSaveConflict';
import type {
    EditorModelMountContext,
    EditorNavigationController,
    EditorNavigationReason,
    EditorNavigationSnapshot,
} from '../../../shared/file-viewer/MonacoFileEditor';
import { mountNonEditableModel } from '../../../shared/file-viewer/nonEditableMonacoModel';
import { ReloadFromDiskButton } from '../../../shared/file-viewer/ReloadFromDiskButton';
import { UnifiedPanelCloseConfirm } from '../unified-right-panel/UnifiedPanelCloseConfirm';
import { useMarkdownPreview } from '../../../hooks/ui/useMarkdownPreview';
import { MarkdownSelectionAttachPill } from '../../../shared/markdown-document/MarkdownSelectionAttachPill';
import { LanguageStatusBadge } from '../../language-servers/LanguageStatusBadge';
import { useLanguageServerInstall } from '../../language-servers/useLanguageServerInstall';
import { supportsFeature } from '../../language-servers/languageProviders';
import { BinaryRevealAction } from './BinaryRevealAction';
import { MarkdownFileLinkScope } from '../../../shared/file-path/MarkdownFileLinkScope';
import { workspaceImageResolver, workspacePreviewUrl } from '../../../shared/file-viewer/workspacePreview';
import type { ResolveImageSrc } from '../../../../shared/markdown/safeHtml';
import { resolveLineRange, toLines } from '../../../shared/file-viewer/lineRange';
import { resolveFilePreviewIdentity, type DefinitionOwner } from './filePreviewIdentity';
import {
    useFilePreviewSession,
    type FileReloadControl,
    type PreviewStatus,
    type PreviewExternalNavigateTarget,
    type PreviewNavigateTarget,
} from './useFilePreviewSession';
import { usePreviewModelAttachment } from './usePreviewModelAttachment';
import { isRepoRelativePath, useEditorFileBlame, type FileBlameHostProps } from '../unified-right-panel/useEditorFileBlame';
import { tr } from '../../../../i18n';

export type { FileReloadControl, PreviewStatus } from './useFilePreviewSession';

export interface PreviewPaneProps extends FileBlameHostProps {
    editingScope?: string;
    repoId: string;
    /** Concrete clone identity for file I/O and language transport routing. */
    routingRef?: string | null;
    /** Live repo-group members whose definition sources this pane may preview. */
    definitionPreviewOwners?: readonly DefinitionOwner[];
    /** Relative path from repo root, or prefixed with TRUSTED_PATH_PREFIX for absolute paths */
    filePath: string;
    /** File name for language detection, e.g. "index.ts" */
    fileName: string;
    /** Unified right-panel opt-in; standalone Explorer keeps its Monaco view. */
    markdownPreview?: boolean;
    /** Unified right-panel opt-in: an "Open in Explorer" action under the binary placeholder. */
    revealBinary?: boolean;
    /** One-based line to scroll to and highlight once the content is loaded. */
    revealLine?: number;
    endLine?: number;
    /** One-based column within `revealLine` for the cursor. */
    revealColumn?: number;
    /**
     * Changes whenever the owner navigated here again, even to the position already shown — a repeat pick of the same
     * symbol. Nothing reads the value; it re-runs the editor's reveal so the line re-centres.
     */
    revealNonce?: number;
    /**
     * Each new value asks for the raw source editor over a rendered Markdown
     * view, for this pane only; the toggle stays available.
     */
    rawSource?: number;
    /** Shows that this location came from the fuzzy repository symbol index. */
    symbolCandidate?: boolean;
    onClose?: () => void;
    /**
     * Notified whenever the unsaved-edits state changes (and with `false` on
     * unmount). Lets the owner surface dirtiness to the workspace-switch guard so
     * a switch can prompt before discarding edits (AC-03 of preserve-explorer-state).
     */
    onDirtyChange?: (isDirty: boolean) => void;
    /**
     * Hands the owner a way to save this buffer, so a tab-close prompt can write the file without the user
     * re-visiting the tab. Called with the save function while the buffer is editable, and with `null` when it stops
     * being editable or unmounts. The function resolves `true` only when the write succeeded — a failed save leaves
     * the buffer dirty and shows the error here.
     */
    onRegisterSave?: (save: (() => Promise<boolean>) | null) => void;
    /**
     * Notified whenever this buffer starts loading, fails, or settles (and with `'ready'` on unmount). Lets the owner
     * mark the matching tab as loading or errored in the tab strip without reaching into the buffer.
     */
    onStatusChange?: (status: PreviewStatus) => void;
    /**
     * Notified when the blob read fails with a 404 — the file no longer exists on disk. Lets an owner whose file list
     * may be stale (e.g. the working-tree panel) react by refreshing instead of leaving a dead Retry loop.
     */
    onNotFound?: () => void;
    /**
     * Where a "go to definition" that lands in ANOTHER file should open. The surface that renders this pane owns its
     * tab strip, so it is the one that opens or re-activates the target tab and passes the position back down as
     * `revealLine` / `revealColumn`. A pane whose host sets no handler still navigates within its own file — Monaco
     * does that itself — but a cross-file jump is declined, so nothing silently disappears.
     */
    onNavigate?: (target: PreviewNavigateTarget) => void;
    /**
     * Where a definition that lands OUTSIDE every workspace should open — a standard-library header, a dependency
     * source. The target carries the host's opaque capability, never a path, and opens read-only. A host that sets no
     * handler declines the jump rather than showing the user nothing.
     */
    onNavigateExternal?: (target: PreviewExternalNavigateTarget) => void;
    /** Registers this file's live Monaco location capture/restore handle. */
    onNavigationMount?: (controller: EditorNavigationController | null) => void;
    /** Reports cursor, scroll, search, diagnostic, and language-jump locations. */
    onNavigationLocation?: (snapshot: EditorNavigationSnapshot, reason: EditorNavigationReason) => void;
    /**
     * Publishes the live text model (and `null` when it goes away), so a second
     * view of this file can attach to the same buffer instead of reading its own.
     */
    onModelShare?: (context: EditorModelMountContext | null) => void;
    /**
     * Hands a host-rendered "Reload from disk" control its handler and busy state (and `null` on unmount). A host
     * that sets it renders the button itself; without it the button sits in this pane's floating toolbar.
     */
    onReloadControlChange?: (control: FileReloadControl | null) => void;
}

function RenderedMarkdown({ content, selectionContext, resolveImage }: {
    content: string;
    selectionContext?: { workspaceId: string; filePath: string; destinationId: string };
    resolveImage?: ResolveImageSrc;
}) {
    const containerRef = useRef<HTMLDivElement>(null);
    const { html } = useMarkdownPreview({ content, containerRef, viewMode: 'review', stripFrontmatter: true, resolveImage });
    return (
        <div className="h-full overflow-auto pt-9" data-testid="preview-markdown-scroll">
            <div className="relative">
                <div
                    ref={containerRef}
                    className="markdown-body md-document p-4 text-sm text-ink dark:text-ink-dark"
                    data-testid="preview-markdown"
                    dangerouslySetInnerHTML={{ __html: html }}
                />
                {selectionContext && <MarkdownSelectionAttachPill containerRef={containerRef} content={content} {...selectionContext} />}
            </div>
        </div>
    );
}

export function PreviewPane({ editingScope, repoId, routingRef, definitionPreviewOwners, filePath, fileName, markdownPreview = false, revealBinary = false, revealLine, endLine, revealColumn, revealNonce, rawSource, symbolCandidate, onClose, blame, onBlameSupportChange, onOpenBlameCommit, ...host }: PreviewPaneProps) {
    const identity = useMemo(
        () => resolveFilePreviewIdentity({ workspaceId: repoId, routingRef, editingScope, filePath }),
        [repoId, routingRef, editingScope, filePath],
    );
    const { readOnly, path: actualPath, ownerKey } = identity;
    const resolveImage = useMemo(() => workspaceImageResolver(repoId, actualPath, routingRef), [repoId, actualPath, routingRef]);
    const isTrusted = identity.kind === 'trusted';
    const isWorkspacePreview = identity.kind === 'workspace-preview';

    const session = useFilePreviewSession({
        identity,
        fileName,
        markdownPreview,
        reveal: { line: revealLine, endLine, column: revealColumn, nonce: revealNonce },
        rawSource,
        host,
    });
    const {
        content: { displayBlob, isOversized, loading, error, retry, isDirty, isSaving },
        deleting, viewOnly, languageEnabled, languageDocument, markdown, revealRetired, reloadControl: reload,
    } = session;

    const languageView = languageDocument.view;
    const serverInstall = useLanguageServerInstall(
        repoId,
        languageDocument.snapshot?.state?.definitionId,
        languageDocument.snapshot?.state?.status === 'unavailable',
    );
    const definitionSupported = supportsFeature(languageDocument.snapshot?.state, 'definition')
        || languageView?.getServerInfos().some(info => supportsFeature(info.state, 'definition')) === true;
    const { mountModel: mountLanguageModel, identityFailure } = usePreviewModelAttachment({
        identity,
        fileName,
        definitionPreviewOwners,
        languageView,
        definitionSupported,
        host,
        navigationControllerRef: session.navigationControllerRef,
        restoreRawView: markdown.restoreRawView,
    });

    // Publishes the live model to the owner so a second view of this file can
    // attach to the same buffer instead of reading its own.
    const { onModelShare } = host;
    const modelShareRef = useRef(onModelShare);
    modelShareRef.current = onModelShare;
    const sharesModel = onModelShare !== undefined;
    const mountModel = displayBlob?.encoding === 'utf-8'
        ? (viewOnly ? mountNonEditableModel : mountLanguageModel)
        : undefined;
    const { editorRef } = session;
    const [blameEditor, setBlameEditor] = useState<EditorModelMountContext | null>(null);
    const mountSharedModel = useMemo(() => (mountModel
        ? (context: EditorModelMountContext) => {
            editorRef.current = context.editor;
            const cleanup = mountModel(context);
            if (sharesModel) modelShareRef.current?.(context);
            setBlameEditor(context);
            return () => {
                setBlameEditor(current => (current === context ? null : current));
                if (sharesModel) modelShareRef.current?.(null);
                if (editorRef.current === context.editor) editorRef.current = null;
                cleanup?.();
            };
        }
        : undefined
    ), [mountModel, sharesModel, editorRef]);

    const blameState = useEditorFileBlame({
        supported: identity.kind === 'repo' && isRepoRelativePath(actualPath) && !loading && !error && !isOversized
            && displayBlob?.encoding === 'utf-8' && !markdown.showRendered,
        workspaceId: repoId,
        routingRef,
        filePath: actualPath,
        editor: blameEditor,
        blame,
        onBlameSupportChange,
        onOpenBlameCommit,
    });

    const [downloadError, setDownloadError] = useState('');
    const [downloading, setDownloading] = useState(false);
    useEffect(() => setDownloadError(''), [repoId, routingRef, actualPath]);
    const download = useCallback(async () => {
        setDownloadError('');
        setDownloading(true);
        try {
            const response = await fetch(workspacePreviewUrl(repoId, actualPath, routingRef));
            if (!response.ok) throw new Error(tr('repoDetail.downloadFailedStatus', { status: response.status }));
            const url = URL.createObjectURL(await response.blob());
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = fileName;
            anchor.click();
            setTimeout(() => URL.revokeObjectURL(url), 0);
        } catch (err) {
            setDownloadError(err instanceof Error ? err.message : tr('repoDetail.downloadFailed'));
        } finally {
            setDownloading(false);
        }
    }, [repoId, actualPath, routingRef, fileName]);

    return (
        <div className="relative w-full h-full overflow-hidden" data-testid="preview-pane">
            {session.content.saveConflict && <FileSaveConflict
                key={identity.contentKey}
                readDisk={session.readDisk}
                busy={isSaving || reload.busy}
                onReload={reload.confirm}
                onOverwrite={() => void session.handleOverwrite()}
            />}
            {session.content.saveError && !session.content.saveConflict && (
                <div role="alert" className="relative z-20 p-3 text-xs text-red-600">{session.content.saveError}</div>
            )}
            {identityFailure && <div role="alert">{identityFailure.message} <button type="button" onClick={identityFailure.retry}>{tr('repoDetail.retryGoToDefinition')}</button></div>}
            {/* Floating toolbar: close + save controls */}
            {!loading && (
                <div
                    className="absolute top-2 right-6 z-10 flex items-center gap-1.5"
                    data-testid="preview-toolbar"
                >
                    {!isTrusted && (error || isOversized || displayBlob?.encoding === 'base64') && (
                        <button type="button" onClick={download} disabled={downloading}
                            className="text-xs px-2 py-0.5 rounded bg-white dark:bg-raised-dark border border-[#c8c8c8] dark:border-line-dark-strong"
                            data-testid="preview-download">
                            {downloading ? tr('repoDetail.downloading') : tr('common.download')}
                        </button>
                    )}
                    {isDirty && !isTrusted && (
                        <button
                            className="text-[10px] px-2 py-0.5 rounded bg-accent text-white hover:bg-accent-strong disabled:opacity-50 transition-colors shadow-sm"
                            onClick={session.handleSave}
                            disabled={isSaving || deleting}
                            data-testid="save-btn"
                        >
                            {isSaving ? tr('common.saving') : tr('common.save')}
                        </button>
                    )}
                    {isDirty && !isTrusted && (
                        <button
                            className="text-[10px] px-2 py-0.5 rounded border border-[#c8c8c8] dark:border-line-dark-strong bg-white dark:bg-raised-dark text-ink dark:text-ink-dark hover:bg-hover-soft dark:hover:bg-line-dark disabled:opacity-50 transition-colors shadow-sm"
                            onClick={session.handleDiscard}
                            disabled={isSaving || deleting}
                            title={tr('repoDetail.discardUnsavedChanges')}
                            data-testid="discard-btn"
                        >
                            {tr('repoDetail.discard')}
                        </button>
                    )}
                    {isDirty && !isTrusted && (
                        <span className="w-2 h-2 rounded-full bg-[#f59e0b] flex-shrink-0" title={tr('repoDetail.unsavedChanges')} data-testid="dirty-indicator" />
                    )}
                    {!reload.hosted && !error && (
                        <ReloadFromDiskButton onReload={reload.request} busy={reload.busy} />
                    )}
                    {markdown.canPreview && (
                        <div role="group" aria-label={tr('repoDetail.markdownView')} className="flex rounded border border-[#bcbcbc] bg-[#fafafa] text-xs dark:border-line-dark-strong dark:bg-[#252525]">
                            {(['Rendered', 'Raw'] as const).map(mode => (
                                <button
                                    key={mode === 'Rendered' ? tr('repoDetail.rendered') : tr('repoDetail.raw')}
                                    type="button"
                                    aria-pressed={(mode === 'Rendered') === markdown.showRendered}
                                    onClick={mode === 'Rendered' ? markdown.showRenderedView : markdown.showRaw}
                                    className={`rounded px-2 py-0.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ${
                                        (mode === 'Rendered') === markdown.showRendered
                                            ? 'bg-accent text-white'
                                            : 'text-[#555] hover:bg-black/5 dark:text-ink-dark dark:hover:bg-white/10'
                                    }`}
                                >
                                    {mode === 'Rendered' ? tr('repoDetail.rendered') : tr('repoDetail.raw')}
                                </button>
                            ))}
                        </div>
                    )}
                    {onClose && (
                        <button
                            className="w-5 h-5 flex items-center justify-center rounded text-ink-faint hover:text-ink dark:hover:text-ink-dark hover:bg-black/5 dark:hover:bg-white/10 text-sm transition-colors"
                            onClick={onClose}
                            title={tr('repoDetail.closePreview')}
                            data-testid="preview-close-btn"
                        >
                            ×
                        </button>
                    )}
                </div>
            )}

            {loading ? (
                <div className="flex items-center justify-center gap-2 h-full text-xs text-ink-faint" data-testid="preview-loading">
                    <Spinner size="sm" />{' '}{tr('repoDetail.loadingFileName', { fileName })}
                </div>
            ) : error ? (
                <div className="flex items-center gap-2 px-4 py-4" data-testid="preview-error">
                    <span className="text-xs text-danger dark:text-danger-dark">{error}</span>
                    <Button variant="secondary" size="sm" onClick={retry} data-testid="preview-retry-btn">{tr('common.retry')}</Button>
                </div>
            ) : displayBlob ? (
                <MarkdownFileLinkScope workspaceId={repoId} routingRef={routingRef} sourceFilePath={actualPath}>
                    {markdown.showRendered ? <RenderedMarkdown content={displayBlob.content} resolveImage={resolveImage} selectionContext={readOnly ? undefined : {
                        workspaceId: repoId,
                        filePath: actualPath,
                        destinationId: routingRef ?? repoId,
                    }} /> :
                    <FileViewer
                        selectionContext={readOnly ? undefined : {
                            workspaceId: repoId,
                            filePath: actualPath,
                            destinationId: routingRef ?? repoId,
                        }}
                        blob={displayBlob}
                        fileName={fileName}
                        resolveImage={resolveImage}
                        onChange={session.handleEditorChange}
                        readOnly={viewOnly}
                        onSave={viewOnly ? undefined : session.handleSave}
                        markdown={isWorkspacePreview && !markdown.canPreview ? 'toggle' : 'off'}
                        revealLine={revealRetired ? undefined : revealLine}
                        highlightRange={!revealRetired && endLine !== undefined && displayBlob.encoding === 'utf-8'
                            ? resolveLineRange(revealLine, endLine, toLines(displayBlob.content).length) : null}
                        revealColumn={revealColumn}
                        revealNonce={revealNonce}
                        markers={languageEnabled ? languageDocument.markers : undefined}
                        onModelMount={mountSharedModel}
                        codeTestId="monaco-container"
                        binaryActions={revealBinary ? (
                            <BinaryRevealAction
                                key={`${ownerKey}:${actualPath}`}
                                repoId={repoId}
                                routingRef={routingRef}
                                path={actualPath}
                                available={!readOnly}
                            />
                        ) : undefined}
                    />}
                </MarkdownFileLinkScope>
            ) : null}
            {!loading && !error && isOversized && (
                <div className="absolute bottom-1 left-3 text-xs text-ink-faint" data-testid="preview-oversized">
                    {tr('repoDetail.fileExceeds10MbShowingA')}
                </div>
            )}
            {reload.notice && (
                <div
                    role={reload.notice.error ? 'alert' : 'status'}
                    className={`absolute left-3 right-3 top-9 z-20 flex items-start gap-2 rounded border px-2 py-1 text-xs shadow-sm ${
                        reload.notice.error
                            ? 'border-[#f1b8ad] bg-[#fdf0ee] text-[#a1260d] dark:border-[#5a1d1d] dark:bg-[#3a1d1d] dark:text-danger-dark'
                            : 'border-[#c8c8c8] bg-white text-ink dark:border-line-dark-strong dark:bg-raised-dark dark:text-ink-dark'
                    }`}
                    data-testid="file-reload-notice"
                >
                    <span className="min-w-0 flex-1">{reload.notice.message}</span>
                    <button
                        type="button"
                        aria-label={tr('common.dismiss')}
                        className="flex-shrink-0 rounded px-1 hover:bg-black/5 dark:hover:bg-white/10"
                        onClick={reload.dismissNotice}
                    >
                        ×
                    </button>
                </div>
            )}
            {reload.prompt && (
                <UnifiedPanelCloseConfirm
                    label={tr('repoDetail.confirmReload')}
                    message={tr('repoDetail.reloadFileNameFromDiskYourUnsaved', { fileName })}
                    confirmLabel={tr('repoDetail.discardAndReload')}
                    onCancel={reload.cancel}
                    onConfirm={reload.confirm}
                />
            )}
            {blameState.status === 'loading' && (
                <div role="status" className="absolute bottom-1 left-3 z-10 flex items-center gap-1 text-xs text-ink-faint" data-testid="file-blame-loading">
                    <Spinner size="sm" />{' '}{tr('repoDetail.loadingBlame')}
                </div>
            )}
            {blameState.status === 'error' && (
                <div role="alert" className="absolute bottom-1 left-3 z-10 flex items-center gap-2 rounded border border-[#f1b8ad] bg-[#fdf0ee] px-2 py-0.5 text-xs text-[#a1260d] dark:border-[#5a1d1d] dark:bg-[#3a1d1d] dark:text-danger-dark" data-testid="file-blame-error">
                    <span>{tr('repoDetail.blameUnavailableMessage', { message: blameState.message })}</span>
                    <button type="button" className="underline" onClick={blameState.retry}>{tr('common.retry')}</button>
                </div>
            )}
            {downloadError && <div role="alert" className="absolute bottom-2 left-2 text-xs text-red-600">{downloadError}</div>}

            {!loading && !error && languageEnabled && (
                <div className="absolute bottom-1 right-3 z-10 max-w-[70%] pointer-events-none">
                    <LanguageStatusBadge
                        snapshot={languageDocument.snapshot}
                        onRestart={languageDocument.restart}
                        variant="corner"
                        install={serverInstall}
                    />
                </div>
            )}
            {!loading && !error && symbolCandidate && (
                <div
                    className="absolute bottom-1 left-3 z-10 rounded border border-amber-500/50 bg-amber-100/95 px-2 py-0.5 text-[10px] font-medium text-amber-900 shadow-sm dark:bg-amber-950/95 dark:text-amber-200"
                    title={tr('repoDetail.thisFileWasOpenedFromA')}
                    data-testid="symbol-candidate-badge"
                >
                    {tr('repoDetail.symbolCandidate')}
                </div>
            )}
        </div>
    );
}
