/**
 * UnifiedAutomationTab — the `coc://automation` page: everything that can run in this chat on its own (crons,
 * usage-limit retry, CI auto-fix monitors), with Pause/Resume and Delete. Data comes from the panel's
 * `useChatAutomation`, so the tab label and the page agree.
 */
import React, { useState } from 'react';
import { Button } from '../../../ui/Button';
import { cn } from '../../../ui/cn';
import { formatRelativeTime } from '../../../utils/format';
import { CronIcon } from '../../chat/icons/CronIcon';
import { getProviderLabel, type ChatProvider } from '../../chat/ProviderBadge';
import {
    CHAT_AUTOMATION_GROUP_LABELS,
    formatCronInterval,
    type ChatAutomationItem,
} from './chatAutomationModel';
import type { ChatAutomationState } from './useChatAutomation';
import { tr } from '../../../../i18n';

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
    if (trigger.outcome === 'closed-unmerged') return tr('repoDetail.closedNotMerged');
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
                cron.status === 'active' && cron.nextTickAt && tr('repoDetail.nextNextTickAt', { nextTickAt: formatRelativeTime(cron.nextTickAt) }),
                cron.lastTickAt ? tr('repoDetail.lastLastTickAt', { lastTickAt: formatRelativeTime(cron.lastTickAt) }) : tr('repoDetail.notRunYet'),
                tr('repoDetail.countRuns', { count: cron.tickCount }),
            ]),
            ...(cron.pausedReason ? { note: cron.pausedReason } : {}),
        };
    }
    if (item.source === 'usage-limit-retry') {
        const { retry } = item;
        return {
            title: tr('repoDetail.retryAfterTheProviderUsageLimit', { provider: getProviderLabel(retry.provider as ChatProvider) }),
            meta: joinMeta([
                tr('repoDetail.firesFiresAt', { firesAt: formatRelativeTime(retry.firesAt) }),
                retry.resetSource === 'backoff' ? tr('repoDetail.resetTimeUnknownCheckingAgain') : null,
                retry.attempt > 1 && tr('repoDetail.attemptAttempt', { attempt: retry.attempt }),
            ]),
        };
    }
    const { trigger } = item;
    const event = trigger.event;
    if (event.monitor !== 'ci-failure') return { title: tr('repoDetail.watcher'), meta: '' };
    const attempts = event.attemptCount ?? 0;
    return {
        title: event.repairScope === 'ci-and-conflicts' ? tr('repoDetail.autoFixCiAndConflictsOn', { prId: event.prId }) : tr('repoDetail.autoFixCiOnPrPrId', { prId: event.prId }),
        meta: joinMeta([
            tr('repoDetail.checksEveryValueM', { value: Math.max(1, Math.round(event.pollIntervalMs / 60_000)) }),
            attempts > 0 && tr('repoDetail.countFixesOnThisCommit', { count: attempts }),
            trigger.lastTickAt && tr('repoDetail.checkedLastTickAt', { lastTickAt: formatRelativeTime(trigger.lastTickAt) }),
            trigger.status === 'active' && trigger.nextTickAt && tr('repoDetail.nextNextTickAt', { nextTickAt: formatRelativeTime(trigger.nextTickAt) }),
        ]),
        ...(event.conflictBlocked ? { note: event.conflictBlocked } : event.repairStatus ? { note: event.repairStatus } : {}),
    };
}

/** Row actions; the chat tab and the repo's system watchers both provide them. */
export type AutomationRowActions = Pick<ChatAutomationState, 'pause' | 'resume' | 'remove'>;

export function AutomationRow({ item, automation, chatHref }: {
    item: ChatAutomationItem;
    automation: AutomationRowActions;
    /** Link to the chat the row wakes, shown in repo-wide lists. */
    chatHref?: string;
}) {
    const [busy, setBusy] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const { title, fullTitle, meta, href, note } = describe(item);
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
                        ? <a className="truncate text-[12px] text-[#4a3bcc] dark:text-[#8577f5] hover:underline" href={href} target="_blank" rel="noopener noreferrer" title={fullTitle ?? title}>{title}</a>
                        : <span className="truncate text-[12px] text-[#1e1e1e] dark:text-[#cccccc]" title={fullTitle ?? title}>{title}</span>}
                </div>
                <div className="mt-0.5 text-[10px] text-[#6b6b6b] dark:text-[#9ca3af]">{meta}</div>
                {note && <div className="mt-0.5 text-[10px] text-[#8a5a00] dark:text-[#fbbf24] break-words">{note}</div>}
            </div>
            <div className="flex flex-shrink-0 items-center gap-1">
                {chatHref && (
                    <a className="text-[11px] px-1.5 text-[#4a3bcc] dark:text-[#8577f5] hover:underline" href={chatHref} data-testid={`automation-chat-${item.id}`}>{tr('common.chat')}</a>
                )}
                {item.source === 'usage-limit-retry' && (
                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(() => automation.resume(item))}
                        data-testid={`automation-retry-now-${item.id}`}>{tr('repoDetail.retryNow')}</Button>
                )}
                {item.status === 'active' && item.source !== 'usage-limit-retry' && (
                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(() => automation.pause(item))}
                        data-testid={`automation-pause-${item.id}`}>{tr('repoDetail.pause')}</Button>
                )}
                {item.status === 'paused' && (
                    <Button size="sm" variant="secondary" disabled={busy}
                        onClick={() => run(() => automation.resume(item))} data-testid={`automation-resume-${item.id}`}>{tr('repoDetail.resume')}</Button>
                )}
                {confirmDelete ? (
                    <>
                        <Button size="sm" variant="danger" disabled={busy} onClick={() => run(() => automation.remove(item))}
                            data-testid={`automation-confirm-delete-${item.id}`}>{live ? tr('common.delete') : tr('common.clear')}</Button>
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDelete(false)}>{tr('common.cancel')}</Button>
                    </>
                ) : (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDelete(true)}
                        aria-label={`${live ? tr('common.delete') : tr('common.clear')} ${title}`} data-testid={`automation-delete-${item.id}`}>{live ? tr('common.delete') : tr('common.clear')}</Button>
                )}
            </div>
        </li>
    );
}

export function UnifiedAutomationTab({ automation }: {
    automation: ChatAutomationState;
}) {
    const [finishedOpen, setFinishedOpen] = useState(false);
    const { groups, loading, error, unavailable } = automation;
    return (
        <div className="h-full overflow-y-auto bg-white dark:bg-[#1e1e1e]" data-testid="automation-tab">
            <div className="flex items-center gap-1.5 px-3 py-2 border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
                <CronIcon className="w-3.5 h-3.5 text-[#6b6b6b] dark:text-[#9ca3af]" />
                <span className="text-[12px] font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{tr('repoDetail.automation')}</span>
                <span className="text-[11px] text-[#6b6b6b] dark:text-[#9ca3af]">{tr('repoDetail.whatRunsInThisChatOn')}</span>
                <Button className="ml-auto" size="sm" variant="ghost" onClick={automation.refresh} data-testid="automation-refresh">{tr('common.refresh')}</Button>
            </div>
            {unavailable && <p role="status" className="px-3 py-3 text-[12px] text-[#6b6b6b]">{tr('repoDetail.automationIsUnavailableTheChatsServer')}</p>}
            {error && <p role="alert" className="px-3 py-2 text-[11px] text-[#cf222e] dark:text-[#f87171]">{error}</p>}
            {!unavailable && groups.length === 0 && (loading
                ? <p role="status" className="px-3 py-3 text-[12px] text-[#6b6b6b]">{tr('repoDetail.loadingAutomation')}</p>
                : (
                    <div className="px-3 py-6 text-center text-[12px] text-[#6b6b6b] dark:text-[#9ca3af]" data-testid="automation-empty">
                        <p className="font-medium text-[#1e1e1e] dark:text-[#cccccc]">{tr('repoDetail.noAutomationInThisChatYet')}</p>
                        <p className="mt-1">{tr('repoDetail.askTheAgentToCheckSomething')}</p>
                        <p className="mt-1">{tr('repoDetail.orTurnOnAutoFixCi')}</p>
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
                                {items.map(item => <AutomationRow key={item.id} item={item} automation={automation} />)}
                            </ul>
                        )}
                    </section>
                );
            })}
        </div>
    );
}
