/** NotesChatHeader — the single compact header for the Notes Chat surface. */

import { useMemo } from 'react';
import { ChatHeaderOverflowMenu, type OverflowMenuItem } from '../../chat/ChatHeaderOverflowMenu';
import { ChatMetadataButton, type ChatHeaderMetadata } from '../../chat/conversation/ChatMetadataButton';
import type { ChatScope } from '../hooks/useNotesChat';
import { BotManagementBadge } from '../../chat/BotManagementBadge';
import { tr } from '../../../../i18n';

/** Where the Notes Chat surface is currently presented. Drives which window actions are available. */
export type NotesChatWindowMode = 'lens' | 'side-panel' | 'embedded';

export interface NotesChatHeaderProps {
    /** Muted context label — current note title (note scope) or workspace label (workspace scope). */
    contextLabel: string;
    scope: ChatScope;
    onScopeChange: (scope: ChatScope) => void;
    /** Whether the selected note sits in a folder. */
    sectionAvailable?: boolean;
    windowMode: NotesChatWindowMode;
    onClose: () => void;
    /** Minimizes the Lens. Only rendered when windowMode is 'lens'. */
    onMinimize?: () => void;
    /** Pins the Lens to the side panel. Only rendered when windowMode is 'lens'. */
    onPin?: () => void;
    /** Unpins the side panel back to a Lens. Only rendered when windowMode is 'side-panel'. */
    onUnpin?: () => void;
    /** Starts a new chat, keeping the current conversation recoverable in history. Surfaced via the overflow menu. */
    onNewChat?: () => void;
    /** Workspace-relative path of the note the active chat is bound to. */
    chatNotePath?: string | null;
    /** Title of the note the active chat is bound to — used in the switched-state tooltip. */
    chatNoteTitle?: string | null;
    /** True when the currently selected note differs from the note the chat is bound to. */
    isSwitched?: boolean;
    /** Conversation metadata published by the hidden ChatDetail header. */
    chatMetadata?: ChatHeaderMetadata | null;
}

function MinimizeIcon() {
    return (
        <svg aria-hidden="true" className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none">
            <path d="M3.5 8h9" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
    );
}

function PinIcon() {
    return (
        <svg aria-hidden="true" className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none">
            <path
                d="M6 2.75h4l-.6 3.5 2.1 2.1v1.15h-7V8.35l2.1-2.1L6 2.75Z"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinejoin="round"
            />
            <path d="M8 9.5v3.75" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
    );
}

function PaperclipIcon() {
    return (
        <svg aria-hidden="true" className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none">
            <path
                d="M11.5 5.25 6.6 10.15a1.6 1.6 0 0 0 2.26 2.26l4.9-4.9a3 3 0 0 0-4.24-4.24l-4.9 4.9a4.4 4.4 0 0 0 6.22 6.22l3.5-3.5"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

/** Derives a human-friendly note title from the bound title or, failing that, the file name in the path. */
function deriveNoteTitle(chatNotePath: string, chatNoteTitle?: string | null): string {
    return chatNoteTitle || chatNotePath.split('/').pop()?.replace(/\.md$/, '') || chatNotePath;
}

export function NotesChatHeader({
    contextLabel,
    scope,
    onScopeChange,
    sectionAvailable = false,
    windowMode,
    onClose,
    onMinimize,
    onPin,
    onUnpin,
    onNewChat,
    chatNotePath,
    chatNoteTitle,
    isSwitched = false,
    chatMetadata,
}: NotesChatHeaderProps) {
    const overflowItems: OverflowMenuItem[] = useMemo(() => {
        if (!onNewChat) return [];
        return [{
            key: 'new-chat',
            label: tr('notes.newChat'),
            icon: <span aria-hidden="true">🔄</span>,
            onClick: onNewChat,
        }];
    }, [onNewChat]);

    const pathRefTooltip = useMemo(() => {
        if (!chatNotePath) return '';
        if (isSwitched) {
            return tr('notes.attachedToChatNotePathStartNewChat', { chatNotePath: deriveNoteTitle(chatNotePath, chatNoteTitle) });
        }
        return tr('notes.pathReferenceChatNotePath', { chatNotePath });
    }, [chatNotePath, chatNoteTitle, isSwitched]);

    return (
        <div
            className="grid h-8 flex-shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 border-b border-[#e0e0e0] px-3 dark:border-[#3c3c3c]"
            data-testid="notes-chat-header"
        >
            <div className="flex min-w-0 items-center gap-2">
                <span aria-hidden="true" className="shrink-0 text-[13px] leading-none">
                    🤖
                </span>
                <span
                    className="min-w-0 truncate text-xs font-semibold text-[#1e1e1e] dark:text-[#cccccc]"
                    title={contextLabel}
                    data-testid="notes-chat-header-context"
                >
                    {contextLabel}
                </span>
                <BotManagementBadge control={chatMetadata?.metadataProcess?.botControl} compact />
            </div>
            <NotesChatScopeToggle
                scope={scope}
                onScopeChange={onScopeChange}
                sectionAvailable={sectionAvailable}
            />
            <div className="flex shrink-0 justify-self-end items-center gap-0.5">
                {/* Conversation metadata ("i") — first in the cluster so the
                    window controls keep their rightmost positions. */}
                {chatMetadata && (
                    <ChatMetadataButton
                        {...chatMetadata}
                        triggerClassName="inline-flex h-6 w-6 items-center justify-center rounded text-[12px] font-semibold italic text-[#848484] hover:bg-black/[0.06] hover:text-[#1e1e1e] dark:hover:bg-white/[0.08] dark:hover:text-[#cccccc]"
                    />
                )}
                {windowMode === 'lens' && onPin && (
                    <button
                        type="button"
                        onClick={onPin}
                        aria-label={tr('notes.pinToSidePanel')}
                        className="inline-flex h-6 w-6 items-center justify-center rounded text-[#5b4bdb] hover:bg-black/[0.06] dark:text-[#8577f5] dark:hover:bg-white/[0.08]"
                        data-testid="notes-chat-pin-btn"
                        title={tr('notes.pinToSidePanel')}
                    >
                        <PinIcon />
                    </button>
                )}
                {windowMode === 'lens' && onMinimize && (
                    <button
                        type="button"
                        onClick={onMinimize}
                        aria-label={tr('notes.minimizeChatLens')}
                        className="inline-flex h-6 w-6 items-center justify-center rounded text-[#5b4bdb] hover:bg-black/[0.06] dark:text-[#8577f5] dark:hover:bg-white/[0.08]"
                        data-testid="notes-chat-minimize-btn"
                        title={tr('notes.minimizeChatLens')}
                    >
                        <MinimizeIcon />
                    </button>
                )}
                {windowMode === 'side-panel' && onUnpin && (
                    <button
                        type="button"
                        onClick={onUnpin}
                        className="rounded px-1.5 py-0.5 text-[11px] font-medium text-[#5b4bdb] hover:bg-black/[0.06] dark:text-[#8577f5] dark:hover:bg-white/[0.08]"
                        data-testid="notes-chat-unpin-btn"
                        title={tr('notes.unpinFromSidePanel')}
                    >
                        {tr('notes.unpin')}
                    </button>
                )}
                {chatNotePath && (
                    <button
                        type="button"
                        aria-label={pathRefTooltip}
                        title={pathRefTooltip}
                        className={
                            'inline-flex h-6 w-6 items-center justify-center rounded ' +
                            (isSwitched
                                ? 'text-[#9a6700] hover:bg-black/[0.06] dark:text-[#d29922] dark:hover:bg-white/[0.08]'
                                : 'text-[#5b4bdb] hover:bg-black/[0.06] dark:text-[#8577f5] dark:hover:bg-white/[0.08]')
                        }
                        data-testid="notes-chat-path-ref"
                        data-switched={isSwitched ? 'true' : 'false'}
                    >
                        <PaperclipIcon />
                    </button>
                )}
                {overflowItems.length > 0 && (
                    <ChatHeaderOverflowMenu items={overflowItems} />
                )}
                <button
                    type="button"
                    onClick={onClose}
                    aria-label={tr('notes.closeNotesChat')}
                    className="rounded px-1 py-0.5 text-xs text-[#848484] hover:bg-black/[0.06] hover:text-[#1e1e1e] dark:hover:bg-white/[0.08] dark:hover:text-white"
                    data-testid="note-chat-close-btn"
                    title={tr('common.close')}
                >
                    ✕
                </button>
            </div>
        </div>
    );
}

// ── Scope toggle segmented control ───────────────────────────────────────────

export interface NotesChatScopeToggleProps {
    scope: ChatScope;
    onScopeChange: (scope: ChatScope) => void;
    /** False disables the Section segment — the selected note has no parent folder. */
    sectionAvailable?: boolean;
}

/**
 * `This note | Section | Workspace` — Section sits in the middle so the control reads as widening scope.
 *
 * The Section label stays static rather than naming the folder: the pill is `text-[10px]` and a folder like
 * `MultiModal` would blow the layout.
 */
export function NotesChatScopeToggle({ scope, onScopeChange, sectionAvailable = false }: NotesChatScopeToggleProps) {
    const segmentClass = (active: boolean, disabled = false): string =>
        'rounded-full px-1.5 py-px text-[10px] transition-colors '
        + (active
            ? 'bg-[#5b4bdb] text-white font-medium'
            : disabled
                ? 'cursor-not-allowed text-[#b0b0b0] dark:text-[#5a5a5a]'
                : 'text-[#848484] hover:text-[#333] dark:hover:text-white hover:bg-white/70 dark:hover:bg-[#333]');

    return (
        <div className="inline-flex items-center gap-px rounded-full bg-[#f0f0f0] p-px dark:bg-[#2a2a2a]" data-testid="chat-scope-toggle">
            <button
                type="button"
                className={segmentClass(scope === 'per-note')}
                onClick={() => onScopeChange('per-note')}
                aria-pressed={scope === 'per-note'}
                data-testid="chat-scope-per-note"
                title={tr('notes.oneChatPerNote')}
            >
                {tr('notes.thisNote')}
            </button>
            <button
                type="button"
                className={segmentClass(scope === 'per-section', !sectionAvailable)}
                onClick={() => onScopeChange('per-section')}
                disabled={!sectionAvailable}
                aria-pressed={scope === 'per-section'}
                data-testid="chat-scope-per-section"
                title={sectionAvailable ? tr('notes.oneChatForEveryNoteIn') : tr('notes.thisNoteIsntInAFolder')}
            >
                {tr('notes.section')}
            </button>
            <button
                type="button"
                className={segmentClass(scope === 'per-workspace')}
                onClick={() => onScopeChange('per-workspace')}
                aria-pressed={scope === 'per-workspace'}
                data-testid="chat-scope-per-workspace"
                title={tr('notes.oneChatForTheWholeWorkspace')}
            >
                {tr('notes.workspace')}
            </button>
        </div>
    );
}
