import { describe, expect, it } from 'vitest';
import type { CronEntry, Trigger } from '@plusplusoneplusplus/coc-client';
import {
    buildChatAutomation,
    buildWorkspaceWatchers,
    chatAutomationTabId,
    chatAutomationTabLabel,
    formatCronInterval,
    isChatAutomationTabId,
    summarizeChatAutomation,
    withChatAutomationTab,
} from '../../../src/react/features/repo-detail/unified-right-panel/chatAutomationModel';
import { EMPTY_UNIFIED_PANEL, activeTabId, openTab, visibleTabs } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';
import { sentinelTodoTabInput, shouldAutoOpenSentinelTodoTab } from '../../../src/react/features/repo-detail/unified-right-panel/sentinelTodoPanelModel';

const owner = { ownerWorkspaceId: 'ws', processId: 'p1' };
const cron = (id: string, status: CronEntry['status'], processId = 'p1', createdAt = '2026-12-10T00:00:00Z') => ({
    id, processId, status, createdAt, description: id, intervalMs: 60_000, lastTickAt: null, nextTickAt: null, tickCount: 0,
    consecutiveFailures: 0, expiresAt: '2026-12-20T00:00:00Z', pausedReason: null, prompt: id, model: null,
}) as CronEntry;
const trigger = (id: string, overrides: Partial<Trigger> = {}) => ({
    id, workspaceId: 'ws', processId: 'p1', status: 'active',
    event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'o', prId: '1', pollIntervalMs: 60_000, lastSeenChecks: {} },
    action: { type: 'send-message', processId: 'p1', prompt: '', mode: 'autopilot' },
    inFlight: false, createdAt: '2026-12-10T00:00:00Z', expiresAt: null, lastTickAt: null, nextTickAt: null, revision: 1, ...overrides,
}) as Trigger;
const binding = { kind: 'sentinel-todo' as const, itemId: 'i', armedBy: 'user' as const, armedAt: '2026-12-10T00:00:00Z' };

describe('buildChatAutomation', () => {
    it('keeps only this chat\'s rows and groups them by kind, finished last', () => {
        const groups = buildChatAutomation({
            owner,
            crons: [cron('a', 'active'), cron('b', 'cancelled'), cron('x', 'active', 'other')],
            triggers: [trigger('t1'), trigger('t2', { status: 'disarmed' }), trigger('t3', { workspaceId: 'elsewhere' }), trigger('bound', { binding })],
            sentinelRules: [trigger('r1', { binding, event: { type: 'date-time', firesAt: '2099-01-01T00:00:00Z', timeZone: 'UTC' } })],
        });
        expect(groups.map(g => [g.group, g.items.map(i => i.id)])).toEqual([
            ['schedules', ['cron:a']],
            ['pr-watches', ['trigger:t1']],
            ['sentinel-rules', ['trigger:r1']],
            ['finished', ['cron:b', 'trigger:t2']],
        ]);
    });

    it('lists a pending usage-limit retry under Schedules', () => {
        const retry = { provider: 'claude', failedAt: '2026-12-11T12:00:00Z', firesAt: '2026-12-11T15:01:00Z',
            resetsAt: '2026-12-11T15:00:00Z', resetSource: 'quota' as const, attempt: 1, wakeupId: 'usage-retry_1' };
        const groups = buildChatAutomation({ owner, crons: [], triggers: [], sentinelRules: [], usageLimitRetry: retry });
        expect(groups).toEqual([{ group: 'schedules', items: [{ source: 'usage-limit-retry', id: 'usage-limit-retry:usage-retry_1', group: 'schedules', status: 'active', retry }] }]);
        expect(summarizeChatAutomation(groups).live).toBe(1);
    });

    it('drops delivered and delegated Sentinel rules', () => {
        const groups = buildChatAutomation({
            owner, crons: [], triggers: [],
            sentinelRules: [
                trigger('delivered', { binding, outcome: 'fired', delivery: { deliveryId: 'd', firedAt: 'x', state: 'delivered' } as Trigger['delivery'],
                    event: { type: 'date-time', firesAt: '2026-01-01T00:00:00Z', timeZone: 'UTC' } }),
                trigger('delegated', { binding: { ...binding, delegatedPr: { jobId: 'j', receiptId: 'r' } },
                    event: { type: 'date-time', firesAt: '2026-01-01T00:00:00Z', timeZone: 'UTC' } }),
            ],
        });
        expect(groups).toEqual([]);
    });

    it('puts live rows first and newest first inside a group', () => {
        const groups = buildChatAutomation({
            owner, triggers: [], sentinelRules: [],
            crons: [cron('old', 'active', 'p1', '2026-12-01T00:00:00Z'), cron('paused', 'paused', 'p1', '2026-12-11T00:00:00Z'), cron('new', 'active', 'p1', '2026-12-05T00:00:00Z')],
        });
        expect(groups[0].items.map(i => i.id)).toEqual(['cron:new', 'cron:old', 'cron:paused']);
        expect(summarizeChatAutomation(groups)).toEqual({ live: 3, active: 2, paused: 1 });
    });
});

describe('labels', () => {
    it('counts what can still run', () => {
        expect(chatAutomationTabLabel(null)).toBe('Automation');
        expect(chatAutomationTabLabel({ live: 0, active: 0, paused: 0 })).toBe('Automation');
        expect(chatAutomationTabLabel({ live: 2, active: 1, paused: 1 })).toBe('Automation · 2');
    });

    it('formats intervals', () => {
        expect(formatCronInterval(30_000)).toBe('every 30s');
        expect(formatCronInterval(1_800_000)).toBe('every 30m');
        expect(formatCronInterval(5_400_000)).toBe('every 1.5h');
        expect(formatCronInterval(86_400_000)).toBe('every 1d');
    });
});

describe('the layered tab', () => {
    const tabOwner = { ...owner, ownerRoutingRef: null, sentinel: false };

    it('adds one unstored tab to the chat view without selecting it over the chat\'s own', () => {
        const file = { kind: 'file' as const, ownerWorkspaceId: 'ws', ownerRoutingRef: null, chatId: 'c', resourceId: 'a.ts', label: 'a.ts' };
        const stored = openTab(EMPTY_UNIFIED_PANEL, file);
        const layered = withChatAutomationTab(stored, tabOwner, 'c', 'Automation · 1');
        const id = chatAutomationTabId(tabOwner, 'c')!;
        expect(isChatAutomationTabId(id)).toBe(true);
        expect(visibleTabs(layered, 'c').map(t => t.label)).toEqual(['Automation · 1', 'a.ts']);
        expect(activeTabId(layered, 'c')).not.toBe(id);
        expect(withChatAutomationTab(stored, null, 'c')).toBe(stored);
    });

    it('does not stop a Sentinel\'s To-do from opening on its first write', () => {
        const layered = withChatAutomationTab(EMPTY_UNIFIED_PANEL, tabOwner, 'c');
        const todo = sentinelTodoTabInput({ ownerWorkspaceId: 'ws', processId: 'p1' }, 'c');
        expect(shouldAutoOpenSentinelTodoTab(layered, 'c', todo, { workspaceId: 'ws', processId: 'p1', ledgerRevision: 1 })).toBe(true);
    });
});

describe('buildWorkspaceWatchers', () => {
    it('lists every chat\'s CI auto-fix monitors and Sentinel rules, finished last', () => {
        const wake = { type: 'date-time' as const, firesAt: '2099-01-01T00:00:00Z', timeZone: 'UTC' };
        const groups = buildWorkspaceWatchers([
            trigger('t1'),
            trigger('t2', { processId: 'p2' }),
            trigger('done', { status: 'expired' }),
            trigger('r1', { binding, processId: 'p3', event: wake }),
            trigger('r1', { binding, processId: 'p3', event: wake }),
            trigger('bound-ci', { binding }),
            trigger('delivered', { binding, outcome: 'fired', delivery: { deliveryId: 'd', firedAt: 'x', state: 'delivered' } as Trigger['delivery'], event: wake }),
        ]);
        expect(groups.map(g => [g.group, g.items.map(i => i.id).sort()])).toEqual([
            ['pr-watches', ['trigger:t1', 'trigger:t2']],
            ['sentinel-rules', ['trigger:r1']],
            ['finished', ['trigger:done']],
        ]);
    });

    it('is empty without watchers', () => {
        expect(buildWorkspaceWatchers([])).toEqual([]);
    });
});
