import { useContext, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import { parseDocumentId, ServerService } from '@plusplusoneplusplus/coc-api';
import { Code, ConnectError } from '@connectrpc/connect';
import { parseCanvasReference, type CanvasReferenceOwner } from '@plusplusoneplusplus/coc-shared/coc';
import { KustoView, parseKustoContent } from '../features/canvas/KustoView';
import { withArtifactCsp } from '../features/canvas/HtmlArtifactView';
import { ImageArtifactView } from '../features/canvas/ImageArtifactView';
import { useCocClient } from '../repos/cloneRouting';
import { getWorkspaceIdFromSelectionId } from '../repos/cloneIdentity';
import { useWorkspaceOwner, WorkspaceOwnerContext, type WorkspaceOwner } from '../repos/workspaceOwnerContext';
import { getCocClientFor } from '../api/cocClient';
import { createRpcClient, rpcTargetOf } from '../api/rpc';
import { getDashboardTopology, subscribeDashboardTopology } from './dashboard-discovery/topology';
import { canvasReferenceRoute, ReportedCanvasOwnersContext } from './reportedCanvasOwners';
import { useChatRenderContext } from '../features/chat/conversation/ChatRenderContext';
import { useCanvasTabHostForChat } from '../features/repo-detail/unified-right-panel/unifiedPanelHost';
import { canvasEmbedTabInput } from '../features/repo-detail/unified-right-panel/unifiedCanvasEmbeds';
import { openUnifiedPanelTab } from '../features/repo-detail/unified-right-panel/unifiedPanelOpen';
import { useWorkspacesWithRemoteOptional } from '../repos/workspacesWithRemote';
import { useThreadArtifactOpener } from './ArtifactCard';
import { isArtifactCanvasType } from './canvasLink';
import { ExcalidrawPreview } from './ExcalidrawPreview';
import { MarkdownView } from './MarkdownView';
import { chatMarkdownToHtml } from '../features/chat/conversation/markdownHtml';
import { useKustoEmbedGroup } from './KustoEmbedGroup';
import { isSvgCodeCanvas } from '../features/canvas/canvas-panel-model';
import { readCachedCanvas, rememberCanvas } from '../features/canvas/canvasRecordCache';
import { canvasLanguageOf, canvasTypeOf, getCanvas, recordErrorMessage, type CanvasDoc } from '../features/canvas/canvasRecords';

export interface CanvasEmbedProps {
    workspaceId: string;
    canvasId: string;
    reference?: string;
    /** Transcript-owned choice survives HTML portal remounts, per occurrence. */
    disclosureState?: { expanded?: boolean; onChange: (expanded: boolean) => void };
}

/** Compact one-line summary of a Kusto canvas for its collapsed header. */
function kustoSummary(canvas: CanvasDoc): string {
    const parsed = parseKustoContent(canvas.content);
    if (parsed.lastRun?.status === 'error') return 'Query failed';
    const rowCount = parsed.lastRun?.rowCount ?? parsed.rows.length;
    if (rowCount > 0 || parsed.columns.length > 0) {
        return `${rowCount.toLocaleString()} row${rowCount === 1 ? '' : 's'}`;
    }
    return 'Not run yet';
}

function SvgCanvasPreview({ canvas }: { canvas: CanvasDoc }) {
    return (
        <section data-testid="canvas-embed-document" className="flex justify-center bg-white p-2">
            <img
                alt={canvas.name}
                className="block max-h-[320px] max-w-full object-contain"
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(canvas.content)}`}
            />
        </section>
    );
}

function CanvasDocumentPreview({ canvas }: { canvas: CanvasDoc }) {
    const isCode = canvasTypeOf(canvas) === 'code';
    const label = isCode ? canvasLanguageOf(canvas) || 'code' : 'markdown';
    const html = useMemo(() => (isCode ? '' : chatMarkdownToHtml(canvas.content)), [isCode, canvas.content]);

    return (
        <section data-testid="canvas-embed-document">
            <div className="px-3 pt-2 text-xs text-[#657188] dark:text-[#a0a0a0]">{label}</div>
            {isCode
                ? <pre className="m-0 max-h-96 overflow-auto whitespace-pre-wrap p-3 text-xs">{canvas.content}</pre>
                : <div className="max-h-96 overflow-auto p-3 text-xs"><MarkdownView html={html} hideSectionCopy /></div>}
        </section>
    );
}

/**
 * The embed's "open in panel" action (AC-04).
 *
 * Rendered only when a unified right panel is on screen for THIS embed's chat:
 * elsewhere the inline preview is still the only surface. The canvas is
 * filed against the chat it was embedded in and the clone it was fetched from,
 * so a background transcript can never repoint the visible panel.
 */
function CanvasEmbedOpenAction({
    workspaceId,
    canvasId,
    title,
    type,
}: {
    workspaceId: string;
    canvasId: string;
    title: string;
    type: string;
}) {
    const { chatId } = useChatRenderContext();
    const owner = useWorkspaceOwner(workspaceId);
    const host = useCanvasTabHostForChat(chatId);
    const workspaces = useWorkspacesWithRemoteOptional();
    // A thread in a project's Threads panel has no panel host; its viewer opens artifacts.
    const thread = useThreadArtifactOpener();

    const input = useMemo(
        () =>
            host === null
                ? null
                : canvasEmbedTabInput({
                    canvasId,
                    title,
                    type,
                    // The clone the embed itself reads from; the host's id is
                    // only the panel's scope (a group id inside a repo group).
                    ownerWorkspaceId: owner?.workspaceId ?? workspaceId,
                    ...(owner ? { ownerRoutingRef: owner.selectionId === owner.workspaceId ? null : owner.selectionId } : {}),
                    scopeWorkspaceId: host.workspaceId,
                    chatId: host.chatId,
                    workspaces,
                }),
        [host, workspaceId, canvasId, title, type, workspaces, owner],
    );

    const openInThread = host === null && thread !== null && isArtifactCanvasType(type);
    if (!openInThread && (host === null || input === null)) return null;

    return (
        <button
            type="button"
            className="shrink-0 rounded px-1.5 py-1 text-[11px] text-[#657188] hover:bg-[#eef1f6] hover:text-[#172033] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#5b4bdb] dark:text-[#a0a0a0] dark:hover:bg-[#2d2d2d] dark:hover:text-[#cccccc]"
            onClick={() => (host && input ? openUnifiedPanelTab(host.workspaceId, input) : thread?.({ artifactId: canvasId, title }, workspaceId))}
            data-testid="canvas-embed-open-in-panel"
            title="Open as a tab in the right panel"
        >
            Open in panel ↗
        </button>
    );
}

export function CanvasEmbed({ workspaceId, canvasId, reference, disclosureState }: CanvasEmbedProps) {
    const { chatId, conversationOwnerKey } = useChatRenderContext();
    const reported = useContext(ReportedCanvasOwnersContext);
    const explicit = reference ? parseCanvasReference(reference) : null;
    const owner = explicit?.owner ?? reported.get(canvasId);
    if (reference && (!explicit?.owner || explicit.canvasId !== canvasId)) return <CanvasReferenceError message="Invalid artifact source reference." />;
    if (owner === null) return <CanvasReferenceError message="This link has multiple possible owners. Open the artifact from its source thread." />;
    if (owner) return <OwnedCanvasEmbed key={JSON.stringify([owner, canvasId])} owner={owner} canvasId={canvasId} disclosureState={disclosureState} />;
    return <CanvasEmbedContent key={JSON.stringify([conversationOwnerKey, workspaceId, chatId, canvasId])} workspaceId={workspaceId} canvasId={canvasId} disclosureState={disclosureState} />;
}

function CanvasReferenceError({ message }: { message: string }) {
    return <div role="alert" className="my-3 rounded-md border p-3 text-xs text-red-500" data-testid="canvas-embed-error">{message}</div>;
}

function OwnedCanvasEmbed({ owner, ...props }: Omit<CanvasEmbedProps, 'workspaceId'> & { owner: CanvasReferenceOwner }) {
    const topology = useSyncExternalStore(subscribeDashboardTopology, getDashboardTopology, getDashboardTopology);
    const [verified, setVerified] = useState<{ topology: typeof topology; value: WorkspaceOwner } | null>(null);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        const controller = new AbortController();
        const route = canvasReferenceRoute(owner);
        setVerified(null);
        setError(null);
        if (!route) {
            setError('Artifact source server unavailable. Reconnect it and try again.');
            return;
        }
        const client = getCocClientFor(route.baseUrl);
        void createRpcClient(ServerService, rpcTargetOf(client)).getServer({}, { signal: controller.signal, timeoutMs: 10_000 })
            .then(({ server }) => {
                if (controller.signal.aborted || getDashboardTopology() !== topology) return;
                if (server?.identity !== owner.serverIdentity) {
                    setError('Artifact source server identity changed. Reconnect the original server.');
                    return;
                }
                setVerified({ topology, value: { ...route, client } });
            }, err => {
                if (!controller.signal.aborted) setError(`Could not verify artifact source: ${recordErrorMessage(err, 'Server unavailable')}`);
            });
        return () => controller.abort();
    }, [topology, owner.serverIdentity, owner.workspaceId, owner.processId]);
    if (error) return <CanvasReferenceError message={error} />;
    if (!verified || verified.topology !== topology) return <div role="status" data-testid="canvas-embed-loading">Checking artifact source...</div>;
    return <WorkspaceOwnerContext.Provider value={verified.value}>
        <CanvasEmbedContent {...props} workspaceId={verified.value.selectionId} sourceOwner={owner} />
    </WorkspaceOwnerContext.Provider>;
}

function CanvasEmbedContent({ workspaceId, canvasId, disclosureState, sourceOwner }: CanvasEmbedProps & { sourceOwner?: CanvasReferenceOwner }) {
    const { conversationMode } = useChatRenderContext();
    const client = useCocClient(workspaceId);
    const cacheScope = sourceOwner ? JSON.stringify([sourceOwner.serverIdentity, sourceOwner.workspaceId, sourceOwner.processId]) : workspaceId;
    // A copy this page already loaded shows at once while the fetch below refreshes it.
    const [canvas, setCanvas] = useState<CanvasDoc | null>(() => readCachedCanvas(cacheScope, canvasId));
    const [error, setError] = useState<string | null>(null);
    const bodyId = useId();
    const group = useKustoEmbedGroup();
    const [wrapperEl, setWrapperEl] = useState<HTMLDivElement | null>(null);
    const [connectionSlotEl, setConnectionSlotEl] = useState<HTMLDivElement | null>(null);
    // A manual choice overrides conversation and Kusto group defaults.
    const [userExpanded, setUserExpanded] = useState<boolean | null>(() => disclosureState?.expanded ?? null);
    const type = canvasTypeOf(canvas);
    const isKusto = type === 'kusto';
    const summary = useMemo(() => isKusto && canvas ? kustoSummary(canvas) : null, [canvas, isKusto]);
    const register = group?.register;

    useEffect(() => {
        if (!isKusto || !register || !wrapperEl) return;
        return register(wrapperEl);
    }, [isKusto, register, wrapperEl]);

    const expanded = userExpanded ?? (conversationMode !== 'sentinel' && (!isKusto || !group || group.isLast(wrapperEl)));
    const title = canvas?.name || (isKusto ? 'Kusto query' : canvas || error ? 'Canvas' : 'Loading canvas…');

    useEffect(() => {
        let cancelled = false;
        setCanvas(readCachedCanvas(cacheScope, canvasId));
        setError(null);

        getCanvas(client, getWorkspaceIdFromSelectionId(workspaceId), canvasId)
            .then(async loaded => {
                if (cancelled) return;
                if (sourceOwner) {
                    const ref = parseDocumentId(loaded.path);
                    if (ref?.workspaceId !== sourceOwner.workspaceId || ref.artifactId !== canvasId || loaded.document?.chatId !== sourceOwner.processId) {
                        throw new Error('The artifact does not belong to the reported source thread.');
                    }
                    const { server } = await createRpcClient(ServerService, rpcTargetOf(client)).getServer({}, { timeoutMs: 10_000 });
                    if (cancelled) return;
                    if (server?.identity !== sourceOwner.serverIdentity) {
                        throw new Error('Artifact source server identity changed. Reconnect the original server.');
                    }
                }
                rememberCanvas(cacheScope, loaded);
                setCanvas(loaded);
            })
            .catch(err => {
                if (!cancelled) {
                    setCanvas(null);
                    setError(sourceOwner && err instanceof ConnectError && err.code === Code.NotFound
                        ? 'Artifact unavailable in its source workspace. It may have been deleted or its thread purged.'
                        : recordErrorMessage(err, 'Failed to load canvas'));
                }
            });

        return () => { cancelled = true; };
    }, [client, workspaceId, canvasId, cacheScope, sourceOwner?.serverIdentity, sourceOwner?.workspaceId, sourceOwner?.processId]);

    return (
        <div
            ref={setWrapperEl}
            className="my-3 overflow-hidden rounded-md border border-[#dce3ee] dark:border-[#3c3c3c]"
            data-testid={isKusto ? 'canvas-embed-kusto' : 'canvas-embed'}
            data-expanded={expanded ? 'true' : 'false'}
        >
            <div className={`flex w-full items-center gap-2 bg-[#f7f9fc] px-3 py-1 text-xs text-[#172033] dark:bg-[#252526] dark:text-[#cccccc] ${expanded ? 'border-b border-[#dce3ee] dark:border-[#3c3c3c]' : ''}`}>
                <button
                    type="button"
                    className={`flex min-w-0 items-center gap-2 rounded py-1 text-left hover:opacity-80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#5b4bdb] ${isKusto && expanded ? 'max-w-[45%]' : 'flex-1'}`}
                    onClick={() => {
                        setUserExpanded(!expanded);
                        disclosureState?.onChange(!expanded);
                    }}
                    aria-expanded={expanded}
                    aria-controls={bodyId}
                    data-testid={isKusto ? 'canvas-embed-kusto-toggle' : 'canvas-embed-toggle'}
                    title={title}
                >
                    <span className="text-[10px] text-[#848484]" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
                    <span className="min-w-0 truncate font-semibold">{title}</span>
                </button>
                {canvas && <span className="shrink-0 text-[10px] text-[#657188] dark:text-[#a0a0a0]">{type === 'code' ? canvasLanguageOf(canvas) || 'code' : type}</span>}
                {isKusto && (
                    <>
                        <div
                            ref={setConnectionSlotEl}
                            className="flex min-w-0 flex-1 items-center gap-2"
                            style={expanded ? undefined : { display: 'none' }}
                            {...(!expanded ? { inert: '' } : {})}
                            data-testid="canvas-embed-kusto-connection-slot"
                        />
                        <span className="shrink-0 text-[10px] text-[#657188] dark:text-[#a0a0a0]" data-testid="canvas-embed-kusto-summary">{summary}</span>
                    </>
                )}
                {canvas && (
                    <CanvasEmbedOpenAction workspaceId={workspaceId} canvasId={canvasId} title={canvas.name} type={type} />
                )}
            </div>
            {/* Keep iframe/editor state and the Kusto portal target alive across toggles. */}
            <div
                id={bodyId}
                hidden={!expanded}
                style={expanded ? undefined : { display: 'none' }}
                {...(!expanded ? { inert: '' } : {})}
                data-testid="canvas-embed-body"
            >
                {error ? (
                    <div className="p-3 text-xs text-red-500" data-testid="canvas-embed-error">Failed to load canvas: {error}</div>
                ) : !canvas ? (
                    <div className="p-3 text-xs text-[#848484]" data-testid="canvas-embed-loading">Loading canvas…</div>
                ) : type === 'copilot-extension' ? (
                    <div className="p-3 text-xs text-[#848484]">Open in the CoC desktop app</div>
                ) : type === 'excalidraw' ? (
                    <ExcalidrawPreview workspaceId={workspaceId} canvasId={canvasId} canvas={canvas} />
                ) : type === 'image' ? (
                    <div className="h-[320px]" data-testid="canvas-embed-image">
                        <ImageArtifactView content={canvas.content} mimeType={canvas.document?.mimeType || undefined} title={canvas.name} />
                    </div>
                ) : type === 'html' ? (
                    <iframe
                        className="block h-[320px] w-full border-0 bg-white"
                        title={canvas.name}
                        sandbox="allow-scripts"
                        referrerPolicy="no-referrer"
                        srcDoc={withArtifactCsp(canvas.content)}
                        data-testid="canvas-embed-html"
                    />
                ) : type === 'kusto' ? (
                    <div className="h-[420px] overflow-hidden">
                        <KustoView
                            workspaceId={workspaceId}
                            canvas={canvas}
                            onCanvasSaved={setCanvas}
                            compact
                            connectionInHeader
                            connectionSlot={connectionSlotEl}
                        />
                    </div>
                ) : isSvgCodeCanvas(canvas) ? (
                    <SvgCanvasPreview canvas={canvas} />
                ) : (
                    <CanvasDocumentPreview canvas={canvas} />
                )}
            </div>
        </div>
    );
}
