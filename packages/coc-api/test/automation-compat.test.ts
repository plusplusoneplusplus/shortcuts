import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    AutomationRunSchema, AutomationRunStatus, AutomationSchema, AutomationState,
    automationScope, automationTimestamp, automationToScheduleJson, createScheduleFacade, decodeAutomationId, encodeAutomationId,
    scheduleBodyToAutomation, type Automation, type AutomationCalls,
} from '../src';

describe('automation compat', () => {
    it('round-trips ids and scopes project workspaces by project', () => {
        const id = encodeAutomationId('repo/with slash', 'nightly:check');
        expect(id).not.toMatch(/[+/=]/);
        expect(decodeAutomationId(id)).toEqual({ workspaceId: 'repo/with slash', scheduleId: 'nightly:check' });
        expect(decodeAutomationId('junk')).toBeUndefined();
        expect(automationScope('group-app')).toEqual({ projectId: 'group-app' });
        expect(automationScope('ws-1')).toEqual({ repoId: 'ws-1' });
    });

    it('maps a REST body onto an automation and back', () => {
        const { automation, paths } = scheduleBodyToAutomation({
            name: 'Nightly', target: 'Check the build', cron: '0 2 * * *', onFailure: 'stop', status: 'paused', model: 'm1',
            events: [{ event: 'pull_request', actions: ['opened'], filters: [{ field: 'label', op: 'one_of', value: ['a', 'b'] }] }],
        });
        expect(paths).toEqual(['name', 'triggers', 'action', 'state', 'on_failure_stop']);
        automation.id = encodeAutomationId('ws-1', 'sch-1');
        automation.createdAt = automationTimestamp('2026-12-01T00:00:00.000Z');
        const json = automationToScheduleJson(automation);
        expect(json).toMatchObject({
            id: 'sch-1', name: 'Nightly', target: 'Check the build', targetType: 'prompt', cron: '0 2 * * *', status: 'paused',
            onFailure: 'stop', model: 'm1', createdAt: '2026-12-01T00:00:00.000Z',
            events: [{ event: 'pull_request', actions: ['opened'], filters: [{ field: 'label', op: 'one_of', value: ['a', 'b'] }] }],
        });
    });

    it('carries the server zone of a cron trigger', () => {
        const { automation } = scheduleBodyToAutomation({ name: 'A', target: 't', cron: '0 9 * * *' });
        automation.id = encodeAutomationId('ws-1', 'sch-1');
        const trigger = automation.triggers[0].kind;
        if (trigger.case === 'cron') trigger.value.timeZone = 'UTC';
        expect(automationToScheduleJson(automation).cronTimeZone).toBe('UTC');
        if (trigger.case === 'cron') trigger.value.timeZone = '';
        expect(automationToScheduleJson(automation)).not.toHaveProperty('cronTimeZone');
    });

    it('keeps the other trigger kinds when a patch changes only one, and drops the cron on null', () => {
        const current = scheduleBodyToAutomation({ name: 'A', target: 't', cron: '0 1 * * *', events: [{ event: 'push' }] }).automation;
        const cronOnly = scheduleBodyToAutomation({ cron: '0 5 * * *' }, current).automation;
        expect(cronOnly.triggers.map(t => t.kind.case)).toEqual(['cron', 'repoEvent']);
        const noCron = scheduleBodyToAutomation({ cron: null }, current).automation;
        expect(noCron.triggers.map(t => t.kind.case)).toEqual(['repoEvent']);
        expect(current.triggers).toHaveLength(2);
    });

    it('rejects values the proto cannot express', () => {
        expect(() => scheduleBodyToAutomation({ targetType: 'pipeline' })).toThrow(RangeError);
        expect(() => scheduleBodyToAutomation({ onFailure: 'retry' })).toThrow(RangeError);
    });

    it('drives one workspace over AutomationService calls with the REST answers', async () => {
        const store = new Map<string, Automation>();
        const calls: { name: string; req: unknown }[] = [];
        const fake: AutomationCalls = {
            async listAutomations(req) { calls.push({ name: 'list', req }); return { automations: [...store.values()] }; },
            async getAutomation({ id }) {
                const a = store.get(id);
                if (!a) {throw new ConnectError('nope', Code.NotFound);}
                return { automation: a };
            },
            async createAutomation(req) {
                calls.push({ name: 'create', req });
                const a = create(AutomationSchema, { ...req.automation, id: encodeAutomationId('ws-1', 'sch-1'), state: req.automation.state || AutomationState.ACTIVE });
                store.set(a.id, a);
                return { automation: a };
            },
            async updateAutomation(req) { calls.push({ name: 'update', req: req.updateMask.paths }); store.set(req.automation.id, req.automation); return { automation: req.automation }; },
            async deleteAutomation({ id }) { store.delete(id); return {}; },
            async runAutomation(req) {
                calls.push({ name: 'run', req });
                return { run: create(AutomationRunSchema, { id: 'r1', status: AutomationRunStatus.RUNNING, trigger: 'manual', chatId: 'p1', startedAt: automationTimestamp('2026-12-13T00:00:00Z') }) };
            },
            async listAutomationRuns({ id }) {
                if (!store.has(id)) {throw new ConnectError('nope', Code.NotFound);}
                return { runs: [] };
            },
        };
        const schedules = createScheduleFacade(fake);
        const { schedule } = await schedules.create('ws-1', { name: 'Deps', target: 'Update deps', cron: '0 3 * * *' });
        expect(schedule).toMatchObject({ id: 'sch-1', name: 'Deps', status: 'active' });
        expect(calls[0]).toMatchObject({ name: 'create', req: { repoId: 'ws-1' } });
        expect((await schedules.list('ws-1')).map(s => s.id)).toEqual(['sch-1']);
        expect(calls[1].req).toEqual({ repoId: 'ws-1', projectOnly: true, skipLastRun: true });
        expect((await schedules.disable('ws-1', 'sch-1')).schedule.status).toBe('paused');
        expect(calls.at(-1)).toEqual({ name: 'update', req: ['state'] });
        expect((await schedules.update('ws-1', 'sch-1', {})).schedule.status).toBe('paused');
        expect(calls.at(-1)?.name).toBe('update');
        expect((await schedules.run('ws-1', 'sch-1', { text: 'hi' })).run).toMatchObject({ scheduleId: 'sch-1', status: 'running', processId: 'p1', trigger: 'manual' });
        expect(await schedules.history('ws-1', 'sch-1')).toEqual([]);
        expect(await schedules.delete('ws-1', 'sch-1')).toEqual({ deleted: true });
        expect(await schedules.history('ws-1', 'sch-1')).toEqual([]);
        await expect(schedules.enable('ws-1', 'sch-1')).rejects.toMatchObject({ code: Code.NotFound });
    });
});
