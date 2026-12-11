/**
 * SystemWatchersSection — the repo Automations list's read-only footer: every
 * chat's CI auto-fix monitors and Sentinel rules for this workspace, with
 * Pause/Resume, Delete and a link to the chat each one wakes. Editing stays in
 * the chat (Automation tab or Sentinel To-do).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Trigger } from '@plusplusoneplusplus/coc-client';
import { useCocClient } from '../../repos/cloneRouting';
import {
    CHAT_AUTOMATION_GROUP_LABELS,
    buildWorkspaceWatchers,
    summarizeChatAutomation,
    type ChatAutomationItem,
} from '../repo-detail/unified-right-panel/chatAutomationModel';
import { runAutomationAction } from '../repo-detail/unified-right-panel/useChatAutomation';
import { AutomationRow, type AutomationRowActions } from '../repo-detail/unified-right-panel/UnifiedAutomationTab';

/** Polling backstop for missed socket events, while the window is visible. */
const POLL_MS = 30_000;

/** Whether a socket message may change this workspace's triggers. */
export function isWatcherEvent(message: unknown, workspaceId: string): boolean {
    const event = message as { type?: unknown; workspaceId?: unknown } | null;
    if (typeof event?.type !== 'string') return false;
    if (!event.type.startsWith('trigger') && event.type !== 'sentinel-todos-changed') return false;
    return typeof event.workspaceId !== 'string' || event.workspaceId === workspaceId;
}

export function watcherChatHref(workspaceId: string, processId: string): string {
    return `#repos/${encodeURIComponent(workspaceId)}/chats/${encodeURIComponent(processId)}`;
}

export function SystemWatchersSection({ workspaceId }: { workspaceId: string }) {
    const client = useCocClient(workspaceId);
    const [triggers, setTriggers] = useState<Trigger[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [collapsed, setCollapsed] = useState(false);
    const sequence = useRef(0);

    const load = useCallback(async () => {
        const seq = ++sequence.current;
        try {
            const next = await client.triggers.list(workspaceId, { includeSentinel: true });
            if (seq !== sequence.current) return;
            setTriggers(next);
            setError(null);
        } catch (failure) {
            if (seq !== sequence.current) return;
            setError(failure instanceof Error ? failure.message : 'Could not read system watchers.');
        }
    }, [client, workspaceId]);

    useEffect(() => {
        setTriggers([]);
        void load();
        const connection = client.events?.connect({
            workspaceId,
            onMessage: message => { if (isWatcherEvent(message, workspaceId)) void load(); },
        });
        const timer = setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, POLL_MS);
        return () => { sequence.current++; connection?.close(); clearInterval(timer); };
    }, [client, workspaceId, load]);

    const groups = useMemo(() => buildWorkspaceWatchers(triggers), [triggers]);
    const live = useMemo(() => summarizeChatAutomation(groups).live, [groups]);

    const act = useCallback(async (item: ChatAutomationItem, action: 'pause' | 'resume' | 'remove') => {
        try {
            await runAutomationAction(client, workspaceId, item, action);
            setError(null);
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : 'Could not update this watcher.');
        }
        await load();
    }, [client, workspaceId, load]);

    const actions = useMemo<AutomationRowActions>(() => ({
        pause: item => act(item, 'pause'),
        resume: item => act(item, 'resume'),
        remove: item => act(item, 'remove'),
    }), [act]);

    return (
        <div className="mt-3 border-t border-[#eaeef2] dark:border-[#3c3c3c]" data-testid="system-watchers">
            <div className="flex items-center px-3 pt-2 pb-1">
                <button
                    className="flex-1 flex items-center gap-1 text-[11px] uppercase tracking-wider text-[#656d76] dark:text-[#848484] font-semibold hover:text-[#1f2328] dark:hover:text-[#cccccc]"
                    onClick={() => setCollapsed(v => !v)}
                    aria-expanded={!collapsed}
                    data-testid="system-watchers-header"
                >
                    <span aria-hidden>{collapsed ? '▶' : '▼'}</span>
                    SYSTEM WATCHERS
                </button>
                {live > 0 && (
                    <span
                        className="ml-2 inline-flex items-center justify-center min-w-[18px] px-1.5 text-[10px] font-medium leading-4 rounded-full text-[#656d76] dark:text-[#848484] bg-[#f6f8fa] dark:bg-[#2a2a2a] tabular-nums"
                        data-testid="system-watchers-count"
                    >
                        {live}
                    </span>
                )}
            </div>
            {!collapsed && (
                <>
                    <p className="px-3 pb-1 text-[10px] text-[#656d76] dark:text-[#848484]">
                        Started by chats: CI auto-fix and Sentinel wakes. Edit them from their chat.
                    </p>
                    {error && <div className="px-3 pb-1 text-[11px] text-[#cf222e]" role="alert">{error}</div>}
                    {groups.length === 0 ? (
                        <div className="px-3 py-2 text-xs text-[#656d76] dark:text-[#848484]" data-testid="system-watchers-empty">None running</div>
                    ) : groups.map(({ group, items }) => (
                        <div key={group} data-testid={`system-watchers-group-${group}`}>
                            <div className="px-3 pt-1.5 text-[10px] font-semibold text-[#656d76] dark:text-[#848484]">{CHAT_AUTOMATION_GROUP_LABELS[group]}</div>
                            <ul className="m-0 p-0 list-none">
                                {items.map(item => (
                                    <AutomationRow
                                        key={item.id}
                                        item={item}
                                        automation={actions}
                                        {...(item.source === 'trigger' ? { chatHref: watcherChatHref(workspaceId, item.trigger.processId) } : {})}
                                    />
                                ))}
                            </ul>
                        </div>
                    ))}
                </>
            )}
        </div>
    );
}
