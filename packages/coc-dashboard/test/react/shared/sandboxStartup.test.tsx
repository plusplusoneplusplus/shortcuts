/**
 * Sandbox startup timings: the formatting helpers, the thread hover card's
 * Startup section and the Admin > Sandboxes Startup column.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { create, toJson } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ListSandboxesResponseSchema, SandboxSchema, SandboxStartupSchema, SandboxState, SandboxThreadSchema } from '@plusplusoneplusplus/coc-api';

vi.mock('../../../src/react/utils/config', () => ({ getHostname: () => 'MBP' }));
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../../../src/react/admin/adminTarget', () => ({
    useAdminServer: () => ({ fetch: mocks.fetch as unknown as typeof fetch, apiBase: 'https://m.test/api', isRemote: false }),
}));

import { formatStepDuration, startupSteps, threadStartupTimes } from '../../../src/react/shared/sandboxStartup';
import { RunLocationCard, sandboxRunLocation, withStartup } from '../../../src/react/features/projects-shell/RunLocationIcon';
import { SandboxListCard } from '../../../src/react/admin/SandboxListCard';

const startup = create(SandboxStartupSchema, {
    steps: [
        { step: 'slot', durationMs: 0n },
        { step: 'fetch', repo: 'app', durationMs: 2_400n },
        { step: 'worktree', repo: 'app', durationMs: 700n },
        { step: 'setup', repo: 'app', durationMs: 31_000n, failed: true },
    ],
    totalMs: 34_500n,
});
const at = (iso: string) => timestampFromDate(new Date(iso));

describe('sandbox startup helpers', () => {
    it('formats durations from milliseconds to hours', () => {
        expect(formatStepDuration(320)).toBe('320 ms');
        expect(formatStepDuration(4_230)).toBe('4.2 s');
        expect(formatStepDuration(42_000)).toBe('42 s');
        expect(formatStepDuration(72_000)).toBe('1 m 12 s');
        expect(formatStepDuration(3_780_000)).toBe('1 h 3 m');
    });

    it('labels steps, finds the slowest and keeps the total', () => {
        const { steps, slowest, totalMs } = startupSteps(startup);
        expect(steps.map(s => s.label)).toEqual(['Wait for a free prepare slot', 'Fetch · app', 'Create worktree · app', 'Setup command · app']);
        expect(slowest).toEqual({ label: 'Setup command · app', ms: 31_000, failed: true });
        expect(totalMs).toBe(34_500);
        expect(startupSteps(undefined)).toEqual({ steps: [] });
    });

    it('counts a thread\'s milestones from its request, and leaves untimed threads alone', () => {
        const thread = create(SandboxThreadSchema, {
            startup, recordMs: 500n, createdAt: at('2026-12-15T10:00:00Z'),
            chatQueuedAt: at('2026-12-15T10:00:36Z'), chatStartedAt: at('2026-12-15T10:00:40Z'),
        });
        expect(threadStartupTimes(thread)?.milestones).toEqual([
            { label: 'Thread recorded', ms: 500 },
            // A failed setup command leaves the sandbox ready.
            { label: 'Sandbox ready', ms: 35_000 },
            { label: 'First message queued', ms: 36_500 },
            { label: 'First run started', ms: 40_500 },
        ]);
        expect(threadStartupTimes(create(SandboxThreadSchema, { createdAt: at('2026-12-15T10:00:00Z') }))).toBeUndefined();
        const failed = create(SandboxStartupSchema, { steps: [{ step: 'clone', repo: 'app', durationMs: 900n, failed: true }], totalMs: 1_000n });
        expect(threadStartupTimes(create(SandboxThreadSchema, { startup: failed }))?.milestones).toEqual([{ label: 'Sandbox failed', ms: 1_000, failed: true }]);
        // A failed submodule init also leaves the sandbox ready.
        const submodules = create(SandboxStartupSchema, { steps: [{ step: 'submodules', repo: 'app', durationMs: 900n, failed: true }], totalMs: 1_000n });
        expect(startupSteps(submodules).steps[0].label).toBe('Init submodules · app');
        expect(threadStartupTimes(create(SandboxThreadSchema, { startup: submodules }))?.milestones).toEqual([{ label: 'Sandbox ready', ms: 1_000 }]);
    });
});

describe('thread hover card', () => {
    it('shows the Startup section with milestones and steps, the slowest in bold', () => {
        const thread = create(SandboxThreadSchema, { startup, recordMs: 500n, createdAt: at('2026-12-15T10:00:00Z') });
        const location = withStartup(sandboxRunLocation(null, { serverId: 'local', branch: 'coc/a' }), threadStartupTimes(thread));
        render(<RunLocationCard location={location} />);
        expect(screen.getByTestId('run-location-startup')).toHaveTextContent('Startup');
        expect(screen.getAllByTestId('run-location-startup-milestone').map(el => el.textContent)).toEqual(['Thread recorded500 ms', 'Sandbox ready35 s']);
        const steps = screen.getAllByTestId('run-location-startup-step');
        expect(steps).toHaveLength(4);
        expect(steps[3]).toHaveClass('font-semibold');
        expect(steps[3]).toHaveAttribute('data-failed', 'true');
    });

    it('has no Startup section without timings', () => {
        render(<RunLocationCard location={withStartup(sandboxRunLocation(null, { serverId: 'local' }), undefined)} />);
        expect(screen.queryByTestId('run-location-startup')).toBeNull();
    });
});

describe('Admin sandboxes Startup column', () => {
    it('shows time to ready and the slowest step, and a dash for untimed sandboxes', async () => {
        const row = (id: string, timed: boolean) => create(SandboxSchema, {
            id, title: id, state: SandboxState.READY, branch: 'coc/x', repos: ['app'], local: true, chats: [],
            createdAt: at('2026-12-15T10:00:00Z'), activityAt: at('2026-12-15T10:00:00Z'), ...(timed ? { startup } : {}),
        });
        const body = toJson(ListSandboxesResponseSchema, create(ListSandboxesResponseSchema, { sandboxes: [row('sb1', true), row('sb2', false)] }));
        mocks.fetch.mockImplementation(async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }));
        render(<SandboxListCard />);
        await waitFor(() => expect(screen.getAllByTestId('sandbox-row')).toHaveLength(2));
        const cells = screen.getAllByTestId('sandbox-startup');
        expect(cells).toHaveLength(1);
        expect(cells[0]).toHaveTextContent('35 s');
        expect(screen.getByTestId('sandbox-startup-slowest')).toHaveTextContent('slowest: Setup command · app 31 s');
        expect(cells[0].getAttribute('title')).toContain('Setup command · app: 31 s (failed)');
    });
});
