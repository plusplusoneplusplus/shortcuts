/** NotificationBell — bell icon button with badge and dropdown notification panel. */

import { useState, useRef, useCallback } from 'react';
import ReactDOM from 'react-dom';
import { useNotifications, type NotificationEntry } from '../contexts/NotificationContext';
import { useApp } from '../contexts/AppContext';
import { useFloatingChats } from '../contexts/FloatingChatsContext';
import { cn } from '../ui/cn';
import { useAnchoredPanelPosition } from './useAnchoredPanelPosition';
import { useDismiss } from '../hooks/ui/useDismiss';
import { tr } from '../../i18n';

const TYPE_ICONS: Record<NotificationEntry['type'], string> = {
    success: '✅',
    error: '❌',
    warning: '⚠️',
    info: 'ℹ️',
};

function formatTimeAgo(timestamp: number): string {
    const diff = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (diff < 60) return tr('shared.diffSAgo', { diff });
    const mins = Math.floor(diff / 60);
    if (mins < 60) return tr('shared.minsMAgo', { mins });
    const hours = Math.floor(mins / 60);
    if (hours < 24) return tr('shared.hoursHAgo', { hours });
    return tr('shared.hoursDAgo', { hours: Math.floor(hours / 24) });
}

/** Extract `[Tag]` prefix from a notification title, if present. */
function parseRepoTag(title: string): { tag: string; rest: string } | null {
    const match = title.match(/^\[([^\]]+)\]\s*(.*)/);
    if (!match) return null;
    return { tag: match[1], rest: match[2] };
}

export interface NotificationBellProps {
    /** Which way the dropdown panel opens relative to the bell. `down` is the
     *  historic topbar behavior (right-aligned, opens downward); `up` is for
     *  bottom-docked placements (sidebar footer) where the panel opens upward
     *  and is left-aligned to avoid overflowing off-screen. */
    placement?: 'down' | 'up';
}

export function NotificationBell({ placement = 'down' }: NotificationBellProps = {}) {
    const { notifications, unreadCount, markAllRead, clearAll } = useNotifications();
    const { dispatch } = useApp();
    const { floatChat } = useFloatingChats();
    const [open, setOpen] = useState(false);
    const bellRef = useRef<HTMLButtonElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const panelPos = useAnchoredPanelPosition({ open, placement, triggerRef: bellRef, panelRef });

    const toggle = useCallback(() => setOpen(prev => !prev), []);

    useDismiss(open, [panelRef, bellRef], () => setOpen(false));

    const navigateToProcess = useCallback(
        (processId: string, workspaceId?: string) => {
            if (workspaceId) {
                window.location.hash = `#repos/${encodeURIComponent(workspaceId)}/activity/${encodeURIComponent(processId)}`;
            } else {
                dispatch({ type: 'SELECT_PROCESS', id: processId });
                dispatch({ type: 'SET_ACTIVE_TAB', tab: 'processes' });
            }
            setOpen(false);
        },
        [dispatch],
    );

    const openAsFloating = useCallback(
        (entry: NotificationEntry) => {
            if (!entry.processId) return;
            const shortTitle = entry.title.replace(/^\[[^\]]+\]\s*/, '').slice(0, 60);
            floatChat({
                taskId: entry.processId,
                workspaceId: entry.workspaceId,
                title: shortTitle || entry.title,
                status: entry.type === 'success' ? 'completed' : entry.type === 'error' ? 'failed' : 'running',
            });
            setOpen(false);
        },
        [floatChat],
    );

    const badgeText = unreadCount > 9 ? '9+' : String(unreadCount);

    return (
        <div className="relative">
            <button
                ref={bellRef}
                className={cn(
                    'h-7 w-7 md:h-8 md:w-8 inline-flex items-center justify-center rounded touch-target relative',
                    open
                        ? 'bg-[#5b4bdb] text-white'
                        : 'hover:bg-black/[0.05] dark:hover:bg-white/[0.08]',
                )}
                aria-label={tr('shared.notifications')}
                title={tr('shared.notifications')}
                data-testid="notification-bell"
                onClick={toggle}
            >
                🔔
                {unreadCount > 0 && (
                    <span
                        className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 flex items-center justify-center rounded-full bg-red-500 text-white text-[10px] font-bold leading-none"
                        data-testid="notification-badge"
                    >
                        {badgeText}
                    </span>
                )}
            </button>

            {open && ReactDOM.createPortal(
                <div
                    ref={panelRef}
                    className="fixed w-[340px] max-h-[400px] flex flex-col rounded-lg border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#1e1e1e] shadow-lg z-[10002]"
                    style={{ top: panelPos.top, left: panelPos.left }}
                    data-testid="notification-panel"
                    data-placement={placement}
                    role="dialog"
                    aria-label={tr('shared.notificationsPanel')}
                >
                    {/* Header */}
                    <div className="flex items-center justify-between px-3 py-2 border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
                        <span className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{tr('shared.notifications')}</span>
                        <button
                            className="text-xs text-[#5b4bdb] hover:underline"
                            onClick={markAllRead}
                            data-testid="mark-all-read"
                        >
                            {tr('shared.markAllRead')}
                        </button>
                    </div>

                    {/* Entry list */}
                    <div className="flex-1 overflow-y-auto">
                        {notifications.length === 0 ? (
                            <div className="py-8 text-center text-sm text-[#6e6e6e] dark:text-[#999]" data-testid="empty-state">
                                {tr('shared.noNotificationsYet')}
                            </div>
                        ) : (
                            notifications.map(entry => (
                                <div
                                    key={entry.id}
                                    className={cn(
                                        'flex items-start gap-2 px-3 py-2 border-b border-[#f0f0f0] dark:border-[#2d2d2d] last:border-b-0',
                                        !entry.read && 'bg-[#e5e2fb] dark:bg-[#0d2137]',
                                    )}
                                    data-testid="notification-entry"
                                    data-read={String(entry.read)}
                                >
                                    <span className="text-base leading-none mt-0.5" aria-hidden>
                                        {TYPE_ICONS[entry.type]}
                                    </span>
                                    <div className="flex-1 min-w-0">
                                        <div className="flex items-center gap-1">
                                            <span className="text-sm font-medium truncate text-[#1e1e1e] dark:text-[#cccccc]" data-testid="notification-title">
                                                {(() => {
                                                    const parsed = parseRepoTag(entry.title);
                                                    if (!parsed) return entry.title;
                                                    return (
                                                        <>
                                                            <span className="inline-block px-1 py-0.5 rounded text-[10px] font-semibold bg-[#e8e8e8] dark:bg-[#3c3c3c] text-[#6e6e6e] dark:text-[#999] mr-1 shrink-0" data-testid="notification-repo-tag">
                                                                {parsed.tag}
                                                            </span>
                                                            {parsed.rest}
                                                        </>
                                                    );
                                                })()}
                                            </span>
                                            <span className="text-[10px] text-[#6e6e6e] dark:text-[#999] whitespace-nowrap ml-auto">
                                                {formatTimeAgo(entry.timestamp)}
                                            </span>
                                        </div>
                                        {entry.detail && (
                                            <span className="text-xs text-[#6e6e6e] dark:text-[#999] truncate block" data-testid="notification-detail">
                                                {entry.detail}
                                            </span>
                                        )}
                                    </div>
                                    {entry.processId && (
                                        <div className="flex items-center gap-1 shrink-0 mt-0.5">
                                            <button
                                                className="text-sm text-[#5b4bdb] hover:underline"
                                                aria-label={tr('shared.openProcessProcessIdAsFloatingDialog', { processId: entry.processId })}
                                                data-testid="notification-float"
                                                onClick={() => openAsFloating(entry)}
                                                title={tr('shared.openAsFloatingDialog')}
                                            >
                                                ⧉
                                            </button>
                                            <button
                                                className="text-sm text-[#5b4bdb] hover:underline"
                                                aria-label={tr('shared.goToProcessProcessId', { processId: entry.processId })}
                                                data-testid="notification-navigate"
                                                onClick={() => navigateToProcess(entry.processId!, entry.workspaceId)}
                                                title={tr('shared.goToConversation')}
                                            >
                                                →
                                            </button>
                                        </div>
                                    )}
                                </div>
                            ))
                        )}
                    </div>

                    {/* Footer */}
                    {notifications.length > 0 && (
                        <div className="flex items-center justify-center px-3 py-2 border-t border-[#e0e0e0] dark:border-[#3c3c3c]">
                            <button
                                className="text-xs text-[#f14c4c] hover:underline"
                                onClick={clearAll}
                                data-testid="clear-all"
                            >
                                {tr('shared.clearAll')}
                            </button>
                        </div>
                    )}
                </div>,
                document.body,
            )}
        </div>
    );
}
