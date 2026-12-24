/**
 * Schedules over AutomationService, aimed at the same server (and through the same fetch) as the clone-aware
 * `CocClient` the caller holds, so a remote clone's schedules are read and changed on that clone's server.
 *
 * Only the fire path stays on `client.schedules`.
 */

import { clone, create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import {
    AutomationActionKind, AutomationActionSchema, AutomationChatPolicy, AutomationRunStatus, AutomationSchema, AutomationService,
    AutomationSource, AutomationState, AutomationTriggerSchema, automationScope, decodeAutomationId, encodeAutomationId,
    type Automation, type AutomationRun,
} from '@plusplusoneplusplus/coc-api';
import type {
    CreateScheduleRequest, RepoEventFilter, RepoEventKind, RepoEventSkipReason, RepoEventTrigger, Schedule, ScheduleEventsResponse, ScheduleRunRecord,
    UpdateScheduleRequest,
} from '@plusplusoneplusplus/coc-shared/coc';
import type { CocClient } from './coc-client';
import { createRpcClient, rpcTargetOf } from './rpc';
import { describeCron } from '../utils/cron';
import { language } from '../../i18n';

export interface SchedulesApi {
    list(workspaceId: string): Promise<Schedule[]>;
    create(workspaceId: string, request: CreateScheduleRequest): Promise<{ schedule: Schedule }>;
    update(workspaceId: string, scheduleId: string, request: UpdateScheduleRequest): Promise<{ schedule: Schedule }>;
    enable(workspaceId: string, scheduleId: string): Promise<{ schedule: Schedule }>;
    disable(workspaceId: string, scheduleId: string): Promise<{ schedule: Schedule }>;
    delete(workspaceId: string, scheduleId: string): Promise<{ deleted: true }>;
    run(workspaceId: string, scheduleId: string, request?: { text?: string }): Promise<{ run: ScheduleRunRecord }>;
    history(workspaceId: string, scheduleId: string): Promise<ScheduleRunRecord[]>;
    move(workspaceId: string, scheduleId: string, destination: 'user' | 'repo'): Promise<{ schedule: Schedule }>;
    createApiToken(workspaceId: string, scheduleId: string): Promise<{ token: string; schedule: Schedule }>;
    deleteApiToken(workspaceId: string, scheduleId: string): Promise<{ schedule: Schedule }>;
    events(workspaceId: string, scheduleId: string): Promise<ScheduleEventsResponse>;
    /** What the server says about a cron expression: the reason it is wrong, or its description and next run. */
    checkCron(expression: string, options?: { signal?: AbortSignal }): Promise<CronCheck>;
    refine(
        workspaceId: string,
        request: { instructions: string; hint?: string; model?: string },
        options?: { signal?: AbortSignal },
    ): Promise<{ refined: string; raw: string }>;
}

export interface CronCheck { error: string; text: string; nextRun: string | null; timeZone: string }

const LIST_OPS = new Set(['one_of', 'not_one_of']);
const iso = (t: Parameters<typeof timestampDate>[0] | undefined) => t ? timestampDate(t).toISOString() : undefined;

const RUN_STATUS: Record<number, ScheduleRunRecord['status']> = {
    [AutomationRunStatus.RUNNING]: 'running',
    [AutomationRunStatus.SUCCEEDED]: 'completed',
    [AutomationRunStatus.FAILED]: 'failed',
    [AutomationRunStatus.CANCELLED]: 'cancelled',
    [AutomationRunStatus.MISSED]: 'missed',
};

/** An automation run as the schedule's run record. */
function scheduleRunOf(run: AutomationRun, scheduleId: string): ScheduleRunRecord {
    return {
        id: run.id,
        scheduleId,
        startedAt: iso(run.startedAt) ?? '',
        ...(run.finishedAt ? { completedAt: iso(run.finishedAt) } : {}),
        status: RUN_STATUS[run.status] ?? 'failed',
        trigger: run.trigger as ScheduleRunRecord['trigger'],
        ...(run.summary ? { summary: run.summary } : {}),
        ...(run.error ? { error: run.error } : {}),
        ...(run.durationMs > 0n ? { durationMs: Number(run.durationMs) } : {}),
        ...(run.chatId ? { processId: run.chatId } : {}),
        ...(run.taskId ? { taskId: run.taskId } : {}),
    };
}

/** An automation as the schedule the UI shows; `id` is the schedule's own id within its workspace. */
export function scheduleOf(a: Automation): Schedule {
    const cron = a.triggers.find(t => t.kind.case === 'cron');
    const api = a.triggers.find(t => t.kind.case === 'api');
    const action = a.action;
    const scheduleId = decodeAutomationId(a.id)?.scheduleId ?? a.id;
    return {
        id: scheduleId,
        name: a.name,
        target: action?.prompt ?? '',
        targetType: action?.kind === AutomationActionKind.SCRIPT ? 'script' : 'prompt',
        cron: cron?.kind.case === 'cron' ? cron.kind.value.expression : null,
        cronDescription: cron?.kind.case === 'cron' ? (language !== 'en' && describeCron(cron.kind.value.expression)) || cron.kind.value.text || null : null,
        ...(cron?.kind.case === 'cron' && cron.kind.value.error ? { cronError: cron.kind.value.error, ...(cron.kind.value.stillRuns ? { cronStillRuns: true } : {}) } : {}),
        ...(cron?.kind.case === 'cron' && cron.kind.value.timeZone ? { cronTimeZone: cron.kind.value.timeZone } : {}),
        api: api?.kind.case === 'api' ? { createdAt: iso(api.kind.value.createdAt) ?? '' } : null,
        events: a.triggers.flatMap(t => t.kind.case === 'repoEvent' ? [{
            event: t.kind.value.event as RepoEventTrigger['event'],
            ...(t.kind.value.actions.length ? { actions: t.kind.value.actions } : {}),
            ...(t.kind.value.filters.length ? { filters: t.kind.value.filters.map(f => ({ field: f.field, op: f.op, value: LIST_OPS.has(f.op) ? f.values : f.values[0] ?? '' })) as RepoEventFilter[] } : {}),
        }] : []),
        params: { ...(action?.params ?? {}) },
        onFailure: a.onFailureStop ? 'stop' : 'notify',
        status: a.state === AutomationState.PAUSED ? 'paused' : a.state === AutomationState.STOPPED ? 'stopped' : 'active',
        isRunning: a.running,
        nextRun: iso(a.nextRunAt) ?? null,
        ...(a.lastRun ? { lastRun: scheduleRunOf(a.lastRun, scheduleId) } : {}),
        createdAt: iso(a.createdAt) ?? '',
        ...(action?.outputFolder ? { outputFolder: action.outputFolder } : {}),
        ...(action?.model ? { model: action.model } : {}),
        mode: (action?.mode || 'autopilot') as Schedule['mode'],
        ...(action?.provider ? { provider: action.provider as Schedule['provider'] } : {}),
        chatPolicy: action?.chatPolicy === AutomationChatPolicy.ONE_PER_ITEM ? 'one-per-item' : 'new-per-run',
        source: a.source === AutomationSource.REPO ? 'repo' : 'user',
    };
}

const STATE_OF: Record<string, AutomationState> = { active: AutomationState.ACTIVE, paused: AutomationState.PAUSED, stopped: AutomationState.STOPPED };

/**
 * The fields of a create/update request as an automation plus the update mask paths those fields set. Throws
 * RangeError for a targetType or onFailure the proto cannot express.
 */
export function automationFromSchedule(body: Record<string, unknown>, current?: Automation): { automation: Automation; paths: string[] } {
    const has = (k: string) => body[k] !== undefined;
    const paths: string[] = [];
    if (has('targetType') && body.targetType !== 'prompt' && body.targetType !== 'script') {
        throw new RangeError('targetType must be "prompt" or "script"');
    }
    if (has('onFailure') && body.onFailure !== 'stop' && body.onFailure !== 'notify') {
        throw new RangeError('onFailure must be "notify" or "stop"');
    }
    const automation = current ? clone(AutomationSchema, current) : create(AutomationSchema, {});
    automation.action ??= create(AutomationActionSchema, { kind: AutomationActionKind.PROMPT, mode: 'autopilot' });
    if (has('name')) {automation.name = String(body.name); paths.push('name');}
    if (has('cron') || has('events')) {
        const kept = automation.triggers.filter(t => t.kind.case !== 'cron' && t.kind.case !== 'repoEvent' && t.kind.case !== 'api');
        const cronValue = has('cron') ? body.cron : automation.triggers.find(t => t.kind.case === 'cron')?.kind.value;
        const cronText = typeof cronValue === 'string' ? cronValue
            : cronValue && typeof cronValue === 'object' && 'expression' in cronValue ? String((cronValue as { expression: string }).expression) : '';
        const events = has('events') ? (Array.isArray(body.events) ? body.events as RepoEventTrigger[] : [])
            : automation.triggers.flatMap(t => t.kind.case === 'repoEvent' ? [{ event: t.kind.value.event, actions: t.kind.value.actions,
                filters: t.kind.value.filters.map(f => ({ field: f.field, op: f.op, value: f.values })) }] : []);
        automation.triggers = [
            ...kept,
            ...(cronText.trim() ? [create(AutomationTriggerSchema, { kind: { case: 'cron', value: { expression: cronText.trim(), text: '' } } })] : []),
            ...events.map(e => create(AutomationTriggerSchema, { kind: { case: 'repoEvent', value: {
                event: e.event, actions: e.actions ?? [],
                filters: (e.filters ?? []).map(f => ({ field: f.field, op: f.op, values: Array.isArray(f.value) ? f.value.map(String) : [String(f.value)] })),
            } } })),
        ];
        paths.push('triggers');
    }
    const actionKeys = ['target', 'targetType', 'params', 'outputFolder', 'model', 'mode', 'provider', 'chatPolicy'];
    if (actionKeys.some(has)) {
        const a = automation.action!;
        if (has('target')) {a.prompt = String(body.target);}
        if (has('targetType')) {a.kind = body.targetType === 'script' ? AutomationActionKind.SCRIPT : AutomationActionKind.PROMPT;}
        if (has('params')) {a.params = { ...(body.params as Record<string, string> ?? {}) };}
        if (has('outputFolder')) {a.outputFolder = String(body.outputFolder ?? '');}
        if (has('model')) {a.model = String(body.model ?? '');}
        if (has('mode')) {a.mode = String(body.mode ?? '');}
        if (has('provider')) {a.provider = body.provider ? String(body.provider) : '';}
        if (has('chatPolicy')) {a.chatPolicy = body.chatPolicy === 'one-per-item' ? AutomationChatPolicy.ONE_PER_ITEM : AutomationChatPolicy.NEW_PER_RUN;}
        paths.push('action');
    }
    if (has('status')) {automation.state = STATE_OF[String(body.status)] ?? AutomationState.UNSPECIFIED; paths.push('state');}
    if (has('onFailure')) {automation.onFailureStop = body.onFailure === 'stop'; paths.push('on_failure_stop');}
    return { automation, paths };
}


export function schedulesApi(client: Pick<CocClient, 'options'>): SchedulesApi {
    const rpc = createRpcClient(AutomationService, rpcTargetOf(client));
    const one = (a: Automation | undefined) => ({ schedule: scheduleOf(a!) });
    const api: SchedulesApi = {
        async list(workspaceId: string): Promise<Schedule[]> {
            const { automations } = await rpc.listAutomations({ ...automationScope(workspaceId), projectOnly: true });
            return automations.map(scheduleOf);
        },
        async create(workspaceId: string, request: CreateScheduleRequest): Promise<{ schedule: Schedule }> {
            const { automation } = automationFromSchedule(request as unknown as Record<string, unknown>);
            return one((await rpc.createAutomation({ ...automationScope(workspaceId), automation })).automation);
        },
        async update(workspaceId: string, scheduleId: string, request: UpdateScheduleRequest): Promise<{ schedule: Schedule }> {
            const current = (await rpc.getAutomation({ id: encodeAutomationId(workspaceId, scheduleId) })).automation!;
            const { automation, paths } = automationFromSchedule(request as unknown as Record<string, unknown>, current);
            if (paths.length === 0) {return one(current);}
            return one((await rpc.updateAutomation({ automation, updateMask: { paths } })).automation);
        },
        enable(workspaceId: string, scheduleId: string) { return api.update(workspaceId, scheduleId, { status: 'active' }); },
        disable(workspaceId: string, scheduleId: string) { return api.update(workspaceId, scheduleId, { status: 'paused' }); },
        async delete(workspaceId: string, scheduleId: string): Promise<{ deleted: true }> {
            await rpc.deleteAutomation({ id: encodeAutomationId(workspaceId, scheduleId) });
            return { deleted: true };
        },
        async run(workspaceId: string, scheduleId: string, body: { text?: string } = {}): Promise<{ run: ScheduleRunRecord }> {
            const { run } = await rpc.runAutomation({ id: encodeAutomationId(workspaceId, scheduleId), text: body.text ?? '' });
            return { run: scheduleRunOf(run!, scheduleId) };
        },
        async history(workspaceId: string, scheduleId: string): Promise<ScheduleRunRecord[]> {
            // An unknown schedule has no history.
            const { runs } = await rpc.listAutomationRuns({ id: encodeAutomationId(workspaceId, scheduleId) }).catch((e: unknown) => {
                if (e instanceof ConnectError && e.code === Code.NotFound) {return { runs: [] as AutomationRun[] };}
                throw e;
            });
            return runs.map(r => scheduleRunOf(r, scheduleId));
        },
        /** Moves it between the server's store ('user') and .github/schedules/ ('repo'); the id may change. */
        async move(workspaceId: string, scheduleId: string, destination: 'user' | 'repo'): Promise<{ schedule: Schedule }> {
            const current = (await rpc.getAutomation({ id: encodeAutomationId(workspaceId, scheduleId) })).automation!;
            const automation = clone(AutomationSchema, current);
            automation.source = destination === 'repo' ? AutomationSource.REPO : AutomationSource.USER;
            return one((await rpc.updateAutomation({ automation, updateMask: { paths: ['source'] } })).automation);
        },
        /** Turns on the API trigger, or rotates its token. The token is returned only here. */
        async createApiToken(workspaceId: string, scheduleId: string): Promise<{ token: string; schedule: Schedule }> {
            const automation = create(AutomationSchema, {
                id: encodeAutomationId(workspaceId, scheduleId),
                triggers: [{ kind: { case: 'api', value: {} } }],
            });
            const res = await rpc.updateAutomation({ automation, updateMask: { paths: ['api_token'] } });
            return { token: res.apiToken ?? '', ...one(res.automation) };
        },
        async deleteApiToken(workspaceId: string, scheduleId: string): Promise<{ schedule: Schedule }> {
            const automation = create(AutomationSchema, { id: encodeAutomationId(workspaceId, scheduleId) });
            return one((await rpc.updateAutomation({ automation, updateMask: { paths: ['api_token'] } })).automation);
        },
        /** Repo-event source status and recently skipped events. */
        async events(workspaceId: string, scheduleId: string): Promise<ScheduleEventsResponse> {
            const res = await rpc.getAutomation({ id: encodeAutomationId(workspaceId, scheduleId), includeEvents: true });
            const src = res.eventSource;
            return {
                source: {
                    state: (src?.state || 'idle') as ScheduleEventsResponse['source']['state'],
                    ...(src?.repo ? { repo: src.repo } : {}),
                    ...(src?.reason ? { reason: src.reason } : {}),
                    ...(src?.lastPolledAt ? { lastPolledAt: iso(src.lastPolledAt) } : {}),
                },
                skips: (res.skippedEvents ?? []).map(s => ({
                    at: iso(s.at) ?? '', event: s.event as RepoEventKind, action: s.action, summary: s.summary, url: s.url, reason: s.reason as RepoEventSkipReason,
                })),
            };
        },
        async checkCron(expression: string, options: { signal?: AbortSignal } = {}): Promise<CronCheck> {
            const res = await rpc.checkCronExpression({ expression }, options);
            return { error: res.error, text: res.text, nextRun: iso(res.nextRunAt) ?? null, timeZone: res.timeZone };
        },
        /** AI rewrite of a prompt routine's instructions, in the workspace's folder. */
        async refine(
            workspaceId: string,
            request: { instructions: string; hint?: string; model?: string },
            options: { signal?: AbortSignal } = {},
        ): Promise<{ refined: string; raw: string }> {
            const res = await rpc.createAutomation({
                ...automationScope(workspaceId), validateOnly: true, refinePrompt: true, refineHint: request.hint ?? '',
                automation: create(AutomationSchema, { action: { kind: AutomationActionKind.PROMPT, prompt: request.instructions, model: request.model ?? '' } }),
            }, options);
            return { refined: res.automation?.action?.prompt ?? '', raw: res.rawPrompt ?? '' };
        },
    };
    return api;
}
