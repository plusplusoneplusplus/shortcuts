/**
 * "Artifacts (N)" in the chat header: every artifact this conversation wrote
 * (via write_artifact / save_artifact_file), newest revision of each, in order
 * of first write. Picking one opens its Artifact tab in this chat's panel.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ClientConversationTurn } from '../../types/dashboard';
import { scanTurnsForArtifacts, type ChatArtifactRef } from '../../utils/conversationScan';
import { ArtifactCard, useOpenChatArtifact } from '../../shared/ArtifactCard';

export function ChatArtifactsMenu({ turns, workspaceId, chatId }: {
    turns: ClientConversationTurn[];
    workspaceId: string | undefined;
    chatId: string | undefined;
}) {
    const artifacts = useMemo(() => scanTurnsForArtifacts(turns), [turns]);
    // Most chats write no artifacts; they mount nothing past the scan.
    return artifacts.length === 0 ? null : <ArtifactsMenu artifacts={artifacts} workspaceId={workspaceId} chatId={chatId} />;
}

function ArtifactsMenu({ artifacts, workspaceId, chatId }: {
    artifacts: ChatArtifactRef[];
    workspaceId: string | undefined;
    chatId: string | undefined;
}) {
    const onOpen = useOpenChatArtifact(workspaceId, chatId);
    const [open, setOpen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) return;
        const close = (event: MouseEvent) => {
            if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
        };
        const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
        document.addEventListener('mousedown', close);
        document.addEventListener('keydown', escape);
        return () => {
            document.removeEventListener('mousedown', close);
            document.removeEventListener('keydown', escape);
        };
    }, [open]);

    return (
        <div ref={rootRef} className="relative flex-shrink-0">
            <button
                type="button"
                className="rounded px-1.5 py-0.5 text-[11px] text-[#616161] hover:bg-[#e8e8e8] dark:text-[#cccccc] dark:hover:bg-[#2d2d2d]"
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={() => setOpen(value => !value)}
                data-testid="chat-artifacts-button"
            >
                Artifacts ({artifacts.length})
            </button>
            {open && (
                <div
                    role="menu"
                    className="absolute left-0 top-7 z-30 flex w-72 max-w-[80vw] flex-col gap-1.5 rounded-md border border-[#e0e0e0] bg-white p-2 shadow-md dark:border-[#3c3c3c] dark:bg-[#252526]"
                    data-testid="chat-artifacts-menu"
                >
                    {artifacts.map(ref => (
                        <ArtifactCard
                            key={ref.artifactId}
                            artifact={ref}
                            onOpen={onOpen && (selected => { onOpen(selected); setOpen(false); })}
                        />
                    ))}
                    {!onOpen && <div className="px-1 text-[10px] text-[#848484]">Open the right panel to view an artifact.</div>}
                </div>
            )}
        </div>
    );
}
