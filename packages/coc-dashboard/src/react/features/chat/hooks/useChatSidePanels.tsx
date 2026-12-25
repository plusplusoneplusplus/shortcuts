/**
 * The chat's own side views and the file links that open them: the docked source-file canvas, the
 * whisper diff, the Explorer toggle, and the shared right panel when one hosts this chat.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../../../api/cocClient';
import { useApp } from '../../../contexts/AppContext';
import { useBreakpoint } from '../../../hooks/ui/useBreakpoint';
import { useHistoryStep } from '../../../hooks/ui/useHistoryStep';
import { useResizablePanel } from '../../../hooks/ui/useResizablePanel';
import { useWorkspacesWithRemote } from '../../../repos/workspacesWithRemote';
import { projectFileTabInput, routeProjectFileLinkNow } from '../../../shared/project-files/projectFileLinks';
import type { ClientConversationTurn } from '../../../types/dashboard';
import type { useToast } from '../../../ui/Toast';
import { setWorkspaceDockOpen, useWorkspaceDockToggle } from '../../repo-detail/WorkspaceDockToggle';
import { chatCommitPanelTarget, openPanelGitCommit } from '../../repo-detail/unified-right-panel/panelGitCommit';
import { OPEN_PANEL_DIRECTORY_EVENT, SHOW_PANEL_EXPLORER_EVENT, resolveChatFileLink, type ShowPanelExplorerDetail } from '../../repo-detail/unified-right-panel/resolveChatFileLink';
import { whisperDiffTabInput } from '../../repo-detail/unified-right-panel/unifiedDiffSources';
import { useUnifiedPanelHostForChat } from '../../repo-detail/unified-right-panel/unifiedPanelHost';
import { openUnifiedPanelTab } from '../../repo-detail/unified-right-panel/unifiedPanelOpen';
import { useGitExplorerState, useUnifiedPanelTree } from '../../repo-detail/unified-right-panel/unifiedPanelTree';
import type { ChatCommitOpener } from '../conversation/chatCommitOpener';
import type { WhisperDiffOpenContext } from '../conversation/tool-calls/WhisperCollapsedGroup';
import { deriveOpenCanvasMemory, type OpenCanvasMemory } from '../openCanvasMemory';
import { SourceCanvasDock, SourceCanvasPanel, useConversationSourceFiles, useSourceCanvasContent, useSourceCanvasState, useSourceCanvasTree } from '../source-canvas';
import { WHISPER_DIFF_EVENT, WhisperDiffDock, useWhisperDiffPanelState, useWhisperDiffState } from '../whisper-diff';
import { tr } from '../../../../i18n';

export interface ChatSidePanelsOptions {
    taskId: string;
    workspaceId?: string;
    sourceSelectionId?: string;
    /** The chat's process id once it has one; keys the remembered side view. */
    canvasPid: string | null | undefined;
    turns: ClientConversationTurn[];
    workspaceRootPath: string;
    chatTitle?: string;
    /** File links cover the conversation instead of opening beside it. */
    fileLinksCover: boolean;
    addToast: ReturnType<typeof useToast>['addToast'];
}

export function useChatSidePanels({ taskId, workspaceId, sourceSelectionId, canvasPid, turns, workspaceRootPath, chatTitle, fileLinksCover, addToast }: ChatSidePanelsOptions) {
    const { state: appState, dispatch: appDispatch } = useApp();
    const { isMobile } = useBreakpoint();
    const conversationSourceFiles = useConversationSourceFiles(turns, workspaceId);

    // ── Docked source-file canvas (right panel) ─────────────────────────────
    // Mutually exclusive with the whisper diff: opening either closes the other
    // (one chat-side view at a time). AI canvases are not in this set — they are tabs in the shared
    // right panel and never take width from the conversation.
    const sourceCanvas = useSourceCanvasState({
        onOpen: () => whisperDiff.close(),
    });
    const sourceCanvasResize = useResizablePanel({
        initialWidth: 560,
        minWidth: 320,
        maxWidth: 1100,
        storageKey: `coc.sourceCanvasPanel.width${workspaceId ? `.${encodeURIComponent(workspaceId)}` : ''}`,
        direction: 'right',
    });

    // ── Transient read-only whisper diff panel (right panel) ────────────────
    // Opened when a user clicks an edited file in a whisper group's changed-file
    // popover (via the `coc-open-whisper-diff` window event). Mutually exclusive
    // with the source canvas (see above).
    const whisperDiff = useWhisperDiffPanelState({
        onOpen: () => sourceCanvas.close(),
    });
    const whisperDiffState = useWhisperDiffState(whisperDiff.ctx);
    const whisperDiffResize = useResizablePanel({
        initialWidth: 560,
        minWidth: 320,
        maxWidth: 1100,
        storageKey: `coc.whisperDiffPanel.width${workspaceId ? `.${encodeURIComponent(workspaceId)}` : ''}`,
        direction: 'right',
    });

    // The unified right panel, when one is on screen for THIS chat. Null with the flag off, outside a dock host
    // (pop-outs, note/PR/work-item chat panels), or while the panel is showing another chat's tabs — in all of those
    // the entry points below keep their existing sibling columns.
    const unifiedPanelHost = useUnifiedPanelHostForChat(taskId);

    // Commit rows in this conversation open in the panel's Git tab, so the chat
    // stays on screen; without a target they keep the workspace Git route.
    const openCommitInPanel = useMemo<ChatCommitOpener | null>(() => {
        const target = unifiedPanelHost ? chatCommitPanelTarget(unifiedPanelHost, workspaceId) : null;
        return target ? (commitHash: string) => openPanelGitCommit(appDispatch, target, commitHash) : null;
    }, [unifiedPanelHost, workspaceId, appDispatch]);

    // Path resolution for a clicked source link needs the remote-server workspaces folded in, exactly as the docked
    // canvas's own hook does — a link clicked in a remote conversation names a workspace that is not in
    // `state.workspaces`, and without it nothing resolves.
    const resolvableWorkspaces = useWorkspacesWithRemote();

    // `useChatSSE` captures its callbacks when it opens the EventSource and does not re-subscribe when they change,
    // so the canvas-updated handler reads the host and the workspace list through refs. Without them a stream opened
    // before the panel mounted (or before the workspaces resolved) would never route an AI canvas to its tab for the
    // life of the chat.
    const unifiedPanelHostRef = useRef(unifiedPanelHost);
    unifiedPanelHostRef.current = unifiedPanelHost;
    const resolvableWorkspacesRef = useRef(resolvableWorkspaces);
    resolvableWorkspacesRef.current = resolvableWorkspaces;

    // A clicked changed-file row dispatches its diff context on `window` rather than prop-drilling through the
    // conversation tree (mirrors the `coc-open-source-canvas` bridge); open the docked panel from it.
    //
    // With a unified panel hosting this chat, the same context becomes a `diff` tab instead: `whisperDiffTabInput`
    // registers the group in the transient source registry and returns the descriptor, so the panel rebuilds exactly
    // this diff. The chat's own `whisperDiff` state then never opens, which is what keeps `whisperDiffColumn` null —
    // one right-side surface, not two.
    const openWhisperDiff = whisperDiff.open;
    useEffect(() => {
        const handler = (event: Event) => {
            const detail = (event as CustomEvent).detail as WhisperDiffOpenContext | undefined;
            // Every converged context carries the group's ordered `files[]`; reject
            // anything malformed. `focusPath` (a file-row entry) is optional.
            if (!detail || !Array.isArray(detail.files)) return;
            if (unifiedPanelHost) {
                openUnifiedPanelTab(
                    unifiedPanelHost.workspaceId,
                    whisperDiffTabInput({
                        ctx: detail,
                        // The clone the edited files belong to; the host's id is
                        // only the panel's scope (a group id inside a repo group).
                        ownerWorkspaceId: workspaceId ?? unifiedPanelHost.workspaceId,
                        // The originating chat, never whichever chat is selected by the time this lands.
                        chatId: taskId,
                        workspaceRootPath,
                    }),
                );
                return;
            }
            openWhisperDiff(detail);
        };
        window.addEventListener(WHISPER_DIFF_EVENT, handler as EventListener);
        return () => window.removeEventListener(WHISPER_DIFF_EVENT, handler as EventListener);
    }, [openWhisperDiff, unifiedPanelHost, workspaceId, taskId, workspaceRootPath]);

    // Hosted file links use the workspace panel. Async group/folder resolution belongs to the initiating chat; a
    // later selection must not claim it. Mobile and embedded chats without a matching host keep the source dock.
    const openSourceCanvas = sourceCanvas.open;
    const fileLinkRequest = useRef<AbortController | null>(null);
    useEffect(() => () => fileLinkRequest.current?.abort(),
        [taskId, sourceSelectionId, unifiedPanelHost?.workspaceId, unifiedPanelHost?.chatId]);
    const openFileRef = useCallback((fileRef: Parameters<typeof openSourceCanvas>[0], forceSourceViewer = false, serverIdentity?: string) => {
        fileLinkRequest.current?.abort();
        // A project file on another server opens from that server, never as a local path.
        const projectFile = routeProjectFileLinkNow(fileRef.fullPath, appState.workspaces, {
            serverIdentity, ownerSelectionId: sourceSelectionId,
        });
        if (projectFile?.kind === 'error') {
            addToast(projectFile.message, 'error');
            return;
        }
        if (projectFile) {
            if (unifiedPanelHost) {
                openUnifiedPanelTab(unifiedPanelHost.workspaceId, projectFileTabInput(projectFile, taskId, fileRef.line, fileRef.endLine));
            } else {
                openSourceCanvas({
                    fullPath: projectFile.absolutePath, wsId: projectFile.group.id, kind: 'code',
                    ...(projectFile.group.remote ? { routingRef: projectFile.group.selectionId } : {}),
                    ...(fileRef.line === undefined ? {} : { line: fileRef.line, endLine: fileRef.endLine }),
                });
            }
            return;
        }
        if (!unifiedPanelHost) {
            openSourceCanvas(fileRef);
            return;
        }
        const request = new AbortController();
        fileLinkRequest.current = request;
        const host = unifiedPanelHost;
        void resolveChatFileLink({
            fileRef: { ...fileRef, wsId: fileRef.wsId ?? workspaceId },
            workspaces: resolvableWorkspaces,
            sourceSelectionId,
            scopeWorkspaceId: host.workspaceId,
            chatId: taskId,
            forceSourceViewer,
        }, request.signal).then(result => {
            const current = unifiedPanelHostRef.current;
            if (request.signal.aborted || current?.workspaceId !== host.workspaceId || current.chatId !== taskId) return;
            if (result.type === 'tab') {
                openUnifiedPanelTab(host.workspaceId, result.input);
            } else {
                window.dispatchEvent(new CustomEvent(OPEN_PANEL_DIRECTORY_EVENT, { detail: result.detail }));
                if (!result.detail.handled) addToast(tr('chat.theFolderPanelIsUnavailableIn'), 'error');
            }
        }).catch(err => {
            if (!request.signal.aborted) addToast(getSpaCocClientErrorMessage(err, tr('chat.failedToOpenFile')), 'error');
        });
    }, [openSourceCanvas, unifiedPanelHost, resolvableWorkspaces, sourceSelectionId, taskId, workspaceId, addToast, appState.workspaces]);
    useEffect(() => {
        const handler = (event: Event) => {
            const detail = (event as CustomEvent).detail || {};
            if (detail.chatId && detail.chatId !== taskId) return;
            const filePath = typeof detail.filePath === 'string' ? detail.filePath : '';
            if (!filePath) return;
            const kind = detail.kind === 'note' || detail.kind === 'dir' ? detail.kind : 'code';
            const fileRef: Parameters<typeof openSourceCanvas>[0] = {
                fullPath: filePath,
                wsId: typeof detail.wsId === 'string' ? detail.wsId : undefined,
                line: typeof detail.line === 'number' ? detail.line : undefined,
                endLine: typeof detail.endLine === 'number' ? detail.endLine : undefined,
                sourceFilePath: typeof detail.sourceFilePath === 'string' ? detail.sourceFilePath : undefined,
                kind,
            };
            openFileRef(fileRef, detail.forceSourceViewer === true,
                typeof detail.serverIdentity === 'string' ? detail.serverIdentity : undefined);
        };
        window.addEventListener('coc-open-source-canvas', handler as EventListener);
        return () => window.removeEventListener('coc-open-source-canvas', handler as EventListener);
    }, [openFileRef, openSourceCanvas, taskId]);

    // Session-scoped, per-conversation memory of which side view is open in each chat
    // (restore-open-canvas-on-chat-switch). Held in memory only — keyed by `pid = processId ?? bareTaskId`, NEVER
    // persisted to localStorage/disk, so it is intentionally forgotten on a full reload. `openCanvasDescriptorRef`
    // tracks the CURRENT chat's open surface continuously; the map is written only on switch-away (effect cleanup) so
    // the new chat's record can't be clobbered before its restore runs.
    const openCanvasMemoryRef = useRef<Map<string, OpenCanvasMemory>>(new Map());
    const openCanvasDescriptorRef = useRef<OpenCanvasMemory>(null);

    // Keep the live open-view descriptor for the CURRENT chat continuously up to date
    // (restore-open-canvas-on-chat-switch, AC-01). The snapshot effect below reads this ref on switch-away so the
    // remembered surface survives the reset.
    useEffect(() => {
        openCanvasDescriptorRef.current = deriveOpenCanvasMemory({
            sourceFileRef: sourceCanvas.fileRef,
            whisperDiffCtx: whisperDiff.ctx,
        });
    }, [sourceCanvas.fileRef, whisperDiff.ctx]);

    // Snapshot the current chat's open view into the session memory map on switch-AWAY (effect cleanup), keyed by the
    // OLD pid captured in closure. The cleanup runs in React's destroy phase — before the switch effect below resets
    // the views in its create phase — so the old chat's descriptor is captured intact and the new chat's record is
    // never clobbered.
    useEffect(() => {
        const pid = canvasPid;
        if (!pid) return;
        return () => {
            openCanvasMemoryRef.current.set(pid, openCanvasDescriptorRef.current);
        };
    }, [canvasPid]);

    // Source/note/folder and whisper-diff views on chat switch (restore-open-canvas-on-chat-switch, AC-02): reset the
    // previous chat's views, then reopen THIS chat's remembered one. A record holding `null` is the explicit "nothing
    // open" state and stays closed; a chat with no record at all also opens nothing. AI canvases are not restored
    // here at all — they are the shared right panel's tabs, restored by its own persistence, so no retired canvas
    // preference can suppress the views below.
    useEffect(() => {
        // Clear the previous chat's transient views first; the branch below reopens the remembered one (if any) in
        // the SAME synchronous commit, so a restored view never flashes closed/empty.
        sourceCanvas.close();
        whisperDiff.close();

        if (!canvasPid) return;
        const remembered = openCanvasMemoryRef.current.get(canvasPid) ?? null;
        if (remembered?.kind === 'source') {
            sourceCanvas.open(remembered.fileRef);
        } else if (remembered?.kind === 'whisper-diff') {
            whisperDiff.open(remembered.ctx);
        }
    }, [taskId, workspaceId, canvasPid]); // eslint-disable-line react-hooks/exhaustive-deps

    // Docked source-file canvas: a full-height sibling column on desktop, a full-height BottomSheet on mobile.
    // Mutually exclusive with the agent canvas above (only one of these columns is ever non-null at a time).
    const sourceCanvasFileRef = sourceCanvas.fileRef;
    const sourceCanvasWsId = sourceCanvasFileRef?.wsId ?? workspaceId ?? null;
    // Notes (`kind: 'note'`) load/save through the embedded NoteEditor and folders (`kind: 'dir'`) walk through
    // `useSourceCanvasTree`, so skip the read-only file fetch for both — it would be unused.
    const sourceCanvasContent = useSourceCanvasContent(
        sourceCanvasFileRef?.kind === 'note' || sourceCanvasFileRef?.kind === 'dir'
            ? null
            : sourceCanvasFileRef,
    );
    const sourceCanvasTree = useSourceCanvasTree(
        sourceCanvasFileRef?.kind === 'dir' ? sourceCanvasFileRef : null,
    );
    // A panel thread is too narrow to split: the file covers the conversation (kept mounted underneath, so ‹ returns
    // to the same scroll spot) unless the user asked for it beside the chat.
    const [fileBeside, setFileBeside] = useState(false);
    useEffect(() => { if (!sourceCanvas.isOpen) setFileBeside(false); }, [sourceCanvas.isOpen]);
    const fileCovers = fileLinksCover && !fileBeside && !isMobile && sourceCanvas.isOpen && !!sourceCanvasFileRef;
    // Back and Escape dismiss the file before the thread under it.
    useHistoryStep(fileCovers, sourceCanvas.close);
    useEffect(() => {
        if (!fileCovers) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            const target = event.target;
            if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], .monaco-editor')) return;
            sourceCanvas.close();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [fileCovers, sourceCanvas.close]);
    const sourceCanvasCover = fileCovers && sourceCanvasFileRef ? (
        <div className="absolute inset-0 z-20 flex min-h-0 flex-col bg-white dark:bg-[#1e1e1e]" data-testid="chat-file-step">
            <div className="flex flex-none items-center gap-1.5 border-b border-[#e0e0e0] px-2 py-1 text-[12px] text-[#616161] dark:border-[#2b2b2b] dark:text-[#a0a0a0]">
                <button type="button" onClick={sourceCanvas.close} aria-label={tr('chat.backToTheThread')} data-testid="chat-file-step-back"
                    className="flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-[#ececec] dark:hover:bg-[#2a2d2e]">
                    <span aria-hidden="true" className="text-[15px] leading-none">‹</span>
                    <span className="truncate">{chatTitle || tr('chat.thread')}</span>
                </button>
                <span className="flex-1" />
                <button type="button" onClick={() => setFileBeside(true)} data-testid="chat-file-step-beside"
                    className="hidden flex-none rounded-md px-1.5 py-0.5 hover:bg-[#ececec] lg:block dark:hover:bg-[#2a2d2e]">
                    {tr('chat.openBeside')}
                </button>
            </div>
            <div className="min-h-0 flex-1">
                <SourceCanvasPanel
                    fileRef={sourceCanvasFileRef}
                    wsId={sourceCanvasWsId}
                    workspaceRootPath={workspaceRootPath}
                    content={sourceCanvasContent}
                    tree={sourceCanvasTree}
                    onNavigate={sourceCanvas.open}
                    sourceFiles={conversationSourceFiles}
                    onClose={sourceCanvas.close}
                />
            </div>
        </div>
    ) : null;
    const sourceCanvasColumn = (sourceCanvas.isOpen && sourceCanvasFileRef && !fileCovers) ? (
        <SourceCanvasDock
            fileRef={sourceCanvasFileRef}
            wsId={sourceCanvasWsId}
            workspaceRootPath={workspaceRootPath}
            content={sourceCanvasContent}
            tree={sourceCanvasTree}
            onNavigate={sourceCanvas.open}
            sourceFiles={conversationSourceFiles}
            isMobile={isMobile}
            onClose={sourceCanvas.close}
            resize={sourceCanvasResize}
        />
    ) : null;

    // The dock host owns the panel scope (a group id for repo-group chats).
    // Outside that host, keep the source-canvas tree for mobile and embedded chats.
    const explorerDock = useWorkspaceDockToggle(unifiedPanelHost?.workspaceId ?? '');
    const explorerTree = useUnifiedPanelTree(unifiedPanelHost?.workspaceId ?? '');
    const gitExplorer = useGitExplorerState(unifiedPanelHost?.workspaceId ?? '');
    const sourceExplorerOpen = sourceCanvas.isOpen && sourceCanvasFileRef?.kind === 'dir';
    const panelCoversChat = isMobile || !!unifiedPanelHost?.covers;
    const explorerOpen = unifiedPanelHost
        ? !panelCoversChat && explorerDock.isOpen && explorerDock.mode === 'explorer'
            && (gitExplorer.active ? gitExplorer.open : explorerTree.state.open)
        : sourceExplorerOpen;
    const canOpenExplorer = !!workspaceId;
    const handleToggleExplorer = useCallback(() => {
        if (unifiedPanelHost) {
            const detail: ShowPanelExplorerDetail = { workspaceId: unifiedPanelHost.workspaceId, toggle: !panelCoversChat };
            window.dispatchEvent(new CustomEvent(SHOW_PANEL_EXPLORER_EVENT, { detail }));
            if (detail.handled) return;
            if (explorerOpen) {
                explorerTree.setOpen(false);
            } else {
                if (!explorerDock.isOpen || explorerDock.mode !== 'explorer') {
                    explorerDock.selectMode('explorer');
                }
                explorerTree.setOpen(true);
                // A reveal, so a host that owns the panel (the Projects view) shows it.
                setWorkspaceDockOpen(unifiedPanelHost.workspaceId, true);
            }
            return;
        }
        if (sourceExplorerOpen) {
            sourceCanvas.close();
            return;
        }
        sourceCanvas.open({
            fullPath: workspaceRootPath || '.',
            kind: 'dir',
            wsId: workspaceId,
        });
    }, [unifiedPanelHost, panelCoversChat, explorerOpen, explorerTree, explorerDock, sourceExplorerOpen, sourceCanvas, workspaceRootPath, workspaceId]);

    // Transient read-only whisper diff: a full-height sibling column on desktop, a full-height BottomSheet on mobile.
    // Mutually exclusive with the agent canvas + source canvas above (only one right column is non-null at once).
    const whisperDiffColumn = (whisperDiff.isOpen && whisperDiff.ctx) ? (
        <WhisperDiffDock
            state={whisperDiffState}
            workspaceRootPath={workspaceRootPath}
            isMobile={isMobile}
            onClose={whisperDiff.close}
            resize={whisperDiffResize}
        />
    ) : null;

    return {
        unifiedPanelHost,
        unifiedPanelHostRef,
        resolvableWorkspacesRef,
        openCommitInPanel,
        openFileRef,
        explorerOpen,
        onToggleExplorer: canOpenExplorer ? handleToggleExplorer : undefined,
        /** The open side views, to render after the conversation in its row. */
        sidePanels: <>{sourceCanvasColumn}{whisperDiffColumn}{sourceCanvasCover}</>,
    };
}
