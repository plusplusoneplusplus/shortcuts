/**
 * chatAutomationModel — the pure rules behind a chat's Automation tab.
 *
 * A chat's automation is everything that can run in it without a new message
 * from the user: its crons, the CI auto-fix monitors armed on its pull
 * requests, and (in a Sentinel chat) the To-do rules that wake it. Each source
 * has its own API; this module folds them into one list of rows, grouped by
 * kind, so the tab, its label and any later trigger kinds share one shape.
 *
 * The tab itself is layered into every chat's view and never stored (see
 * `withChatAutomationTab`), the same way a To-do excursion pins its tab.
 */

import type { CronEntry, Trigger, UsageLimitRetryState } from '@plusplusoneplusplus/coc-client';
import { isDeliveredSentinelOverture } from '@plusplusoneplusplus/coc-client';
import { browserOpenInput } from './unifiedBrowserTabs';
import { openTab, unifiedTabId, type OpenUnifiedTabInput, type UnifiedPanelState } from './unifiedPanelTabsModel';

/** The chat an Automation tab reads: its owning workspace and process. */
export interface ChatAutomationOwner {
    /** The chat's parent workspace on its owning server (a repo or repo-group member). */
    ownerWorkspaceId: string;
    /** Concrete clone route for that owner; `null` pins page origin. */
    ownerRoutingRef?: string | null;
    /** The chat's process id: what crons and triggers are keyed to. */
    processId: string;
    /** Whether the chat is a Sentinel, whose To-do rules also wake it. */
    sentinel: boolean;
}

export type ChatAutomationGroup = 'schedules' | 'pr-watches' | 'sentinel-rules' | 'finished';

export const CHAT_AUTOMATION_GROUP_LABELS: Readonly<Record<ChatAutomationGroup, string>> = {
    schedules: 'Schedules',
    'pr-watches': 'PR watches',
    'sentinel-rules': 'Sentinel rules',
    finished: 'Finished',
};

const GROUP_ORDER: readonly ChatAutomationGroup[] = ['schedules', 'pr-watches', 'sentinel-rules', 'finished'];

export type ChatAutomationStatus = 'active' | 'paused' | 'finished';

/** One row of the tab, whatever its source. */
export type ChatAutomationItem =
    | { source: 'cron'; id: string; group: ChatAutomationGroup; status: ChatAutomationStatus; cron: CronEntry }
    | { source: 'trigger'; id: string; group: ChatAutomationGroup; status: ChatAutomationStatus; trigger: Trigger }
    | { source: 'usage-limit-retry'; id: string; group: ChatAutomationGroup; status: ChatAutomationStatus; retry: UsageLimitRetryState };

export interface ChatAutomationSummary {
    /** Rows that can still run: active or paused. */
    live: number;
    active: number;
    paused: number;
}

function cronStatus(cron: CronEntry): ChatAutomationStatus {
    if (cron.status === 'active') return 'active';
    if (cron.status === 'paused') return 'paused';
    return 'finished';
}

function triggerStatus(trigger: Trigger): ChatAutomationStatus {
    if (trigger.outcome || trigger.status === 'disarmed' || trigger.status === 'expired') return 'finished';
    return trigger.status === 'paused' ? 'paused' : 'active';
}

/** Whether a Sentinel-bound rule belongs in the list (delegated PR repairs and delivered wakes do not). */
function isListedSentinelRule(trigger: Trigger): boolean {
    return trigger.binding?.kind === 'sentinel-todo' && !trigger.binding.delegatedPr && !isDeliveredSentinelOverture(trigger)
        && (trigger.event.monitor === 'pr-merged' || trigger.event.type === 'date-time');
}

const STATUS_RANK: Readonly<Record<ChatAutomationStatus, number>> = { active: 0, paused: 1, finished: 2 };

function createdAtOf(item: ChatAutomationItem): string {
    if (item.source === 'cron') return item.cron.createdAt;
    if (item.source === 'trigger') return item.trigger.createdAt;
    return item.retry.failedAt;
}

/**
 * The chat's rows, grouped in display order. Only rows for `processId` (and,
 * for triggers, `ownerWorkspaceId`) are kept; anything that can no longer run
 * moves to Finished. Inside a group, live rows come first, newest first.
 */
export function buildChatAutomation(input: {
    owner: Pick<ChatAutomationOwner, 'ownerWorkspaceId' | 'processId'>;
    crons: readonly CronEntry[];
    triggers: readonly Trigger[];
    sentinelRules: readonly Trigger[];
    /** The chat's pending usage-limit auto-retry, from its metadata. */
    usageLimitRetry?: UsageLimitRetryState | null;
}): { group: ChatAutomationGroup; items: ChatAutomationItem[] }[] {
    const { owner } = input;
    const items: ChatAutomationItem[] = [];
    for (const cron of input.crons) {
        if (cron.processId !== owner.processId) continue;
        const status = cronStatus(cron);
        items.push({ source: 'cron', id: `cron:${cron.id}`, group: status === 'finished' ? 'finished' : 'schedules', status, cron });
    }
    if (input.usageLimitRetry) {
        const retry = input.usageLimitRetry;
        items.push({ source: 'usage-limit-retry', id: `usage-limit-retry:${retry.wakeupId}`, group: 'schedules', status: 'active', retry });
    }
    const seen = new Set<string>();
    for (const trigger of [...input.triggers, ...input.sentinelRules]) {
        if (trigger.processId !== owner.processId || trigger.workspaceId !== owner.ownerWorkspaceId || seen.has(trigger.id)) continue;
        const item = triggerAutomationItem(trigger);
        if (!item) continue;
        seen.add(trigger.id);
        items.push(item);
    }
    return groupAutomationItems(items);
}

/**
 * A trigger's row, or null when it is not listed: CI auto-fix monitors (not
 * bound to a chat's To-do) and Sentinel rules. Anything that can no longer run
 * moves to Finished.
 */
export function triggerAutomationItem(trigger: Trigger): ChatAutomationItem | null {
    const group: ChatAutomationGroup | null = trigger.binding
        ? (isListedSentinelRule(trigger) ? 'sentinel-rules' : null)
        : (trigger.event.monitor === 'ci-failure' ? 'pr-watches' : null);
    if (group === null) return null;
    const status = triggerStatus(trigger);
    return { source: 'trigger', id: `trigger:${trigger.id}`, group: status === 'finished' ? 'finished' : group, status, trigger };
}

/** A repo's system watchers: every chat's CI auto-fix monitors and Sentinel rules, grouped. */
export function buildWorkspaceWatchers(triggers: readonly Trigger[]): { group: ChatAutomationGroup; items: ChatAutomationItem[] }[] {
    const seen = new Set<string>();
    const items: ChatAutomationItem[] = [];
    for (const trigger of triggers) {
        if (seen.has(trigger.id)) continue;
        const item = triggerAutomationItem(trigger);
        if (!item) continue;
        seen.add(trigger.id);
        items.push(item);
    }
    return groupAutomationItems(items);
}

function groupAutomationItems(items: ChatAutomationItem[]): { group: ChatAutomationGroup; items: ChatAutomationItem[] }[] {
    return GROUP_ORDER
        .map(group => ({
            group,
            items: items.filter(item => item.group === group).sort((a, b) =>
                STATUS_RANK[a.status] - STATUS_RANK[b.status] || createdAtOf(b).localeCompare(createdAtOf(a))),
        }))
        .filter(entry => entry.items.length > 0);
}

export function summarizeChatAutomation(groups: readonly { items: readonly ChatAutomationItem[] }[]): ChatAutomationSummary {
    let active = 0;
    let paused = 0;
    for (const { items } of groups) {
        for (const item of items) {
            if (item.status === 'active') active++;
            else if (item.status === 'paused') paused++;
        }
    }
    return { live: active + paused, active, paused };
}

/** The strip label: "Automation", with the count of rows that can still run. */
export function chatAutomationTabLabel(summary: ChatAutomationSummary | null): string {
    return summary && summary.live > 0 ? `Automation · ${summary.live}` : 'Automation';
}

/** Interval text for a cron, e.g. "every 30m". */
export function formatCronInterval(ms: number): string {
    if (ms < 60_000) return `every ${Math.round(ms / 1000)}s`;
    if (ms < 3_600_000) return `every ${Math.round(ms / 60_000)}m`;
    const hours = ms / 3_600_000;
    if (hours < 24) return `every ${Number.isInteger(hours) ? hours : hours.toFixed(1)}h`;
    const days = hours / 24;
    return `every ${Number.isInteger(days) ? days : days.toFixed(1)}d`;
}

// ---------------------------------------------------------------------------
// The layered tab
// ---------------------------------------------------------------------------

/** Fixed resource id, so the tab keeps one id per chat and owner on every read. */
const AUTOMATION_RESOURCE_PREFIX = 'coc-automation:';

/** The tab a chat's Automation page shows in. Never stored. */
export function chatAutomationTabInput(owner: ChatAutomationOwner, chatId: string, label = 'Automation'): OpenUnifiedTabInput {
    return {
        ...browserOpenInput({
            ownerWorkspaceId: owner.ownerWorkspaceId,
            ...(owner.ownerRoutingRef === undefined ? {} : { ownerRoutingRef: owner.ownerRoutingRef }),
            chatId,
            browserChatId: chatId,
        }, 'coc://automation'),
        resourceId: `${AUTOMATION_RESOURCE_PREFIX}${encodeURIComponent(owner.processId)}`,
        label,
    };
}

/** Id of a chat's Automation tab. */
export function chatAutomationTabId(owner: ChatAutomationOwner | null, chatId: string | null): string | null {
    if (owner === null || chatId === null) return null;
    return unifiedTabId(chatAutomationTabInput(owner, chatId));
}

/** Whether a tab id is an Automation tab (any chat). */
export function isChatAutomationTabId(id: string): boolean {
    return id.includes(AUTOMATION_RESOURCE_PREFIX);
}

/**
 * The read state with the chat's Automation tab layered in. Stored
 * selections are kept as they are, so the tab is active only when the chat's
 * remembered selection names it, or when it is the only tab; nothing is persisted.
 */
export function withChatAutomationTab(
    state: UnifiedPanelState,
    owner: ChatAutomationOwner | null,
    chatId: string | null,
    label?: string,
): UnifiedPanelState {
    if (owner === null || chatId === null) return state;
    return { ...openTab(state, chatAutomationTabInput(owner, chatId, label)), activeByScope: state.activeByScope };
}
