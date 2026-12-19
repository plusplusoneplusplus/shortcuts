import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { isReactToolName } from './reactions';
import { isProjectInstructionsUpdate, ProjectInstructionsLine, projectInstructionsCleared } from './tool-calls/ProjectInstructionsLine';
import { DecisionCard, decisionFromToolCall, closedDecisionFromToolCall } from './tool-calls/DecisionCard';
import { isChecklistToolName } from './checklist';
import { isUsageLimitError, plainChatFailure, PROMPT_NOT_DELIVERED_REASON, USAGE_LIMIT_RETRY_WAKEUP_PREFIX } from '@plusplusoneplusplus/coc-shared/coc';
import { cn, ImageGallery, ImageLightbox, Spinner } from '../../../ui';
import { CONTEXT_TRIGGER_CLASS, formatTokenCount } from '../../../ui/ContextUsagePopover';
import type { ClientConversationTurn, ClientTokenUsage, ToolCallApprovalOutcome } from '../../../types/dashboard';
import { ContextMenu } from '../../../tasks/comments/ContextMenu';
import type { ContextMenuItem } from '../../../tasks/comments/ContextMenu';
import { MarkdownView } from '../../../shared/MarkdownView';
import { useInlineImageLightbox } from '../../../shared/useInlineImageLightbox';
import { ToolCallView } from './tool-calls/ToolCallView';
import { PadSetLine, isPadSetToolName } from './tool-calls/PadSetLine';
import { getResponseSize } from './tool-calls/toolCallRenderModel';
import { JsonResponseView } from '../../../ui/JsonResponseView';
import { isJsonResponse } from '../../../ui/json-utils';
import { mergeConsecutiveContentItems } from './timeline-utils';
import { CronIcon } from '../icons/CronIcon';
import { CheckIcon, CopyIcon, EditIcon, MoreIcon, ReplyIcon } from './MessageActionIcons';
import { useDisplaySettings } from '../../../hooks/preferences/useDisplaySettings';
import { useHtmlEmbedPreference } from '../../../hooks/preferences/useHtmlEmbedPreference';
import { isExcalidrawEnabled, isCanvasEnabled } from '../../../utils/config';
import { SHOW_EXCALIDRAW_DIAGRAMS } from '../../../featureFlags';
import { QuickAskTurnLayer } from '../quick-ask/QuickAskTurnLayer';
import type { ClientSideNote, QuickAskSelection } from '../quick-ask/types';
import { getSpaCocClient } from '../../../api/cocClient';
import { copyToClipboard, copyHtmlToClipboard, copyImageToClipboard, splitMarkdownSections } from '../../../utils/format';
import { embedMathCssForCopy } from '../../../utils/snapshot-copy-utils';
import { getLinkHrefFromEventTarget } from '@plusplusoneplusplus/tiptap-kit/link';
import { openLink } from '../../../utils/link-handler';
import { getLinkHandlersConfig } from '../../../hooks/useLinkHandlers';
import type { ToolGroupCategory, GroupContentItem, GroupOrderedItem } from './tool-calls/toolGroupUtils';
import { groupConsecutiveToolChunks, filterWhisperChunks } from './tool-calls/toolGroupUtils';
import { getLatestProgressNote } from './latestProgressNote';
import type { WhisperGroupChunk } from './tool-calls/toolGroupUtils';
import { ToolCallGroupView } from './tool-calls/ToolCallGroupView';
import { normalizeToolForDisplay } from './tool-calls/toolNormalization';
import { TaskDefs } from '@plusplusoneplusplus/coc-shared/coc';
import { WhisperCollapsedGroup } from './tool-calls/WhisperCollapsedGroup';
import { RelayRow } from './RelayRow';
import { isRelayToolName, relayItemFromToolCall, relayItemsFromToolCalls, relayItemsFromTurn, type RelayItem } from './relayMessages';
import { ThreadBatchRow } from './ThreadBatchRow';
import { dispatchOpenWhisperDiff } from '../whisper-diff/whisperDiffEvent';
import { detectCommitsByToolCallId, type DetectedCommit } from './commitDetection';
import { CommitStrip } from './CommitStrip';
import { TurnArtifactCards, useChatArtifactLinkClick } from '../../../shared/ArtifactCard';
import { scanTurnForArtifacts } from '../../../utils/conversationScan';
import { ScriptTerminalBlock } from './ScriptTerminalBlock';
import { CompactionSummaryDisclosure } from './CompactionSummaryDisclosure';
import { ProviderCompactionNotices } from './ProviderCompactionNotices';
import { GoalCheckNotices } from './GoalCheckNotices';
import { InjectedBlockChips } from './InjectedBlockChips';
import { RepoGroupContextDisclosure } from './RepoGroupContextDisclosure';
import { extractInjectedBlocks, projectChatModeContextForDisplay } from './injectedBlocks';
import { parseTurnReferenceBlocks, turnReferenceExcerpt, type TurnReference } from './turnReference';
import { parseScriptOutput, describeScriptExit } from './scriptOutputParser';
import { getProviderLabel, type ChatProvider } from '../ProviderBadge';
import { REWIND_EARLIER_SEGMENT_TOOLTIP, REWIND_NO_ANCHOR_TOOLTIP, resolveRewindCapability } from '../hooks/rewindCapability';
import { AskUserHistoryCard, hasAskUserHistory } from '../AskUserHistoryCard';
import { TaskCompleteMessage, getInlineTaskCompleteSummary } from './tool-calls/TaskCompleteBody';
import { CLIENT_PASTE_THRESHOLD, getPastePreviewLines } from '../hooks/useTextPaste';
import {
    parseAttachedSessionContextBlocks,
    shortenSessionProcessId,
    type ParsedAttachedContextBlock,
    type ParsedDiffSelectionContextBlock,
    type ParsedFileSelectionContextBlock,
    type ParsedPointerContextBlock,
    type ParsedRalphSessionContextBlock,
    type ParsedSessionContextBlock,
} from '../hooks/useAttachedContext';
import { chatMarkdownToHtml, holdIncompleteLink, toContentHtml } from './markdownHtml';
import { ChatRenderContextProvider, type ChatRenderContextValue } from './ChatRenderContext';
import { useUnifiedPanelHostForChat } from '../../repo-detail/unified-right-panel/unifiedPanelHost';
import { openUnifiedPasteTab } from '../../repo-detail/unified-right-panel/unifiedPanelOpen';

export {
    chatMarkdownToHtml,
    normalizeMarkdownLinkUrls,
    parseCanvasEmbedLink,
    parseExcalidrawLink,
    toContentHtml,
} from './markdownHtml';
import { readQueueImages } from '../../../queue/queueRpc';

const NO_TEXT_RESPONSE = '(No text response)';
const MAX_LARGE_PASTE_PROMPT_PREFIX_LENGTH = 500;

function escapeAttr(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

interface ConversationTurnBubbleProps {
    turn: ClientConversationTurn;
    /** Thread results that steered into the reply this thread result turn started (counted in its chip). */
    steeredResults?: RelayItem[];
    /** Full canonical response when this bubble displays one steering section. */
    logicalTurn?: ClientConversationTurn;
    /** Queue task ID — when provided, enables lazy image fetching for turns with imagesCount */
    taskId?: string;
    /** Called when the user clicks the Retry button on an error assistant bubble. */
    onRetry?: () => void;
    /** Called when the user wants to continue or retry after an interrupted assistant turn. */
    onContinueInterrupted?: () => void;
    /** Extra action (e.g. "Restart with…") shown in the interrupted-turn banner. */
    interruptedAction?: React.ReactNode;
    /** The chat waits out a usage limit: a limit error turn is hidden and a partial one loses its notice (the retry banner says it). */
    waitingOnUsageLimit?: boolean;
    /** Process type (e.g. 'run-script') — used to label non-AI responses differently. */
    processType?: string;
    /** Workspace ID — stamped as data-ws-id so file-path click handlers can route to the right workspace. */
    wsId?: string;
    sourceSelectionId?: string;
    sourceBaseUrl?: string;
    conversationMode?: string;
    /** Resolved server/workspace owner, including remote endpoint identity. */
    conversationOwnerKey?: string;
    /** Index of this turn in the conversation, emitted as data-turn-index for snapshot selection. */
    turnIndex?: number;
    /** Jumps to the original message of a quoted turn reference; resolves false when it cannot be verified. */
    onGoToTurnReference?: (reference: TurnReference, fromTurnIndex?: number) => Promise<boolean>;
    /** Called when user selects "Attach as context" from the right-click menu. */
    onAttachContext?: (turnIndex: number, role: 'user' | 'assistant', snippet: string) => void;
    /** Send a reply to selected text in this turn as a normal chat message (selection pill "Reply"). */
    onReplyToSelection?: (selectedText: string, reply: string) => void;
    /** Called when user pins/unpins a turn. */
    onPinTurn?: (turnIndex: number, pinned: boolean) => void;
    /** Called when user archives/unarchives a turn. */
    onArchiveTurn?: (turnIndex: number, archived: boolean) => void;
    /**
     * Called when user rewinds the conversation to this user turn (destructive
     * truncate-and-restore). Only offered on `role: 'user'` turns of a
     * rewind-capable provider; turns with no captured anchor render the action
     * disabled. The backend is still the enforcement point for idle/eligibility.
     */
    onRewindTurn?: (turnIndex: number) => void;
    /**
     * Called when the user clicks the "Edit message" pencil in the hover strip
     * of a user turn. Presented under exactly the same capability rules as
     * {@link ConversationTurnBubbleProps.onRewindTurn} — saving the edit rewinds
     * to this turn and resends — so `resolveRewindCapability` stays the single
     * source of truth for both affordances.
     */
    onEditTurn?: (turnIndex: number) => void;
    /**
     * When set, the "Edit message" pencil renders disabled with this string as
     * its tooltip. Used for the busy/non-idle guard, which must *disable* the
     * button rather than hide it (unlike the rewind menu item, which is simply
     * withheld while the conversation is streaming).
     */
    editTurnDisabledReason?: string;
    /**
     * When provided, this node replaces the turn's rendered content — the
     * in-bubble "Edit message" editor. The bubble stays dumb about editing: the
     * owner decides which turn (if any) is being edited, which is also what
     * makes "one editor at a time" impossible to violate from here.
     */
    inlineEditor?: React.ReactNode;
    /** Process ID — needed for NoteEditCard undo API call. */
    processId?: string;
    /**
     * Path of the note currently open in the editor. When set (notes panel),
     * only NoteEditCards whose recorded notePath matches this are rendered.
     * Undefined elsewhere → no note-scoped filtering.
     */
    openNotePath?: string;
    /**
     * Quick Ask side-notes for this process (persisted + optimistic), filtered
     * per turn inside the bubble. Only used on assistant turns.
     */
    sidenotes?: ClientSideNote[];
    /** Run a Quick Ask lookup for a captured selection in this turn. */
    onCreateSidenote?: (selection: QuickAskSelection, question?: string) => void;
    /** Retry a failed Quick Ask lookup. */
    onRetrySidenote?: (id: string) => void;
    /** Delete a Quick Ask side-note. */
    onDeleteSidenote?: (id: string) => void;
    /** Copy a side-note's answer to the clipboard. */
    onCopySidenote?: (note: ClientSideNote, text?: string) => void;
    /** Ask a follow-up on an answered side-note (enables the popover reply row). */
    onFollowUpSidenote?: (id: string, question: string) => void;
    /** Re-run one turn of a side-note thread after a failure. */
    onRetrySidenoteTurn?: (id: string, turnIndex: number) => void;
    /** Emoji the AI reacted to this user turn with (`react` tool). */
    reaction?: string;
    /**
     * Active conversation provider used only as a display fallback for turns
     * recorded before per-turn provider attribution existed.
     */
    provider?: ChatProvider;
    /**
     * Provider used *only* to shape the "Rewind to here" action. Kept separate
     * from {@link ConversationTurnBubbleProps.provider} because that one is a
     * display/model-picker value that callers may collapse onto the user's
     * configured default when the conversation's own provider is not one they
     * recognize — which would silently hide rewind on an opencode chat owned by
     * a codex-default user. Falls back to `provider` when omitted.
     */
    rewindProvider?: ChatProvider;
    /** Authoritative active provider-session segment used to gate rewind/edit. */
    activeProviderSegment?: {
        provider: ChatProvider;
        segmentId: string;
        firstTurnIndex: number;
    };
}

interface RenderToolCall {
    id: string;
    toolName: string;
    name?: string;
    args: any;
    result?: string;
    availableResponseBytes?: number;
    error?: string;
    status?: string;
    startTime?: string;
    endTime?: string;
    parentToolCallId?: string;
    /** Latest provider progress message (running calls only). */
    progressMessage?: string;
    approvalOutcome?: ToolCallApprovalOutcome;
}

type RenderChunk =
    | { kind: 'content';    key: string; html?: string; toolId?: string; parentToolId?: string }
    | { kind: 'tool';       key: string; html?: string; toolId?: string; parentToolId?: string }
    | {
        kind:         'tool-group';
        key:          string;
        category:     ToolGroupCategory;
        /** Ordered list of RenderToolCall IDs that are collapsed into this group. */
        toolIds:      string[];
        /** Absorbed single-line content messages (rendered inline when expanded). */
        contentItems: GroupContentItem[];
        /** Interleaved order of tools and content for faithful rendering. */
        orderedItems: GroupOrderedItem[];
        /** Epoch ms of the earliest startTime among grouped tools (undefined if none have timing). */
        startTime?:   number;
        /** Epoch ms of the latest endTime among grouped tools (undefined if any are still running). */
        endTime?:     number;
        /** true only when every tool in the group has status === 'completed'. */
        allSucceeded: boolean;
        parentToolId?: string;
      };

function useCopyFeedback() {
    const [copied, setCopied] = useState(false);
    const mounted = useRef(false);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            clearTimeout(timer.current);
        };
    }, []);

    const showCopied = useCallback(() => {
        // Clipboard writes can finish after their bubble or context card unmounts.
        if (!mounted.current) {
            return;
        }
        clearTimeout(timer.current);
        setCopied(true);
        timer.current = setTimeout(() => {
            timer.current = undefined;
            setCopied(false);
        }, 1500);
    }, []);

    return [copied, showCopied] as const;
}

function AttachedSessionContextBlockCard({ context }: { context: ParsedSessionContextBlock }) {
    const [copiedRawBlock, showCopiedRawBlock] = useCopyFeedback();

    const handleCopyRawBlock = async () => {
        try {
            await copyToClipboard(context.rawBlock);
            showCopiedRawBlock();
        } catch (e) {
            console.error('Copy attached session context block failed:', e);
        }
    };

    return (
        <details
            className="rounded-lg border border-[#d0d0d0] dark:border-[#3c3c3c] bg-[#f8f8f8] dark:bg-[#252526] text-[12px] overflow-hidden"
            data-testid="attached-session-context-block"
        >
            <summary className="cursor-pointer select-none list-none px-3 py-2 flex items-center gap-2">
                <span aria-hidden="true">🧵</span>
                <span className="font-medium text-[#1e1e1e] dark:text-[#cccccc]">Attached session context</span>
                <span className="min-w-0 flex-1 truncate text-[#616161] dark:text-[#a6a6a6]" data-testid="attached-session-context-summary">
                    {context.title}
                </span>
                <span className="shrink-0 rounded-full border border-[#d0d0d0] dark:border-[#3c3c3c] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[#616161] dark:text-[#a6a6a6]">
                    {context.status}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-[#848484]" data-testid="attached-session-context-last-activity">
                    {context.lastActivityAt}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-[#848484]">
                    {shortenSessionProcessId(context.sourceProcessId)}
                </span>
            </summary>
            <div className="border-t border-[#d0d0d0] dark:border-[#3c3c3c] px-3 py-2 space-y-2 text-[#3c3c3c] dark:text-[#c8c8c8]">
                <dl className="grid grid-cols-[auto,1fr] gap-x-2 gap-y-1">
                    <dt className="text-[#848484]">Title</dt>
                    <dd className="min-w-0 break-words">{context.title}</dd>
                    <dt className="text-[#848484]">Status</dt>
                    <dd className="font-mono">{context.status}</dd>
                    <dt className="text-[#848484]">Last activity</dt>
                    <dd className="font-mono break-all">{context.lastActivityAt}</dd>
                    <dt className="text-[#848484]">Process ID</dt>
                    <dd className="font-mono break-all" data-testid="attached-session-context-process-id">{context.sourceProcessId}</dd>
                    <dt className="text-[#848484]">Workspace ID</dt>
                    <dd className="font-mono break-all">{context.sourceWorkspaceId}</dd>
                </dl>
                <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="text-[#848484]">Raw context block</span>
                        <button
                            type="button"
                            className="rounded border border-[#d0d0d0] dark:border-[#3c3c3c] px-2 py-0.5 text-[11px] text-[#616161] dark:text-[#c8c8c8] hover:bg-[#eeeeee] dark:hover:bg-[#333333]"
                            onClick={handleCopyRawBlock}
                            data-testid="attached-session-context-copy-raw"
                        >
                            {copiedRawBlock ? 'Copied' : 'Copy raw block'}
                        </button>
                    </div>
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#1e1e1e] p-2 font-mono text-[11px]" data-testid="attached-session-context-raw-block">{context.rawBlock}</pre>
                </div>
            </div>
        </details>
    );
}

function formatContextCount(count: number, singular: string, plural: string): string {
    return `${count} ${count === 1 ? singular : plural}`;
}

function getPointerContextKindLabel(kind: ParsedPointerContextBlock['kind']): string {
    if (kind === 'git-file') return 'File';
    if (kind === 'sentinel-todo') return 'To-do';
    if (kind === 'work-item') return 'Work Item';
    if (kind === 'commit') return 'Commit';
    if (kind === 'range') return 'Range';
    return 'PR';
}

function getPointerContextDetailRows(context: ParsedPointerContextBlock): Array<[string, string]> {
    const rows: Array<[string, string | undefined]> = [
        ['Title', context.title],
        ['Label', context.label],
        ['Workspace ID', context.sourceWorkspaceId],
    ];
    if (context.kind === 'git-file') {
        rows.push(['Source owner', context.sourceRoutingRef ?? 'Page-origin server'],
            ['File', context.filePath], ['Revision', context.revision], ['Side', context.side]);
    } else if (context.kind === 'sentinel-todo') {
        rows.push(['To-do ID', context.todoItemId], ['Sentinel ID', context.sourceProcessId],
            ['Status', context.status], ['Type', context.type]);
    } else if (context.kind === 'work-item') {
        rows.push(
            ['Work item ID', context.workItemId],
            ['Work item number', context.workItemNumber === undefined ? undefined : String(context.workItemNumber)],
            ['Status', context.status],
            ['Type', context.type],
        );
    } else if (context.kind === 'commit') {
        rows.push(
            ['Source owner', context.sourceRoutingRef ?? 'Page-origin server'],
            ['Source repository', context.sourceWorkspaceName],
            ['Commit hash', context.commitHash],
            ['Short hash', context.shortHash],
        );
    } else if (context.kind === 'range') {
        rows.push(
            ['Base ref', context.baseRef],
            ['Head ref', context.headRef],
            ['Branch', context.branchName],
            ['Merge base', context.mergeBase],
            ['Commits', context.commitCount === undefined ? undefined : String(context.commitCount)],
            ['Files', context.fileCount === undefined ? undefined : String(context.fileCount)],
        );
    } else {
        rows.push(
            ['Pull request ID', context.pullRequestId],
            ['Number', context.number === undefined ? undefined : String(context.number)],
            ['Status', context.status],
        );
    }
    return rows.filter((row): row is [string, string] => Boolean(row[1]));
}

function getPointerContextSummaryMeta(context: ParsedPointerContextBlock): string {
    if (context.kind === 'git-file') return [context.revision, context.side].filter(Boolean).join(' · ');
    if (context.kind === 'sentinel-todo') return [context.status, context.type, context.todoItemId].filter(Boolean).join(' · ');
    if (context.kind === 'work-item') return [context.status, context.type, context.workItemId].filter(Boolean).join(' · ');
    if (context.kind === 'commit') return context.shortHash || (context.commitHash ? shortenSessionProcessId(context.commitHash) : '');
    if (context.kind === 'range') {
        return [
            context.branchName,
            context.commitCount !== undefined ? formatContextCount(context.commitCount, 'commit', 'commits') : '',
            context.fileCount !== undefined ? formatContextCount(context.fileCount, 'file', 'files') : '',
        ].filter(Boolean).join(' · ');
    }
    return [context.status, context.number === undefined ? context.pullRequestId : `#${context.number}`].filter(Boolean).join(' · ');
}

function AttachedPointerContextBlockCard({ context }: { context: ParsedPointerContextBlock }) {
    const [copiedRawBlock, showCopiedRawBlock] = useCopyFeedback();

    const handleCopyRawBlock = async () => {
        try {
            await copyToClipboard(context.rawBlock);
            showCopiedRawBlock();
        } catch (e) {
            console.error('Copy attached pointer context block failed:', e);
        }
    };

    const kindLabel = getPointerContextKindLabel(context.kind);
    const meta = getPointerContextSummaryMeta(context);

    return (
        <details
            className="rounded-lg border border-sky-300 dark:border-sky-700 bg-sky-50 dark:bg-sky-950/30 text-[12px] overflow-hidden"
            data-testid="attached-pointer-context-block"
            data-context-kind={context.kind}
        >
            <summary className="cursor-pointer select-none list-none px-3 py-2 flex items-center gap-2">
                <span aria-hidden="true" className="shrink-0">▣</span>
                <span className="shrink-0 whitespace-nowrap font-medium text-sky-800 dark:text-sky-200">Attached {kindLabel} context</span>
                <span className="min-w-0 flex-1 truncate text-sky-800/80 dark:text-sky-200/80" data-testid="attached-pointer-context-summary">
                    {context.label}
                </span>
                {meta && (
                    <span className="min-w-0 max-w-[50%] truncate font-mono text-[10px] text-sky-700/80 dark:text-sky-300/80" data-testid="attached-pointer-context-meta">
                        {meta}
                    </span>
                )}
            </summary>
            <div className="border-t border-sky-300 dark:border-sky-700 px-3 py-2 space-y-2 text-[#3c3c3c] dark:text-[#c8c8c8]">
                <dl className="grid grid-cols-[auto,1fr] gap-x-2 gap-y-1">
                    {getPointerContextDetailRows(context).map(([label, value]) => (
                        <React.Fragment key={label}>
                            <dt className="text-sky-700 dark:text-sky-300">{label}</dt>
                            <dd className="font-mono break-all">{value}</dd>
                        </React.Fragment>
                    ))}
                </dl>
                <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="text-sky-700 dark:text-sky-300">Raw context block</span>
                        <button
                            type="button"
                            className="rounded border border-sky-300 dark:border-sky-700 px-2 py-0.5 text-[11px] text-sky-700 dark:text-sky-300 hover:bg-sky-100 dark:hover:bg-sky-900/40"
                            onClick={handleCopyRawBlock}
                            data-testid="attached-pointer-context-copy-raw"
                        >
                            {copiedRawBlock ? 'Copied' : 'Copy raw block'}
                        </button>
                    </div>
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-sky-200 dark:border-sky-800 bg-white dark:bg-[#1e1e1e] p-2 font-mono text-[11px]" data-testid="attached-pointer-context-raw-block">{context.rawBlock}</pre>
                </div>
            </div>
        </details>
    );
}

function AttachedRalphSessionContextBlockCard({ context }: { context: ParsedRalphSessionContextBlock }) {
    const [copiedRawBlock, showCopiedRawBlock] = useCopyFeedback();

    const handleCopyRawBlock = async () => {
        try {
            await copyToClipboard(context.rawBlock);
            showCopiedRawBlock();
        } catch (e) {
            console.error('Copy attached Ralph session context block failed:', e);
        }
    };

    return (
        <details
            className="rounded-lg border border-purple-300 dark:border-purple-700 bg-purple-50 dark:bg-purple-950/30 text-[12px] overflow-hidden"
            data-testid="attached-ralph-context-block"
        >
            <summary className="cursor-pointer select-none list-none px-3 py-2 flex items-center gap-2">
                <span aria-hidden="true">🔄</span>
                <span className="font-medium text-purple-800 dark:text-purple-200">Attached Ralph context</span>
                <span className="min-w-0 flex-1 truncate text-purple-800/80 dark:text-purple-200/80" data-testid="attached-ralph-context-summary">
                    {context.displayLabel}
                </span>
                <span className="shrink-0 rounded-full border border-purple-300 dark:border-purple-700 px-1.5 py-0.5 font-mono text-[10px] uppercase text-purple-700 dark:text-purple-300">
                    {context.phase}/{context.status}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-purple-700/80 dark:text-purple-300/80" data-testid="attached-ralph-context-counts">
                    {formatContextCount(context.processCount, 'process', 'processes')} · {formatContextCount(context.iterationCount, 'iteration', 'iterations')}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-purple-700/80 dark:text-purple-300/80" data-testid="attached-ralph-context-last-activity">
                    {context.lastActivityAt}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-purple-700/80 dark:text-purple-300/80">
                    {shortenSessionProcessId(context.sourceRalphSessionId)}
                </span>
            </summary>
            <div className="border-t border-purple-300 dark:border-purple-700 px-3 py-2 space-y-2 text-[#3c3c3c] dark:text-[#c8c8c8]">
                <dl className="grid grid-cols-[auto,1fr] gap-x-2 gap-y-1">
                    <dt className="text-purple-700 dark:text-purple-300">Title</dt>
                    <dd className="min-w-0 break-words">{context.title}</dd>
                    <dt className="text-purple-700 dark:text-purple-300">Display label</dt>
                    <dd className="min-w-0 break-words">{context.displayLabel}</dd>
                    <dt className="text-purple-700 dark:text-purple-300">Phase</dt>
                    <dd className="font-mono">{context.phase}</dd>
                    <dt className="text-purple-700 dark:text-purple-300">Status</dt>
                    <dd className="font-mono">{context.status}</dd>
                    <dt className="text-purple-700 dark:text-purple-300">Last activity</dt>
                    <dd className="font-mono break-all">{context.lastActivityAt}</dd>
                    <dt className="text-purple-700 dark:text-purple-300">Ralph session ID</dt>
                    <dd className="font-mono break-all" data-testid="attached-ralph-context-session-id">{context.sourceRalphSessionId}</dd>
                    <dt className="text-purple-700 dark:text-purple-300">Workspace ID</dt>
                    <dd className="font-mono break-all">{context.sourceWorkspaceId}</dd>
                    <dt className="text-purple-700 dark:text-purple-300">Processes</dt>
                    <dd className="font-mono break-all">{context.processCount}</dd>
                    <dt className="text-purple-700 dark:text-purple-300">Iterations</dt>
                    <dd className="font-mono break-all">{context.iterationCount}</dd>
                    <dt className="text-purple-700 dark:text-purple-300">Child process IDs</dt>
                    <dd className="font-mono break-all" data-testid="attached-ralph-context-child-process-ids">
                        {context.childProcessIds.join(', ')}
                    </dd>
                </dl>
                <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="text-purple-700 dark:text-purple-300">Raw context block</span>
                        <button
                            type="button"
                            className="rounded border border-purple-300 dark:border-purple-700 px-2 py-0.5 text-[11px] text-purple-700 dark:text-purple-300 hover:bg-purple-100 dark:hover:bg-purple-900/40"
                            onClick={handleCopyRawBlock}
                            data-testid="attached-ralph-context-copy-raw"
                        >
                            {copiedRawBlock ? 'Copied' : 'Copy raw block'}
                        </button>
                    </div>
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-purple-200 dark:border-purple-800 bg-white dark:bg-[#1e1e1e] p-2 font-mono text-[11px]" data-testid="attached-ralph-context-raw-block">{context.rawBlock}</pre>
                </div>
            </div>
        </details>
    );
}

function getDiffSelectionDetailRows(context: ParsedDiffSelectionContextBlock): Array<[string, string]> {
    const range = (value: { start: number; end: number } | undefined) => value ? `${value.start}-${value.end}` : '';
    const ref = context.ref.type === 'commit'
        ? context.ref.commitHash
        : context.ref.type === 'range'
            ? `${context.ref.baseRef}..${context.ref.headRef}`
            : context.ref.type;
    const rows: Array<[string, string]> = [
        ['File', context.filePath],
        ['Old lines', range(context.oldRange)],
        ['New lines', range(context.newRange)],
        ['Ref', ref],
        ['Workspace ID', context.sourceWorkspaceId],
    ];
    return rows.filter(row => Boolean(row[1]));
}

function AttachedDiffSelectionContextBlockCard({ context }: { context: ParsedDiffSelectionContextBlock }) {
    return (
        <details
            className="rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/30 text-[12px] overflow-hidden"
            data-testid="attached-diff-selection-context-block"
        >
            <summary className="cursor-pointer select-none list-none px-3 py-2 flex items-center gap-2">
                <span aria-hidden="true" className="shrink-0">±</span>
                <span className="shrink-0 whitespace-nowrap font-medium text-emerald-800 dark:text-emerald-200">Attached diff selection</span>
                <span className="min-w-0 flex-1 truncate font-mono text-emerald-800/80 dark:text-emerald-200/80" data-testid="attached-diff-selection-context-summary">
                    {context.label}
                </span>
                {context.truncated && (
                    <span className="shrink-0 rounded-full border border-emerald-300 dark:border-emerald-700 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300" data-testid="attached-diff-selection-context-truncated">
                        truncated
                    </span>
                )}
            </summary>
            <div className="border-t border-emerald-300 dark:border-emerald-700 px-3 py-2 space-y-2 text-[#3c3c3c] dark:text-[#c8c8c8]">
                <dl className="grid grid-cols-[auto,1fr] gap-x-2 gap-y-1">
                    {getDiffSelectionDetailRows(context).map(([label, value]) => (
                        <React.Fragment key={label}>
                            <dt className="text-emerald-700 dark:text-emerald-300">{label}</dt>
                            <dd className="font-mono break-all">{value}</dd>
                        </React.Fragment>
                    ))}
                </dl>
                <pre className="max-h-60 overflow-auto whitespace-pre rounded border border-emerald-200 dark:border-emerald-800 bg-white dark:bg-[#1e1e1e] p-2 font-mono text-[11px]" data-testid="attached-diff-selection-context-snippet">{context.snippet}</pre>
            </div>
        </details>
    );
}

function AttachedFileSelectionContextBlockCard({ context }: { context: ParsedFileSelectionContextBlock }) {
    const rows: Array<[string, string]> = [
        ['File', context.filePath],
        ['Lines', `${context.range.start}-${context.range.end}`],
        ['Workspace ID', context.sourceWorkspaceId],
    ];
    return (
        <details
            className="rounded-lg border border-indigo-300 dark:border-indigo-700 bg-indigo-50 dark:bg-indigo-950/30 text-[12px] overflow-hidden"
            data-testid="attached-file-selection-context-block"
        >
            <summary className="cursor-pointer select-none list-none px-3 py-2 flex items-center gap-2">
                <span aria-hidden="true" className="shrink-0">▤</span>
                <span className="shrink-0 whitespace-nowrap font-medium text-indigo-800 dark:text-indigo-200">Attached file selection</span>
                <span className="min-w-0 flex-1 truncate font-mono text-indigo-800/80 dark:text-indigo-200/80" data-testid="attached-file-selection-context-summary">
                    {context.label}
                </span>
                {context.truncated && (
                    <span className="shrink-0 rounded-full border border-indigo-300 dark:border-indigo-700 px-1.5 py-0.5 text-[10px] text-indigo-700 dark:text-indigo-300" data-testid="attached-file-selection-context-truncated">
                        truncated
                    </span>
                )}
            </summary>
            <div className="border-t border-indigo-300 dark:border-indigo-700 px-3 py-2 space-y-2 text-[#3c3c3c] dark:text-[#c8c8c8]">
                <dl className="grid grid-cols-[auto,1fr] gap-x-2 gap-y-1">
                    {rows.map(([label, value]) => (
                        <React.Fragment key={label}>
                            <dt className="text-indigo-700 dark:text-indigo-300">{label}</dt>
                            <dd className="font-mono break-all">{value}</dd>
                        </React.Fragment>
                    ))}
                </dl>
                <pre className="max-h-60 overflow-auto whitespace-pre rounded border border-indigo-200 dark:border-indigo-800 bg-white dark:bg-[#1e1e1e] p-2 font-mono text-[11px]" data-testid="attached-file-selection-context-snippet">{context.snippet}</pre>
            </div>
        </details>
    );
}

function TurnReferenceCard({ reference, onGoTo }: { reference: TurnReference; onGoTo?: () => Promise<boolean> }) {
    const [status, setStatus] = useState<'idle' | 'pending' | 'unavailable'>('idle');
    const mounted = useRef(true);
    useEffect(() => () => { mounted.current = false; }, []);
    const excerpt = useMemo(() => turnReferenceExcerpt(reference.snippet), [reference.snippet]);
    const source = reference.role === 'assistant' ? 'Assistant message' : 'Your message';
    const goTo = async () => {
        if (!onGoTo || status === 'pending') return;
        setStatus('pending');
        const found = await onGoTo().catch(() => false);
        if (mounted.current) setStatus(found ? 'idle' : 'unavailable');
    };
    // A small bordered card above the user's bubble, like a reply quote in the
    // Claude app. The whole card jumps to the quoted message when it can.
    return (
        <div
            role="group"
            aria-label={`Quoted ${source.toLowerCase()}`}
            className="group/ref max-w-full rounded-xl border border-[#dcdcdc] dark:border-[#3c3c3c] bg-white dark:bg-[#1e1e1e] px-3 py-1.5 text-[12.5px] leading-[1.45]"
            data-testid="turn-reference-card"
            data-turn-reference-index={reference.turnIndex}
        >
            <div className="flex items-center gap-2 min-w-0 text-[11px] text-[#8a8a8a] dark:text-[#9a9a9a]">
                <span className="flex-1 min-w-0 truncate" data-testid="turn-reference-source">
                    <span aria-hidden="true">↩ </span>Replying to {source.toLowerCase()}
                    <span className="sr-only"> ({source})</span>
                </span>
                {onGoTo && (
                    <button
                        type="button"
                        className="shrink-0 rounded px-1 text-[11px] text-[#5b4bdb] dark:text-[#8577f5] opacity-0 group-hover/ref:opacity-100 focus-visible:opacity-100 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#5b4bdb] disabled:opacity-60"
                        onClick={() => void goTo()}
                        disabled={status === 'pending'}
                        aria-label={`Go to quoted ${source.toLowerCase()}`}
                        data-testid="turn-reference-go"
                    >
                        {status === 'pending' ? 'Locating…' : 'Go to message ↑'}
                    </button>
                )}
            </div>
            {excerpt && (
                <div className="line-clamp-3 break-words text-[#555] dark:text-[#bdbdbd]" title={excerpt} data-testid="turn-reference-excerpt">
                    {excerpt}
                </div>
            )}
            {status === 'unavailable' && (
                <div role="status" className="mt-1 text-[11px] text-[#b45309] dark:text-[#f0b429]" data-testid="turn-reference-unavailable">
                    Original message isn't available in this conversation (it may have been edited, rewound, archived or deleted).
                </div>
            )}
        </div>
    );
}

function AttachedContextBlockCard({ context }: { context: ParsedAttachedContextBlock }) {
    if (context.kind === 'diff-selection') return <AttachedDiffSelectionContextBlockCard context={context} />;
    if (context.kind === 'file-selection') return <AttachedFileSelectionContextBlockCard context={context} />;
    if (context.kind === 'ralph-session') return <AttachedRalphSessionContextBlockCard context={context} />;
    if (context.kind === 'session') return <AttachedSessionContextBlockCard context={context} />;
    return <AttachedPointerContextBlockCard context={context} />;
}

interface LargePasteParts {
    promptContent: string;
    pasteContent: string;
}

export function splitLargePasteTurnContent(content: string): LargePasteParts {
    const boundary = /\r?\n[^\S\r\n]*\r?\n/.exec(content);
    if (!boundary || boundary.index > MAX_LARGE_PASTE_PROMPT_PREFIX_LENGTH) {
        return { promptContent: '', pasteContent: content };
    }

    const promptContent = content.slice(0, boundary.index).trim();
    const pasteContent = content.slice(boundary.index + boundary[0].length);

    if (promptContent.length > 0 && promptContent.length <= MAX_LARGE_PASTE_PROMPT_PREFIX_LENGTH && pasteContent.length > CLIENT_PASTE_THRESHOLD) {
        return { promptContent, pasteContent };
    }

    return { promptContent: '', pasteContent: content };
}

function LargePasteCard({ content, onOpenInPanel }: { content: string; onOpenInPanel?: () => void }) {
    const [expanded, setExpanded] = useState(false);
    const [copiedFullContent, showCopiedFullContent] = useCopyFeedback();
    const previewLines = useMemo(() => getPastePreviewLines(content), [content]);

    const handleCopy = async () => {
        try {
            await copyToClipboard(content);
            showCopiedFullContent();
        } catch (e) {
            console.error('Copy large paste content failed:', e);
        }
    };

    return (
        <div
            className="rounded-lg border border-[#d0d0d0] dark:border-[#3c3c3c] bg-[#f8f8f8] dark:bg-[#252526] text-[12px] overflow-hidden"
            data-testid="large-paste-card"
        >
            <div className="flex items-center gap-2 px-3 py-2">
                <span aria-hidden="true">📎</span>
                <button
                    type="button"
                    className="min-w-0 flex-1 bg-transparent border-none p-0 text-left text-[12px] font-medium text-[#1e1e1e] dark:text-[#cccccc] hover:underline"
                    onClick={() => setExpanded(v => !v)}
                    aria-expanded={expanded}
                    data-testid="large-paste-card-toggle"
                >
                    Large pasted content ({content.length} chars)
                    <span className="ml-1 text-[10px] text-[#848484]">{expanded ? '▾' : '▸'}</span>
                </button>
                <button
                    type="button"
                    className="shrink-0 rounded border border-[#d0d0d0] dark:border-[#3c3c3c] px-2 py-0.5 text-[11px] text-[#616161] dark:text-[#c8c8c8] hover:bg-[#eeeeee] dark:hover:bg-[#333333]"
                    onClick={handleCopy}
                    data-testid="large-paste-card-copy"
                >
                    {copiedFullContent ? 'Copied' : 'Copy full content'}
                </button>
                {onOpenInPanel && (
                    <button
                        type="button"
                        className="shrink-0 rounded border border-[#d0d0d0] dark:border-[#3c3c3c] px-2 py-0.5 text-[11px] text-[#616161] dark:text-[#c8c8c8] hover:bg-[#eeeeee] dark:hover:bg-[#333333]"
                        onClick={onOpenInPanel}
                        data-testid="large-paste-card-open"
                    >
                        Open in panel
                    </button>
                )}
            </div>
            {expanded ? (
                <pre
                    className="max-h-72 overflow-auto border-t border-[#d0d0d0] dark:border-[#3c3c3c] bg-white dark:bg-[#1e1e1e] p-3 font-mono text-[11px] leading-snug whitespace-pre-wrap break-words text-[#3c3c3c] dark:text-[#c8c8c8]"
                    data-testid="large-paste-card-full-content"
                >
                    {content}
                </pre>
            ) : previewLines.length > 0 ? (
                <div
                    className="border-t border-[#d0d0d0] dark:border-[#3c3c3c] bg-white/60 dark:bg-[#1e1e1e]/60 px-3 py-2 font-mono text-[11px] leading-snug text-[#616161] dark:text-[#a6a6a6]"
                    data-testid="large-paste-card-preview"
                >
                    {previewLines.map((line, i) => (
                        <div key={i} className="truncate">{line || '\u00A0'}</div>
                    ))}
                </div>
            ) : null}
        </div>
    );
}

function normalizeToolCall(raw: any, fallbackId: string): RenderToolCall {
    const normalized = normalizeToolForDisplay(raw ?? {});
    const rawId = raw?.id || raw?.toolCallId || raw?.tool_call_id;

    return {
        id: typeof rawId === 'string' && rawId ? rawId : fallbackId,
        toolName: normalized.toolName,
        name: typeof raw?.name === 'string' ? raw.name : undefined,
        args: normalized.args,
        result: raw?.result,
        error: raw?.error,
        status: raw?.status || 'pending',
        startTime: raw?.startTime,
        endTime: raw?.endTime,
        parentToolCallId: raw?.parentToolCallId || raw?.parent_tool_call_id,
        progressMessage: typeof raw?.progressMessage === 'string' ? raw.progressMessage : undefined,
        approvalOutcome: typeof raw?.approvalOutcome === 'string' ? raw.approvalOutcome : undefined,
    };
}

function mergeToolCall(target: RenderToolCall, incoming: RenderToolCall): void {
    if ((!target.toolName || target.toolName === 'unknown') && incoming.toolName) {
        target.toolName = incoming.toolName;
    }
    if ((!target.name || target.name === 'unknown') && incoming.name) {
        target.name = incoming.name;
    }
    if (incoming.args != null) {
        const shouldReplaceArgs =
            typeof incoming.args !== 'object' ||
            incoming.args === null ||
            Object.keys(incoming.args).length > 0;
        if (shouldReplaceArgs) {
            target.args = incoming.args;
        }
    }
    if (incoming.status) target.status = incoming.status;
    if (incoming.result !== undefined) target.result = incoming.result;
    if (incoming.error !== undefined) target.error = incoming.error;
    if (incoming.startTime && !target.startTime) target.startTime = incoming.startTime;
    if (incoming.endTime) target.endTime = incoming.endTime;
    if (incoming.parentToolCallId && !target.parentToolCallId) {
        target.parentToolCallId = incoming.parentToolCallId;
    }
    // Latest message wins; a settled call hides it at render time anyway.
    if (incoming.progressMessage) target.progressMessage = incoming.progressMessage;
    if (incoming.approvalOutcome) target.approvalOutcome = incoming.approvalOutcome;
}

/**
 * Merge consecutive content chunks into a single chunk to avoid rendering
 * multiple bordered boxes for text that is logically one message.
 * Non-content chunks (e.g. hidden tool calls like report_intent) act as
 * potential separators in the array but should not break the visual flow.
 */
export function mergeConsecutiveContentChunks(chunks: RenderChunk[]): RenderChunk[] {
    if (chunks.length === 0) return chunks;

    const result: RenderChunk[] = [];
    let pendingHtml = '';
    let pendingKey = '';
    let pendingParentToolId: string | undefined;

    const flush = () => {
        if (pendingKey) {
            result.push({ kind: 'content', key: pendingKey, html: pendingHtml, parentToolId: pendingParentToolId });
            pendingHtml = '';
            pendingKey = '';
            pendingParentToolId = undefined;
        }
    };

    for (const chunk of chunks) {
        if (chunk.kind === 'content' && chunk.html) {
            if (!pendingKey) {
                pendingKey = chunk.key;
                pendingParentToolId = chunk.parentToolId;
            }
            pendingHtml += chunk.html;
        } else {
            flush();
            result.push(chunk);
        }
    }

    flush();
    return result;
}

function removeFromTaskStack(activeTaskStack: string[], toolCallId: string): void {
    const idx = activeTaskStack.lastIndexOf(toolCallId);
    if (idx >= 0) {
        activeTaskStack.splice(idx, 1);
    }
}

function toMillis(iso?: string): number | null {
    if (!iso) return null;
    const ms = new Date(iso).getTime();
    return Number.isFinite(ms) ? ms : null;
}

/**
 * Infer parent relationships when events do not include explicit parent IDs.
 * Uses interval-based lookup: a non-task tool is assigned to a task only when
 * exactly one enclosing task interval exists. Ambiguous cases (multiple
 * overlapping tasks, e.g. parallel tasks) are left unassigned.
 * Task-to-task relationships are never inferred — they must come from the SDK.
 */
export function inferParentToolCalls(
    calls: RenderToolCall[],
    options?: { enableTrailingTaskFallback?: boolean }
): RenderToolCall[] {
    const enableTrailingTaskFallback = options?.enableTrailingTaskFallback ?? true;
    const cloned = calls.map((call) => ({ ...call }));
    const ordered = cloned.map((call, originalIndex) => ({
        call,
        originalIndex,
        startMs: toMillis(call.startTime),
        endMs: toMillis(call.endTime),
    }));

    ordered.sort((a, b) => {
        const aKey = a.startMs ?? Number.MAX_SAFE_INTEGER;
        const bKey = b.startMs ?? Number.MAX_SAFE_INTEGER;
        if (aKey !== bKey) return aKey - bKey;
        return a.originalIndex - b.originalIndex;
    });

    // Collect task intervals for interval-based parent lookup
    const taskIntervals: Array<{ id: string; startMs: number | null; endMs: number | null }> = [];
    for (const item of ordered) {
        if (item.call.toolName === 'task') {
            taskIntervals.push({ id: item.call.id, startMs: item.startMs, endMs: item.endMs });
        }
    }

    for (const item of ordered) {
        const call = item.call;
        if (call.parentToolCallId) continue; // Already has explicit parent
        if (call.toolName === 'task' || call.toolName === 'read_agent') continue; // Never auto-nest stack-managed tools
        const currentStart = item.startMs;
        if (currentStart == null) continue;

        // Find task intervals that enclose this tool call's start time
        const enclosing = taskIntervals.filter((t) => {
            if (t.id === call.id) return false;
            if (t.startMs == null || t.startMs > currentStart) return false;
            // Task still running (no endMs) or ends after this call started
            if (t.endMs != null && t.endMs <= currentStart) return false;
            return true;
        });

        if (enclosing.length === 1) {
            call.parentToolCallId = enclosing[0].id;
        }
        // Multiple enclosing tasks (parallel) → ambiguous, leave unassigned
    }

    if (enableTrailingTaskFallback) {
        // Fallback for records that lack reliable timing: bind trailing calls to the latest task.
        let lastTaskId: string | undefined;
        for (const call of cloned) {
            if (call.toolName === 'task') {
                lastTaskId = call.id;
                continue;
            }
            if (call.toolName === 'read_agent') continue; // read_agent manages its own nesting
            if (!call.parentToolCallId && lastTaskId) {
                call.parentToolCallId = lastTaskId;
            }
        }
    }

    return cloned;
}

function buildToolDepthMap(calls: RenderToolCall[]): Map<string, number> {
    const byId = new Map<string, RenderToolCall>();
    for (const call of calls) {
        byId.set(call.id, call);
    }

    const memo = new Map<string, number>();
    const visiting = new Set<string>();

    const getDepth = (id: string): number => {
        if (memo.has(id)) return memo.get(id)!;
        if (visiting.has(id)) return 0;

        visiting.add(id);
        const call = byId.get(id);
        if (!call) {
            visiting.delete(id);
            memo.set(id, 0);
            return 0;
        }

        const parentId = call.parentToolCallId;
        let depth = 0;
        if (parentId && parentId !== id && byId.has(parentId)) {
            depth = Math.min(getDepth(parentId) + 1, 8);
        }
        visiting.delete(id);
        memo.set(id, depth);
        return depth;
    };

    const depthMap = new Map<string, number>();
    for (const call of calls) {
        depthMap.set(call.id, getDepth(call.id));
    }

    return depthMap;
}

function buildAssistantRender(
    turn: ClientConversationTurn,
    wsId?: string,
    options?: { htmlEmbedEnabled?: boolean; excalidrawEmbedEnabled?: boolean; canvasEmbedEnabled?: boolean },
): {
    chunks: RenderChunk[];
    chunksByParent: Map<string, RenderChunk[]>;
    toolById: Map<string, RenderToolCall>;
    toolDepthById: Map<string, number>;
    toolParentById: Map<string, string>;
    toolsWithChildren: Set<string>;
} {
    const chunks: RenderChunk[] = [];
    const timeline = mergeConsecutiveContentItems(Array.isArray(turn.timeline) ? turn.timeline : []);
    let hasContent = false;

    const callsById = new Map<string, RenderToolCall>();
    const callOrder: string[] = [];
    const activeTaskStack: string[] = [];
    let hasTimelineToolEvents = false;
    // Track content texts rendered inline so we can suppress duplicate tool results.
    // This handles the case where a sub-agent (e.g. explore task) streams its output as a
    // content event and the SDK also surfaces the same text as the tool-complete result.
    const renderedContentTexts = new Set<string>();

    for (let i = 0; i < timeline.length; i++) {
        const item: any = timeline[i];
        if (!item) continue;

        if (item.type === 'content') {
            const holdLink = !!turn.streaming && i === timeline.length - 1;
            const html = toContentHtml(holdLink ? holdIncompleteLink(item.content || '') : item.content || '', wsId, options);
            if (html) {
                const parentToolId = activeTaskStack.length > 0
                    ? activeTaskStack[activeTaskStack.length - 1]
                    : undefined;
                chunks.push({ kind: 'content', key: `content-${i}`, html, parentToolId });
                hasContent = true;
                // Only track inline content (no parentToolId). Content inside a task card is
                // skipped from inline rendering (line 832), so it should not suppress the task's result.
                if (item.content && !parentToolId) renderedContentTexts.add((item.content as string).trim());
            }
            continue;
        }

        if (typeof item.type === 'string' && item.type.startsWith('tool-') && item.toolCall) {
            hasTimelineToolEvents = true;
            const incoming = normalizeToolCall(item.toolCall, `tool-${i}`);
            const activeParent = activeTaskStack.length > 0
                ? activeTaskStack[activeTaskStack.length - 1]
                : undefined;

            // Timeline order is the most reliable signal for non-task tool nesting.
            // Task-to-task relationships are trusted from SDK parentToolCallId only;
            // auto-nesting tasks/read_agent creates false chains when tasks run in parallel.
            const isStackManaged = incoming.toolName === 'task' || incoming.toolName === 'read_agent';
            if (!incoming.parentToolCallId && activeParent && !isStackManaged) {
                incoming.parentToolCallId = activeParent;
            }

            const existing = callsById.get(incoming.id);
            if (existing) {
                mergeToolCall(existing, incoming);
            } else {
                callsById.set(incoming.id, incoming);
                callOrder.push(incoming.id);
                chunks.push({ kind: 'tool', key: `tool-${incoming.id}`, toolId: incoming.id });
            }

            if (item.type === 'tool-start' && isStackManaged) {
                removeFromTaskStack(activeTaskStack, incoming.id);
                activeTaskStack.push(incoming.id);
            } else if ((item.type === 'tool-complete' || item.type === 'tool-failed') && isStackManaged) {
                removeFromTaskStack(activeTaskStack, incoming.id);
            }
        }
    }

    // Suppress tool results that are already shown as inline content to avoid duplication.
    for (const call of callsById.values()) {
        if (call.result && typeof call.result === 'string' && renderedContentTexts.has(call.result.trim())) {
            call.availableResponseBytes = getResponseSize(call.result)?.bytes;
            call.result = undefined;
        }
    }

    if (callOrder.length === 0 && Array.isArray(turn.toolCalls) && turn.toolCalls.length > 0) {
        for (let i = 0; i < turn.toolCalls.length; i++) {
            const normalized = normalizeToolCall(turn.toolCalls[i], `toolcalls-${i}`);
            callsById.set(normalized.id, normalized);
            callOrder.push(normalized.id);
        }
    }

    const orderedCalls = callOrder
        .map((id) => callsById.get(id))
        .filter((call): call is RenderToolCall => Boolean(call));
    const inferred = inferParentToolCalls(orderedCalls, {
        enableTrailingTaskFallback: !hasTimelineToolEvents,
    });
    const inferredById = new Map<string, RenderToolCall>();
    inferred.forEach((call) => inferredById.set(call.id, call));
    const toolDepthById = buildToolDepthMap(inferred);
    const toolParentById = new Map<string, string>();
    const toolsWithChildren = new Set<string>();

    for (const call of inferred) {
        const parentId = call.parentToolCallId;
        if (parentId && parentId !== call.id && inferredById.has(parentId)) {
            toolParentById.set(call.id, parentId);
            toolsWithChildren.add(parentId);
        }
    }

    // Older replies stored "(No text response)" even when the answer came in a task_complete summary.
    const answeredByTaskComplete = turn.content === NO_TEXT_RESPONSE
        && [...callsById.values()].some(call => !call.parentToolCallId && !!getInlineTaskCompleteSummary(call));
    if (!hasContent && !answeredByTaskComplete) {
        const fallbackHtml = toContentHtml(plainChatFailure(turn.content) || '', wsId, options);
        if (fallbackHtml) {
            chunks.unshift({ kind: 'content', key: 'content-fallback', html: fallbackHtml });
        }
    }

    if (!chunks.some((chunk) => chunk.kind === 'tool') && inferred.length > 0) {
        for (const call of inferred) {
            chunks.push({ kind: 'tool', key: `tool-${call.id}`, toolId: call.id });
        }
    }

    const chunksByParent = new Map<string, RenderChunk[]>();
    for (const chunk of chunks) {
        const parentId = chunk.kind === 'tool'
            ? (chunk.toolId ? toolParentById.get(chunk.toolId) : undefined)
            : (chunk.parentToolId && inferredById.has(chunk.parentToolId) ? chunk.parentToolId : undefined);
        if (!parentId) continue;
        if (!chunksByParent.has(parentId)) {
            chunksByParent.set(parentId, []);
        }
        chunksByParent.get(parentId)!.push(chunk);
        toolsWithChildren.add(parentId);
    }

    return {
        chunks,
        chunksByParent,
        toolById: inferredById,
        toolDepthById,
        toolParentById,
        toolsWithChildren,
    };
}

function buildRawContent(turn: ClientConversationTurn): string {
    const parts: string[] = [];
    if (turn.content) {
        parts.push(turn.content);
    }

    const toolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls : [];
    const timeline = Array.isArray(turn.timeline) ? turn.timeline : [];

    // Collect tool calls from timeline or fallback to turn.toolCalls
    const seen = new Set<string>();
    const allCalls: Array<{ toolName: string; status?: string; args: any; result?: string; error?: string }> = [];

    for (const item of timeline) {
        if (item?.toolCall) {
            const tc = item.toolCall;
            const id = tc.id || '';
            if (id && seen.has(id)) {
                // Merge: update status/result/error on existing entry
                const existing = allCalls.find((c) => (c as any)._id === id);
                if (existing) {
                    if (tc.status) existing.status = tc.status;
                    if (tc.result !== undefined) existing.result = tc.result;
                    if (tc.error !== undefined) existing.error = tc.error;
                }
                continue;
            }
            if (id) seen.add(id);
            allCalls.push({ toolName: (tc as any).name || tc.toolName || 'unknown', status: tc.status, args: tc.args, result: tc.result, error: tc.error, _id: id } as any);
        }
    }

    if (allCalls.length === 0) {
        for (const tc of toolCalls) {
            allCalls.push({ toolName: (tc as any).name || tc.toolName || 'unknown', status: tc.status, args: tc.args, result: tc.result, error: tc.error });
        }
    }

    for (const call of allCalls) {
        parts.push('');
        parts.push(`--- tool: ${call.toolName} [${call.status || 'pending'}] ---`);
        if (call.args) {
            const argsStr = typeof call.args === 'string' ? call.args : JSON.stringify(call.args, null, 2);
            parts.push(`Args: ${argsStr}`);
        }
        if (call.result !== undefined) {
            const resultStr = typeof call.result === 'string'
                ? (call.result.length > 2000 ? call.result.slice(0, 2000) + '\n... (truncated)' : call.result)
                : JSON.stringify(call.result, null, 2);
            parts.push(`Result: ${resultStr}`);
        }
        if (call.error !== undefined) {
            parts.push(`Error: ${call.error}`);
        }
    }

    return parts.join('\n');
}

export { buildRawContent as _buildRawContent };

function buildCommitsByToolCallId(toolById: Map<string, RenderToolCall>): Map<string, DetectedCommit[]> {
    const allToolCalls = [...toolById.values()].map(tool => ({
        id: tool.id,
        toolName: tool.toolName,
        args: tool.args,
        result: tool.result,
        status: tool.status,
    }));
    return detectCommitsByToolCallId(allToolCalls);
}

export function formatCostTime(ms: number): string {
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const totalSeconds = ms / 1000;
    if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = Math.round(totalSeconds % 60);
    return `${minutes}m ${seconds}s`;
}

/** Format a timestamp into a compact MM/DD h:mm AM/PM string. */
export function formatShortTimestamp(date: Date): string {
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    let hours = date.getHours();
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12 || 12;
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `${month}/${day} ${hours}:${minutes} ${ampm}`;
}

/** Compact metrics disclose exact values outside the single-row header flow. */
const BAR_BUTTON = 'inline-flex h-7 w-7 items-center justify-center rounded-md text-[#616161] hover:bg-[#f0f0f0] hover:text-[#1e1e1e] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#5b4bdb] dark:text-[#a6a6a6] dark:hover:bg-[#333] dark:hover:text-[#e0e0e0]';
const MENU_ITEM = 'block w-full px-3 py-1 text-left hover:bg-[#f0f0f0] disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-[#333]';
/** Context-menu actions the ⋯ menu repeats; Copy lives on the bar itself. */
const BAR_OWNED_MENU_LABELS = new Set(['Open link', 'Copy URL', 'Copy', 'Copy as HTML']);

function AssistantStatsBadge({ tokenUsage, costTimeMs }: { tokenUsage?: ClientTokenUsage; costTimeMs?: number }) {
    const [expanded, setExpanded] = useState(false);

    // Token usage can arrive partially populated (e.g. an SSE token-usage event
    // that only carries context-window fields, or an SDK result without a full
    // per-turn breakdown). Coerce each numeric field so a missing value never
    // throws on .toLocaleString()/formatTokenCount and crashes the whole dashboard.
    const inputTokens = tokenUsage?.inputTokens ?? 0;
    const outputTokens = tokenUsage?.outputTokens ?? 0;
    const cacheReadTokens = tokenUsage?.cacheReadTokens ?? 0;
    const cacheWriteTokens = tokenUsage?.cacheWriteTokens ?? 0;
    const totalTokens = tokenUsage?.totalTokens ?? inputTokens + outputTokens;

    const detailParts: string[] = [];
    if (tokenUsage) {
        detailParts.push(`Input: ${inputTokens.toLocaleString()}`);
        detailParts.push(`Output: ${outputTokens.toLocaleString()}`);
        if (cacheReadTokens > 0) detailParts.push(`Cache read: ${cacheReadTokens.toLocaleString()}`);
        if (cacheWriteTokens > 0) detailParts.push(`Cache write: ${cacheWriteTokens.toLocaleString()}`);
        detailParts.push(`Total: ${totalTokens.toLocaleString()}`);
    }
    if (costTimeMs != null) detailParts.push(`Time: ${costTimeMs.toLocaleString()}ms`);
    const detail = detailParts.join(' · ');

    if (!detail) return null;

    return (
        <button
            type="button"
            className={cn(CONTEXT_TRIGGER_CLASS, 'assistant-stats-badge min-w-[1.5rem] shrink text-[11px] leading-4 tabular-nums hover:text-[#1e1e1e] dark:hover:text-[#cccccc]')}
            title={expanded ? 'Click to collapse' : detail}
            aria-label={`Token usage and elapsed time: ${detail}. ${expanded ? 'Hide' : 'Show'} details`}
            aria-expanded={expanded}
            onClick={() => setExpanded(v => !v)}
            onKeyDown={event => {
                if (event.key === 'Escape' && expanded) {
                    event.stopPropagation();
                    setExpanded(false);
                }
            }}
        >
            <span className="min-w-0 truncate">
                {tokenUsage && (
                    <span className="whitespace-nowrap">
                        <span title={`Input tokens: ${inputTokens.toLocaleString()}`}>
                            <span aria-hidden="true">↓</span>{formatTokenCount(inputTokens)}
                        </span>
                        <span className="ml-1.5" title={`Output tokens: ${outputTokens.toLocaleString()}`}>
                            <span aria-hidden="true">↑</span>{formatTokenCount(outputTokens)}
                        </span>
                    </span>
                )}
                {costTimeMs != null && (
                    <span
                        className={cn('whitespace-nowrap', tokenUsage && 'border-l border-[#d0d7de] dark:border-[#505050] pl-1.5')}
                        title={`Elapsed time: ${costTimeMs.toLocaleString()}ms`}
                    >
                        {formatCostTime(costTimeMs)}
                    </span>
                )}
            </span>
            {expanded && (
                <span className="assistant-stats-details absolute right-0 top-full z-20 max-w-full rounded border border-[#d0d7de] dark:border-[#505050] bg-white dark:bg-[#252526] p-2 text-left text-[#1e1e1e] dark:text-[#cccccc] whitespace-normal break-words shadow-lg">
                    {detail}
                </span>
            )}
        </button>
    );
}

/** Reasons the server stores when the user stopped the turn (forge USER_STOP_INTERRUPTION_REASON, or a cancelled orphan). */
const USER_STOP_REASONS = new Set(['Stopped by user', 'Process cancelled']);

/** Reasons the server stores when a restart or shutdown cut the turn off (sweep, restart intent, killed provider). */
const RESTART_REASON = /orphaned by server restart|interrupted by server restart|server (?:is )?(?:shutting down|restart)|exit(?:ed)?(?: with)? code 143\b|\bSIGTERM\b/i;
const TIMEOUT_REASON = /\btim(?:ed|e)[ -]?out\b/i;

export type InterruptionKind = 'stopped' | 'not-delivered' | 'restart' | 'timeout' | 'other';

/** Why a turn ended early, from its stored interruption reason. */
export function interruptionKind(reason: string | undefined): InterruptionKind {
    if (reason === undefined) return 'other';
    if (USER_STOP_REASONS.has(reason)) return 'stopped';
    if (reason === PROMPT_NOT_DELIVERED_REASON) return 'not-delivered';
    if (RESTART_REASON.test(reason)) return 'restart';
    if (TIMEOUT_REASON.test(reason)) return 'timeout';
    return 'other';
}

const INTERRUPTION_TEXT: Record<InterruptionKind, { title: string; body: string }> = {
    stopped: {
        title: 'Stopped',
        body: 'You stopped this turn before it finished. Anything it wrote is kept; send a follow-up to continue.',
    },
    'not-delivered': {
        title: 'Message not delivered',
        body: 'The agent ended the turn without taking your message, also after one automatic retry. Retry sends the same message again.',
    },
    restart: {
        title: 'Server restarted',
        body: 'The CoC server restarted while this turn was running, so it stopped partway. Anything it wrote is kept above; send a follow-up to continue.',
    },
    timeout: {
        title: 'Timed out',
        body: 'This turn timed out before completion. The transcript and tool history above are preserved for display and audit; send a new follow-up to continue or retry.',
    },
    other: {
        title: 'Partial response preserved',
        body: 'This turn ended before it finished. The transcript and tool history above are preserved for display and audit; send a new follow-up to continue or retry.',
    },
};

function InterruptedTurnBanner({ reason, onContinue, action }: { reason?: string; onContinue?: () => void; action?: React.ReactNode }) {
    const kind = interruptionKind(reason);
    const stopped = kind === 'stopped';
    const notDelivered = kind === 'not-delivered';
    const text = INTERRUPTION_TEXT[kind];
    return (
        <aside
            className={cn(
                'interrupted-turn-banner flex items-start gap-2.5 rounded-md border px-3 py-2.5',
                'border-amber-300 bg-amber-50 text-amber-950',
                'dark:border-amber-700/80 dark:bg-amber-950/35 dark:text-amber-100',
            )}
            data-testid="interrupted-turn-banner"
            data-kind={kind}
            role="status"
        >
            <span className="shrink-0 text-[14px] leading-[1.4] select-none" aria-hidden="true">{kind === 'restart' ? '↻' : notDelivered ? '⚠' : '⏱'}</span>
            <div className="min-w-0 flex-1">
                <div
                    className="text-[12.5px] font-semibold text-amber-800 dark:text-amber-200 mb-0.5"
                    data-testid="interrupted-turn-title"
                >
                    {text.title}
                </div>
                <div className="text-[12.5px] leading-snug text-[#2c2f33] dark:text-[#cccccc]" data-testid="interrupted-turn-body">
                    {text.body}
                </div>
                {reason && !stopped && !notDelivered && (
                    <div
                        className="mt-1 text-[11px] font-mono break-words text-amber-900/80 dark:text-amber-100/80"
                        data-testid="interrupted-turn-reason"
                    >
                        {reason}
                    </div>
                )}
                {(onContinue || action) && (
                    <div className="mt-2 flex items-center gap-2" data-testid="interrupted-turn-actions">
                        {onContinue && (
                            <button
                                type="button"
                                className={cn(
                                    'inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-[12px] font-medium leading-none',
                                    'border-amber-300 bg-white text-amber-800 hover:bg-amber-100',
                                    'dark:border-amber-700 dark:bg-[#1e1e1e] dark:text-amber-200 dark:hover:bg-amber-950/70',
                                    'transition-colors',
                                )}
                                onClick={onContinue}
                                data-testid="interrupted-turn-continue-btn"
                                title={notDelivered ? 'Send the same message again' : 'Focus the reply box to continue or retry'}
                            >
                                <span aria-hidden="true">↪</span>
                                <span>{notDelivered ? 'Retry' : 'Continue / retry'}</span>
                            </button>
                        )}
                        {action && <div data-testid="interrupted-turn-restart">{action}</div>}
                    </div>
                )}
            </div>
        </aside>
    );
}

export function ConversationTurnBubble(props: ConversationTurnBubbleProps) {
    // A message another chat posted here (or a thread's result handed back) is
    // not something the user typed: one quiet "From …" row, not a user bubble.
    // Several thread results posted together get one "Results from N threads" row.
    const relays = relayItemsFromTurn(props.turn);
    const steered = props.steeredResults ?? [];
    if (relays.length > 1 || (relays.length === 1 && steered.length)) {
        return <ThreadBatchRow items={relays} chipItems={[...relays, ...steered]} wsId={props.wsId} />;
    }
    if (relays.length === 1) return <RelayRow items={relays} wsId={props.wsId} />;
    if (props.waitingOnUsageLimit && props.turn.role === 'assistant' && !props.turn.streaming) {
        const { turn } = props;
        if (!turn.interrupted && turn.content.startsWith('Error: ') && isUsageLimitError(turn.content)) return null;
        if (turn.interrupted && isUsageLimitError(turn.interruptionReason)) {
            return <TurnBubble {...props} turn={{ ...turn, interrupted: false, interruptionReason: undefined }} />;
        }
    }
    return <TurnBubble {...props} />;
}

function TurnBubble({ turn, logicalTurn = turn, taskId, onRetry, onContinueInterrupted, interruptedAction, processType, wsId, sourceSelectionId, sourceBaseUrl, conversationMode, conversationOwnerKey, turnIndex, onGoToTurnReference, onAttachContext, onReplyToSelection, onPinTurn, onArchiveTurn, onRewindTurn, onEditTurn, editTurnDisabledReason, inlineEditor, processId, openNotePath, provider, rewindProvider, activeProviderSegment, sidenotes, onCreateSidenote, onRetrySidenote, onDeleteSidenote, onCopySidenote, onFollowUpSidenote, onRetrySidenoteTurn, reaction }: ConversationTurnBubbleProps) {
    const unifiedPanelHost = useUnifiedPanelHostForChat(taskId);
    const isUser = turn.role === 'user';
    const assistantProvider = turn.provider ?? provider;
    const assistantProviderLabel = getProviderLabel(assistantProvider);
    const sidenoteContentRef = useRef<HTMLDivElement>(null);
    const turnArtifacts = useMemo(() => (isUser ? [] : scanTurnForArtifacts(turn)), [isUser, turn]);
    const isScript = !isUser && processType === TaskDefs.runScript.kind;
    const { showReportIntent, toolCompactness, groupSingleLineMessages } = useDisplaySettings();
    const onArtifactLinkClick = useChatArtifactLinkClick(wsId, taskId);
    const htmlEmbedEnabled = useHtmlEmbedPreference(wsId) && !turn.streaming;
    // Excalidraw diagrams are now canvases, so enable inline embeds whenever the
    // canvas feature is on (the legacy excalidraw flag still enables it too).
    const canvasEmbedEnabled = isCanvasEnabled() && !turn.streaming;
    const excalidrawEmbedEnabled = SHOW_EXCALIDRAW_DIAGRAMS && (isExcalidrawEnabled() || isCanvasEnabled()) && !turn.streaming;
    // Shared with nested chat-markdown renderers (e.g. the expanded task_complete
    // body) so they resolve the same workspace and embed options as this turn.
    const chatRenderContext = useMemo<ChatRenderContextValue>(
        () => ({ wsId, chatId: taskId, conversationMode, conversationOwnerKey, htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled }),
        [wsId, taskId, conversationMode, conversationOwnerKey, htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled],
    );
    const assistantRender = useMemo(
        () => isUser ? null : buildAssistantRender(turn, wsId, { htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled }),
        // turn.timeline + turn.content drive the markdown HTML; embed flags toggle inline-HTML/excalidraw rendering.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [isUser, turn.timeline, turn.content, turn.streaming, wsId, htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled],
    );
    const assistantRelays = useMemo(
        () => relayItemsFromToolCalls(assistantRender
            ? [...assistantRender.toolById.values()].filter(call => !assistantRender.toolParentById.has(call.id)) : []),
        [assistantRender],
    );
    // A finished reply with no text of its own (only tool calls), like a thread
    // working between messages from the orchestrator.
    const toolOnlyReply = !isUser && !turn.streaming && !turn.isError && !!assistantRender
        && assistantRender.chunks.length > 0
        && !assistantRender.chunks.some(chunk => chunk.kind === 'content' && !!chunk.html?.replace(/<[^>]*>/g, '').trim());
    const injectedBlocks = useMemo(
        () => isUser ? extractInjectedBlocks(turn.content || '') : { text: '' },
        [isUser, turn.content],
    );
    // Prefer the marker the executor recorded: it is the directive actually
    // sent, so it carries the live plan destination and shows up even on a
    // re-injection the route could not predict. The block extracted from the
    // stored content stays as the fallback for older turns, for autopilot
    // transitions, and for the window before the marker lands.
    const chatModeBlock = useMemo(
        () => isUser
            ? projectChatModeContextForDisplay(turn.chatModeContext) ?? injectedBlocks.chatMode
            : undefined,
        [isUser, turn.chatModeContext, injectedBlocks.chatMode],
    );
    const parsedUserContent = useMemo(
        () => isUser ? parseAttachedSessionContextBlocks(injectedBlocks.text) : { attachedContexts: [], sessionContexts: [], ralphSessionContexts: [], pointerContexts: [], diffSelectionContexts: [], fileSelectionContexts: [], remainingContent: '' },
        [isUser, injectedBlocks.text],
    );
    const turnReferences = useMemo(
        () => parseTurnReferenceBlocks(isUser ? parsedUserContent.remainingContent : ''),
        [isUser, parsedUserContent.remainingContent],
    );
    const userContentText = turnReferences.remainingContent;
    const largePasteParts = useMemo(
        () => isUser && turn.pasteExternalized ? splitLargePasteTurnContent(userContentText) : null,
        [isUser, turn.pasteExternalized, userContentText],
    );
    const visibleUserContentText = largePasteParts ? largePasteParts.promptContent : userContentText;
    const userContentHtml = useMemo(() => {
        if (!isUser || !visibleUserContentText.trim()) return '';
        // Escape-at-generation markdown pipeline shared with assistant bubbles:
        // `breaks: true` keeps single newlines, linkifyFilePaths skips code
        // spans/blocks, and raw HTML in the message is escaped, never injected.
        return chatMarkdownToHtml(visibleUserContentText, wsId).trim();
    }, [isUser, visibleUserContentText, wsId]);

    // Lazy image fetching state
    const [imageLoadState, setImageLoadState] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
    const [fetchedImages, setFetchedImages] = useState<string[]>([]);

    // Click-to-lightbox for user-message inline images. Assistant content wires
    // this through MarkdownView; user content is injected via
    // dangerouslySetInnerHTML and bypasses MarkdownView, so it gets the same
    // shared handler here. Reuses the exact img.chat-inline-image detection so
    // both paths open the identical zoomable ImageLightbox.
    const { lightboxSrc, openFromTarget, closeLightbox } = useInlineImageLightbox();

    const hasInlineImages = turn.images && turn.images.length > 0;
    const needsLazyImages = isUser && !hasInlineImages && !!taskId && (turn.imagesCount ?? 0) > 0;

    const handleLoadImages = async () => {
        if (!taskId) return;
        setImageLoadState('loading');
        try {
            const data = await readQueueImages(getSpaCocClient(), taskId);
            setFetchedImages(data.images || []);
            setImageLoadState('loaded');
        } catch {
            setImageLoadState('error');
        }
    };

    const [collapsedTaskIds, setCollapsedTaskIds] = useState<Record<string, boolean>>({});
    const [showRaw, setShowRaw] = useState(false);
    const showTurnReferences = isUser && !showRaw && turnReferences.references.length > 0;
    const [copied, showCopied] = useCopyFeedback();
    const [copiedHtml, showCopiedHtml] = useCopyFeedback();
    const [contextMenu, setContextMenu] = useState<{ x: number; y: number; linkHref?: string } | null>(null);

    const handleContextMenu = useCallback((e: React.MouseEvent) => {
        // Shift+right-click bypasses the custom menu and falls through to the
        // browser's native context menu (standard web convention).
        if (e.shiftKey) {
            return;
        }
        e.preventDefault();
        // DOM-based detection, so it works for both the assistant bubble
        // (MarkdownView) and the user bubble (dangerouslySetInnerHTML).
        const linkHref = getLinkHrefFromEventTarget(e.target);
        setContextMenu({ x: e.clientX, y: e.clientY, linkHref: linkHref ?? undefined });
    }, []);

    const linkHref = contextMenu?.linkHref;
    const rewindCapability = useMemo(
        () => resolveRewindCapability(rewindProvider ?? provider, turn.sdkEventId, {
            turnIndex,
            turnProvider: turn.provider,
            turnSegmentId: turn.segmentId,
            activeProvider: activeProviderSegment?.provider,
            activeSegmentId: activeProviderSegment?.segmentId,
            activeSegmentStartTurnIndex: activeProviderSegment?.firstTurnIndex,
        }),
        [rewindProvider, provider, turn.sdkEventId, turn.provider, turn.segmentId, turnIndex, activeProviderSegment],
    );

    const contextMenuItems = useMemo((): ContextMenuItem[] => {
        const items: ContextMenuItem[] = [];
        // Link actions come first when the right-click landed on an anchor.
        if (linkHref) {
            items.push({
                label: 'Open link',
                icon: '🔗',
                onClick: () => { openLink(linkHref, getLinkHandlersConfig()); },
            });
            items.push({
                label: 'Copy URL',
                icon: '📋',
                onClick: async () => {
                    try { await copyToClipboard(linkHref); } catch {}
                },
            });
            items.push({ label: '', separator: true, onClick: () => {} });
        }
        if (onAttachContext && turnIndex != null) {
            items.push({
                label: 'Attach as context',
                icon: '📎',
                onClick: () => {
                    const selection = window.getSelection();
                    const selectedText = selection && selection.toString().trim();
                    const snippet = selectedText || logicalTurn.content || '';
                    if (snippet) {
                        onAttachContext(turnIndex, turn.role as 'user' | 'assistant', snippet);
                    }
                },
            });
            items.push({ label: '', separator: true, onClick: () => {} });
        }
        items.push({
            label: 'Copy',
            icon: '📋',
            onClick: async () => {
                const text = showRaw ? buildRawContent(logicalTurn) : (logicalTurn.content || '');
                try { await copyToClipboard(text); } catch {}
            },
        });
        items.push({
            label: 'Copy as HTML',
            icon: '📄',
            onClick: async () => {
                try {
                    const html = chatMarkdownToHtml(logicalTurn.content || '', wsId, { htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled });
                    await copyHtmlToClipboard(embedMathCssForCopy(html), logicalTurn.content || '');
                } catch {}
            },
        });
        // Copy image — only when image data is already in hand (inline or already-loaded lazy).
        const availableImages = (turn.images && turn.images.length > 0) ? turn.images : fetchedImages;
        if (availableImages.length === 1) {
            items.push({
                label: 'Copy image',
                icon: '🖼️',
                onClick: async () => { try { await copyImageToClipboard(availableImages[0]); } catch {} },
            });
        } else if (availableImages.length > 1) {
            items.push({
                label: 'Copy image',
                icon: '🖼️',
                onClick: () => {},
                children: availableImages.map((img, i) => ({
                    label: `Image ${i + 1}`,
                    onClick: async () => { try { await copyImageToClipboard(img); } catch {} },
                })),
            });
        }
        // Per-message actions: Pin, Archive
        if (turnIndex != null) {
            items.push({ label: '', separator: true, onClick: () => {} });
            if (onPinTurn) {
                items.push({
                    label: turn.pinnedAt ? 'Unpin' : 'Pin',
                    icon: turn.pinnedAt ? '📌' : '📌',
                    onClick: () => onPinTurn(turnIndex, !turn.pinnedAt),
                });
            }
            if (onArchiveTurn) {
                items.push({
                    label: turn.archived ? 'Unarchive' : 'Archive',
                    icon: turn.archived ? '📂' : '🗄️',
                    onClick: () => onArchiveTurn(turnIndex, !turn.archived),
                });
            }
            // Rewind is offered only on user turns. Providers without a native
            // rewind primitive (codex) hide the item outright; a supported
            // provider whose turn carries no anchor shows it disabled with an
            // explanatory tooltip. The backend still gates idle/eligibility and
            // surfaces an error toast on rejection.
            if (onRewindTurn && isUser && rewindCapability !== 'hidden') {
                const rewindDisabled = rewindCapability !== 'enabled';
                items.push({
                    label: 'Rewind to here',
                    icon: '⏪',
                    disabled: rewindDisabled,
                    title: rewindCapability === 'earlier-segment'
                        ? REWIND_EARLIER_SEGMENT_TOOLTIP
                        : rewindDisabled ? REWIND_NO_ANCHOR_TOOLTIP : undefined,
                    onClick: () => { if (!rewindDisabled) onRewindTurn(turnIndex); },
                });
            }
        }
        return items;
    }, [linkHref, onAttachContext, turnIndex, turn, logicalTurn, isUser, fetchedImages, showRaw, wsId, onPinTurn, onArchiveTurn, onRewindTurn, rewindCapability]);

    // "Edit message" pencil in the user-turn hover strip. Same gating as the
    // rewind menu item (saving an edit *is* a rewind + resend), so the capability
    // resolver is shared rather than duplicated. The busy guard differs: rewind
    // withholds its menu item, while the pencil stays visible but disabled so the
    // affordance does not flicker in and out while the agent is streaming.
    // While this turn is being edited its own content is replaced by the
    // editor, so the pencil that opened it has nothing left to act on.
    const showInlineEditor = isUser && !!inlineEditor;
    const showEditButton = isUser && !showInlineEditor && !!onEditTurn && turnIndex != null && rewindCapability !== 'hidden';
    const editDisabledTooltip = rewindCapability === 'disabled'
        ? REWIND_NO_ANCHOR_TOOLTIP
        : rewindCapability === 'earlier-segment'
            ? REWIND_EARLIER_SEGMENT_TOOLTIP
            : (editTurnDisabledReason ?? null);

    const [moreOpen, setMoreOpen] = useState(false);
    // Open the ⋯ menu upward when the bar sits near the bottom of the window.
    const [moreOpensUp, setMoreOpensUp] = useState(false);
    // Narrow panes: keep the right-aligned menu from running off the left edge.
    const [moreWidth, setMoreWidth] = useState(256);
    const actionBarRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!moreOpen) return;
        const onPointerDown = (event: MouseEvent) => {
            if (!actionBarRef.current?.contains(event.target as Node)) setMoreOpen(false);
        };
        const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') setMoreOpen(false); };
        document.addEventListener('mousedown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('mousedown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [moreOpen]);
    const moreMenuItems = useMemo(
        () => contextMenuItems.filter(item => !item.separator && !item.children && !BAR_OWNED_MENU_LABELS.has(item.label)),
        [contextMenuItems],
    );
    const turnTimestamp = turn.timestamp ? (() => {
        const d = new Date(turn.timestamp);
        return (
            <span className="timestamp shrink-0 whitespace-nowrap font-mono tabular-nums" title={d.toLocaleString()} aria-label={d.toLocaleString()}>
                {formatShortTimestamp(d)}
            </span>
        );
    })() : null;

    // Detect pure-JSON assistant responses (only when stream is complete).
    const jsonDetected = useMemo(() => {
        if (isUser || turn.streaming || !turn.content) return false;
        return isJsonResponse(turn.content);
    }, [isUser, turn.streaming, turn.content]);
    const [viewMode, setViewMode] = useState<'json' | 'rendered'>('json');

    // Parse run-script bodies once per turn so the terminal block + exit-code
    // suffix in the header stay consistent.
    const parsedScript = useMemo(
        () => (isScript ? parseScriptOutput(turn.content || '') : null),
        [isScript, turn.content],
    );
    const scriptExitLabel = parsedScript ? describeScriptExit(parsedScript) : undefined;

    // Pre-compute section markdown slices for section-level copy buttons on assistant turns.
    const sectionMarkdown = useMemo(() => {
        if (isUser || !turn.content) return undefined;
        const sections = splitMarkdownSections(turn.content);
        // Only show section copy when there are multiple sections with headings.
        const headingSections = sections.filter(s => s.level > 0);
        return headingSections.length >= 1 ? sections : undefined;
    }, [isUser, turn.content]);

    const displayChunks = useMemo(() => {
        if (!assistantRender) return [];
        if (toolCompactness < 1) return assistantRender.chunks;
        // Exclude both parent tools (rendered as expandable trees) and
        // child tools (rendered under their parent) from grouping.
        const excludeFromGrouping = new Set([
            ...assistantRender.toolsWithChildren,
            ...assistantRender.toolParentById.keys(),
        ]);
        const grouped = groupConsecutiveToolChunks(
            assistantRender.chunks,
            assistantRender.toolById,
            excludeFromGrouping,
            { groupSingleLineMessages },
        );
        if (toolCompactness === 3) {
            return filterWhisperChunks(grouped, assistantRender.toolById);
        }
        return grouped;
    }, [assistantRender, toolCompactness, groupSingleLineMessages]);
    const visibleHtmlByToolId = useMemo(() => {
        const byToolId = new Map<string, { all: readonly string[]; closing: readonly string[] }>();
        const visibleHtml: string[] = [];
        let closing: string[] = [];
        for (const chunk of displayChunks) {
            if (chunk.kind === 'content' && !chunk.parentToolId && chunk.html) {
                visibleHtml.push(chunk.html);
                closing.push(chunk.html);
            } else if (chunk.kind === 'tool' && chunk.toolId) {
                const name = assistantRender?.toolById.get(chunk.toolId)?.toolName;
                if (name === 'task_complete') byToolId.set(chunk.toolId, { all: [...visibleHtml], closing: [...closing] });
                else if (name !== 'report_intent') closing = [];
            }
        }
        return byToolId;
    }, [displayChunks, assistantRender]);
    // While the reply runs, its newest note between tool calls stands in for
    // the bare "Responding…" (one-line notes otherwise fold into the tool row).
    const latestProgressNote = useMemo(
        () => turn.streaming && assistantRender ? getLatestProgressNote(assistantRender.chunks, displayChunks) : null,
        [turn.streaming, assistantRender, displayChunks],
    );
    const commitsByToolCallId = useMemo(
        () => assistantRender ? buildCommitsByToolCallId(assistantRender.toolById) : new Map<string, DetectedCommit[]>(),
        [assistantRender],
    );

    function renderToolTree(toolId: string, depth: number): React.ReactNode {
        if (depth > 20) return null;
        const toolCall = assistantRender!.toolById.get(toolId);
        if (!toolCall) return null;

        if (toolCall.toolName === 'report_intent') {
            if (!showReportIntent) return null;
            const intentText = typeof toolCall.args === 'object' && toolCall.args?.intent
                ? String(toolCall.args.intent)
                : typeof toolCall.args === 'string'
                    ? (() => { try { return JSON.parse(toolCall.args).intent || ''; } catch { return ''; } })()
                    : '';
            return (
                <div
                    key={toolId}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#f0f0f0] dark:bg-[#2d2d2d] text-xs italic text-[#848484] max-w-full"
                    title="report_intent"
                >
                    <span>🏷</span>
                    <span className="truncate">{intentText || 'Intent logged'}</span>
                </div>
            );
        }

        // Hide suggest_follow_ups — its output is rendered as suggestion chips, not as a tool call.
        if (toolCall.toolName === 'suggest_follow_ups') return null;
        // Hide react — the emoji renders under the user's message.
        if (isReactToolName(toolCall.toolName)) return null;
        // Hide update_checklist — the latest list renders as one card at the end of the chat.
        if (isChecklistToolName(toolCall.toolName)) return null;

        // A posted decision is a card; closing one shows on that card, not as a tool row.
        const decision = decisionFromToolCall(toolCall);
        if (decision) return <DecisionCard key={toolId} decision={decision} />;
        if (closedDecisionFromToolCall(toolCall)) return null;

        if (isProjectInstructionsUpdate(toolCall)) {
            return <ProjectInstructionsLine key={toolId} wsId={wsId} turnIndex={turnIndex} cleared={projectInstructionsCleared(toolCall)} />;
        }

        if (isPadSetToolName(toolCall.toolName)) {
            return <PadSetLine key={toolId} tools={[toolCall]} />;
        }

        // A message to another chat (send_message / cancel_thread) is a "Sent to …" row, not a tool card.
        if (isRelayToolName(toolCall.toolName)) {
            const item = assistantRelays.get(toolCall.id) ?? relayItemFromToolCall(toolCall);
            if (item) return <RelayRow key={toolId} items={[item]} wsId={wsId} />;
        }

        if (hasAskUserHistory(toolCall)) {
            return <AskUserHistoryCard key={toolId} toolCall={toolCall} />;
        }

        // A finished task_complete is the agent's answer: show it as reply text.
        const taskCompleteSummary = getInlineTaskCompleteSummary(toolCall);
        if (taskCompleteSummary) {
            return <TaskCompleteMessage key={toolId} summary={taskCompleteSummary}
                visibleHtml={depth === 0 ? visibleHtmlByToolId.get(toolId)?.all : undefined}
                closingHtml={depth === 0 ? visibleHtmlByToolId.get(toolId)?.closing : undefined} />;
        }

        const childChunks = assistantRender!.chunksByParent.get(toolId) ?? [];
        const hasSubtools = childChunks.length > 0;
        const isCollapsed = collapsedTaskIds[toolId] ?? true;
        return (
            <ToolCallView
                key={toolId}
                toolCall={toolCall}
                depth={depth}
                hasSubtools={hasSubtools}
                subtoolsCollapsed={isCollapsed}
                onToggleSubtools={() =>
                    setCollapsedTaskIds((prev) => ({ ...prev, [toolId]: !(prev[toolId] ?? true) }))
                }
            >
                {hasSubtools
                    ? (() => {
                        const nodes: React.ReactNode[] = [];
                        let accHtml = '';
                        let accKey = '';
                        const flushContent = () => {
                            if (accKey && accHtml) {
                                nodes.push(<MarkdownView key={accKey} html={accHtml} tableWrapToggle />);
                                accHtml = '';
                                accKey = '';
                            }
                        };
                        for (const childChunk of childChunks) {
                            if (childChunk.kind === 'content' && childChunk.html) {
                                if (!accKey) accKey = childChunk.key;
                                accHtml += childChunk.html;
                            } else if (childChunk.kind === 'tool' && childChunk.toolId) {
                                const toolNode = renderToolTree(childChunk.toolId, depth + 1);
                                if (toolNode !== null) {
                                    flushContent();
                                    nodes.push(toolNode);
                                }
                            }
                        }
                        flushContent();
                        return nodes;
                    })()
                    : undefined}
            </ToolCallView>
        );
    }

    return (
        <ChatRenderContextProvider value={chatRenderContext}>
        <div className={cn(
            'flex', isUser ? (showTurnReferences ? 'flex-col items-end' : 'justify-end') : 'justify-start',
            'chat-message', isUser ? 'user' : 'assistant',
            turn.streaming && 'streaming',
            turn.isError && 'error',
            turn.interrupted && 'interrupted',
            turn.archived && 'opacity-50',
            'py-1.5',
            isUser && reaction && 'pb-9'
        )}
            {...(wsId ? { 'data-ws-id': wsId } : {})}
            {...(taskId ? { 'data-chat-id': taskId } : {})}
            {...(turnIndex != null ? { 'data-turn-index': turnIndex } : {})}
            onContextMenu={handleContextMenu}
            onClick={onArtifactLinkClick}
        >
            {contextMenu && (
                <ContextMenu
                    position={contextMenu}
                    items={contextMenuItems}
                    onClose={() => setContextMenu(null)}
                />
            )}
            {showTurnReferences && (
                <div className="mb-1.5 flex max-w-[85%] sm:max-w-[70%] flex-col items-end gap-1.5" data-testid="turn-reference-list">
                    {turnReferences.references.map((reference, index) => (
                        <TurnReferenceCard
                            key={`turn-ref:${reference.turnIndex}:${index}`}
                            reference={reference}
                            onGoTo={onGoToTurnReference ? () => onGoToTurnReference(reference, turnIndex) : undefined}
                        />
                    ))}
                </div>
            )}
            <div
                className={cn(
                    'group min-w-0 relative',
                    isUser
                        ? cn(
                            'turn-bubble max-w-[85%] sm:max-w-[78%] rounded-2xl px-3.5 py-2',
                            turn.pinnedAt
                                ? 'bg-[#fff8c5] dark:bg-[#3a3520] border border-[#f0d878] dark:border-[#a08020]'
                                : 'bg-[#f3f4f6] dark:bg-[#2a2a2c]'
                        )
                        : cn('turn-body flex-1 min-w-0 [container-type:inline-size] [container-name:turn-body]',
                            // Room under the reply for its hover bar, so the bar never covers the reply's first row (a tool-calls bar).
                            // A reply that is only tool calls floats its bar on its top edge instead, so runs of them sit close together.
                            !isScript && !toolOnlyReply && 'pb-6')
                )}
            >
                {/* Claude-style hover action bar: Reply, Copy, Edit (user) and a
                    ⋯ menu holding the reply's details (provider, model, time,
                    tokens) and the less common actions. Script output keeps an
                    inline header because its exit status is part of the result. */}
                <div
                    ref={actionBarRef}
                    className={cn(
                        'turn-header select-none text-[11px] leading-4 text-[#848484]',
                        isScript
                            ? 'relative mb-1 flex min-h-[16px] flex-wrap items-center gap-1.5'
                            : cn(
                                'turn-action-bar absolute z-20 flex flex-nowrap items-center rounded-lg p-0.5',
                                // User bubbles float the bar on their top edge; replies keep it on the row under the text, like the Claude app.
                                isUser
                                    ? '-top-4 right-2 border border-[#e0e0e0] bg-white shadow-sm dark:border-[#3c3c3c] dark:bg-[#252526]'
                                    : toolOnlyReply
                                        ? '-top-4 right-10 border border-[#e0e0e0] bg-white shadow-sm dark:border-[#3c3c3c] dark:bg-[#252526]'
                                        : 'bottom-0 left-0',
                                'transition-opacity',
                                moreOpen
                                    ? 'opacity-100'
                                    : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100',
                            )
                    )}
                    data-testid="turn-action-bar"
                >
                    <span className="role-label sr-only">
                        {isUser ? 'You' : isScript ? 'Script Output' : 'Assistant'}
                    </span>
                    {isScript && turnTimestamp}
                    {isScript && scriptExitLabel && (
                        <>
                            <span className="text-[#9aa0a6]" aria-hidden="true">·</span>
                            <span
                                className={cn(
                                    'script-exit whitespace-nowrap font-mono tabular-nums',
                                    parsedScript?.status === 'success'
                                        ? 'text-[#15703a] dark:text-[#4ade80]'
                                        : parsedScript?.status === 'failed' || parsedScript?.status === 'timeout'
                                            ? 'text-[#cf222e] dark:text-[#f87171]'
                                            : 'text-[#848484]'
                                )}
                                data-testid="script-exit-label"
                                title={parsedScript?.durationMs != null ? `${parsedScript.durationMs}ms` : undefined}
                            >
                                {scriptExitLabel}
                            </span>
                        </>
                    )}
                    <span className={cn('turn-header-actions inline-flex shrink-0 items-center whitespace-nowrap', isScript ? 'ml-auto gap-1.5' : 'gap-0.5')}>
                    {jsonDetected && !showRaw && (
                        <button
                            type="button"
                            className={cn(BAR_BUTTON, 'bubble-json-toggle-btn w-auto px-1.5 text-[11px] font-medium')}
                            title={viewMode === 'json' ? 'Switch to rendered markdown' : 'Switch to JSON tree view'}
                            onClick={() => setViewMode(v => v === 'json' ? 'rendered' : 'json')}
                            style={viewMode === 'json' ? { color: '#5b4bdb' } : undefined}
                            data-testid="json-toggle-btn"
                        >
                            {viewMode === 'json' ? 'JSON' : 'Rendered'}
                        </button>
                    )}
                    {onAttachContext && turnIndex != null && (
                        <button
                            type="button"
                            className={cn(BAR_BUTTON, 'bubble-reply-btn')}
                            title="Reply"
                            aria-label="Reply"
                            data-testid="bubble-reply-btn"
                            onClick={() => {
                                const snippet = logicalTurn.content || '';
                                if (snippet) onAttachContext(turnIndex, turn.role as 'user' | 'assistant', snippet);
                            }}
                        >
                            <ReplyIcon />
                        </button>
                    )}
                    <button
                        type="button"
                        className={cn(BAR_BUTTON, 'bubble-copy-btn')}
                        title="Copy to clipboard"
                        aria-label="Copy"
                        data-copied={copied || undefined}
                        onClick={async () => {
                            const text = showRaw ? buildRawContent(logicalTurn) : (logicalTurn.content || '');
                            try {
                                await copyToClipboard(text);
                                showCopied();
                            } catch (e) {
                                console.error('Copy failed:', e);
                            }
                        }}
                    >
                        {copied ? <CheckIcon /> : <CopyIcon />}
                    </button>
                    {showEditButton && (
                        <button
                            type="button"
                            className={cn(BAR_BUTTON, 'bubble-edit-btn disabled:cursor-not-allowed disabled:opacity-40')}
                            title={editDisabledTooltip ?? 'Edit message'}
                            aria-label="Edit message"
                            data-testid="bubble-edit-btn"
                            disabled={editDisabledTooltip !== null}
                            onClick={() => { if (editDisabledTooltip === null) onEditTurn!(turnIndex!); }}
                        >
                            <EditIcon />
                        </button>
                    )}
                    <button
                        type="button"
                        className={cn(BAR_BUTTON, 'bubble-more-btn', moreOpen && 'bg-[#f0f0f0] dark:bg-[#333]')}
                        title="More actions"
                        aria-label="More actions"
                        aria-haspopup="menu"
                        aria-expanded={moreOpen}
                        data-testid="bubble-more-btn"
                        onClick={() => {
                            const rect = actionBarRef.current?.getBoundingClientRect();
                            setMoreOpensUp(!!rect && window.innerHeight - rect.bottom < 280 && rect.top > 280);
                            setMoreWidth(rect ? Math.max(160, Math.min(256, rect.right - 8)) : 256);
                            setMoreOpen(open => !open);
                        }}
                    >
                        <MoreIcon />
                    </button>
                    </span>
                    {/* The details and view actions stay mounted (hidden) so the
                        raw toggle and stats keep their state; the context-menu
                        actions mount only while open. */}
                    <div
                        role="menu"
                        aria-label="Message actions"
                        className={cn(
                            'turn-more-menu absolute z-30',
                            isUser ? 'right-0' : 'left-0',
                            'rounded-lg border border-[#e0e0e0] bg-white py-1 text-left text-[13px] leading-5 text-[#1e1e1e] shadow-lg dark:border-[#3c3c3c] dark:bg-[#252526] dark:text-[#cccccc]',
                            moreOpensUp ? 'bottom-full mb-1' : 'top-full mt-1',
                            !moreOpen && 'hidden'
                        )}
                        data-testid="turn-more-menu"
                        style={{ width: moreWidth }}
                    >
                        {(!isScript || turn.timestamp || turn.tokenUsage || turn.costTimeMs != null) && (
                            <div className="turn-more-meta mb-1 flex flex-col gap-0.5 border-b border-[#eee] px-3 pb-1.5 pt-0.5 text-[11.5px] leading-4 text-[#848484] dark:border-[#3c3c3c]">
                                {!isUser && !isScript && (
                                    <span
                                        className="assistant-attribution truncate"
                                        title={`${assistantProviderLabel}${turn.model ? ` · ${turn.model}` : ''}`}
                                        data-provider={assistantProvider ?? 'copilot'}
                                    >
                                        {assistantProviderLabel}
                                        {turn.model && <span className="assistant-model"> · {turn.model}</span>}
                                    </span>
                                )}
                                <span className="relative flex min-w-0 items-center gap-1.5">
                                    {!isScript && turnTimestamp}
                                    {!isUser && !turn.streaming && (turn.tokenUsage || turn.costTimeMs != null) && (
                                        <AssistantStatsBadge tokenUsage={turn.tokenUsage} costTimeMs={turn.costTimeMs} />
                                    )}
                                </span>
                            </div>
                        )}
                        <button
                            type="button"
                            role="menuitem"
                            className={cn(MENU_ITEM, 'bubble-raw-btn')}
                            title={showRaw ? 'View rendered content' : 'View raw content'}
                            onClick={() => { setShowRaw(v => !v); setMoreOpen(false); }}
                        >
                            {showRaw ? 'View rendered' : 'View raw'}
                        </button>
                        {!showRaw && (
                            <button
                                type="button"
                                role="menuitem"
                                className={cn(MENU_ITEM, 'bubble-copy-html-btn')}
                                title="Copy as HTML"
                                data-copied={copiedHtml || undefined}
                                onClick={async () => {
                                    try {
                                        const html = chatMarkdownToHtml(logicalTurn.content || '', wsId, { htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled });
                                        await copyHtmlToClipboard(embedMathCssForCopy(html), logicalTurn.content || '');
                                        showCopiedHtml();
                                    } catch (e) {
                                        console.error('Copy HTML failed:', e);
                                    }
                                }}
                            >
                                {copiedHtml ? 'Copied as HTML' : 'Copy as HTML'}
                            </button>
                        )}
                        {moreOpen && moreMenuItems.map(item => (
                            <button
                                key={item.label}
                                type="button"
                                role="menuitem"
                                className={MENU_ITEM}
                                title={item.title}
                                disabled={item.disabled}
                                onClick={() => { setMoreOpen(false); item.onClick(); }}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>
                </div>

                {turn.pinnedAt && (
                    <span
                        className="absolute -left-5 top-2 text-amber-500 dark:text-amber-400 text-[11px] select-none"
                        title="Pinned"
                        aria-hidden="true"
                    >
                        📌
                    </span>
                )}

                <div className="space-y-2 chat-message-content" ref={!isUser ? sidenoteContentRef : undefined}>
                    {showInlineEditor ? inlineEditor : (<>
                    {!isUser && turn.isError && (
                        <aside
                            className={cn(
                                'error-indicator error-strip flex items-start gap-2.5',
                                'rounded-md border px-3 py-2.5',
                                'border-[#f5c2c2] bg-[#ffebe9]',
                                'dark:border-[#7a3030] dark:bg-[#3a1a1a]',
                            )}
                            role="alert"
                            data-testid="error-strip"
                        >
                            <span
                                className="err-icon shrink-0 text-[#cf222e] dark:text-[#f87171] text-[14px] leading-[1.4] select-none"
                                aria-hidden="true"
                            >
                                ⚠
                            </span>
                            <div className="err-body flex-1 min-w-0">
                                <div
                                    className="err-title text-[12.5px] font-semibold text-[#cf222e] dark:text-[#f87171] mb-0.5"
                                    data-testid="error-strip-title"
                                >
                                    Stream interrupted
                                </div>
                                {turn.content && (
                                    <div
                                        className="err-detail text-[12.5px] leading-snug text-[#2c2f33] dark:text-[#cccccc] [&_code]:font-mono [&_code]:text-[12px] [&_code]:px-1 [&_code]:py-[1px] [&_code]:rounded [&_code]:bg-[#fff] dark:[&_code]:bg-[#1e1e1e] [&_code]:border [&_code]:border-[#f5c2c2] dark:[&_code]:border-[#7a3030]"
                                        data-testid="error-strip-detail"
                                    >
                                        <MarkdownView html={chatMarkdownToHtml(turn.content, wsId, { htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled })} tableWrapToggle />
                                    </div>
                                )}
                                {onRetry && (
                                    <button
                                        type="button"
                                        className={cn(
                                            'bubble-retry-btn mt-2 inline-flex items-center gap-1.5',
                                            'rounded border px-2.5 py-1 text-[12px] font-medium leading-none',
                                            'border-[#f5c2c2] bg-white text-[#cf222e]',
                                            'hover:bg-[#cf222e] hover:text-white hover:border-[#cf222e]',
                                            'dark:border-[#7a3030] dark:bg-[#1e1e1e] dark:text-[#f87171]',
                                            'dark:hover:bg-[#cf222e] dark:hover:text-white',
                                            'transition-colors disabled:opacity-70 disabled:cursor-wait',
                                        )}
                                        title="Retry this turn"
                                        onClick={onRetry}
                                        data-testid="retry-turn-btn"
                                    >
                                        <span aria-hidden="true">↺</span>
                                        <span>Retry this turn</span>
                                    </button>
                                )}
                            </div>
                        </aside>
                    )}
                    {isUser && turn.skillNames && turn.skillNames.length > 0 && (
                        <div className="flex flex-wrap gap-1 skill-badges">
                            {turn.skillNames.map(skill => (
                                <span
                                    key={skill}
                                    className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-mono bg-[#e5e2fb] dark:bg-[#0d2a42] text-[#4a3bcc] dark:text-[#8577f5] border border-[#cdc7f8] dark:border-[#2a4a66]"
                                    title={`Skill invoked: ${skill}`}
                                >
                                    /{skill}
                                </span>
                            ))}
                        </div>
                    )}
                    {isUser && turn.steered && (
                        <div
                            className="text-[11px] leading-4 text-[#57606a] dark:text-[#a0a0a0]"
                            data-testid="steered-label"
                        >
                            Follow-up sent during reply
                        </div>
                    )}
                    {isUser && turn.turnSource && turn.turnSource.source !== 'chat' && (
                        <span
                            className={cn(
                                'inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono border',
                                turn.turnSource.source === 'cron'
                                    ? 'bg-[#e6f4ea] dark:bg-[#1a3a2a] text-[#15703a] dark:text-[#4ade80] border-[#b7e1cd] dark:border-[#2a5a3a]'
                                    : 'bg-[#fff8e1] dark:bg-[#3a2f1a] text-[#b08800] dark:text-[#fbbf24] border-[#ffe082] dark:border-[#5a4a2a]',
                            )}
                            title={turn.turnSource.source === 'cron'
                                ? `Cron tick${turn.turnSource.cronId ? ` (${turn.turnSource.cronId})` : ''}`
                                : turn.turnSource.source === 'wakeup'
                                    ? turn.turnSource.wakeupId?.startsWith(USAGE_LIMIT_RETRY_WAKEUP_PREFIX)
                                        ? 'Automatic retry after the usage limit reset'
                                        : `Scheduled wakeup${turn.turnSource.wakeupId ? ` (${turn.turnSource.wakeupId})` : ''}`
                                    : `Trigger${turn.turnSource.triggerId ? ` (${turn.turnSource.triggerId})` : ''}`
                            }
                            data-testid="turn-source-badge"
                        >
                            {turn.turnSource.source === 'cron' && <span aria-hidden="true"><CronIcon className="w-3 h-3 inline-block" /></span>}
                            {turn.turnSource.source === 'wakeup' && <span aria-hidden="true">⏰</span>}
                            <span>{turn.turnSource.source === 'wakeup' && turn.turnSource.wakeupId?.startsWith(USAGE_LIMIT_RETRY_WAKEUP_PREFIX) ? 'auto-retry' : turn.turnSource.source}</span>
                        </span>
                    )}
                    {isUser && !showRaw && parsedUserContent.attachedContexts.map((context, index) => (
                        <AttachedContextBlockCard
                            key={`${context.kind}:${context.sourceWorkspaceId}:${index}`}
                            context={context}
                        />
                    ))}
                    {isUser && !showRaw && visibleUserContentText.trim() && (
                        <div className="markdown-body break-words text-[13px] text-[#1e1e1e] dark:text-[#cccccc]" data-testid="user-plain-text"
                            onClick={(e) => openFromTarget(e.target)}
                            dangerouslySetInnerHTML={{ __html: userContentHtml }}
                        />
                    )}
                    {isUser && !showRaw && largePasteParts && (
                        <LargePasteCard
                            content={largePasteParts.pasteContent}
                            onOpenInPanel={unifiedPanelHost && wsId ? () => {
                                openUnifiedPasteTab(unifiedPanelHost.workspaceId, largePasteParts.pasteContent, {
                                    ownerWorkspaceId: wsId,
                                    ownerRoutingRef: sourceSelectionId ?? wsId,
                                    chatId: taskId,
                                });
                            } : undefined}
                        />
                    )}
                    {isUser && showRaw && (
                        <div className="raw-content-view rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#ffffff] dark:bg-[#1e1e1e] overflow-auto max-h-[600px]">
                            <pre className="p-3 font-mono text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc]">
                                <code>{turn.content || ''}</code>
                            </pre>
                        </div>
                    )}
                    {isUser && turn.images && turn.images.length > 0 && (
                        <ImageGallery images={turn.images} />
                    )}
                    {isUser && needsLazyImages && imageLoadState === 'idle' && (
                        <button
                            className="text-[11px] text-[#848484] hover:text-[#4a3bcc] dark:hover:text-[#8577f5] cursor-pointer bg-transparent border-none p-0"
                            data-testid="load-images-btn"
                            onClick={handleLoadImages}
                        >
                            📷 Load {turn.imagesCount} image{(turn.imagesCount ?? 0) > 1 ? 's' : ''}
                        </button>
                    )}
                    {isUser && needsLazyImages && imageLoadState === 'loading' && (
                        <ImageGallery images={[]} loading={true} imagesCount={turn.imagesCount} />
                    )}
                    {isUser && imageLoadState === 'loaded' && fetchedImages.length > 0 && (
                        <ImageGallery images={fetchedImages} />
                    )}
                    {isUser && needsLazyImages && imageLoadState === 'error' && (
                        <button
                            className="text-[11px] text-[#f14c4c] hover:text-[#d32f2f] cursor-pointer bg-transparent border-none p-0"
                            data-testid="retry-images-btn"
                            onClick={handleLoadImages}
                        >
                            ⚠ Failed to load images · Retry
                        </button>
                    )}
                    {isUser && !showRaw && (
                        <InjectedBlockChips
                            chatMode={chatModeBlock}
                            chatStyle={injectedBlocks.chatStyle}
                            selectedSkills={injectedBlocks.selectedSkills}
                            skillNames={injectedBlocks.selectedSkillNames}
                            askUserResume={injectedBlocks.askUserResume}
                        />
                    )}
                    {isUser && turn.repoGroupContext && (
                        <RepoGroupContextDisclosure context={turn.repoGroupContext} />
                    )}
                    {!isUser && !turn.isError && showRaw && (
                        <div className="raw-content-view rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#ffffff] dark:bg-[#1e1e1e] overflow-auto max-h-[600px]">
                            <pre className="p-3 font-mono text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc]">
                                <code>{buildRawContent(logicalTurn)}</code>
                            </pre>
                        </div>
                    )}
                    {!isUser && !turn.isError && !showRaw && isScript && parsedScript?.recognised && (
                        <ScriptTerminalBlock parsed={parsedScript} />
                    )}
                    {!isUser && !turn.isError && !showRaw && jsonDetected && viewMode === 'json' && (
                        <JsonResponseView content={turn.content!} />
                    )}
                    {!isUser && !turn.isError && !showRaw && !(jsonDetected && viewMode === 'json') && !(isScript && parsedScript?.recognised) && assistantRender && (() => {
                        const nodes: React.ReactNode[] = [];
                        let accHtml = '';
                        let accKey = '';
                        const flushContent = () => {
                            if (accKey && accHtml) {
                                nodes.push(<MarkdownView key={accKey} html={accHtml} sectionMarkdown={sectionMarkdown} fullMarkdown={turn.content ?? ''} hideSectionCopy={!!turn.streaming} tableWrapToggle />);
                                accHtml = '';
                                accKey = '';
                            }
                        };
                        const isTopLevelPadSetChunk = (c: (typeof displayChunks)[number] | undefined) =>
                            !!c && c.kind === 'tool' && !!c.toolId
                            && !assistantRender.toolParentById.has(c.toolId)
                            && isPadSetToolName(assistantRender.toolById.get(c.toolId)?.toolName);
                        const isTopLevelRelayChunk = (c: (typeof displayChunks)[number] | undefined) =>
                            !!c && c.kind === 'tool' && !!c.toolId
                            && !assistantRender.toolParentById.has(c.toolId)
                            && isRelayToolName(assistantRender.toolById.get(c.toolId)?.toolName)
                            && relayItemFromToolCall(assistantRender.toolById.get(c.toolId)!) !== null;
                        for (let chunkIndex = 0; chunkIndex < displayChunks.length; chunkIndex++) {
                            const chunk = displayChunks[chunkIndex];
                            if (isTopLevelRelayChunk(chunk)) {
                                // Consecutive messages to other chats fold into one "Sent to X, sent to Y ›" row.
                                const relayItems: RelayItem[] = [];
                                while (isTopLevelRelayChunk(displayChunks[chunkIndex])) {
                                    const item = assistantRelays.get((displayChunks[chunkIndex] as { toolId: string }).toolId);
                                    if (item) relayItems.push(item);
                                    chunkIndex++;
                                }
                                chunkIndex--;
                                flushContent();
                                nodes.push(<RelayRow key={chunk.key} items={relayItems} wsId={wsId} />);
                                continue;
                            }
                            if (isTopLevelPadSetChunk(chunk)) {
                                // Consecutive pad_set calls collapse into one "📌 Saved N items to pad" line.
                                const padTools: RenderToolCall[] = [];
                                while (isTopLevelPadSetChunk(displayChunks[chunkIndex])) {
                                    padTools.push(assistantRender.toolById.get((displayChunks[chunkIndex] as { toolId: string }).toolId)!);
                                    chunkIndex++;
                                }
                                chunkIndex--;
                                flushContent();
                                nodes.push(<PadSetLine key={chunk.key} tools={padTools} />);
                                continue;
                            }
                            if (chunk.kind === 'content' && chunk.html) {
                                // Content emitted while a sub-task is active should render under that task.
                                if (chunk.parentToolId && assistantRender.toolById.has(chunk.parentToolId)) continue;
                                if (!accKey) accKey = chunk.key;
                                accHtml += chunk.html;
                            } else if (chunk.kind === 'tool' && chunk.toolId) {
                                // Skip children — they are rendered inside their parent's .tool-call-children
                                if (assistantRender.toolParentById.has(chunk.toolId)) continue;
                                const toolNode = renderToolTree(chunk.toolId, 0);
                                if (toolNode !== null) {
                                    flushContent();
                                    const commits = commitsByToolCallId.get(chunk.toolId);
                                    if (commits && commits.length > 0) {
                                        nodes.push(
                                            <React.Fragment key={chunk.key + '-with-commit'}>
                                                {toolNode}
                                                <CommitStrip commits={commits} workspaceId={wsId} sourceSelectionId={sourceSelectionId} sourceBaseUrl={sourceBaseUrl} />
                                            </React.Fragment>
                                        );
                                        continue;
                                    }
                                    nodes.push(toolNode);
                                }
                            } else if (chunk.kind === 'tool-group' && chunk.toolIds) {
                                flushContent();
                                const toolCalls = chunk.toolIds
                                    .map(id => assistantRender.toolById.get(id))
                                    .filter((tc): tc is NonNullable<typeof tc> => tc != null);
                                const commits = chunk.toolIds.flatMap(id => commitsByToolCallId.get(id) ?? []);
                                nodes.push(
                                    <ToolCallGroupView
                                        key={chunk.key}
                                        category={chunk.category}
                                        toolCalls={toolCalls}
                                        contentItems={chunk.contentItems}
                                        orderedItems={chunk.orderedItems}
                                        isStreaming={!!turn.streaming}
                                        compactness={toolCompactness}
                                        agentId={chunk.agentId}
                                        renderToolTree={renderToolTree}
                                        commits={commits.length > 0 ? commits : undefined}
                                        workspaceId={wsId}
                                    />
                                );
                            } else if (chunk.kind === 'whisper-group') {
                                flushContent();
                                const wg = chunk as unknown as WhisperGroupChunk;
                                nodes.push(
                                    <WhisperCollapsedGroup
                                        sourceSelectionId={sourceSelectionId}
                                        sourceBaseUrl={sourceBaseUrl}
                                        key={wg.key}
                                        precedingChunks={wg.precedingChunks}
                                        summary={wg.summary}
                                        toolById={assistantRender.toolById as any}
                                        toolsWithChildren={assistantRender.toolsWithChildren}
                                        toolParentById={assistantRender.toolParentById}
                                        isStreaming={!!turn.streaming}
                                        groupSingleLineMessages={groupSingleLineMessages}
                                        workspaceId={wsId}
                                        renderToolTree={renderToolTree}
                                        onOpenFileDiff={dispatchOpenWhisperDiff}
                                    />
                                );
                            }
                        }
                        flushContent();
                        return nodes;
                    })()}
                    {!isUser && (
                        <ProviderCompactionNotices timeline={turn.timeline} streaming={!!turn.streaming} />
                    )}
                    {!isUser && (
                        <GoalCheckNotices timeline={turn.timeline} streaming={!!turn.streaming} />
                    )}
                    {!isUser && turn.compactionSummary && (
                        <CompactionSummaryDisclosure summary={turn.compactionSummary} wsId={wsId} />
                    )}
                    {turnArtifacts.length > 0 && (
                        <TurnArtifactCards artifacts={turnArtifacts} content={turn.content ?? ''} workspaceId={wsId} chatId={taskId} />
                    )}
                    {!isUser && turn.interrupted && !turn.streaming && (
                        <InterruptedTurnBanner
                            reason={turn.interruptionReason}
                            onContinue={onContinueInterrupted}
                            action={interruptedAction}
                        />
                    )}
                    {!isUser && turnIndex != null && (
                        <QuickAskTurnLayer
                            containerRef={sidenoteContentRef}
                            turnIndex={turnIndex}
                            streaming={turn.streaming}
                            onReply={onReplyToSelection}
                            notes={(sidenotes ?? []).filter(n => n.turnIndex === turnIndex)}
                            onAsk={(sel, question) => onCreateSidenote?.(sel, question)}
                            onRetry={id => onRetrySidenote?.(id)}
                            onDelete={id => onDeleteSidenote?.(id)}
                            onCopy={(note, text) => onCopySidenote?.(note, text)}
                            onFollowUp={onFollowUpSidenote}
                            onRetryTurn={onRetrySidenoteTurn}
                            onAttachContext={onAttachContext}
                        />
                    )}
                    {!isUser && turn.streaming && (
                        <div className="streaming-indicator flex min-w-0 select-none items-start gap-1.5 text-[11.5px] leading-4 text-[#848484]" role="status">
                            <span aria-hidden="true" className="mt-[5px] h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[#5b4bdb] dark:bg-[#8577f5]" />
                            {latestProgressNote ? (
                                <span
                                    key={latestProgressNote.key}
                                    className="streaming-progress-note line-clamp-2 min-w-0 break-words"
                                    data-testid="streaming-progress-note"
                                    title={latestProgressNote.text}
                                >
                                    {latestProgressNote.text}
                                </span>
                            ) : (
                                <span>Responding…</span>
                            )}
                        </div>
                    )}
                    </>)}
                </div>
                {isUser && reaction && (
                    <span
                        className="turn-reaction absolute top-full right-2 mt-1.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-sm leading-5 select-none bg-[#f3f4f6] text-[#57606a] dark:bg-[#2a2a2c] dark:text-[#9aa0a6] border border-[#e5e7eb] dark:border-[#3c3c3c]"
                        data-testid="turn-reaction"
                        title={`AI reacted with ${reaction}`}
                        aria-label={`AI reacted with ${reaction}`}
                    >
                        <span aria-hidden="true">{reaction}</span>
                        <span className="text-xs tabular-nums" aria-hidden="true">1</span>
                    </span>
                )}
            </div>
            {/* Zoomable lightbox for inline images in the user-content path
                (assistant content renders its own via MarkdownView). Portals to
                document.body and renders null while closed. */}
            <ImageLightbox src={lightboxSrc} onClose={closeLightbox} />
        </div>
        </ChatRenderContextProvider>
    );
}
