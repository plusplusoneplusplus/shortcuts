import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
import type { CocClient } from '../../../src/react/api/coc-client';
import { encodeAutomationId } from '@plusplusoneplusplus/coc-api';
import { schedulesApi } from '../../../src/react/api/automations';

function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';

function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

const automationJson = (state = 'AUTOMATION_STATE_ACTIVE') => ({
    id: encodeAutomationId('ws-1', 'sch-1'),
    name: 'Nightly',
    repoId: 'ws-1',
    triggers: [{ cron: { expression: '0 2 * * *', text: 'At 02:00' } }],
    action: { kind: 'AUTOMATION_ACTION_KIND_PROMPT', prompt: 'Check the build', mode: 'autopilot' },
    state,
    source: 'AUTOMATION_SOURCE_USER',
    createdAt: '2026-12-01T00:00:00Z',
    lastRun: {
        id: 'run-1',
        status: 'AUTOMATION_RUN_STATUS_FAILED',
        trigger: 'cron',
        startedAt: '2026-12-20T01:00:00Z',
        chatId: 'chat-1',
    },
});

describe('schedulesApi over AutomationService', () => {
    it("lists a workspace's schedules in the REST shape on the client's own server", async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ automations: [automationJson()] }));
        const list = await schedulesApi(clientAt('https://remote.test', fetchMock)).list('ws-1');

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.AutomationService/ListAutomations');
        expect(JSON.parse(bodyText(fetchMock.mock.calls[0][1]?.body))).toEqual({ repoId: 'ws-1', projectOnly: true });
        expect(list).toEqual([expect.objectContaining({
            id: 'sch-1', name: 'Nightly', target: 'Check the build', cron: '0 2 * * *', cronDescription: 'At 02:00', status: 'active',
            lastRun: expect.objectContaining({ id: 'run-1', status: 'failed', startedAt: '2026-12-20T01:00:00.000Z', processId: 'chat-1' }),
        })]);
    });

    it('scopes a project workspace by project', async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ automations: [] }));
        await schedulesApi(clientAt('', fetchMock)).list('group-app');
        expect(JSON.parse(bodyText(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ projectId: 'group-app' });
    });

    it('pauses with a state-only update mask and runs by automation id', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(connectResponse({ automation: automationJson() }))
            .mockResolvedValueOnce(connectResponse({ automation: automationJson('AUTOMATION_STATE_PAUSED') }))
            .mockResolvedValueOnce(connectResponse({ run: { id: 'r1', status: 'AUTOMATION_RUN_STATUS_RUNNING', trigger: 'manual', chatId: 'p1', startedAt: '2026-12-13T00:00:00Z' } }));
        const api = schedulesApi(clientAt('', fetchMock));

        expect((await api.disable('ws-1', 'sch-1')).schedule.status).toBe('paused');
        const update = JSON.parse(bodyText(fetchMock.mock.calls[1][1]?.body));
        expect(String(fetchMock.mock.calls[1][0])).toContain('/rpc/coc.v1.AutomationService/UpdateAutomation');
        expect(update.updateMask).toBe('state');
        expect(update.automation.state).toBe('AUTOMATION_STATE_PAUSED');

        expect((await api.run('ws-1', 'sch-1')).run).toMatchObject({ scheduleId: 'sch-1', status: 'running', processId: 'p1' });
        expect(JSON.parse(bodyText(fetchMock.mock.calls[2][1]?.body))).toEqual({ id: encodeAutomationId('ws-1', 'sch-1') });
    });

    it('answers an empty history for an unknown schedule and throws other errors', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(connectResponse({ code: 'not_found', message: 'automation not found' }, 404))
            .mockResolvedValueOnce(connectResponse({ code: 'invalid_argument', message: 'bad cron' }, 400));
        const api = schedulesApi(clientAt('', fetchMock));
        expect(await api.history('ws-1', 'missing')).toEqual([]);
        await expect(api.create('ws-1', { name: 'x', target: 'y', cron: 'nope' })).rejects.toMatchObject({ rawMessage: 'bad cron' });
    });
});
