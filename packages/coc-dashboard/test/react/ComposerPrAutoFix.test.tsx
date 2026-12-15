/**
 * @vitest-environment jsdom
 *
 * Component tests for the composer CI auto-fix controls (AC-05): the "Auto-fix
 * CI" toggle + "Fix now" button in the failed-checks popover, and the "Auto-fix
 * on" badge on the chip. Driven through the connected {@link ChatComposerPrChips}
 * so the trigger client wiring (arm/disarm/fix-now) and the feature-flag /
 * unresolved-context gating are exercised end-to-end.
 *
 * All trigger + message calls must route through the workspace-scoped client
 * ({@link getCocClientForWorkspace}) so remote-clone conversations arm + fix on
 * their owning server (AC-06) — the test asserts the workspace-scoped client is
 * the one used.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

const mocks = vi.hoisted(() => ({
    pullRequests: {
        listChatBindingsForOrigin: vi.fn(),
        createChatBindingForOrigin: vi.fn(),
        deleteChatBindingForOrigin: vi.fn(),
        getForOrigin: vi.fn(),
        getReviewersForOrigin: vi.fn(),
        getChecksForOrigin: vi.fn(),
        setAutoMergeForOrigin: vi.fn(),
    },
    triggers: {
        list: vi.fn(),
        create: vi.fn(),
        delete: vi.fn(),
        repairCi: vi.fn(),
    },
    processes: {
        sendMessage: vi.fn(),
    },
    getCocClientForWorkspace: vi.fn(),
}));

vi.mock('../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ pullRequests: mocks.pullRequests }),
    getSpaCocClientErrorMessage: (err: unknown, fallback: string) =>
        (err instanceof Error && err.message) || fallback,
}));

// A group's members are read from ProjectService; answer from a fixture.
vi.mock('../../src/react/repos/repoGroupService', async (importOriginal) =>
    (await import('../helpers/project-rpc')).repoGroupServiceWith(importOriginal, {
        get: async () => ({ members: [{ workspaceId: 'member', stale: false }] }),
    }));
vi.mock('../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: mocks.getCocClientForWorkspace,
}));

import { applyRuntimeConfigPatch } from '../../src/react/utils/config';

import { ChatComposerPrChips } from '../../src/react/features/chat/conversation/ChatComposerPrChips';
import { usePrAutoFixTrigger } from '../../src/react/features/chat/conversation/usePrAutoFixTrigger';

const GH_URL = 'https://github.com/owner/repo/pull/42';
const GH_REMOTE = 'https://github.com/owner/repo';
const GH_ORIGIN = 'gh_owner_repo';
const ITEM_KEY = `${GH_ORIGIN}:42`;

function turnWithPrCreate(url: string, id = 'tc1', command = 'gh pr create --fill'): ClientConversationTurn {
    return {
        role: 'assistant',
        content: '',
        timeline: [
            {
                type: 'tool-complete',
                timestamp: '2024-01-01T00:00:00Z',
                toolCall: { id, toolName: 'bash', args: { command }, result: `Creating pull request...\n${url}\n`, status: 'completed' },
            },
        ],
    };
}

function activeMonitor(overrides: Record<string, unknown> = {}) {
    return {
        id: 'trg-1',
        workspaceId: 'ws1',
        processId: 'proc-1',
        status: 'active',
        event: { type: 'condition-monitor', monitor: 'ci-failure', originId: GH_ORIGIN, prId: '42', pollIntervalMs: 60000, lastSeenChecks: {} },
        action: { type: 'send-message', processId: 'proc-1', prompt: '', mode: 'autopilot' },
        inFlight: false,
        createdAt: '2024-01-01T00:00:00Z',
        expiresAt: '2024-01-04T00:00:00Z',
        lastTickAt: null,
        nextTickAt: null,
        ...overrides,
    };
}

/** Renders the chips and waits until the failing-checks badge is interactive. */
async function renderWithFailingPr(processId: string | null | undefined) {
    const utils = render(
        <ChatComposerPrChips
            turns={[turnWithPrCreate(GH_URL)]}
            workspaceId="ws1"
            remoteUrl={GH_REMOTE}
            taskId="t1"
            processId={processId}
        />,
    );
    await utils.findByText('Fix the thing');
    // Eager checks fetch resolves to a single failing check → the badge becomes a button.
    const badge = await waitFor(() => {
        const el = utils.getByTestId('composer-pr-chip-checks');
        if (el.getAttribute('data-failing') !== '1') throw new Error('checks not failing yet');
        return el;
    });
    return { ...utils, badge };
}

/** Renders the chips with a single PENDING (non-failing) check and waits for the badge. */
async function renderWithPendingPr(processId: string | null | undefined) {
    mocks.pullRequests.getChecksForOrigin.mockResolvedValue({
        checks: [{ id: 'c1', name: 'build', status: 'pending', detailsUrl: 'https://ci.example/c1' }],
    });
    const utils = render(
        <ChatComposerPrChips
            turns={[turnWithPrCreate(GH_URL)]}
            workspaceId="ws1"
            remoteUrl={GH_REMOTE}
            taskId="t1"
            processId={processId}
        />,
    );
    await utils.findByText('Fix the thing');
    // Eager checks fetch resolves to a single pending check → no failures.
    const badge = await waitFor(() => {
        const el = utils.getByTestId('composer-pr-chip-checks');
        if (el.getAttribute('data-total') !== '1') throw new Error('checks not loaded yet');
        if (el.getAttribute('data-failing') !== '0') throw new Error('expected no failing checks');
        return el;
    });
    return { ...utils, badge };
}

describe('ComposerPrChip CI auto-fix controls (AC-05)', () => {
    beforeEach(() => {
        for (const fn of Object.values(mocks.pullRequests)) fn.mockReset();
        for (const fn of Object.values(mocks.triggers)) fn.mockReset();
        mocks.processes.sendMessage.mockReset();
        mocks.getCocClientForWorkspace.mockReset();

        mocks.pullRequests.listChatBindingsForOrigin.mockResolvedValue({ bindings: {} });
        mocks.pullRequests.createChatBindingForOrigin.mockResolvedValue({ prId: '42', taskId: 't1' });
        mocks.pullRequests.getReviewersForOrigin.mockResolvedValue({ reviewers: [] });
        mocks.pullRequests.getForOrigin.mockResolvedValue({
            number: 42,
            title: 'Fix the thing',
            status: 'open',
            sourceBranch: 'feat/x',
            targetBranch: 'main',
            createdAt: '2024-01-01T00:00:00Z',
            url: GH_URL,
        });
        mocks.pullRequests.getChecksForOrigin.mockResolvedValue({
            checks: [{ id: 'c1', name: 'build', status: 'failure', detailsUrl: 'https://ci.example/c1' }],
        });

        mocks.triggers.list.mockResolvedValue([]);
        mocks.triggers.create.mockResolvedValue(activeMonitor());
        mocks.triggers.repairCi.mockResolvedValue(activeMonitor({ status: 'paused' }));
        mocks.triggers.delete.mockResolvedValue({ deleted: true, trigger: activeMonitor({ status: 'disarmed' }) });
        mocks.processes.sendMessage.mockResolvedValue({});
        mocks.pullRequests.setAutoMergeForOrigin.mockResolvedValue({ enabled: false });

        mocks.getCocClientForWorkspace.mockReturnValue({
            pullRequests: mocks.pullRequests,
            triggers: mocks.triggers,
            processes: mocks.processes,
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('toggle ON arms a ci-failure monitor for the PR + conversation', async () => {
        const { badge, getByTestId } = await renderWithFailingPr('proc-1');
        fireEvent.click(badge);
        const toggle = getByTestId(`composer-pr-chip-autofix-toggle-${ITEM_KEY}`);
        expect(toggle.getAttribute('data-armed')).toBe('false');

        await act(async () => {
            fireEvent.click(toggle);
        });

        expect(mocks.triggers.create).toHaveBeenCalledTimes(1);
        expect(mocks.triggers.create).toHaveBeenCalledWith('ws1', {
            processId: 'proc-1',
            event: { type: 'condition-monitor', monitor: 'ci-failure', originId: GH_ORIGIN, prId: '42', repairScope: 'ci-and-conflicts' },
        });
        // The workspace-scoped client was used (AC-06), not the page-origin one.
        expect(mocks.getCocClientForWorkspace).toHaveBeenCalledWith('ws1');
        await waitFor(() => expect(getByTestId(`composer-pr-chip-autofix-badge-${ITEM_KEY}`)).toBeTruthy());
    });

    it('toggle OFF disarms the armed monitor', async () => {
        mocks.triggers.list.mockResolvedValue([activeMonitor()]);
        const { badge, getByTestId } = await renderWithFailingPr('proc-1');
        // Badge present because a monitor is already armed.
        await waitFor(() => expect(getByTestId(`composer-pr-chip-autofix-badge-${ITEM_KEY}`)).toBeTruthy());

        fireEvent.click(badge);
        const toggle = getByTestId(`composer-pr-chip-autofix-toggle-${ITEM_KEY}`);
        expect(toggle.getAttribute('data-armed')).toBe('true');

        await act(async () => {
            fireEvent.click(toggle);
        });

        expect(mocks.triggers.delete).toHaveBeenCalledTimes(1);
        expect(mocks.triggers.delete).toHaveBeenCalledWith('ws1', 'trg-1');
        expect(mocks.triggers.create).not.toHaveBeenCalled();
    });

    it('"Fix now" uses serialized server CI repair admission without authorizing conflicts or polling', async () => {
        const { badge, getByTestId } = await renderWithFailingPr('proc-1');
        fireEvent.click(badge);

        await act(async () => {
            fireEvent.click(getByTestId(`composer-pr-chip-autofix-fixnow-${ITEM_KEY}`));
        });

        expect(mocks.triggers.repairCi).toHaveBeenCalledExactlyOnceWith('ws1', {
            processId: 'proc-1', event: { type: 'condition-monitor', monitor: 'ci-failure',
                originId: GH_ORIGIN, prId: '42', repairScope: 'ci' },
        });
        expect(mocks.processes.sendMessage).not.toHaveBeenCalled();
        // No monitor was armed by "Fix now".
        expect(mocks.triggers.create).not.toHaveBeenCalled();
    });

    it('renders the "Auto-fix on" badge only when a monitor is armed', async () => {
        const { queryByTestId } = await renderWithFailingPr('proc-1');
        // No monitor armed → no badge.
        await waitFor(() => expect(mocks.triggers.list).toHaveBeenCalled());
        expect(queryByTestId(`composer-pr-chip-autofix-badge-${ITEM_KEY}`)).toBeNull();
    });

    it('disables the controls with a tooltip when the conversation context is unresolved', async () => {
        const { badge, getByTestId } = await renderWithFailingPr(undefined);
        fireEvent.click(badge);
        const toggle = getByTestId(`composer-pr-chip-autofix-toggle-${ITEM_KEY}`);
        const fixNow = getByTestId(`composer-pr-chip-autofix-fixnow-${ITEM_KEY}`);
        expect((toggle as HTMLButtonElement).disabled).toBe(true);
        expect((fixNow as HTMLButtonElement).disabled).toBe(true);
        expect(toggle.getAttribute('title')).toMatch(/resolved pull request and conversation/i);

        fireEvent.click(toggle);
        fireEvent.click(fixNow);
        expect(mocks.triggers.create).not.toHaveBeenCalled();
        expect(mocks.processes.sendMessage).not.toHaveBeenCalled();
    });

    it('arms a monitor from the badge while checks are still pending (no failures)', async () => {
        const { badge, getByTestId } = await renderWithPendingPr('proc-1');
        // The badge is interactive even though nothing is failing — arming is
        // forward-looking, so it must be reachable before any failure.
        expect(badge.tagName).toBe('BUTTON');
        fireEvent.click(badge);

        const toggle = getByTestId(`composer-pr-chip-autofix-toggle-${ITEM_KEY}`);
        expect((toggle as HTMLButtonElement).disabled).toBe(false);
        expect(toggle.getAttribute('data-armed')).toBe('false');

        await act(async () => {
            fireEvent.click(toggle);
        });

        expect(mocks.triggers.create).toHaveBeenCalledTimes(1);
        expect(mocks.triggers.create).toHaveBeenCalledWith('ws1', {
            processId: 'proc-1',
            event: { type: 'condition-monitor', monitor: 'ci-failure', originId: GH_ORIGIN, prId: '42', repairScope: 'ci-and-conflicts' },
        });
        await waitFor(() => expect(getByTestId(`composer-pr-chip-autofix-badge-${ITEM_KEY}`)).toBeTruthy());
    });

    it('disables "Fix now" (but not the toggle) when there are no failing checks to fix', async () => {
        const { badge, getByTestId } = await renderWithPendingPr('proc-1');
        fireEvent.click(badge);

        const fixNow = getByTestId(`composer-pr-chip-autofix-fixnow-${ITEM_KEY}`) as HTMLButtonElement;
        expect(fixNow.disabled).toBe(true);
        expect(fixNow.getAttribute('title')).toMatch(/no failing checks/i);

        fireEvent.click(fixNow);
        expect(mocks.processes.sendMessage).not.toHaveBeenCalled();
    });

    it('can disarm an armed monitor while no checks are failing (disarm-trap regression)', async () => {
        mocks.triggers.list.mockResolvedValue([activeMonitor()]);
        const { badge, getByTestId } = await renderWithPendingPr('proc-1');
        // The "Auto-fix on" badge shows even though CI is currently green/pending.
        await waitFor(() => expect(getByTestId(`composer-pr-chip-autofix-badge-${ITEM_KEY}`)).toBeTruthy());

        fireEvent.click(badge);
        const toggle = getByTestId(`composer-pr-chip-autofix-toggle-${ITEM_KEY}`);
        expect(toggle.getAttribute('data-armed')).toBe('true');

        await act(async () => {
            fireEvent.click(toggle);
        });

        expect(mocks.triggers.delete).toHaveBeenCalledTimes(1);
        expect(mocks.triggers.delete).toHaveBeenCalledWith('ws1', 'trg-1');
    });

    it('shows auto-fix controls without a triggers flag but arms nothing until the user opts in', async () => {
        applyRuntimeConfigPatch({ triggersEnabled: false });
        try {
            const { badge, getByTestId } = await renderWithPendingPr('proc-1');
            fireEvent.click(badge);
            const toggle = getByTestId(`composer-pr-chip-autofix-toggle-${ITEM_KEY}`);
            expect(toggle.getAttribute('data-armed')).toBe('false');
            await waitFor(() => expect(mocks.triggers.list).toHaveBeenCalledWith('ws1'));
            expect(mocks.triggers.create).not.toHaveBeenCalled();
            expect(mocks.triggers.repairCi).not.toHaveBeenCalled();
            expect(mocks.processes.sendMessage).not.toHaveBeenCalled();
        } finally {
            applyRuntimeConfigPatch({ triggersEnabled: undefined });
        }
    });

    it('labels new opt-ins Auto-fix CI & conflicts', async () => {
        const { badge, getByTestId } = await renderWithFailingPr('proc-1');
        fireEvent.click(badge);
        const toggle = getByTestId(`composer-pr-chip-autofix-toggle-${ITEM_KEY}`);
        expect(toggle.textContent).toContain('Auto-fix CI');
        expect(toggle.textContent).toBe('Auto-fix CI & conflicts');
    });

    it('preserves a persisted CI-only monitor and offers an explicit upgrade with visible status', async () => {
        const monitor = activeMonitor({ event: { ...activeMonitor().event, repairStatus: 'Waiting for provider approvals' } });
        mocks.triggers.list.mockResolvedValue([monitor]);
        const { badge, getByText, getByTestId } = await renderWithPendingPr('proc-1');
        fireEvent.click(badge);
        expect(getByText('Auto-fix CI only')).toBeTruthy();
        expect(getByText('Waiting for provider approvals')).toBeTruthy();
        expect(mocks.triggers.create).not.toHaveBeenCalled();
        await act(async () => { fireEvent.click(getByText('Authorize CI & conflicts')); });
        expect(mocks.triggers.create).toHaveBeenCalledWith('ws1', expect.objectContaining({
            event: expect.objectContaining({ repairScope: 'ci-and-conflicts' }),
        }));
        expect(getByTestId(`composer-pr-chip-autofix-toggle-${ITEM_KEY}`)).toBeTruthy();
    });

    it('ignores a delayed monitor response after changing the owning workspace', async () => {
        let resolveOld!: (value: ReturnType<typeof activeMonitor>[]) => void;
        const old = new Promise<ReturnType<typeof activeMonitor>[]>(resolve => { resolveOld = resolve; });
        mocks.triggers.list.mockImplementation((workspace: string) => workspace === 'ws1' ? old : Promise.resolve([]));
        const { result, rerender } = renderHook(({ workspaceId }) => usePrAutoFixTrigger({
            enabled: true, workspaceId, processId: 'proc-1', originId: GH_ORIGIN, prId: '42', prNumber: 42,
        }), { initialProps: { workspaceId: 'ws1' } });
        rerender({ workspaceId: 'remote:server:ws2' });
        await act(async () => { resolveOld([activeMonitor()]); });
        expect(result.current.armed).toBe(false);
        expect(mocks.getCocClientForWorkspace).toHaveBeenCalledWith('remote:server:ws2');
    });

    it('suppresses duplicate clicks and keeps disarm available while a repair is running', async () => {
        let resolveCreate!: (value: ReturnType<typeof activeMonitor>) => void;
        mocks.triggers.create.mockReturnValue(new Promise(resolve => { resolveCreate = resolve; }));
        const { badge, getByTestId } = await renderWithFailingPr('proc-1');
        fireEvent.click(badge);
        const toggle = getByTestId(`composer-pr-chip-autofix-toggle-${ITEM_KEY}`);
        fireEvent.click(toggle);
        fireEvent.click(toggle);
        expect(mocks.triggers.create).toHaveBeenCalledTimes(1);
        await act(async () => { resolveCreate(activeMonitor({ inFlight: true })); });
        expect((toggle as HTMLButtonElement).disabled).toBe(false);
        expect((getByTestId(`composer-pr-chip-autofix-fixnow-${ITEM_KEY}`) as HTMLButtonElement).disabled).toBe(true);
        await act(async () => { fireEvent.click(toggle); });
        expect(mocks.triggers.delete).toHaveBeenCalledExactlyOnceWith('ws1', 'trg-1');
    });

    it('auto-merge indicator reflects the PR autoMerge state', async () => {
        mocks.pullRequests.getForOrigin.mockResolvedValue({
            number: 42,
            title: 'Fix the thing',
            status: 'open',
            sourceBranch: 'feat/x',
            targetBranch: 'main',
            createdAt: '2024-01-01T00:00:00Z',
            url: GH_URL,
            autoMerge: { enabled: true, state: 'armed' },
        });
        const { badge, getByTestId } = await renderWithFailingPr('proc-1');
        fireEvent.click(badge);
        const indicator = getByTestId(`composer-pr-chip-automerge-${ITEM_KEY}`);
        expect(indicator.getAttribute('data-enabled')).toBe('true');
    });

    it('keeps group repair ownership while toggling auto-merge in the member repository', async () => {
        mocks.getCocClientForWorkspace.mockReturnValue({
            pullRequests: mocks.pullRequests, triggers: mocks.triggers, processes: mocks.processes,
            workspaces: { gitInfo: vi.fn().mockResolvedValue({ remoteUrl: GH_REMOTE }) },
        });
        const view = render(<ChatComposerPrChips turns={[turnWithPrCreate(GH_URL)]}
            workspaceId="group-coc" remoteUrl={null} taskId="t1" processId="proc-1" />);
        await view.findByText('Fix the thing');
        await waitFor(() => expect(view.getByTestId('composer-pr-chip-checks').getAttribute('data-failing')).toBe('1'));
        fireEvent.click(view.getByTestId('composer-pr-chip-checks'));
        await act(async () => { fireEvent.click(view.getByTestId(`composer-pr-chip-autofix-toggle-${ITEM_KEY}`)); });
        expect(mocks.triggers.create).toHaveBeenCalledWith('group-coc', expect.objectContaining({ processId: 'proc-1' }));
        await act(async () => { fireEvent.click(view.getByTestId(`composer-pr-chip-automerge-${ITEM_KEY}`)); });
        expect(mocks.pullRequests.setAutoMergeForOrigin).toHaveBeenCalledWith(GH_ORIGIN, '42', true, { workspaceId: 'member' });
        expect(mocks.getCocClientForWorkspace.mock.calls.every(([id]) => id === 'group-coc')).toBe(true);
    });

    it('auto-merge toggle calls setAutoMergeForOrigin via the workspace-scoped client', async () => {
        mocks.pullRequests.getForOrigin.mockResolvedValue({
            number: 42,
            title: 'Fix the thing',
            status: 'open',
            sourceBranch: 'feat/x',
            targetBranch: 'main',
            createdAt: '2024-01-01T00:00:00Z',
            url: GH_URL,
            autoMerge: { enabled: true, state: 'armed' },
        });
        mocks.pullRequests.setAutoMergeForOrigin.mockResolvedValue({ enabled: false });

        const { badge, getByTestId } = await renderWithFailingPr('proc-1');
        fireEvent.click(badge);
        const toggle = getByTestId(`composer-pr-chip-automerge-${ITEM_KEY}`);
        // Starts enabled.
        expect(toggle.getAttribute('data-enabled')).toBe('true');

        await act(async () => { fireEvent.click(toggle); });

        expect(mocks.pullRequests.setAutoMergeForOrigin).toHaveBeenCalledTimes(1);
        expect(mocks.pullRequests.setAutoMergeForOrigin).toHaveBeenCalledWith(
            GH_ORIGIN, '42', false, { workspaceId: 'ws1' },
        );
        // Workspace-scoped client was used (mirrors AC-06).
        expect(mocks.getCocClientForWorkspace).toHaveBeenCalledWith('ws1');
    });
});
