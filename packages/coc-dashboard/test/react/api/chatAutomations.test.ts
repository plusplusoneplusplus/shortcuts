import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/chatAutomations');
import type { CocClient } from '../../../src/react/api/coc-client';
import { encodeAutomationId } from '@plusplusoneplusplus/coc-api';
import { cronsApi, triggersApi, wakeupsApi } from '../../../src/react/api/chatAutomations';

function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';
const sent = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => JSON.parse(bodyText(fetchMock.mock.calls[call][1]?.body));
const url = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => String(fetchMock.mock.calls[call][0]);

function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

const loopJson = (state = 'AUTOMATION_STATE_ACTIVE', stateReason = '') => ({
    id: encodeAutomationId('ws-1', 'chat-cron:c1'),
    name: 'Check the build',
    repoId: 'ws-1',
    chatId: 'proc-1',
    triggers: [{ interval: { intervalMs: '60000' } }],
    action: { kind: 'AUTOMATION_ACTION_KIND_PROMPT', prompt: 'Check status' },
    state,
    stateReason,
    createdAt: '2026-12-01T00:00:00Z',
    nextRunAt: '2026-12-01T00:01:00Z',
    expiresAt: '2026-12-04T00:00:00Z',
    runCount: 3,
});

const watchJson = (extra: Record<string, unknown> = {}) => ({
    id: encodeAutomationId('group-app', 'chat-watch:t1'),
    name: 'Fix CI on pull request 42',
    projectId: 'group-app',
    chatId: 'proc-1',
    triggers: [{ pullRequest: { originId: 'o1', prId: '42', fixConflicts: true } }],
    state: 'AUTOMATION_STATE_ACTIVE',
    createdAt: '2026-12-01T00:00:00Z',
    ...extra,
});

describe('cronsApi over AutomationService', () => {
    it("lists a workspace's chat loops in the CronEntry shape on the client's own server", async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ automations: [loopJson(), watchJson()] }));
        const list = await cronsApi(clientAt('https://remote.test', fetchMock)).list('ws-1');

        expect(url(fetchMock)).toBe('https://remote.test/rpc/coc.v1.AutomationService/ListAutomations');
        expect(sent(fetchMock)).toEqual({ repoId: 'ws-1', projectOnly: true, includeChats: true, skipLastRun: true });
        expect(list).toEqual([{
            id: 'c1', processId: 'proc-1', description: 'Check the build', intervalMs: 60_000, status: 'active',
            createdAt: '2026-12-01T00:00:00.000Z', lastTickAt: null, nextTickAt: '2026-12-01T00:01:00.000Z', tickCount: 3,
            consecutiveFailures: 0, expiresAt: '2026-12-04T00:00:00.000Z', pausedReason: null, prompt: 'Check status', model: null,
        }]);
    });

    it('pauses, resumes and deletes by state and id', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(connectResponse({ automation: loopJson('AUTOMATION_STATE_PAUSED', 'user-paused') }))
            .mockResolvedValueOnce(connectResponse({ automation: loopJson('AUTOMATION_STATE_STOPPED', 'expired') }))
            .mockResolvedValueOnce(connectResponse({}));
        const api = cronsApi(clientAt('', fetchMock));
        const id = encodeAutomationId('ws-1', 'chat-cron:c1');

        expect((await api.pause('ws-1', 'c1')).cron).toMatchObject({ status: 'paused', pausedReason: 'user-paused' });
        expect(sent(fetchMock, 0)).toEqual({ automation: { id, state: 'AUTOMATION_STATE_PAUSED' }, updateMask: 'state' });
        expect((await api.resume('ws-1', 'c1')).cron.status).toBe('expired');
        expect(await api.delete('ws-1', 'c1')).toEqual({ deleted: true });
        expect(url(fetchMock, 2)).toBe('/rpc/coc.v1.AutomationService/DeleteAutomation');
        expect(sent(fetchMock, 2)).toEqual({ id });
    });
});

describe('triggersApi over AutomationService', () => {
    it("lists a project's PR watches in the Trigger shape", async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ automations: [loopJson(), watchJson({ running: true })] }));
        const [watch, ...rest] = await triggersApi(clientAt('', fetchMock)).list('group-app');

        expect(sent(fetchMock)).toEqual({ projectId: 'group-app', projectOnly: true, includeChats: true, skipLastRun: true });
        expect(rest).toEqual([]);
        expect(watch).toMatchObject({
            id: 't1', workspaceId: 'group-app', processId: 'proc-1', status: 'active', inFlight: true,
            event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'o1', prId: '42', repairScope: 'ci-and-conflicts' },
        });
    });

    it('creates a watch and a one-time repair for a chat', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ automation: watchJson() }));
        const api = triggersApi(clientAt('', fetchMock));
        const request = { processId: 'proc-1', event: { type: 'condition-monitor' as const, monitor: 'ci-failure' as const, originId: 'o1', prId: '42', repairScope: 'ci-and-conflicts' as const } };

        expect((await api.create('ws-1', request)).id).toBe('t1');
        expect(sent(fetchMock, 0)).toEqual({
            repoId: 'ws-1', chatId: 'proc-1',
            automation: { triggers: [{ pullRequest: { originId: 'o1', prId: '42', fixConflicts: true } }] },
        });
        await api.repairCi('ws-1', { ...request, event: { ...request.event, repairScope: 'ci' } });
        expect(sent(fetchMock, 1)).toMatchObject({ chatId: 'proc-1', runOnce: true, automation: { triggers: [{ pullRequest: { prId: '42' } }] } });
    });

    it('maps a finished watch to its outcome', async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ automation: watchJson({ state: 'AUTOMATION_STATE_STOPPED', stateReason: 'fired' }) }));
        const { trigger } = await triggersApi(clientAt('', fetchMock)).pause('group-app', 't1');
        expect(trigger).toMatchObject({ status: 'disarmed', outcome: 'fired' });
    });
});

const wakeupJson = (id: string, firesAt: string, state = 'AUTOMATION_STATE_ACTIVE') => ({
    id: encodeAutomationId('group-app', `chat-wakeup:${id}`),
    name: 'Check on the PR',
    projectId: 'group-app',
    chatId: 'orch-1',
    triggers: [{ once: { firesAt } }],
    action: { kind: 'AUTOMATION_ACTION_KIND_PROMPT', prompt: 'Check on the PR\nand report' },
    state,
    createdAt: '2026-12-01T00:00:00Z',
    nextRunAt: firesAt,
});

describe('wakeupsApi over AutomationService', () => {
    it("lists a project's pending wake-ups, soonest first", async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ automations: [
            wakeupJson('w2', '2026-12-01T02:00:00Z'), loopJson(), wakeupJson('w1', '2026-12-01T01:00:00Z'),
            wakeupJson('w3', '2026-12-01T00:30:00Z', 'AUTOMATION_STATE_STOPPED'),
        ] }));
        const list = await wakeupsApi(clientAt('', fetchMock)).list('group-app');
        expect(sent(fetchMock)).toEqual({ projectId: 'group-app', projectOnly: true, includeChats: true, skipLastRun: true });
        expect(list).toEqual([
            { id: 'w1', workspaceId: 'group-app', processId: 'orch-1', name: 'Check on the PR', prompt: 'Check on the PR\nand report', firesAt: '2026-12-01T01:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z' },
            expect.objectContaining({ id: 'w2', firesAt: '2026-12-01T02:00:00.000Z' }),
        ]);
    });

    it('cancels by deleting the chat-wakeup automation', async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({}));
        expect(await wakeupsApi(clientAt('', fetchMock)).cancel('group-app', 'w1')).toEqual({ cancelled: true });
        expect(url(fetchMock)).toBe('/rpc/coc.v1.AutomationService/DeleteAutomation');
        expect(sent(fetchMock)).toEqual({ id: encodeAutomationId('group-app', 'chat-wakeup:w1') });
    });
});
