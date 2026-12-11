/**
 * Artifact cards: the artifacts a chat wrote, shown under the assistant turn
 * that wrote them and listed in the chat header's "Artifacts (N)" menu.
 *
 * Opening one files an Artifact tab against this chat in the unified right
 * panel, the same tab an `artifact://` link or the inline embed opens. With no
 * panel showing this chat the card is informational only.
 */

import { useMemo } from 'react';
import type { ChatArtifactRef } from '../utils/conversationScan';
import { useUnifiedPanelHostForChat } from '../features/repo-detail/unified-right-panel/unifiedPanelHost';
import { canvasEmbedTabInput } from '../features/repo-detail/unified-right-panel/unifiedCanvasEmbeds';
import { openUnifiedPanelTab } from '../features/repo-detail/unified-right-panel/unifiedPanelOpen';
import { useWorkspacesWithRemoteOptional } from '../repos/workspacesWithRemote';

const KIND_ICONS: Record<string, string> = {
    markdown: '📄', code: '⌨️', svg: '🖼️', excalidraw: '✏️', html: '🌐', image: '🖼️',
};
const KIND_LABELS: Record<string, string> = {
    markdown: 'Document', code: 'Code', svg: 'SVG', excalidraw: 'Drawing', html: 'HTML page', image: 'Image',
};

export function artifactKindLabel(kind: string): string {
    return KIND_LABELS[kind] ?? 'Artifact';
}

/** A function that opens an artifact in this chat's panel tab, or null when no panel shows the chat. */
export function useOpenChatArtifact(workspaceId: string | undefined, chatId: string | undefined): ((ref: ChatArtifactRef) => void) | null {
    const host = useUnifiedPanelHostForChat(chatId);
    const workspaces = useWorkspacesWithRemoteOptional();
    return useMemo(() => {
        if (host === null || !workspaceId) return null;
        return (ref: ChatArtifactRef) => {
            const input = canvasEmbedTabInput({
                canvasId: ref.artifactId,
                title: ref.title,
                artifact: true,
                ownerWorkspaceId: workspaceId,
                scopeWorkspaceId: host.workspaceId,
                chatId: host.chatId,
                workspaces,
            });
            if (input) openUnifiedPanelTab(host.workspaceId, input);
        };
    }, [host, workspaceId, workspaces]);
}

export function ArtifactCard({ artifact, onOpen }: { artifact: ChatArtifactRef; onOpen: ((ref: ChatArtifactRef) => void) | null }) {
    const body = (
        <>
            <span aria-hidden="true" className="text-base leading-none">{KIND_ICONS[artifact.kind] ?? '📄'}</span>
            <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-[#1e1e1e] dark:text-[#cccccc]">{artifact.title}</span>
                <span className="block text-[10px] text-[#848484]">
                    {artifactKindLabel(artifact.kind)}{artifact.revision > 1 ? ` · rev ${artifact.revision}` : ''}
                </span>
            </span>
            {onOpen && <span className="shrink-0 text-[11px] text-[#0078d4] dark:text-[#3794ff]">Open ↗</span>}
        </>
    );
    const className = 'flex w-full max-w-sm items-center gap-2 rounded-md border border-[#e0e0e0] bg-white px-2.5 py-1.5 text-left dark:border-[#3c3c3c] dark:bg-[#252526]';
    return onOpen ? (
        <button
            type="button"
            className={`${className} hover:bg-[#f3f3f3] dark:hover:bg-[#2d2d2d] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#007acc]`}
            onClick={() => onOpen(artifact)}
            title="Open as a tab in the right panel"
            data-testid="artifact-card"
            data-artifact-id={artifact.artifactId}
        >
            {body}
        </button>
    ) : (
        <div className={className} data-testid="artifact-card" data-artifact-id={artifact.artifactId}>{body}</div>
    );
}

/** Cards for the artifacts one turn wrote, skipping any the turn's text already embeds inline. */
export function TurnArtifactCards({ artifacts, content, workspaceId, chatId }: {
    artifacts: ChatArtifactRef[];
    content: string;
    workspaceId: string | undefined;
    chatId: string | undefined;
}) {
    const onOpen = useOpenChatArtifact(workspaceId, chatId);
    const shown = useMemo(() => {
        const latest = new Map<string, ChatArtifactRef>();
        for (const ref of artifacts) latest.set(ref.artifactId, ref);
        return [...latest.values()].filter(ref => !content.includes(`artifact://${ref.artifactId}`));
    }, [artifacts, content]);
    if (shown.length === 0) return null;
    return (
        <div className="mt-2 flex flex-col gap-1.5" data-testid="turn-artifact-cards">
            {shown.map(ref => <ArtifactCard key={ref.artifactId} artifact={ref} onOpen={onOpen} />)}
        </div>
    );
}
