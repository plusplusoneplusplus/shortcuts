import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { Schedule } from '@plusplusoneplusplus/coc-shared/coc';

const schedulesApi = {
    events: vi.fn(),
    update: vi.fn(),
    createApiToken: vi.fn(),
    deleteApiToken: vi.fn(),
    firePath: (ws: string, id: string) => `/workspaces/${ws}/schedules/${id}/fire`,
};

vi.mock('../../../src/react/repos/cloneRouting', () => ({
    useCocClient: () => ({ schedules: schedulesApi }),
}));

vi.mock('../../../src/react/utils/config', () => ({
    getApiBase: () => '/api',
}));

vi.mock('../../../src/react/utils/format', () => ({
    formatRelativeTime: (d: string) => `rel:${d}`,
    copyText: vi.fn(() => Promise.resolve(true)),
    copyToClipboard: vi.fn(() => Promise.resolve()),
}));

import { ScheduleTriggersCard, buildCurlSnippet } from '../../../src/react/features/schedules/ScheduleTriggersCard';
import { draftsToRaw } from '../../../src/react/features/schedules/RepoEventTriggerEditor';

// Schedules: the SchedulesApi fake on the client each call was made through.
vi.mock('../../../src/react/api/automations', () => ({ schedulesApi: (client: { schedules: unknown }) => client.schedules }));

const BASE: Schedule = {
    id: 's1',
    name: 'Review PRs',
    target: 'Review the PR',
    cron: null,
    cronDescription: null,
    api: null,
    events: [],
    params: {},
    onFailure: 'notify',
    status: 'active',
    isRunning: false,
    nextRun: null,
    createdAt: '2026-12-11T00:00:00Z',
};

function renderCard(schedule: Partial<Schedule> = {}, onChanged = vi.fn()) {
    render(<ScheduleTriggersCard schedule={{ ...BASE, ...schedule }} workspaceId="ws1" onChanged={onChanged} />);
    return onChanged;
}

describe('ScheduleTriggersCard', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        schedulesApi.events.mockResolvedValue({ source: { state: 'ok', repo: 'acme/app', lastPolledAt: 't1' }, skips: [] });
        schedulesApi.update.mockResolvedValue({});
        schedulesApi.deleteApiToken.mockResolvedValue({});
    });

    it('shows None for each trigger on a manual automation and does not fetch event status', () => {
        renderCard();
        expect(screen.getByTestId('trigger-timer').textContent).toContain('None');
        expect(screen.getByTestId('trigger-events').textContent).toContain('None');
        expect(screen.getByTestId('trigger-api').textContent).toContain('Off');
        expect(schedulesApi.events).not.toHaveBeenCalled();
    });

    it('shows the timer description and cron', () => {
        renderCard({ cron: '0 9 * * *', cronDescription: 'Every day at 9:00' });
        expect(screen.getByTestId('trigger-timer').textContent).toContain('Every day at 9:00');
        expect(screen.getByTestId('trigger-timer').textContent).toContain('0 9 * * *');
    });

    it('lists event chips, the source status and skipped events', async () => {
        schedulesApi.events.mockResolvedValue({
            source: { state: 'ok', repo: 'acme/app', lastPolledAt: 't1' },
            skips: [{ at: 't2', event: 'pull_request', action: 'opened', summary: 'PR #3 opened', url: 'https://example.test/3', reason: 'filtered' }],
        });
        renderCard({ events: [{ event: 'pull_request', actions: ['opened'], filters: [{ field: 'base', op: 'equals', value: 'main' }] }] });
        expect(screen.getByTestId('event-chip-0').textContent).toBe('PR opened · base main');
        await waitFor(() => expect(screen.getByTestId('event-source-status').textContent).toContain('Watching acme/app'));
        fireEvent.click(screen.getByTestId('event-skips-toggle'));
        expect(screen.getByTestId('event-skips').textContent).toContain('PR #3 opened');
        expect(screen.getByTestId('event-skips').textContent).toContain('filters did not match');
    });

    it('shows why events are not watched', async () => {
        schedulesApi.events.mockResolvedValue({ source: { state: 'unavailable', reason: 'No GitHub token' }, skips: [] });
        renderCard({ events: [{ event: 'issues' }] });
        await waitFor(() => expect(screen.getByTestId('event-source-status').textContent).toContain('Not watching: No GitHub token'));
    });

    it('adds a repo-event trigger through the editor', async () => {
        const onChanged = renderCard();
        fireEvent.click(screen.getByTestId('edit-events-btn'));
        fireEvent.click(screen.getByTestId('repo-event-action-0-ready_for_review'));
        fireEvent.click(screen.getByTestId('repo-event-add-filter-0'));
        fireEvent.change(screen.getByTestId('repo-event-filter-value-0-0'), { target: { value: 'alice' } });
        fireEvent.click(screen.getByTestId('repo-event-save'));
        await waitFor(() => expect(schedulesApi.update).toHaveBeenCalledWith('ws1', 's1', {
            events: [{ event: 'pull_request', actions: ['opened', 'ready_for_review'], filters: [{ field: 'author', op: 'equals', value: 'alice' }] }],
        }));
        expect(onChanged).toHaveBeenCalled();
        expect(screen.queryByTestId('repo-event-editor')).toBeNull();
    });

    it('shows a validation error and does not save an empty filter value', async () => {
        renderCard();
        fireEvent.click(screen.getByTestId('edit-events-btn'));
        fireEvent.click(screen.getByTestId('repo-event-add-filter-0'));
        fireEvent.click(screen.getByTestId('repo-event-save'));
        expect(await screen.findByTestId('repo-event-error')).toBeTruthy();
        expect(schedulesApi.update).not.toHaveBeenCalled();
    });

    it('removing every row saves an empty list', async () => {
        renderCard({ events: [{ event: 'release' }] });
        fireEvent.click(screen.getByTestId('edit-events-btn'));
        fireEvent.click(screen.getByTestId('repo-event-remove-0'));
        fireEvent.click(screen.getByTestId('repo-event-save'));
        await waitFor(() => expect(schedulesApi.update).toHaveBeenCalledWith('ws1', 's1', { events: [] }));
    });

    it('offers one chat per PR or issue only for PR or issue events on prompt automations', () => {
        renderCard({ events: [{ event: 'release' }] });
        expect(screen.queryByTestId('chat-policy')).toBeNull();
    });

    it('hides the chat policy for script automations', () => {
        renderCard({ targetType: 'script', events: [{ event: 'pull_request' }] });
        expect(screen.queryByTestId('chat-policy')).toBeNull();
    });

    it('turns one chat per PR on and off', async () => {
        const onChanged = renderCard({ events: [{ event: 'pull_request' }] });
        const toggle = screen.getByTestId('chat-policy-toggle') as HTMLInputElement;
        expect(toggle.checked).toBe(false);
        fireEvent.click(toggle);
        await waitFor(() => expect(schedulesApi.update).toHaveBeenCalledWith('ws1', 's1', { chatPolicy: 'one-per-item' }));
        await waitFor(() => expect(onChanged).toHaveBeenCalled());
    });

    it('shows the policy on and turns it back to a new chat per run', async () => {
        renderCard({ events: [{ event: 'issues' }], chatPolicy: 'one-per-item' });
        const toggle = screen.getByTestId('chat-policy-toggle') as HTMLInputElement;
        expect(toggle.checked).toBe(true);
        fireEvent.click(toggle);
        await waitFor(() => expect(schedulesApi.update).toHaveBeenCalledWith('ws1', 's1', { chatPolicy: 'new-per-run' }));
    });

    it('generates an API token and shows it once with a curl snippet', async () => {
        schedulesApi.createApiToken.mockResolvedValue({ token: 'tok-123', schedule: BASE });
        const onChanged = renderCard();
        fireEvent.click(screen.getByTestId('api-token-btn'));
        expect((await screen.findByTestId('api-token-value')).textContent).toBe('tok-123');
        const curl = screen.getByTestId('api-curl').textContent ?? '';
        expect(curl).toContain('Bearer tok-123');
        expect(curl).toContain(`${window.location.origin}/api/workspaces/ws1/schedules/s1/fire`);
        expect(onChanged).toHaveBeenCalled();
    });

    it('turns the API trigger off', async () => {
        const onChanged = renderCard({ api: { createdAt: 't0' } });
        expect(screen.getByTestId('api-fire-url').textContent).toContain('/api/workspaces/ws1/schedules/s1/fire');
        expect(screen.getByTestId('api-token-btn').textContent).toBe('Regenerate token');
        fireEvent.click(screen.getByTestId('api-off-btn'));
        await waitFor(() => expect(schedulesApi.deleteApiToken).toHaveBeenCalledWith('ws1', 's1'));
        expect(onChanged).toHaveBeenCalled();
    });
});

describe('draftsToRaw', () => {
    it('splits list values and omits empty actions and filters', () => {
        expect(draftsToRaw([
            { event: 'issues', actions: [], filters: [{ field: 'labels', op: 'one_of', value: 'bug, p1 ,' }] },
            { event: 'release', actions: ['published'], filters: [] },
        ])).toEqual([
            { event: 'issues', filters: [{ field: 'labels', op: 'one_of', value: ['bug', 'p1'] }] },
            { event: 'release', actions: ['published'] },
        ]);
    });

    it('buildCurlSnippet includes the bearer header', () => {
        expect(buildCurlSnippet('http://h/api/x', 't')).toContain("Authorization: Bearer t");
    });
});
