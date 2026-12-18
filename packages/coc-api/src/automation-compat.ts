/**
 * Automations in the shape of the old schedule REST records, for clients that
 * still keep that shape (the dashboard's schedule views), and the opaque
 * automation id the server builds from a workspace and a schedule id.
 */
import { clone, create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { timestampDate, timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
    AutomationActionKind, AutomationActionSchema, AutomationTriggerSchema, AutomationChatPolicy, AutomationRunStatus, AutomationSchema, AutomationSource, AutomationState,
    type Automation, type AutomationRun, type RepoEventSkip, type RepoEventSource,
} from './gen/coc/v1/automation_pb';

export function toBase64Url(text: string): string {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (const b of bytes) {binary += String.fromCharCode(b);}
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): string {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
}

/** The automation id of a workspace's schedule: base64url of `[workspaceId, scheduleId]`. */
export function encodeAutomationId(workspaceId: string, scheduleId: string): string {
    return toBase64Url(JSON.stringify([workspaceId, scheduleId]));
}

/** The workspace and schedule an automation id names, or undefined when it isn't one. */
export function decodeAutomationId(id: string): { workspaceId: string; scheduleId: string } | undefined {
    try {
        const [workspaceId, scheduleId] = JSON.parse(fromBase64Url(id)) as unknown[];
        if (typeof workspaceId === 'string' && typeof scheduleId === 'string' && workspaceId && scheduleId) {return { workspaceId, scheduleId };}
    } catch { /* not an automation id */ }
    return undefined;
}

/** A repo-event trigger in the REST shape. */
export interface ScheduleEventJson {
    event: string;
    actions?: string[];
    filters?: { field: string; op: string; value: string | string[] }[];
}

/** A schedule in the REST shape. */
export interface ScheduleJson {
    id: string;
    name: string;
    target: string;
    targetType: 'prompt' | 'script';
    cron: string | null;
    cronDescription: string | null;
    /** IANA zone the server reads `cron` in. */
    cronTimeZone?: string;
    api: { createdAt: string } | null;
    events: ScheduleEventJson[];
    params: Record<string, string>;
    onFailure: 'notify' | 'stop';
    status: 'active' | 'paused' | 'stopped';
    isRunning: boolean;
    nextRun: string | null;
    createdAt: string;
    outputFolder?: string;
    model?: string;
    mode: string;
    provider?: string;
    chatPolicy: 'new-per-run' | 'one-per-item';
    source: 'user' | 'repo';
}

/** A run in the REST shape. */
export interface ScheduleRunJson {
    id: string;
    scheduleId: string;
    startedAt: string;
    completedAt?: string;
    status: 'running' | 'completed' | 'failed' | 'missed';
    trigger: string;
    summary?: string;
    error?: string;
    durationMs?: number;
    processId?: string;
    taskId?: string;
}

const LIST_OPS = new Set(['one_of', 'not_one_of']);
const iso = (t: Parameters<typeof timestampDate>[0] | undefined) => t ? timestampDate(t).toISOString() : undefined;

const RUN_STATUS_JSON: Record<number, ScheduleRunJson['status']> = {
    [AutomationRunStatus.RUNNING]: 'running',
    [AutomationRunStatus.SUCCEEDED]: 'completed',
    [AutomationRunStatus.FAILED]: 'failed',
    [AutomationRunStatus.MISSED]: 'missed',
};

export function automationRunToJson(run: AutomationRun, scheduleId: string): ScheduleRunJson {
    return {
        id: run.id,
        scheduleId,
        startedAt: iso(run.startedAt) ?? '',
        ...(run.finishedAt ? { completedAt: iso(run.finishedAt) } : {}),
        status: RUN_STATUS_JSON[run.status] ?? 'failed',
        trigger: run.trigger,
        ...(run.summary ? { summary: run.summary } : {}),
        ...(run.error ? { error: run.error } : {}),
        ...(run.durationMs > 0n ? { durationMs: Number(run.durationMs) } : {}),
        ...(run.chatId ? { processId: run.chatId } : {}),
        ...(run.taskId ? { taskId: run.taskId } : {}),
    };
}

/** An automation as the REST schedule record; `id` is the schedule's own id within its workspace. */
export function automationToScheduleJson(a: Automation): ScheduleJson {
    const cron = a.triggers.find(t => t.kind.case === 'cron');
    const api = a.triggers.find(t => t.kind.case === 'api');
    const action = a.action;
    return {
        id: decodeAutomationId(a.id)?.scheduleId ?? a.id,
        name: a.name,
        target: action?.prompt ?? '',
        targetType: action?.kind === AutomationActionKind.SCRIPT ? 'script' : 'prompt',
        cron: cron?.kind.case === 'cron' ? cron.kind.value.expression : null,
        cronDescription: cron?.kind.case === 'cron' ? cron.kind.value.text || null : null,
        ...(cron?.kind.case === 'cron' && cron.kind.value.timeZone ? { cronTimeZone: cron.kind.value.timeZone } : {}),
        api: api?.kind.case === 'api' ? { createdAt: iso(api.kind.value.createdAt) ?? '' } : null,
        events: a.triggers.flatMap(t => t.kind.case === 'repoEvent' ? [{
            event: t.kind.value.event,
            ...(t.kind.value.actions.length ? { actions: t.kind.value.actions } : {}),
            ...(t.kind.value.filters.length ? { filters: t.kind.value.filters.map(f => ({ field: f.field, op: f.op, value: LIST_OPS.has(f.op) ? f.values : f.values[0] ?? '' })) } : {}),
        }] : []),
        params: { ...(action?.params ?? {}) },
        onFailure: a.onFailureStop ? 'stop' : 'notify',
        status: a.state === AutomationState.PAUSED ? 'paused' : a.state === AutomationState.STOPPED ? 'stopped' : 'active',
        isRunning: a.running,
        nextRun: iso(a.nextRunAt) ?? null,
        createdAt: iso(a.createdAt) ?? '',
        ...(action?.outputFolder ? { outputFolder: action.outputFolder } : {}),
        ...(action?.model ? { model: action.model } : {}),
        mode: action?.mode || 'autopilot',
        ...(action?.provider ? { provider: action.provider } : {}),
        chatPolicy: action?.chatPolicy === AutomationChatPolicy.ONE_PER_ITEM ? 'one-per-item' : 'new-per-run',
        source: a.source === AutomationSource.REPO ? 'repo' : 'user',
    };
}

const STATE_OF: Record<string, AutomationState> = { active: AutomationState.ACTIVE, paused: AutomationState.PAUSED, stopped: AutomationState.STOPPED };

/** The fields of a REST create/update body, as an automation plus the update mask paths those fields set. */
/** Throws RangeError for a targetType or onFailure the proto cannot express. */
export function scheduleBodyToAutomation(body: Record<string, unknown>, current?: Automation): { automation: Automation; paths: string[] } {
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
        const events = has('events') ? (Array.isArray(body.events) ? body.events as ScheduleEventJson[] : [])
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

/** Test and fixture helper: a timestamp from an ISO string. */
export const automationTimestamp = (value: string) => timestampFromDate(new Date(value));

/** The calls a schedule facade needs from an AutomationService client. */
export interface AutomationCalls {
    listAutomations(req: { projectId?: string; repoId?: string; projectOnly?: boolean; skipLastRun?: boolean }): Promise<{ automations: Automation[] }>;
    getAutomation(req: { id: string; includeEvents?: boolean }): Promise<{ automation?: Automation; eventSource?: RepoEventSource; skippedEvents?: RepoEventSkip[] }>;
    createAutomation(
        req: { projectId?: string; repoId?: string; automation: Automation; validateOnly?: boolean; refinePrompt?: boolean; refineHint?: string },
        options?: { signal?: AbortSignal },
    ): Promise<{ automation?: Automation; rawPrompt?: string }>;
    updateAutomation(req: { automation: Automation; updateMask: { paths: string[] } }): Promise<{ automation?: Automation; apiToken?: string }>;
    deleteAutomation(req: { id: string }): Promise<unknown>;
    runAutomation(req: { id: string; text?: string }): Promise<{ run?: AutomationRun }>;
    listAutomationRuns(req: { id: string }): Promise<{ runs: AutomationRun[] }>;
}

/** Project workspaces (`group-…`) scope by project; any other workspace is a repo. */
export function automationScope(workspaceId: string): { projectId: string } | { repoId: string } {
    return workspaceId.startsWith('group-') ? { projectId: workspaceId } : { repoId: workspaceId };
}

/**
 * One workspace's schedules over AutomationService, with the answers of the
 * removed `/api/workspaces/:id/schedules*` routes. Schedule ids are the raw ids
 * within the workspace, as the kept routes (move, fire, api-token, events) use.
 */
export function createScheduleFacade(client: AutomationCalls) {
    const one = (a: Automation | undefined) => ({ schedule: automationToScheduleJson(a!) });
    return {
        async list(workspaceId: string): Promise<ScheduleJson[]> {
            const { automations } = await client.listAutomations({ ...automationScope(workspaceId), projectOnly: true, skipLastRun: true });
            return automations.map(automationToScheduleJson);
        },
        async create(workspaceId: string, body: object): Promise<{ schedule: ScheduleJson }> {
            const { automation } = scheduleBodyToAutomation(body as Record<string, unknown>);
            return one((await client.createAutomation({ ...automationScope(workspaceId), automation })).automation);
        },
        async update(workspaceId: string, scheduleId: string, body: object): Promise<{ schedule: ScheduleJson }> {
            const current = (await client.getAutomation({ id: encodeAutomationId(workspaceId, scheduleId) })).automation!;
            const { automation, paths } = scheduleBodyToAutomation(body as Record<string, unknown>, current);
            if (paths.length === 0) {return one(current);}
            return one((await client.updateAutomation({ automation, updateMask: { paths } })).automation);
        },
        enable(workspaceId: string, scheduleId: string) { return this.update(workspaceId, scheduleId, { status: 'active' }); },
        disable(workspaceId: string, scheduleId: string) { return this.update(workspaceId, scheduleId, { status: 'paused' }); },
        async delete(workspaceId: string, scheduleId: string): Promise<{ deleted: true }> {
            await client.deleteAutomation({ id: encodeAutomationId(workspaceId, scheduleId) });
            return { deleted: true };
        },
        async run(workspaceId: string, scheduleId: string, body: { text?: string } = {}): Promise<{ run: ScheduleRunJson }> {
            const { run } = await client.runAutomation({ id: encodeAutomationId(workspaceId, scheduleId), text: body.text ?? '' });
            return { run: automationRunToJson(run!, scheduleId) };
        },
        async history(workspaceId: string, scheduleId: string): Promise<ScheduleRunJson[]> {
            // The history route answered an empty list for an unknown schedule.
            const { runs } = await client.listAutomationRuns({ id: encodeAutomationId(workspaceId, scheduleId) }).catch((e: unknown) => {
                if (e instanceof ConnectError && e.code === Code.NotFound) {return { runs: [] as AutomationRun[] };}
                throw e;
            });
            return runs.map(r => automationRunToJson(r, scheduleId));
        },
        /** Moves it between the server's store ('user') and .github/schedules/ ('repo'); the id may change. */
        async move(workspaceId: string, scheduleId: string, destination: 'user' | 'repo'): Promise<{ schedule: ScheduleJson }> {
            const current = (await client.getAutomation({ id: encodeAutomationId(workspaceId, scheduleId) })).automation!;
            const automation = clone(AutomationSchema, current);
            automation.source = destination === 'repo' ? AutomationSource.REPO : AutomationSource.USER;
            return one((await client.updateAutomation({ automation, updateMask: { paths: ['source'] } })).automation);
        },
        /** Turns on the API trigger, or rotates its token. The token is returned only here. */
        async createApiToken(workspaceId: string, scheduleId: string): Promise<{ token: string; schedule: ScheduleJson }> {
            const automation = create(AutomationSchema, {
                id: encodeAutomationId(workspaceId, scheduleId),
                triggers: [{ kind: { case: 'api', value: {} } }],
            });
            const res = await client.updateAutomation({ automation, updateMask: { paths: ['api_token'] } });
            return { token: res.apiToken ?? '', ...one(res.automation) };
        },
        async deleteApiToken(workspaceId: string, scheduleId: string): Promise<{ schedule: ScheduleJson }> {
            const automation = create(AutomationSchema, { id: encodeAutomationId(workspaceId, scheduleId) });
            return one((await client.updateAutomation({ automation, updateMask: { paths: ['api_token'] } })).automation);
        },
        /** Repo-event source status and recently skipped events. */
        async events(workspaceId: string, scheduleId: string): Promise<ScheduleEventsJson> {
            const res = await client.getAutomation({ id: encodeAutomationId(workspaceId, scheduleId), includeEvents: true });
            const src = res.eventSource;
            return {
                source: {
                    state: (src?.state || 'idle') as ScheduleEventsJson['source']['state'],
                    ...(src?.repo ? { repo: src.repo } : {}),
                    ...(src?.reason ? { reason: src.reason } : {}),
                    ...(src?.lastPolledAt ? { lastPolledAt: iso(src.lastPolledAt) } : {}),
                },
                skips: (res.skippedEvents ?? []).map(s => ({
                    at: iso(s.at) ?? '', event: s.event, action: s.action, summary: s.summary, url: s.url, reason: s.reason,
                })),
            };
        },
        /** AI rewrite of a prompt routine's instructions, in the workspace's folder. */
        async refine(
            workspaceId: string,
            request: { instructions: string; hint?: string; model?: string },
            options: { signal?: AbortSignal } = {},
        ): Promise<{ refined: string; raw: string }> {
            const res = await client.createAutomation({
                ...automationScope(workspaceId), validateOnly: true, refinePrompt: true, refineHint: request.hint ?? '',
                automation: create(AutomationSchema, { action: { kind: AutomationActionKind.PROMPT, prompt: request.instructions, model: request.model ?? '' } }),
            }, options);
            return { refined: res.automation?.action?.prompt ?? '', raw: res.rawPrompt ?? '' };
        },
    };
}

/** GET /schedules/:id/events, as it answered. */
export interface ScheduleEventsJson {
    source: { state: 'idle' | 'ok' | 'unavailable' | 'error'; repo?: string; reason?: string; lastPolledAt?: string };
    skips: { at: string; event: string; action: string; summary: string; url: string; reason: string }[];
}

export type ScheduleFacade = ReturnType<typeof createScheduleFacade>;
