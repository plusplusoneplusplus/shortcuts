/**
 * UnifiedAutomationTab — the `coc://automation` page: everything that can run
 * in this chat on its own (crons, CI auto-fix monitors, Sentinel rules), with
 * Pause/Resume, Delete and Open. Data comes from the panel's
 * `useChatAutomation`, so the tab label and the page agree.
 */
import React, { useState } from 'react';
import { zonedTriggerTime } from '@plusplusoneplusplus/coc-client';
import { Button } from '../../../ui/Button';
import { cn } from '../../../ui/cn';
import { formatRelativeTime } from '../../../utils/format';
import { CronIcon } from '../../chat/icons/CronIcon';
import { getProviderLabel } from '../../chat/ProviderBadge';
import type { ChatProvider } from '../../../utils/providerSelection';
import {
    CHAT_AUTOMATION_GROUP_LABELS,
    formatCronInterval,
    type ChatAutomationItem,
} from './chatAutomationModel';
import type { ChatAutomationState } from './useChatAutomation';

const STATUS_STYLES: Record<string, string> = {
    active: 'text-[#15703a] dark:text-[#4ade80] bg-[#e6f4ea] dark:bg-[#1a3a2a]',
    paused: 'text-[#8a5a00] dark:text-[#fbbf24] bg-[#fff4ce] dark:bg-[#3a2f12]',
    finished: 'text-[#5d6670] dark:text-[#9ca3af] bg-[#f0f0f0] dark:bg-[#2d2d2d]',
};

function statusLabel(item: ChatAutomationItem): string {
    if (item.source === 'cron') return item.cron.status;
    if (item.source === 'usage-limit-retry') return 'waiting';
    const trigger = item.trigger;
    if (trigger.outcome === 'fired') return 'fired';
    if (trigger.outcome === 'closed-unmerged') return 'closed, not merged';
    if (trigger.outcome === 'skipped') return 'skipped';
    if (trigger.outcome === 'error') return 'error';
    return trigger.status === 'disarmed' ? 'stopped' : trigger.status;
}

function joinMeta(parts: (string | null | undefined | false)[]): string {
    return parts.filter(Boolean).join(' · ');
}

/** Title, detail line and optional link for one row. */
function describe(item: ChatAutomationItem): { title: string; fullTitle?: string; meta: string; href?: string; note?: string } {
    if (item.source === 'cron') {
        const { cron } = item;
        const text = cron.description || cron.prompt;
        return {
            title: text.length > 120 ? `${text.slice(0, 120)}…` : text,
            fullTitle: cron.prompt,
            meta: joinMeta([
                formatCronInterval(cron.intervalMs),
                cron.status === 'active' && cron.nextTickAt && `next ${formatRelativeTime(cron.nextTickAt)}`,
                cron.lastTickAt ? `last ${formatRelativeTime(cron.lastTickAt)}` : 'not run yet',
                `${cron.tickCount} run${cron.tickCount === 1 ? '' : 's'}`,
            ]),
            ...(cron.pausedReason ? { note: cron.pausedReason } : {}),
        };
    }
    if (item.source === 'usage-limit-retry') {
        const { retry } = item;
        return {
            title: `Retry after the ${getProviderLabel(retry.provider as ChatProvider)} usage limit resets`,
            meta: joinMeta([
                `fires ${formatRelativeTime(retry.firesAt)}`,
                retry.resetSource === 'backoff' ? 'reset time unknown, checking again' : null,
                retry.attempt > 1 && `attempt ${retry.attempt}`,
            ]),
        };
    }
    const { trigger } = item;
    const event = trigger.event;
    if (event.type === 'date-time') {
        return {
            title: `Wake at ${zonedTriggerTime(event.firesAt, event.timeZone)}`,
            meta: joinMeta([event.timeZone, trigger.binding?.armedBy === 'sentinel' ? 'armed by Sentinel' : 'armed by you']),
            ...(trigger.outcomeReason ? { note: trigger.outcomeReason } : {}),
        };
    }
    if (event.monitor === 'pr-merged') {
        return {
            title: `Wake when ${event.pr.repoPath}#${event.pr.number} merges`,
            ...(event.lastSeenTitle ? { fullTitle: event.lastSeenTitle } : {}),
            href: event.pr.url,
            meta: joinMeta([
                event.lastSeenStatus && `PR ${event.lastSeenStatus}`,
                trigger.lastTickAt && `checked ${formatRelativeTime(trigger.lastTickAt)}`,
                trigger.binding?.armedBy === 'sentinel' ? 'armed by Sentinel' : 'armed by you',
            ]),
            ...(event.lastError ? { note: `Retrying: ${event.lastError.message}` }
                : trigger.outcomeReason ? { note: trigger.outcomeReason } : {}),
        };
    }
    const attempts = event.attemptCount ?? 0;
    return {
        title: `Auto-fix ${event.repairScope === 'ci-and-conflicts' ? 'CI and conflicts' : 'CI'} on PR #${event.prId}`,
        meta: joinMeta([
            `checks every ${Math.max(1, Math.round(event.pollIntervalMs / 60_000))}m`,
            attempts > 0 && `${attempts} fix${attempts === 1 ? '' : 'es'} on this commit`,
            trigger.lastTickAt && `checked ${formatRelativeTime(trigger.lastTickAt)}`,
            trigger.status === 'active' && trigger.nextTickAt && `next ${formatRelativeTime(trigger.nextTickAt)}`,
        ]),
        ...(event.conflictBlocked ? { note: event.conflictBlocked } : event.repairStatus ? { note: event.repairStatus } : {}),
    };
}

/** An overdue paused date-time wake fires at once; that confirmation lives in To-do. */
function resumeNeedsTodo(item: ChatAutomationItem): boolean {
    if (item.source === 'usage-limit-retry') return false;
    return item.source === 'trigger' && item.trigger.event.type === 'date-time'
        && Date.parse(item.trigger.event.firesAt) <= Date.now();
}

/** Row actions; the chat tab and the repo's system watchers both provide them. */
export type AutomationRowActions = Pick<ChatAutomationState, 'pause' | 'resume' | 'remove'>;

export function AutomationRow({ item, automation, onOpenTodoItem, chatHref }: {
    item: ChatAutomationItem;
    automation: AutomationRowActions;
    onOpenTodoItem?: (itemId: string) => void;
    /** Link to the chat the row wakes, shown in repo-wide lists. */
    chatHref?: string;
}) {
    const [busy, setBusy] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const { title, fullTitle, meta, href, note } = describe(item);
    const todoItemId = item.source === 'trigger' ? item.trigger.binding?.itemId : undefined;
    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        try { await action(); } finally { setBusy(false); setConfirmDelete(false); }
    };
    const live = item.status !== 'finished';
    return (
        <li className="flex items-start gap-2 px-3 py-2 border-b border-[#e0e0e0] dark:border-[#3c3c3c]" data-testid={`automation-item-${item.id}`}>
            <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                    <span className={cn('flex-shrink-0 px-1 rounded text-[9px] font-semibold uppercase tracking-wider', STATUS_STYLES[item.status])}>
                        {statusLabel(item)}
                    </span>
                    {href
                        ? <a className="truncate text-[12px] text-[#0b5d9b] dark:text-[#6cb6ff] hover:underline" href={href} target="_blank" rel="noopener noreferrer" title={fullTitle ?? title}>{title}</a>
                        : <span className="truncate text-[12px] text-[#1e1e1e] dark:text-[#cccccc]" title={fullTitle ?? title}>{title}</span>}
                </div>
                <div className="mt-0.5 text-[10px] text-[#6b6b6b] dark:text-[#9ca3af]">{meta}</div>
                {note && <div className="mt-0.5 text-[10px] text-[#8a5a00] dark:text-[#fbbf24] break-words">{note}</div>}
            </div>
            <div className="flex flex-shrink-0 items-center gap-1">
                {chatHref && (
                    <a className="text-[11px] px-1.5 text-[#0b5d9b] dark:text-[#6cb6ff] hover:underline" href={chatHref} data-testid={`automation-chat-${item.id}`}>Chat</a>
                )}
                {todoItemId && onOpenTodoItem && (
                    <Button size="sm" variant="ghost" onClick={() => onOpenTodoItem(todoItemId)} data-testid={`automation-open-${item.id}`}>Open</Button>
                )}
                {item.source === 'usage-limit-retry' && (
                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(() => automation.resume(item))}
                        data-testid={`automation-retry-now-${item.id}`}>Retry now</Button>
                )}
                {item.status === 'active' && item.source !== 'usage-limit-retry' && (
                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(() => automation.pause(item))}
                        data-testid={`automation-pause-${item.id}`}>Pause</Button>
                )}
                {item.status === 'paused' && (
                    <Button size="sm" variant="secondary" disabled={busy || resumeNeedsTodo(item)}
                        title={resumeNeedsTodo(item) ? 'This wake is overdue; resume it from its To-do item' : undefined}
                        onClick={() => run(() => automation.resume(item))} data-testid={`automation-resume-${item.id}`}>Resume</Button>
                )}
                {confirmDelete ? (
                    <>
                        <Button size="sm" variant="danger" disabled={busy} onClick={() => run(() => automation.remove(item))}
                            data-testid={`automation-confirm-delete-${item.id}`}>{live ? 'Delete' : 'Clear'}</Button>
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDelete(false)}>Cancel</Button>
                    </>
                ) : (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDelete(true)}
                        aria-label={`${live ? 'Delete' : 'Clear'} ${title}`} data-testid={`automation-delete-${item.id}`}>{live ? 'Delete' : 'Clear'}</Button>
                )}
            </div>
        </li>
    );
}

export function UnifiedAutomationTab({ automation, onOpenTodoItem }: {
    automation: ChatAutomationState;
    /** Opens a Sentinel rule's To-do item; absent outside a Sentinel chat. */
    onOpenTodoItem?: (itemId: string) => void;
}) {
    const [finishedOpen, setFinishedOpen] = useState(false);
    const { groups, loading, error, unavailable } = automation;
    return (
        <div className="h-full overflow-y-auto bg-white dark:bg-[#1e1e1e]" data-testid="automation-tab">
            <div className="flex items-center gap-1.5 px-3 py-2 border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
                <CronIcon className="w-3.5 h-3.5 text-[#6b6b6b] dark:text-[#9ca3af]" />
                <span className="text-[12px] font-semibold text-[#1e1e1e] dark:text-[#cccccc]">Automation</span>
                <span className="text-[11px] text-[#6b6b6b] dark:text-[#9ca3af]">What runs in this chat on its own</span>
                <Button className="ml-auto" size="sm" variant="ghost" onClick={automation.refresh} data-testid="automation-refresh">Refresh</Button>
            </div>
            {unavailable && <p role="status" className="px-3 py-3 text-[12px] text-[#6b6b6b]">Automation is unavailable: the chat's server is not connected.</p>}
            {error && <p role="alert" className="px-3 py-2 text-[11px] text-[#cf222e] dark:text-[#f87171]">{error}</p>}
            {!unavailable && groups.length === 0 && (loading
                ? <p role="status" className="px-3 py-3 text-[12px] text-[#6b6b6b]">Loading automation…</p>
                : (
                    <div className="px-3 py-6 text-center text-[12px] text-[#6b6b6b] dark:text-[#9ca3af]" data-testid="automation-empty">
                        <p className="font-medium text-[#1e1e1e] dark:text-[#cccccc]">No automation in this chat yet</p>
                        <p className="mt-1">Ask the agent to check something on a schedule, like “every hour, check the build”.</p>
                        <p className="mt-1">Or turn on Auto-fix CI on one of this chat's pull requests.</p>
                    </div>
                ))}
            {groups.map(({ group, items }) => {
                const folded = group === 'finished' && !finishedOpen;
                return (
                    <section key={group} data-testid={`automation-group-${group}`}>
                        <h3 className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#6b6b6b] bg-[#f8f8f8] dark:bg-[#252525] border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
                            {group === 'finished' ? (
                                <button type="button" aria-expanded={!folded} onClick={() => setFinishedOpen(open => !open)}>
                                    <span aria-hidden="true">{folded ? '▸' : '▾'}</span> {CHAT_AUTOMATION_GROUP_LABELS[group]} ({items.length})
                                </button>
                            ) : `${CHAT_AUTOMATION_GROUP_LABELS[group]} (${items.length})`}
                        </h3>
                        {!folded && (
                            <ul>
                                {items.map(item => <AutomationRow key={item.id} item={item} automation={automation} onOpenTodoItem={onOpenTodoItem} />)}
                            </ul>
                        )}
                    </section>
                );
            })}
        </div>
    );
}
