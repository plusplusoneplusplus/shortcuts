/**
 * The chat header's one "Artifacts" control: every artifact this conversation
 * wrote (via write_artifact / save_artifact_file, newest revision of each, in
 * order of first write) and its references (plan file + pinned created files),
 * in one list. The count covers both; with neither the control is hidden.
 *
 * Picking an artifact opens its Artifact tab in this chat's right panel. Where
 * no panel shows this chat (Projects view, pop-outs, side-panel chats) it opens
 * in a viewer dialog instead, so the rows always work. Reference rows keep the
 * global file-path-link delegation (hover preview, click to open).
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ClientConversationTurn } from '../../types/dashboard';
import { scanTurnsForArtifacts, type ChatArtifactRef } from '../../utils/conversationScan';
import { ArtifactCard, useOpenChatArtifact } from '../../shared/ArtifactCard';
import { ReferenceList, computePopoverPlacement, deduplicateReferenceFiles, type PopoverPlacement } from '../../ui/ReferenceList';
import { BottomSheet } from '../../ui/BottomSheet';
import { Dialog } from '../../ui/Dialog';
import { cn } from '../../ui/cn';
import { useBreakpoint } from '../../hooks/ui/useBreakpoint';
import { CanvasPanel } from '../canvas/CanvasPanel';

const PANEL_WIDTH = 400;

export interface ChatArtifactsMenuProps {
    turns: ClientConversationTurn[];
    workspaceId: string | undefined;
    chatId: string | undefined;
    planPath?: string;
    files?: { filePath: string }[];
}

export function ChatArtifactsMenu({ turns, workspaceId, chatId, planPath, files }: ChatArtifactsMenuProps) {
    const artifacts = useMemo(() => scanTurnsForArtifacts(turns), [turns]);
    const referenceCount = (planPath ? 1 : 0) + deduplicateReferenceFiles(planPath, files).length;
    // Most chats have neither; they mount nothing past the scan.
    if (artifacts.length === 0 && referenceCount === 0) return null;
    return (
        <ArtifactsMenu
            artifacts={artifacts}
            referenceCount={referenceCount}
            workspaceId={workspaceId}
            chatId={chatId}
            planPath={planPath}
            files={files}
        />
    );
}

function ArtifactsMenu({ artifacts, referenceCount, workspaceId, chatId, planPath, files }: Omit<ChatArtifactsMenuProps, 'turns'> & {
    artifacts: ChatArtifactRef[];
    referenceCount: number;
}) {
    const openInPanel = useOpenChatArtifact(workspaceId, chatId);
    const [open, setOpen] = useState(false);
    const [viewing, setViewing] = useState<ChatArtifactRef | null>(null);
    const [placement, setPlacement] = useState<PopoverPlacement | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const { isMobile } = useBreakpoint();
    const total = artifacts.length + referenceCount;

    const updatePlacement = useCallback(() => {
        const rect = rootRef.current?.getBoundingClientRect();
        if (rect) setPlacement(computePopoverPlacement(rect, PANEL_WIDTH, window.innerWidth));
    }, []);

    useLayoutEffect(() => { if (open && !isMobile) updatePlacement(); }, [open, isMobile, updatePlacement]);

    useEffect(() => {
        if (!open) return;
        const close = () => setOpen(false);
        const outside = (event: MouseEvent | TouchEvent) => {
            const target = event.target as Node;
            if (!rootRef.current?.contains(target) && !panelRef.current?.contains(target)) close();
        };
        const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
        // A reference row opening its file closes the list, like any other pick.
        window.addEventListener('coc-open-markdown-review', close);
        document.addEventListener('keydown', escape);
        if (!isMobile) {
            document.addEventListener('mousedown', outside);
            document.addEventListener('touchstart', outside);
            window.addEventListener('resize', updatePlacement);
            window.addEventListener('scroll', updatePlacement, true);
        }
        return () => {
            window.removeEventListener('coc-open-markdown-review', close);
            document.removeEventListener('keydown', escape);
            document.removeEventListener('mousedown', outside);
            document.removeEventListener('touchstart', outside);
            window.removeEventListener('resize', updatePlacement);
            window.removeEventListener('scroll', updatePlacement, true);
        };
    }, [open, isMobile, updatePlacement]);

    const onPick = (ref: ChatArtifactRef) => {
        setOpen(false);
        if (openInPanel) openInPanel(ref);
        else setViewing(ref);
    };

    const list = (
        <div className="flex flex-col py-1" {...(workspaceId ? { 'data-ws-id': workspaceId } : {})}>
            {artifacts.length > 0 && (
                <section data-testid="chat-artifacts-section">
                    <SectionTitle label="Artifacts" count={artifacts.length} />
                    <div className="flex flex-col gap-1.5 px-2 pb-1">
                        {artifacts.map(ref => (
                            <ArtifactCard key={ref.artifactId} artifact={ref} onOpen={workspaceId ? onPick : null} workspaceId={workspaceId} />
                        ))}
                    </div>
                </section>
            )}
            {referenceCount > 0 && (
                <section
                    data-testid="chat-references-section"
                    className={cn(artifacts.length > 0 && 'mt-1 border-t border-[#e0e0e0] dark:border-[#3c3c3c]')}
                >
                    <SectionTitle label="References" count={referenceCount} />
                    <div className="flex flex-col px-1">
                        <ReferenceList planPath={planPath} files={files} />
                    </div>
                </section>
            )}
        </div>
    );

    return (
        <div ref={rootRef} className="relative inline-flex flex-shrink-0 items-center">
            <button
                type="button"
                className={cn(
                    'inline-flex items-center gap-1 rounded border border-transparent px-2 py-[3px] text-xs transition-colors',
                    'text-[#5b4bdb] hover:border-[#cdc7f8] hover:bg-[#eeecfc] dark:text-[#8577f5]',
                    'dark:hover:border-[rgba(133,119,245,0.4)] dark:hover:bg-[rgba(133,119,245,0.15)]',
                    open && 'border-[#cdc7f8] bg-[#eeecfc] dark:border-[rgba(133,119,245,0.4)] dark:bg-[rgba(133,119,245,0.15)]',
                )}
                aria-haspopup="dialog"
                aria-expanded={open}
                aria-label={`Artifacts and references (${total})`}
                onClick={() => setOpen(value => !value)}
                data-testid="chat-artifacts-button"
            >
                <span>Artifacts</span>
                <span className="inline-flex h-[17px] min-w-[17px] items-center justify-center rounded-full border border-[#cdc7f8] bg-white px-1.5 font-mono text-[10.5px] dark:border-[rgba(133,119,245,0.4)] dark:bg-[#252526]">
                    {total}
                </span>
                <span className="text-[9px] opacity-70" aria-hidden="true">▾</span>
            </button>
            {open && isMobile && (
                <BottomSheet isOpen onClose={() => setOpen(false)} title={`Artifacts (${total})`}>
                    <div data-testid="chat-artifacts-menu">{list}</div>
                </BottomSheet>
            )}
            {open && !isMobile && createPortal(
                <div
                    ref={panelRef}
                    role="dialog"
                    aria-label="Artifacts and references"
                    className="fixed z-50 max-h-[70vh] w-[calc(100vw-24px)] overflow-y-auto rounded-md border border-[#e0e0e0] bg-white text-xs text-[#1e1e1e] shadow-[0_8px_24px_rgba(31,35,40,0.14)] sm:w-[400px] dark:border-[#3c3c3c] dark:bg-[#252526] dark:text-[#cccccc] dark:shadow-[0_8px_24px_rgba(0,0,0,0.4)]"
                    style={{ top: placement?.top ?? 0, left: placement?.left ?? 12, visibility: placement ? 'visible' : 'hidden' }}
                    data-testid="chat-artifacts-menu"
                >
                    {list}
                </div>,
                document.body,
            )}
            {viewing && workspaceId && (
                <Dialog open onClose={() => setViewing(null)} title={viewing.title || 'Artifact'} dense className="max-w-[1100px]">
                    <div className="h-[75vh] min-h-0 flex-1" data-testid="chat-artifact-viewer">
                        <CanvasPanel key={viewing.artifactId} workspaceId={workspaceId} canvasId={viewing.artifactId} liveEvent={null} />
                    </div>
                </Dialog>
            )}
        </div>
    );
}

function SectionTitle({ label, count }: { label: string; count: number }) {
    return (
        <div className="px-3 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wide text-[#6b7280] dark:text-[#9aa0a6]">
            {label} · {count}
        </div>
    );
}
