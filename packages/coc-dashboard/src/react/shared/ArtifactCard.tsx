/**
 * Artifact cards: the artifacts a chat wrote, shown under the assistant turn
 * that wrote them and listed in the chat header's "Artifacts (N)" menu.
 *
 * Opening one files an Artifact tab against this chat in the unified right
 * panel, the same tab an `artifact://` link or the inline embed opens. A thread
 * shown in a project's Threads panel opens it in that panel's viewer instead
 * (`ChatArtifactOpenerProvider`). With neither, the turn's card opens the
 * Artifacts page at the document.
 */

import { createContext, useCallback, useContext, useMemo } from 'react';
import type { MouseEvent } from 'react';
import type { ChatArtifactRef } from '../utils/conversationScan';
import { parseCanvasLink } from './canvasLink';
import { parseCanvasReference } from '@plusplusoneplusplus/coc-shared/coc';
import { openCanvasLink } from '../features/repo-detail/unified-right-panel/openCanvasLink';
import { artifactHash } from '../features/projects-shell/projectsModel';
import { getRemoteCloneKey, parseRemoteCloneKey } from '../repos/cloneIdentity';
import { useWorkspaceOwner } from '../repos/workspaceOwnerContext';
import { useCanvasTabHostForChat } from '../features/repo-detail/unified-right-panel/unifiedPanelHost';
import { canvasEmbedTabInput } from '../features/repo-detail/unified-right-panel/unifiedCanvasEmbeds';
import { openUnifiedPanelTab } from '../features/repo-detail/unified-right-panel/unifiedPanelOpen';
import { useWorkspacesWithRemoteOptional } from '../repos/workspacesWithRemote';
import { ImageArtifactPreview } from './ImageArtifactPreview';

const KIND_ICONS: Record<string, string> = {
    markdown: '📄', code: '⌨️', svg: '🖼️', excalidraw: '✏️', html: '🌐', image: '🖼️',
};
const KIND_LABELS: Record<string, string> = {
    markdown: 'Document', code: 'Code', svg: 'SVG', excalidraw: 'Drawing', html: 'HTML page', image: 'Image',
};

export function artifactKindLabel(kind: string): string {
    return KIND_LABELS[kind] ?? 'Artifact';
}

type OpenableArtifact = Pick<ChatArtifactRef, 'artifactId' | 'title'> & { kind?: string };

/**
 * Opens an artifact stored in `workspaceId` in the viewer around a thread, and says whether it did.
 * It declines a workspace that is neither the thread's nor its project's.
 */
export type ChatArtifactOpener = (ref: OpenableArtifact, workspaceId: string) => boolean;

const ChatArtifactOpenerContext = createContext<ChatArtifactOpener | null>(null);

/** Gives the chats below it (a thread in a project's Threads panel) the viewer that opens their artifacts. */
export const ChatArtifactOpenerProvider = ChatArtifactOpenerContext.Provider;

/** The viewer around the thread this chat is shown in, or null. */
export function useThreadArtifactOpener(): ChatArtifactOpener | null {
    return useContext(ChatArtifactOpenerContext);
}

/** The viewer for this chat's artifacts: the panel showing it, else the one around the thread; null when there is none. */
function useChatArtifactViewer(workspaceId: string | undefined, chatId: string | undefined): ChatArtifactOpener | null {
    const host = useCanvasTabHostForChat(chatId);
    const thread = useContext(ChatArtifactOpenerContext);
    const workspaces = useWorkspacesWithRemoteOptional();
    return useMemo(() => {
        if (host === null) return thread;
        if (!workspaceId) return null;
        return (ref, ownerWorkspaceId) => {
            if (ownerWorkspaceId !== workspaceId && ownerWorkspaceId !== host.workspaceId) return false;
            const input = canvasEmbedTabInput({
                canvasId: ref.artifactId,
                title: ref.title,
                artifact: true,
                ownerWorkspaceId,
                scopeWorkspaceId: host.workspaceId,
                chatId: host.chatId,
                workspaces,
            });
            if (input) openUnifiedPanelTab(host.workspaceId, input);
            return input !== null;
        };
    }, [host, thread, workspaceId, workspaces]);
}

/** A function that opens an artifact of this chat in a viewer, or null when none shows the chat. */
export function useOpenChatArtifact(workspaceId: string | undefined, chatId: string | undefined): ((ref: ChatArtifactRef) => void) | null {
    const viewer = useChatArtifactViewer(workspaceId, chatId);
    return useMemo(() => (viewer && workspaceId ? (ref: ChatArtifactRef) => { viewer(ref, workspaceId); } : null), [viewer, workspaceId]);
}

/** Opens the Artifacts page at a document of this chat's workspace; a pop-out window uses a new tab so it keeps its chat. */
function useOpenArtifactsPage(workspaceId: string | undefined): ((artifactId: string) => void) | null {
    const owner = useWorkspaceOwner(workspaceId);
    const workspaces = useWorkspacesWithRemoteOptional();
    return useMemo(() => {
        if (!workspaceId) return null;
        const selectionId = owner?.selectionId
            ?? (parseRemoteCloneKey(workspaceId) ? workspaceId : getRemoteCloneKey(workspaces.find(ws => ws.id === workspaceId)) ?? workspaceId);
        return (artifactId: string) => {
            const hash = artifactHash(selectionId, artifactId);
            if (window.location.hash.startsWith('#popout')) window.open(`${window.location.origin}${window.location.pathname}${hash}`, '_blank');
            else window.location.hash = hash;
        };
    }, [owner, workspaceId, workspaces]);
}

/** The artifact a markdown link names: an `artifact://<id>` link in this chat's workspace, or `/api/raw?root=artifact&id=<workspace>&name=<id>` on any host. */
function artifactOfHref(href: string, chatWorkspaceId: string): { workspaceId: string; artifactId: string } | null {
    const link = parseCanvasLink(href);
    if (link) return link.artifact && !link.owner ? { workspaceId: chatWorkspaceId, artifactId: link.canvasId } : null;
    let url: URL;
    try { url = new URL(href, window.location.href); } catch { return null; }
    const params = url.searchParams;
    const id = params.get('id');
    const name = params.get('name');
    if (url.pathname !== '/api/raw' || params.get('root') !== 'artifact' || !id || !name) return null;
    return { workspaceId: id, artifactId: name };
}

/**
 * A click handler for a chat's turns that opens a link to one of its artifacts in the viewer.
 * The raw link is matched by workspace and artifact id, never by its host name. Modified clicks
 * and links to any other workspace keep their normal behavior.
 */
export function useChatArtifactLinkClick(workspaceId: string | undefined, chatId: string | undefined): (event: MouseEvent) => void {
    const viewer = useChatArtifactViewer(workspaceId, chatId);
    const openPage = useOpenArtifactsPage(workspaceId);
    const host = useCanvasTabHostForChat(chatId);
    const workspaces = useWorkspacesWithRemoteOptional();
    return useCallback((event: MouseEvent) => {
        if (!workspaceId || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        const anchor = (event.target as Element | null)?.closest?.('a[href]');
        if (anchor?.classList.contains('md-canvas-link')) {
            const link = parseCanvasReference(anchor.getAttribute('href') ?? '');
            if (!link) return;
            const ownerWorkspaceId = anchor.getAttribute('data-ws-id') || workspaceId;
            const ref = { artifactId: link.canvasId, title: anchor.textContent?.trim() ?? '' };
            // A qualified link keeps the embed's owner routing, so only the panel path serves it.
            const opened = !link.owner && link.artifact && viewer
                ? viewer(ref, ownerWorkspaceId)
                : openCanvasLink({ canvasId: link.canvasId, artifact: link.artifact, owner: link.owner, ownerWorkspaceId, host, workspaces }).ok;
            event.preventDefault();
            if (!opened && !link.owner && link.artifact && ownerWorkspaceId === workspaceId) openPage?.(link.canvasId);
            return;
        }
        const target = anchor ? artifactOfHref(anchor.getAttribute('href') ?? '', workspaceId) : null;
        if (!anchor || !target) return;
        const ref = { artifactId: target.artifactId, title: anchor.textContent?.trim() ?? '' };
        const opened = viewer?.(ref, target.workspaceId) || (target.workspaceId === workspaceId && !!openPage && (openPage(ref.artifactId), true));
        if (opened) event.preventDefault();
    }, [viewer, openPage, workspaceId, host, workspaces]);
}

export function ArtifactCard({ artifact, onOpen, workspaceId }: { artifact: ChatArtifactRef; onOpen: ((ref: ChatArtifactRef) => void) | null; workspaceId?: string }) {
    const preview = artifact.kind === 'image' && !!workspaceId;
    const body = (
        <>
            <span aria-hidden="true" className="text-base leading-none">{KIND_ICONS[artifact.kind] ?? '📄'}</span>
            <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-[#1e1e1e] dark:text-[#cccccc]">{artifact.title}</span>
                <span className="block text-[10px] text-[#848484]">
                    {artifactKindLabel(artifact.kind)}{artifact.revision > 1 ? ` · rev ${artifact.revision}` : ''}
                </span>
            </span>
            {onOpen && <span className="shrink-0 text-[11px] text-[#5b4bdb] dark:text-[#8577f5]">Open ↗</span>}
        </>
    );
    const className = 'flex w-full max-w-sm items-center gap-2 rounded-md border border-[#e0e0e0] bg-white px-2.5 py-1.5 text-left dark:border-[#3c3c3c] dark:bg-[#252526]';
    const card = onOpen ? (
        <button
            type="button"
            className={`${className} hover:bg-[#f3f3f3] dark:hover:bg-[#2d2d2d] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#5b4bdb]`}
            onClick={() => onOpen(artifact)}
            title={preview ? undefined : 'Open as a tab in the right panel'}
            data-testid="artifact-card"
            data-artifact-id={artifact.artifactId}
        >
            {body}
        </button>
    ) : (
        <div className={className} tabIndex={preview ? 0 : undefined} data-testid="artifact-card" data-artifact-id={artifact.artifactId}>{body}</div>
    );
    return preview ? (
        <ImageArtifactPreview key={`${workspaceId}:${artifact.artifactId}:${artifact.revision}`}
            workspaceId={workspaceId} artifactId={artifact.artifactId} title={artifact.title}>
            {card}
        </ImageArtifactPreview>
    ) : card;
}

/** Cards for the artifacts one turn wrote, skipping any the turn's text already embeds inline. */
export function TurnArtifactCards({ artifacts, content, workspaceId, chatId }: {
    artifacts: ChatArtifactRef[];
    content: string;
    workspaceId: string | undefined;
    chatId: string | undefined;
}) {
    const openViewer = useOpenChatArtifact(workspaceId, chatId);
    const openPage = useOpenArtifactsPage(workspaceId);
    const onOpen = openViewer ?? (openPage ? (ref: ChatArtifactRef) => openPage(ref.artifactId) : null);
    const shown = useMemo(() => {
        const latest = new Map<string, ChatArtifactRef>();
        for (const ref of artifacts) latest.set(ref.artifactId, ref);
        return [...latest.values()].filter(ref => !content.includes(`artifact://${ref.artifactId}`));
    }, [artifacts, content]);
    if (shown.length === 0) return null;
    return (
        <div className="mt-2 flex flex-col gap-1.5" data-testid="turn-artifact-cards">
            {shown.map(ref => <ArtifactCard key={ref.artifactId} artifact={ref} onOpen={onOpen} workspaceId={workspaceId} />)}
        </div>
    );
}
