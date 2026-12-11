/** @vitest-environment jsdom */
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { CronEntry, Trigger } from '@plusplusoneplusplus/coc-client';

const { client, events } = vi.hoisted(() => {
    const events = new Set<(message: unknown) => void>();
    return {
        events,
        client: {
            crons: { list: vi.fn(), pause: vi.fn(), resume: vi.fn(), delete: vi.fn() },
            triggers: {
                list: vi.fn(), pause: vi.fn(), resume: vi.fn(), delete: vi.fn(),
                listSentinelTodo: vi.fn(), pauseSentinelTodo: vi.fn(), resumeSentinelTodo: vi.fn(), removeSentinelTodo: vi.fn(),
            },
            sentinelTodos: { get: vi.fn(async () => ({ revision: 1, items: [] })) },
            processes: { get: vi.fn(), retryUsageLimitNow: vi.fn(), cancelUsageLimitRetry: vi.fn() },
            canvases: { list: async () => [] },
            events: { connect: ({ onMessage }: { onMessage: (message: unknown) => void }) => {
                events.add(onMessage);
                return { close: () => events.delete(onMessage) };
            } },
        },
    };
});
vi.mock('../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => client,
    getCocClientFor: () => client,
}));
vi.mock('../../../src/react/features/terminal/TerminalView', () => ({ TerminalView: () => <div>Terminal content</div> }));
vi.mock('../../../src/react/features/notes/NotesView', () => ({ NotesView: () => <div>Notes content</div> }));
vi.mock('../../../src/react/features/repo-detail/explorer/ExplorerPanel', () => ({ ExplorerPanel: () => <div>Explorer content</div> }));
vi.mock('../../../src/react/features/repo-detail/explorer/ContentSearchPanel', () => ({ ContentSearchPanel: () => <div>Search content</div> }));
vi.mock('../../../src/react/features/repo-detail/explorer/PreviewPane', () => ({ PreviewPane: () => <div>File content</div> }));

import { UnifiedRightPanel } from '../../../src/react/features/repo-detail/unified-right-panel/UnifiedRightPanel';
import { clearUnifiedPanelState, readUnifiedPanelState, writeUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { EMPTY_UNIFIED_PANEL, openTab } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';
import { clearUnifiedTreeState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTree';
import { chatAutomationTabId } from '../../../src/react/features/repo-detail/unified-right-panel/chatAutomationModel';
import { clearChatAutomationChats, publishChatAutomationChat } from '../../../src/react/features/repo-detail/unified-right-panel/chatAutomationChats';
import { clearSentinelTodoChats, publishSentinelTodoChat } from '../../../src/react/features/repo-detail/unified-right-panel/sentinelTodoChats';
import { applyRuntimeConfigPatch } from '../../../src/react/utils/config';
import type { WorkspaceDockController } from '../../../src/react/features/repo-detail/useWorkspaceDock';
import { workspaceDockOpenStorageKey } from '../../../src/react/features/repo-detail/WorkspaceDockToggle';

const WS = 'ws-auto';
const CHAT = 'chat-1';
const OWNER = { ownerWorkspaceId: WS, processId: CHAT, sentinel: false };
const AUTOMATION_ID = chatAutomationTabId({ ...OWNER, ownerRoutingRef: null }, CHAT)!;

function cron(overrides: Partial<CronEntry> = {}): CronEntry {
    return { id: 'c1', processId: CHAT, description: 'Check the build', intervalMs: 3_600_000, status: 'active',
        createdAt: '2026-12-10T00:00:00Z', lastTickAt: null, nextTickAt: null, tickCount: 3, consecutiveFailures: 0,
        expiresAt: '2026-12-20T00:00:00Z', pausedReason: null, prompt: 'Check the build', model: null, ...overrides };
}
function ciWatch(overrides: Partial<Trigger> = {}): Trigger {
    return { id: 't1', workspaceId: WS, processId: CHAT, status: 'active',
        event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'o', prId: '42', pollIntervalMs: 120_000, lastSeenChecks: {} },
        action: { type: 'send-message', processId: CHAT, prompt: 'fix', mode: 'autopilot' },
        inFlight: false, createdAt: '2026-12-10T01:00:00Z', expiresAt: null, lastTickAt: null, nextTickAt: null, revision: 1,
        ...overrides } as Trigger;
}
function dock(overrides: Partial<WorkspaceDockController> = {}): WorkspaceDockController {
    return { isOpen: true, mode: 'explorer', target: WS, targets: [], width: 900, maxWidth: 1200,
        isDragging: false, toggleOpen: vi.fn(), selectMode: vi.fn(), setTarget: vi.fn(() => true),
        handleMouseDown: vi.fn(), handleTouchStart: vi.fn(), ...overrides };
}
function panel(chatId = CHAT) {
    return <UnifiedRightPanel workspaceId={WS} chatId={chatId} dock={dock()} />;
}
function tab() { return screen.getByTestId(`unified-panel-tab-${AUTOMATION_ID}`); }

beforeEach(() => {
    localStorage.clear();
    clearUnifiedPanelState();
    clearUnifiedTreeState();
    clearChatAutomationChats();
    clearSentinelTodoChats();
    events.clear();
    applyRuntimeConfigPatch({ cronEnabled: true, sessionContextAttachmentsEnabled: false });
    client.crons.list.mockReset().mockResolvedValue([cron(), cron({ id: 'other', processId: 'another-chat' })]);
    client.triggers.list.mockReset().mockResolvedValue([ciWatch()]);
    client.triggers.listSentinelTodo.mockReset().mockResolvedValue([]);
    client.processes.get.mockReset().mockResolvedValue({ process: { id: CHAT, metadata: { type: 'chat' } } });
    client.processes.retryUsageLimitNow.mockReset().mockResolvedValue({ ok: true });
    client.processes.cancelUsageLimitRetry.mockReset().mockResolvedValue({ ok: true });
    for (const fn of [client.crons.pause, client.crons.resume, client.crons.delete, client.triggers.pause, client.triggers.delete]) {
        fn.mockReset().mockResolvedValue({});
    }
    publishChatAutomationChat(WS, CHAT, OWNER);
});
afterEach(() => { cleanup(); clearUnifiedPanelState(); clearUnifiedTreeState(); clearChatAutomationChats(); clearSentinelTodoChats(); });

describe('Automation tab', () => {
    it('is in every published chat, counts what can still run, and cannot be closed', async () => {
        render(panel());
        await waitFor(() => expect(tab()).toHaveTextContent('Automation · 2'));
        expect(screen.queryByTestId(`unified-panel-tab-close-${AUTOMATION_ID}`)).toBeNull();
        expect(tab()).toHaveAttribute('draggable', 'false');
        // Never stored: the layout on disk holds no tab for it.
        expect(JSON.stringify(readUnifiedPanelState(WS))).not.toContain('coc-automation');
    });

    it('lists a pending usage-limit retry with Retry now and Delete', async () => {
        const user = userEvent.setup();
        const firesAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
        client.processes.get.mockResolvedValue({ process: { id: CHAT, metadata: { type: 'chat', usageLimitRetry: {
            provider: 'claude', failedAt: '2026-12-11T12:00:00Z', firesAt, resetSource: 'quota', attempt: 1, wakeupId: 'usage-retry_1',
        } } } });
        render(panel());
        await waitFor(() => expect(tab()).toHaveTextContent('Automation · 3'));
        await user.click(tab());
        const page = await screen.findByTestId('automation-tab');
        const row = within(page).getByTestId('automation-item-usage-limit-retry:usage-retry_1');
        expect(row).toHaveTextContent('Retry after the Claude usage limit resets');
        expect(within(row).queryByText('Pause')).toBeNull();

        await user.click(within(row).getByTestId('automation-retry-now-usage-limit-retry:usage-retry_1'));
        expect(client.processes.retryUsageLimitNow).toHaveBeenCalledWith(CHAT);

        await user.click(within(page).getByTestId('automation-delete-usage-limit-retry:usage-retry_1'));
        await user.click(within(page).getByTestId('automation-confirm-delete-usage-limit-retry:usage-retry_1'));
        expect(client.processes.cancelUsageLimitRetry).toHaveBeenCalledWith(CHAT);
    });

    it('does not appear for a chat that published nothing', () => {
        render(panel('unknown-chat'));
        expect(screen.queryByTestId(`unified-panel-tab-${AUTOMATION_ID}`)).toBeNull();
    });

    it('does not open the dock by itself on a chat with no other tabs', async () => {
        render(panel());
        await screen.findByTestId(`unified-panel-tab-${AUTOMATION_ID}`);
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).not.toBe('1');
    });

    it('still opens the dock for a chat with its own tabs', async () => {
        writeUnifiedPanelState(WS, openTab(EMPTY_UNIFIED_PANEL, {
            kind: 'file', ownerWorkspaceId: WS, ownerRoutingRef: null, chatId: CHAT, resourceId: 'a.ts', label: 'a.ts',
        }));
        render(panel());
        await screen.findByTestId(`unified-panel-tab-${AUTOMATION_ID}`);
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).toBe('1');
    });

    it('lists the chat\'s schedules and PR watches, and pauses and deletes them', async () => {
        const user = userEvent.setup();
        render(panel());
        await waitFor(() => expect(tab()).toHaveTextContent('Automation · 2'));
        await user.click(tab());
        const page = await screen.findByTestId('automation-tab');
        expect(within(page).getByTestId('automation-group-schedules')).toHaveTextContent('Check the build');
        expect(within(page).getByTestId('automation-group-schedules')).toHaveTextContent('every 1h');
        expect(within(page).getByTestId('automation-group-pr-watches')).toHaveTextContent('Auto-fix CI on PR #42');
        expect(within(page).queryByText(/other/)).toBeNull();

        await user.click(within(page).getByTestId('automation-pause-cron:c1'));
        expect(client.crons.pause).toHaveBeenCalledWith(WS, 'c1');

        await user.click(within(page).getByTestId('automation-delete-trigger:t1'));
        expect(client.triggers.delete).not.toHaveBeenCalled();
        await user.click(within(page).getByTestId('automation-confirm-delete-trigger:t1'));
        expect(client.triggers.delete).toHaveBeenCalledWith(WS, 't1');
    });

    it('refreshes from the chat\'s automation events', async () => {
        render(panel());
        await waitFor(() => expect(tab()).toHaveTextContent('Automation · 2'));
        client.crons.list.mockResolvedValue([]);
        client.triggers.list.mockResolvedValue([]);
        act(() => events.forEach(onMessage => onMessage({ type: 'cron-cancelled', cronId: 'c1', processId: CHAT, workspaceId: WS })));
        await waitFor(() => expect(tab()).toHaveTextContent(/^Automation$/));
    });

    it('shows the empty state', async () => {
        client.crons.list.mockResolvedValue([]);
        client.triggers.list.mockResolvedValue([]);
        const user = userEvent.setup();
        render(panel());
        await user.click(await screen.findByTestId(`unified-panel-tab-${AUTOMATION_ID}`));
        expect(await screen.findByTestId('automation-empty')).toHaveTextContent('No automation in this chat yet');
    });

    it('reads Sentinel rules for a Sentinel chat', async () => {
        clearChatAutomationChats();
        publishChatAutomationChat(WS, CHAT, { ...OWNER, sentinel: true });
        publishSentinelTodoChat(WS, CHAT, { ownerWorkspaceId: WS, processId: CHAT });
        client.triggers.listSentinelTodo.mockResolvedValue([ciWatch({
            id: 'r1', event: { type: 'date-time', firesAt: '2099-01-01T00:00:00Z', timeZone: 'UTC' },
            binding: { kind: 'sentinel-todo', itemId: 'i1', armedBy: 'user', armedAt: '2026-12-10T00:00:00Z' },
        } as Partial<Trigger>)]);
        const user = userEvent.setup();
        render(panel());
        await waitFor(() => expect(tab()).toHaveTextContent('Automation · 3'));
        expect(client.triggers.listSentinelTodo).toHaveBeenCalledWith(WS, CHAT);
        await user.click(tab());
        expect(await screen.findByTestId('automation-group-sentinel-rules')).toHaveTextContent('Wake at');
        expect(screen.getByTestId('automation-open-trigger:r1')).toBeInTheDocument();
    });
});
