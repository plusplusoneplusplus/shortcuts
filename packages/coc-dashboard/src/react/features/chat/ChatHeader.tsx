import { useMemo, useRef, useState, type ReactNode } from 'react';
import { type MetaRow } from './conversation/ConversationMetadataPopover';
import { ChatMetadataButton, type ChatHeaderMetadata } from './conversation/ChatMetadataButton';
import { copyToClipboard, copyHtmlToClipboard, formatConversationAsText, formatConversationAsHtml, formatDuration } from '../../utils/format';
import { ChatStatusPill } from './ChatStatusPill';
import { chatMarkdownToHtml } from './conversation/markdownHtml';
import { snapshotConversation, openPrintPreview, embedMathCssForCopy } from '../../utils/snapshot-copy-utils';
import { cn } from '../../ui/cn';
import { useBreakpoint } from '../../hooks/ui/useBreakpoint';
import { useContainerWidth, type ContainerWidthTier } from './hooks/useContainerWidth';
import { useFloatingChats } from '../../contexts/FloatingChatsContext';
import { ChatHeaderOverflowMenu, type OverflowMenuItem } from './ChatHeaderOverflowMenu';
import { useChatHeaderExtraActions, withExtraActions } from './ChatHeaderExtraActions';
import type { ClientConversationTurn } from '../../types/dashboard';
import { CronBadge } from './CronBadge';
import { ProviderBadge, getTaskProviderBadgeProvider } from './ProviderBadge';
import { isProjectOrchestratorChat } from '../../utils/chatUtils';
import { isCronEnabled } from '../../utils/config';
import { BotManagementBadge } from './BotManagementBadge';
import { ChatArtifactsMenu } from './ChatArtifactsMenu';
import {
    CodeIcon, CopyIcon, ExportIcon, FloatIcon, ForkIcon, NewChatIcon, NoteIcon,
    PinIcon, PopOutIcon, SelectIcon, TerminalIcon, UnpinIcon,
} from './icons/ChatMenuIcons';

/**
 * Shared icon-button class for the right-side chat header actions.
 *
 * Visual contract (matches the conversation-redesign-3 mockup `.icon-btn` token):
 *   - Fixed 26×26 hit target for comfortable touch on mobile + visual consistency
 *   - Rounded 4px corners, muted resting color, surface-2 hover bg + fg-strong text
 *   - Disabled state preserves the existing 40% opacity contract used across the SPA
 */
const ICON_BTN_CLASS =
    'inline-flex items-center justify-center w-[26px] h-[26px] [@media(pointer:coarse)]:w-9 [@media(pointer:coarse)]:h-9 rounded text-[#848484] '
    + 'hover:text-[#1e1e1e] dark:hover:text-[#cccccc] '
    + 'hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d] '
    + 'disabled:opacity-40 disabled:cursor-not-allowed '
    + 'transition-colors flex-shrink-0';

/**
 * Chat-header-specific wide breakpoint (CSS px).
 *
 * The header's wide tier renders the full status pill and the inline Resume
 * In CLI controls while the agent tree control, copy, and overflow controls
 * occupy the right. That needs more room than the generic 700px
 * `useContainerWidth` default, so a 700–900px pane (split view, source-canvas
 * layout, browser zoom) uses the medium layout: the status pill goes icon-only
 * and the extra controls fold into the overflow menu.
 */
const CHAT_HEADER_WIDE_THRESHOLD = 960;


export interface ChatHeaderProps {
    task: any;
    metadataProcess: any;
    toolInventoryTarget?: ChatHeaderMetadata['toolInventoryTarget'];
    planPath: string;
    createdFiles: { filePath: string }[];
    pinnedFile: { filePath: string } | undefined;
    onBack?: () => void;
    /** A link shown before the title, as "<label> / <title>". */
    crumb?: { label: string; href: string };
    variant: 'inline' | 'floating';
    isPopOut: boolean;
    loading: boolean;
    turns: ClientConversationTurn[];
    resumeLaunching: boolean;
    resumeSessionId: string | null | undefined;
    isPending: boolean;
    copied: boolean;
    setCopied: (v: boolean) => void;
    taskId: string;
    onLaunchInteractiveResume: () => void;
    /** Copies the bare provider-specific resume command to the clipboard. Shown beside "Resume In CLI". */
    onCopyResumeCommand?: () => void;
    onPopOut: () => void;
    onFloat: () => void;
    /** Override the default "Chat" title */
    title?: string;
    /** Workspace ID for HTML copy (markdown rendering with image path rewriting) */
    wsId?: string;
    /** Ref to the turns container DOM element for DOM snapshot copy */
    turnsContainerRef?: React.RefObject<HTMLDivElement | null>;
    /** Whether turn selection mode is active */
    isSelecting?: boolean;
    /** Toggle selection mode on/off */
    onToggleSelecting?: () => void;
    /** Toggle Explorer in the hosted right panel, or the source-canvas tree when no panel hosts this chat. */
    onToggleExplorer?: () => void;
    /** Whether the explorer dock is currently open (for the toggle's active state). */
    explorerOpen?: boolean;
    /** Called when the user clicks the Fork button */
    onFork?: () => void;
    /** Whether a fork operation is in progress */
    forking?: boolean;
    /** Number of non-cancelled crons for this conversation */
    cronCount?: number;
    /** Whether any non-cancelled crons are actively running */
    hasActiveCrons?: boolean;
    /** Called when the user clicks the cron badge */
    onToggleCronPanel?: () => void;
    /** Called when the user double-clicks the title to rename. Header always shows the user-set name. */
    onRenameTitle?: () => void;
    /** Called by lens chat embeddings to archive the current binding and show an empty same-target composer. */
    onStartFreshSameContext?: () => Promise<boolean> | boolean | void;
    /** True while the lens chat fresh-context operation is in progress. */
    startingFreshSameContext?: boolean;
    /** Optional control rendered at the start of the right-side action area (e.g. the Thread/Agents view toggle). */
    viewToggle?: ReactNode;
    /**
     * Extra metadata rows forwarded to the conversation-metadata popover, shown
     * after its standard rows. Used by read-only surfaces (e.g. native CLI
     * sessions) to surface fields with no built-in slot — repository, branch,
     * cwd, host, created/updated, stored summary. Omitted for CoC chats.
     */
    metadataExtraRows?: MetaRow[];
    /** Persisted pin state of the conversation (drives the Pin / Unpin overflow action). */
    isPinned?: boolean;
    /** True while a pin/unpin request is in flight. */
    pinPending?: boolean;
    /** Toggles the conversation pin; omit to hide the action (no persisted process yet). */
    onTogglePin?: () => void;
    /** Reopens a hidden or empty Chat Pad; omit when the pad feature is off. */
    onShowPad?: () => void;
}

/** Build overflow menu items based on what's hidden at the current container tier */
export function buildOverflowItems(
    tier: ContainerWidthTier,
    props: {
        task: any;
        loading: boolean;
        turns: ClientConversationTurn[];
        isPending: boolean;
        resumeSessionId: string | null | undefined;
        onLaunchInteractiveResume: () => void;
        onCopyResumeCommand?: () => void;
        variant: 'inline' | 'floating';
        isPopOut: boolean;
        isMobile: boolean;
        isFloatingChat: boolean;
        taskId: string;
        onFloat: () => void;
        onPopOut: () => void;
        onCopyHtml: () => void;
        copiedHtml: boolean;
        onExportPdf: () => void;
        onToggleSelecting?: () => void;
        isSelecting?: boolean;
        onFork?: () => void;
        forking?: boolean;
        onStartFreshSameContext?: () => Promise<boolean> | boolean | void;
        startingFreshSameContext?: boolean;
        isPinned?: boolean;
        pinPending?: boolean;
        onTogglePin?: () => void;
        onShowPad?: () => void;
    },
): OverflowMenuItem[] {
    // Rows are grouped (conversation → export → CLI → window); the menu draws a
    // separator between groups and collects `info` rows into a muted footer.
    const conversation: OverflowMenuItem[] = [];
    const exportItems: OverflowMenuItem[] = [];
    const cli: OverflowMenuItem[] = [];
    const windowItems: OverflowMenuItem[] = [];
    const info: OverflowMenuItem[] = [];

    // Pin / Unpin — every tier; reflects the persisted pin state.
    if (props.onTogglePin) {
        conversation.push({
            key: 'pin-conversation',
            label: props.isPinned ? 'Unpin conversation' : 'Pin conversation',
            icon: props.isPinned ? <UnpinIcon /> : <PinIcon />,
            onClick: props.onTogglePin,
            disabled: props.pinPending,
        });
    }

    // Show pad — every tier; reopens a closed or empty Chat Pad.
    if (props.onShowPad) {
        conversation.push({
            key: 'show-pad',
            label: 'Show pad',
            icon: <NoteIcon />,
            onClick: props.onShowPad,
        });
    }

    // Copy HTML — always in overflow
    exportItems.push({
        key: 'copy-html',
        label: props.copiedHtml ? 'Copied HTML' : 'Copy as HTML',
        icon: <CodeIcon />,
        onClick: props.onCopyHtml,
    });

    // Select turns for partial copy
    if (props.onToggleSelecting && props.turns.length > 0) {
        exportItems.push({
            key: 'select-turns',
            label: props.isSelecting ? 'Cancel selection' : 'Select turns',
            icon: <SelectIcon />,
            onClick: props.onToggleSelecting,
        });
    }

    // Export as PDF
    exportItems.push({
        key: 'export-pdf',
        label: 'Export as PDF',
        icon: <ExportIcon />,
        onClick: props.onExportPdf,
    });

    // Metadata lives inline next to the title (see ChatHeader identity group), not in overflow.

    // At wide tier, only Pin and the simplified buttons (HTML / PDF / Select) live in overflow.
    // All other items (resume CLI, etc.) remain inline at wide.
    if (tier !== 'wide') {
        if (props.onStartFreshSameContext) {
            conversation.push({
                key: 'new-chat-same-context',
                label: 'New chat with same context',
                icon: <NewChatIcon />,
                disabled: props.startingFreshSameContext,
                onClick: props.startingFreshSameContext
                    ? () => {}
                    : () => { void props.onStartFreshSameContext?.(); },
            });
        }

        // Fork — in overflow at non-wide tiers
        if (props.onFork) {
            conversation.push({
                key: 'fork',
                label: props.forking ? 'Forking…' : 'Fork conversation',
                icon: <ForkIcon />,
                disabled: props.forking,
                onClick: props.forking ? () => {} : props.onFork,
            });
        }

        // Resume In CLI
        if (!props.isPending && props.resumeSessionId && !props.isMobile) {
            cli.push({
                key: 'resume-cli',
                label: 'Resume in CLI',
                icon: <TerminalIcon />,
                onClick: props.onLaunchInteractiveResume,
            });
            // Copy Command — bare, paste-ready resume invocation. Shown alongside
            // Resume In CLI for both local and remote workspaces.
            if (props.onCopyResumeCommand) {
                cli.push({
                    key: 'copy-resume-cli',
                    label: 'Copy resume command',
                    icon: <CopyIcon />,
                    onClick: props.onCopyResumeCommand,
                });
            }
        }

        // Float / Pop-out — only in overflow at narrow (< 500px)
        if (tier === 'narrow') {
            if (props.variant !== 'floating' && !props.isPopOut && !props.isMobile && !props.isFloatingChat) {
                windowItems.push({
                    key: 'float',
                    label: 'Float in window',
                    icon: <FloatIcon />,
                    onClick: props.onFloat,
                });
            }
            if (!props.isPopOut && !props.isMobile && props.variant !== 'floating') {
                windowItems.push({
                    key: 'popout',
                    label: 'Pop out to new window',
                    icon: <PopOutIcon />,
                    onClick: props.onPopOut,
                });
            }
        }

        // Duration — read-only information
        if (props.task?.duration != null) {
            info.push({
                key: 'duration',
                label: `Duration ${formatDuration(props.task.duration)}`,
                info: true,
                onClick: () => {},
            });
        }
    }

    const grouped = (group: string, list: OverflowMenuItem[]) => list.map(item => ({ ...item, group }));
    return [
        ...grouped('conversation', conversation),
        ...grouped('export', exportItems),
        ...grouped('cli', cli),
        ...grouped('window', windowItems),
        ...info,
    ];
}

export function ChatHeader({
    task,
    metadataProcess,
    toolInventoryTarget,
    planPath,
    createdFiles,
    pinnedFile,
    onBack,
    crumb,
    variant,
    isPopOut,
    loading,
    turns,
    resumeLaunching,
    resumeSessionId,
    isPending,
    copied,
    setCopied,
    taskId,
    onLaunchInteractiveResume,
    onCopyResumeCommand,
    onPopOut,
    onFloat,
    title,
    wsId,
    turnsContainerRef,
    isSelecting,
    onToggleSelecting,
    onToggleExplorer,
    explorerOpen = false,
    onFork,
    forking,
    cronCount,
    hasActiveCrons = false,
    onToggleCronPanel,
    onRenameTitle,
    onStartFreshSameContext,
    startingFreshSameContext = false,
    viewToggle,
    metadataExtraRows,
    isPinned = false,
    pinPending = false,
    onTogglePin,
    onShowPad,
}: ChatHeaderProps) {
    const { isMobile } = useBreakpoint();
    const { isFloating } = useFloatingChats();
    const [copiedHtml, setCopiedHtml] = useState(false);
    const containerRef = useRef<HTMLDivElement>(null);
    const { tier } = useContainerWidth(containerRef, { wideThreshold: CHAT_HEADER_WIDE_THRESHOLD });

    const handleCopyHtml = async () => {
        try {
            let html: string;
            if (turnsContainerRef?.current) {
                html = snapshotConversation(turnsContainerRef.current);
            } else {
                html = formatConversationAsHtml(turns, (c) => chatMarkdownToHtml(c, wsId));
            }
            // Rich-HTML flavor: embed self-contained KaTeX styling so rendered
            // equations survive a paste into a rich-text target (no-op when the
            // conversation has no math). Plain-text flavor: keep the original
            // source so math delimiters (TeX) stay intact instead of HTML markup.
            html = embedMathCssForCopy(html);
            await copyHtmlToClipboard(html, formatConversationAsText(turns));
            setCopiedHtml(true);
            setTimeout(() => setCopiedHtml(false), 2000);
        } catch (e) {
            console.error('Copy HTML failed:', e);
        }
    };

    const handleExportPdf = () => {
        try {
            let html: string;
            if (turnsContainerRef?.current) {
                html = snapshotConversation(turnsContainerRef.current, { forPrint: true });
            } else {
                html = formatConversationAsHtml(turns, (c) => chatMarkdownToHtml(c, wsId));
            }
            const chatTitle = title ?? turns[0]?.content?.slice(0, 60) ?? 'Chat';
            openPrintPreview(html, chatTitle);
        } catch (e: any) {
            console.error('Export PDF failed:', e);
        }
    };

    const isWide = tier === 'wide';
    const isNarrow = tier === 'narrow';
    const showFloatPopout = isWide || (!isNarrow);
    const orchestrator = isProjectOrchestratorChat(task, metadataProcess);
    const providerBadgeProvider = orchestrator ? undefined : getTaskProviderBadgeProvider(task);

    const extraActions = useChatHeaderExtraActions();
    const overflowItems = useMemo(() => withExtraActions(buildOverflowItems(tier, {
        task,
        loading,
        turns,
        isPending,
        resumeSessionId,
        onLaunchInteractiveResume,
        onCopyResumeCommand,
                                variant,
        isPopOut,
        isMobile,
        isFloatingChat: isFloating(taskId),
        taskId,
        onFloat,
        onPopOut,
        onCopyHtml: () => void handleCopyHtml(),
        copiedHtml,
        onExportPdf: handleExportPdf,
        onToggleSelecting,
        isSelecting,
        onFork,
        forking,
        onStartFreshSameContext,
        startingFreshSameContext,
        isPinned,
        pinPending,
        onTogglePin,
        onShowPad,
    }), extraActions ? extraActions(taskId) : []), [extraActions, isPinned, pinPending, onTogglePin, onShowPad, tier, task, loading, turns, isPending, resumeSessionId, variant, isPopOut, isMobile, taskId, copiedHtml, onFloat, onPopOut, onLaunchInteractiveResume, onCopyResumeCommand, isFloating, onToggleSelecting, isSelecting, onFork, forking, onStartFreshSameContext, startingFreshSameContext]); // eslint-disable-line react-hooks/exhaustive-deps

    return (
        <div
            ref={containerRef}
            data-testid="chat-header"
            className={cn(
                'flex justify-between gap-2',
                // Narrow panes let the action group wrap onto a full second row
                // (see the right group's `w-full` below) instead of overlapping
                // the identity/title. Wider tiers stay on a single centered row.
                isNarrow ? 'flex-wrap items-center' : 'items-center',
                variant === 'floating'
                    ? 'px-2 py-1'
                    : 'px-4 py-1 border-b border-[#e0e0e0] dark:border-[#3c3c3c]',
            )}
        >
            {/* Left side — flexes to the remaining width and clips its own
                overflow so the title truncates rather than bleeding under the
                non-shrinking right action group. */}
            <div
                data-testid="chat-header-identity"
                className="flex items-center gap-2 flex-1 min-w-0 overflow-hidden"
            >
                {onBack && variant !== 'floating' && (
                    <button
                        className="inline-flex items-center justify-center px-2 text-sm text-[#0078d4] hover:text-[#005a9e] dark:text-[#3794ff] dark:hover:text-[#60aeff] mr-1 flex-shrink-0"
                        onClick={onBack}
                        data-testid="activity-chat-back-btn"
                    >
                        ← Back
                    </button>
                )}
                {crumb && (
                    <>
                        <a href={crumb.href} data-testid="chat-header-crumb"
                            className="max-w-[40%] flex-shrink truncate text-sm text-[#616161] no-underline hover:text-[#1e1e1e] dark:text-[#a0a0a0] dark:hover:text-white">
                            {crumb.label}
                        </a>
                        <span aria-hidden="true" className="flex-shrink-0 text-sm text-[#c4c4c4] dark:text-[#5a5a5a]">/</span>
                    </>
                )}
                <span
                    className={cn(
                        // Truncate on every tier: the title is the only left-group
                        // child allowed to shrink (`min-w-0`), so it yields space
                        // first and never forces the desktop header to wrap.
                        'text-sm font-medium text-[#1e1e1e] dark:text-[#cccccc] min-w-0 truncate',
                        onRenameTitle && 'cursor-text select-none',
                    )}
                    title={onRenameTitle ? 'Double-click to rename' : undefined}
                    onDoubleClick={onRenameTitle ? (e) => { e.stopPropagation(); onRenameTitle(); } : undefined}
                >
                    {title ?? 'Chat'}
                </span>
                {/* Conversation metadata ("i") — inline beside the title so it's
                    always visible instead of buried in the overflow menu. */}
                <ChatMetadataButton
                    metadataProcess={metadataProcess}
                    toolInventoryTarget={toolInventoryTarget}
                    turnsCount={turns.length}
                    isPending={isPending}
                    resumeSessionId={resumeSessionId}
                    resumeLaunching={resumeLaunching}
                    onLaunchInteractiveResume={onLaunchInteractiveResume}
                    onCopyResumeCommand={onCopyResumeCommand}
                    onFork={onFork}
                    forking={forking}
                    onStartFreshSameContext={onStartFreshSameContext}
                    startingFreshSameContext={startingFreshSameContext}
                    extraRows={metadataExtraRows}
                />
                {task && !orchestrator && (
                    <ChatStatusPill
                        data-testid="badge"
                        status={task.status}
                        type={task.type}
                        durationMs={task.duration ?? undefined}
                        showDuration={isWide}
                        iconOnly={!isWide}
                    />
                )}
                {isCronEnabled() && (cronCount ?? 0) > 0 && (
                    <CronBadge count={cronCount!} hasActiveCrons={hasActiveCrons} onClick={onToggleCronPanel} />
                )}
                {providerBadgeProvider && (
                    <ProviderBadge provider={providerBadgeProvider} />
                )}
                <BotManagementBadge control={metadataProcess?.botControl} compact={!isWide} />
                {/* Artifacts + references in one list, at every width. */}
                <ChatArtifactsMenu turns={turns} workspaceId={wsId} chatId={taskId} planPath={planPath} files={createdFiles} />
            </div>

            {/* Right side — never shrinks. In the narrow tier it wraps onto a
                full second row and right-aligns its controls, keeping the
                agent tree control, copy action, and overflow
                menu reachable instead of overlapping the identity. */}
            <div
                data-testid="chat-header-actions"
                className={cn(
                    'flex items-center flex-shrink-0',
                    isNarrow && 'w-full justify-end',
                )}
            >
                {/* View toggle (Thread / Agents), when provided by the host. */}
                {viewToggle}
                {/*
                  Vertical divider visually separates the identity/status area
                  from the action group, matching the redesign mockup's
                  `.chat-header .divider`. Hidden in floating variant where
                  the chrome is intentionally minimal.
                */}
                {variant !== 'floating' && (
                    <span
                        aria-hidden="true"
                        className="hidden sm:inline-block w-px self-stretch my-1 mx-1 bg-[#e0e0e0] dark:bg-[#3c3c3c] flex-shrink-0"
                    />
                )}
                {/*
                  Action group. `gap-0.5` ties the icon buttons together
                  visually as a single cluster (matches `.chat-header .actions`
                  `gap:2px` in the mockup). `flex-wrap` lets the cluster wrap
                  to a second line on extremely narrow mobile widths instead
                  of horizontally overflowing.
                */}
                <div className="inline-flex items-center gap-0.5 flex-wrap justify-end flex-shrink-0">
                {/* Explorer toggle — persistent across header widths. */}
                {onToggleExplorer && (
                    <button
                        title={explorerOpen ? 'Hide file explorer' : 'Browse workspace files'}
                        aria-pressed={explorerOpen}
                        data-testid="chat-explorer-toggle-btn"
                        onClick={onToggleExplorer}
                        className={cn(
                            ICON_BTN_CLASS,
                            explorerOpen && 'text-[#0078d4] dark:text-[#3794ff] bg-[#e8e8e8] dark:bg-[#2d2d2d]',
                        )}
                    >
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M1.5 4a1 1 0 0 1 1-1h3l1.2 1.4H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H2.5a1 1 0 0 1-1-1V4z" />
                        </svg>
                    </button>
                )}
                {/* Float / Popout buttons — shown in wide + medium, hidden in narrow (moved to overflow) */}
                {showFloatPopout && variant !== 'floating' && !isPopOut && !isMobile && !isFloating(taskId) && (
                    <button
                        title="Float in current window"
                        data-testid="activity-chat-float-btn"
                        onClick={onFloat}
                        className={ICON_BTN_CLASS}
                    >
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                            <rect x="2" y="3" width="12" height="10" rx="1" stroke="currentColor" strokeWidth="1.5"/>
                            <path d="M2 6h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                        </svg>
                    </button>
                )}
                {showFloatPopout && !isPopOut && !isMobile && variant !== 'floating' && (
                    <button
                        title="Pop out to new window"
                        data-testid="activity-chat-popout-btn"
                        onClick={onPopOut}
                        className={ICON_BTN_CLASS}
                    >
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                            <path d="M7 3H3a1 1 0 00-1 1v9a1 1 0 001 1h9a1 1 0 001-1V9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                            <path d="M10 2h4v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                            <path d="M14 2L8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                        </svg>
                    </button>
                )}
                {/* Copy conversation — always visible */}
                <button
                    title="Copy conversation"
                    data-testid="copy-conversation-btn"
                    disabled={loading || turns.length === 0}
                    onClick={() => {
                        void copyToClipboard(formatConversationAsText(turns)).then(() => {
                            setCopied(true);
                            setTimeout(() => setCopied(false), 2000);
                        });
                    }}
                    className={ICON_BTN_CLASS}
                >
                    {copied ? (
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                            <path d="M2 8L6 12L14 4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                        </svg>
                    ) : (
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                            <rect x="4" y="4" width="9" height="11" rx="1" stroke="currentColor" strokeWidth="1.5"/>
                            <path d="M4 4V3a1 1 0 011-1h6a1 1 0 011 1v1" stroke="currentColor" strokeWidth="1.5"/>
                            <path d="M3 2h7a1 1 0 011 1v10a1 1 0 01-1 1H3a1 1 0 01-1-1V3a1 1 0 011-1z" stroke="currentColor" strokeWidth="1.5"/>
                        </svg>
                    )}
                </button>
                {/* Overflow menu — HTML, PDF, Select, and Metadata always via overflow */}
                <ChatHeaderOverflowMenu items={overflowItems} wsId={wsId} />
                </div>
            </div>

        </div>
    );
}
