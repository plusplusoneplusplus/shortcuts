import type { RalphSessionOps } from '../ralph/ralph-session-ops';
import { createRalphAutomations, ralphKeyOf } from './ralph-automations';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    AutomationActionKind, AutomationActionSchema, AutomationChatPolicy, AutomationRunSchema, AutomationRunStatus, AutomationSchema, AutomationService,
    AutomationSource, AutomationState,
    decodeAutomationId, encodeAutomationId,
    type Automation, type AutomationRun, type AutomationTrigger,
} from '@plusplusoneplusplus/coc-api';
import type { RepoEventTrigger } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { serverTimeZone } from './server-service';
import { inspectCron, type ScheduleEntry, type ScheduleManager, type ScheduleRunRecord } from '../schedule/schedule-manager';
import { normalizeScheduleMode, parseScheduleCreateBody, parseScheduleUpdateBody } from '@plusplusoneplusplus/coc-native';
import { repoScheduleOnBlockError as repoOnBlockError } from '@plusplusoneplusplus/coc-native';
import { isChatAutomationKey, type ChatAutomations } from './chat-automations';
import { createDreamAutomations, DREAMS_AUTOMATION_KEY } from './dream-automations';
import type { DreamOps } from '../dreams/dream-ops';
import { RefineError, type ScheduleExtras } from '../schedule/schedule-extras';
import { automationWorkspaceIds } from '../schedule/schedule-context';
import { checkUpdateMask } from './paging';

export interface AutomationServiceDeps {
    dataDir: string;
    store: Pick<ProcessStore, 'getWorkspaces'>;
    manager: Pick<ScheduleManager, 'getSchedules' | 'getSchedule' | 'addSchedule' | 'updateSchedule' | 'removeSchedule'
        | 'removeRepoSchedule' | 'triggerRun' | 'getRunHistory' | 'isRunning' | 'registerWorkspacePath'>
        & Partial<Pick<ScheduleManager, 'moveSchedule' | 'createApiToken' | 'deleteApiToken'>>;
    /** A chat's own loops and pull request watches. */
    chats?: ChatAutomations;
    /** Dream cards and runs (ListDreamCards, UpdateDreamCard, RunAutomation on a dreams id). */
    dreams?: DreamOps;
    /** Prompt refinement and repo-event status (schedule/schedule-extras.ts). */
    extras?: ScheduleExtras;
    /** Ralph sessions (ListAutomations ralph, CreateAutomation ralph, RunAutomation ralph actions); Unimplemented without it. */
    ralphSessions?: RalphSessionOps;
}

/** The workspace and schedule an automation id names; NotFound when it isn't one. */
function decodeId(id: string): { workspaceId: string; scheduleId: string } {
    const decoded = decodeAutomationId(id);
    if (!decoded) {throw new ConnectError(`automation ${id} not found`, Code.NotFound);}
    return decoded;
}

const ts = (value: string | null | undefined) => {
    const date = value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

const RUN_STATUS: Record<string, AutomationRunStatus> = {
    running: AutomationRunStatus.RUNNING,
    completed: AutomationRunStatus.SUCCEEDED,
    failed: AutomationRunStatus.FAILED,
    cancelled: AutomationRunStatus.CANCELLED,
    missed: AutomationRunStatus.MISSED,
};

export function toAutomationRun(run: ScheduleRunRecord): AutomationRun {
    return create(AutomationRunSchema, {
        id: run.id,
        status: RUN_STATUS[run.status] ?? AutomationRunStatus.UNSPECIFIED,
        trigger: run.trigger ?? '',
        startedAt: ts(run.startedAt),
        finishedAt: ts(run.completedAt),
        chatId: run.processId ?? '',
        taskId: run.taskId ?? '',
        error: run.error ?? '',
        summary: run.summary ?? '',
        durationMs: BigInt(Math.max(0, Math.round(run.durationMs ?? 0))),
    });
}

const LIST_OPS = new Set(['one_of', 'not_one_of']);

function eventTriggerOf(e: RepoEventTrigger): AutomationTrigger {
    return {
        $typeName: 'coc.v1.AutomationTrigger',
        kind: {
            case: 'repoEvent', value: {
                $typeName: 'coc.v1.RepoEventTrigger', event: e.event, actions: e.actions ?? [],
                filters: (e.filters ?? []).map(f => ({ $typeName: 'coc.v1.RepoEventFilter', field: f.field, op: f.op, values: Array.isArray(f.value) ? f.value : [f.value] })),
            },
        },
    } as AutomationTrigger;
}

/** The REST-shaped trigger fields (`cron`, `events`) for an automation's triggers; api triggers are read-only. */
function triggerFields(triggers: AutomationTrigger[]): { cron: string | null; events: unknown[] } {
    for (const trigger of triggers) {
        const kind = trigger.kind.case;
        if (kind !== 'cron' && kind !== 'repoEvent' && kind !== 'api') {
            throw new ConnectError(`unsupported schedule trigger kind: ${kind ?? 'unset'}`, Code.InvalidArgument);
        }
    }
    const cron = triggers.find(t => t.kind.case === 'cron');
    const events = triggers.flatMap(t => t.kind.case === 'repoEvent' ? [{
        event: t.kind.value.event,
        ...(t.kind.value.actions.length ? { actions: t.kind.value.actions } : {}),
        ...(t.kind.value.filters.length ? {
            filters: t.kind.value.filters.map(f => ({ field: f.field, op: f.op, value: LIST_OPS.has(f.op) ? f.values : f.values[0] ?? '' })),
        } : {}),
    }] : []);
    return { cron: cron?.kind.case === 'cron' ? cron.kind.value.expression.trim() || null : null, events };
}

const STATE_TO_STATUS: Record<number, string> = {
    [AutomationState.ACTIVE]: 'active', [AutomationState.PAUSED]: 'paused', [AutomationState.STOPPED]: 'stopped',
};

/** A schedule REST body for the fields an automation sets, so the schedule parsers validate it. */
function scheduleBody(a: Automation, paths: readonly string[] | undefined): Record<string, unknown> {
    const has = (p: string) => !paths || paths.includes(p);
    const body: Record<string, unknown> = {};
    if (has('name')) {body.name = a.name;}
    if (has('triggers')) {Object.assign(body, triggerFields(a.triggers));}
    if (has('state') && STATE_TO_STATUS[a.state]) {body.status = STATE_TO_STATUS[a.state];}
    if (has('on_failure_stop')) {body.onFailure = a.onFailureStop ? 'stop' : 'notify';}
    if (has('action') && a.action) {
        Object.assign(body, {
            target: a.action.prompt,
            targetType: a.action.kind === AutomationActionKind.SCRIPT ? 'script' : 'prompt',
            params: a.action.params,
            outputFolder: a.action.outputFolder,
            model: a.action.model,
            mode: a.action.mode || 'autopilot',
            provider: a.action.provider || (paths ? null : undefined),
            chatPolicy: a.action.chatPolicy === AutomationChatPolicy.ONE_PER_ITEM ? 'one-per-item' : 'new-per-run',
        });
    }
    return body;
}

const UPDATABLE = new Set(['name', 'triggers', 'action', 'state', 'on_failure_stop', 'source', 'api_token']);
/** Paths UpdateAutomation applies itself, not through the schedule update body. */
const EXTRA_PATHS = new Set(['source', 'api_token']);

/** AutomationService over the schedule manager: one automation = one schedule. */
export function registerAutomationService(router: ConnectRouter, deps: AutomationServiceDeps): void {
    const { manager } = deps;
    const dreams = createDreamAutomations(deps.dreams);
    const ralph = createRalphAutomations({ ops: deps.ralphSessions, dataDir: deps.dataDir });

    async function ensureLoaded(workspaceId: string): Promise<void> {
        const ws = (await deps.store.getWorkspaces()).find(w => w.id === workspaceId);
        if (ws?.rootPath) {await manager.registerWorkspacePath(workspaceId, ws.rootPath);}
    }

    function toAutomation(workspaceId: string, s: ScheduleEntry, withLastRun: boolean): Automation {
        // An expression saved before the check existed stays, with its reason.
        const report = s.cron ? inspectCron(s.cron, new Date(), serverTimeZone()) : null;
        const next = s.status === 'active' ? report?.next ?? null : null;
        const last = withLastRun ? manager.getRunHistory(workspaceId, s.id)[0] : undefined;
        const triggers: AutomationTrigger[] = [
            ...(s.cron ? [{ $typeName: 'coc.v1.AutomationTrigger', kind: { case: 'cron', value: { $typeName: 'coc.v1.CronTrigger', expression: s.cron, text: report?.error ? '' : report?.description ?? '', timeZone: serverTimeZone(), error: report?.error ?? '', stillRuns: report?.stillRuns ?? false } } } as AutomationTrigger] : []),
            ...(s.events ?? []).map(eventTriggerOf),
            ...(s.api ? [{ $typeName: 'coc.v1.AutomationTrigger', kind: { case: 'api', value: { $typeName: 'coc.v1.ApiTrigger', createdAt: ts(s.api.createdAt) } } } as AutomationTrigger] : []),
        ];
        const group = isRepoGroupWorkspaceId(workspaceId);
        return create(AutomationSchema, {
            id: encodeAutomationId(workspaceId, s.id),
            name: s.name,
            projectId: group ? workspaceId : '',
            repoId: group ? '' : workspaceId,
            triggers,
            action: {
                kind: s.targetType === 'script' ? AutomationActionKind.SCRIPT : AutomationActionKind.PROMPT,
                prompt: s.target,
                provider: s.provider ?? '',
                model: s.model ?? '',
                mode: normalizeScheduleMode(s.mode) ?? s.mode ?? 'autopilot',
                outputFolder: s.outputFolder ?? '',
                chatPolicy: s.chatPolicy === 'one-per-item' ? AutomationChatPolicy.ONE_PER_ITEM : AutomationChatPolicy.NEW_PER_RUN,
                params: s.params ?? {},
            },
            state: s.status === 'active' ? AutomationState.ACTIVE : s.status === 'paused' ? AutomationState.PAUSED : AutomationState.STOPPED,
            onFailureStop: s.onFailure === 'stop',
            source: s.source === 'repo' ? AutomationSource.REPO : AutomationSource.USER,
            createdAt: ts(s.createdAt),
            running: manager.isRunning(s.id, workspaceId),
            nextRunAt: next ? timestampFromDate(next) : undefined,
            lastRun: last ? toAutomationRun(last) : undefined,
        });
    }

    /** The chat automation an id names, or undefined for a schedule id. */
    function chatKey(id: string): { workspaceId: string; key: string } | undefined {
        const { workspaceId, scheduleId } = decodeId(id);
        if (!isChatAutomationKey(scheduleId)) {return undefined;}
        if (!deps.chats) {throw new ConnectError(`automation ${id} not found`, Code.NotFound);}
        return { workspaceId, key: scheduleId };
    }

    function notForChats(id: string, verb: string): void {
        if (chatKey(id)) {throw new ConnectError(`a chat automation can't ${verb}`, Code.FailedPrecondition);}
    }

    async function find(id: string): Promise<{ workspaceId: string; entry: ScheduleEntry }> {
        const { workspaceId, scheduleId } = decodeId(id);
        await ensureLoaded(workspaceId);
        const entry = manager.getSchedule(workspaceId, scheduleId);
        if (!entry) {throw new ConnectError(`automation ${id} not found`, Code.NotFound);}
        return { workspaceId, entry };
    }

    const impl: ServiceImpl<typeof AutomationService> = {
        async listAutomations(req) {
            if (req.ralph) {return { automations: await ralph.list(req.repoId, req.awaitingInputOnly, req.repoIds) };}
            const workspaceIds = await automationWorkspaceIds(deps, req);
            const scoped = !!(req.projectId || req.repoId);
            const chats = (req.chatId || req.includeChats) && deps.chats
                ? deps.chats.list(scoped ? workspaceIds : undefined, req.chatId)
                : [];
            if (req.chatId) {return { automations: chats };}
            const lists = await Promise.all(workspaceIds.map(async workspaceId => {
                await ensureLoaded(workspaceId).catch(() => { /* unreadable folder: user schedules only */ });
                return manager.getSchedules(workspaceId).map(s => toAutomation(workspaceId, s, !req.skipLastRun));
            }));
            return { automations: [...lists.flat(), ...chats] };
        },

        async getAutomation(req) {
            const ralphKey = ralphKeyOf(req.id);
            if (ralphKey) {return { automation: await ralph.get(ralphKey.repoId, ralphKey.sessionId) };}
            const chat = chatKey(req.id);
            if (chat) {return { automation: await deps.chats!.get(chat.workspaceId, chat.key, req.id) };}
            const { workspaceId, entry } = await find(req.id);
            if (!req.includeEvents) {return { automation: toAutomation(workspaceId, entry, true) };}
            const events = deps.extras?.events;
            const source = events?.status(workspaceId) ?? { state: 'idle' as const };
            return {
                automation: toAutomation(workspaceId, entry, true),
                eventSource: { state: source.state, repo: source.repo ?? '', reason: source.reason ?? '', lastPolledAt: ts(source.lastPolledAt) },
                skippedEvents: (events?.skips(workspaceId, entry.id) ?? []).map(skip => ({
                    at: ts(skip.at), event: skip.event, action: skip.action, summary: skip.summary, url: skip.url, reason: skip.reason,
                })),
            };
        },

        async createAutomation(req) {
            if (req.ralph) {return { ralph: await ralph.start(req.ralph) };}
            if (!!req.projectId === !!req.repoId) {throw new ConnectError('set exactly one of project_id and repo_id', Code.InvalidArgument);}
            if (!req.automation) {throw new ConnectError('automation is required', Code.InvalidArgument);}
            if (req.chatId) {
                if (req.validateOnly) {throw new ConnectError('validate_only is not for chat automations', Code.InvalidArgument);}
                if (!deps.chats) {throw new ConnectError('chat automations are off on this server', Code.Unimplemented);}
                return { automation: await deps.chats.create(req) };
            }
            if (req.runOnce) {throw new ConnectError('run_once needs chat_id', Code.InvalidArgument);}
            const workspaceId = req.projectId || req.repoId;
            const body = scheduleBody(req.automation, undefined);
            if (req.refinePrompt) {
                if (!req.validateOnly) {throw new ConnectError('refine_prompt needs validate_only', Code.InvalidArgument);}
                return refinePrompt(workspaceId, req.automation, req.refineHint);
            }
            const parsed = parseScheduleCreateBody(body, serverTimeZone());
            if (!parsed.ok) {throw new ConnectError(parsed.error, Code.InvalidArgument);}
            if (req.validateOnly) {return { automation: req.automation };}
            await ensureLoaded(workspaceId);
            let entry: ScheduleEntry;
            try {
                entry = await manager.addSchedule(workspaceId, parsed.value);
            } catch (error) {
                throw new ConnectError(error instanceof Error ? error.message : 'Failed to create the automation', Code.InvalidArgument);
            }
            return { automation: toAutomation(workspaceId, entry, false) };
        },

        async updateAutomation(req) {
            if (!req.automation?.id) {throw new ConnectError('automation.id is required', Code.InvalidArgument);}
            if (ralphKeyOf(req.automation.id)) {throw new ConnectError('a Ralph session changes through RunAutomation ralph actions', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            checkUpdateMask(paths, UPDATABLE);
            const chat = chatKey(req.automation.id);
            if (chat) {
                if (paths.some(p => p !== 'state')) {throw new ConnectError('a chat automation takes only state', Code.InvalidArgument);}
                return { automation: await deps.chats!.setState(chat.workspaceId, chat.key, req.automation.id, req.automation.state) };
            }
            const { workspaceId, entry } = await find(req.automation.id);
            const plain = paths.filter(p => !EXTRA_PATHS.has(p));
            let updated: ScheduleEntry = entry;
            if (plain.length > 0) {
                const parsed = parseScheduleUpdateBody(scheduleBody(req.automation, plain), serverTimeZone());
                if (!parsed.ok) {throw new ConnectError(parsed.error, Code.InvalidArgument);}
                if (parsed.value.events !== undefined && entry.source === 'repo') {
                    const onError = repoOnBlockError(parsed.value.events ?? []);
                    if (onError) {throw new ConnectError(onError, Code.InvalidArgument);}
                }
                let next;
                try {
                    next = await manager.updateSchedule(workspaceId, entry.id, parsed.value);
                } catch (error) {
                    // The store refuses a changed wrong cron; the front reports it as a bad request.
                    if (error instanceof Error && error.message.includes('Invalid cron expression')) {
                        throw new ConnectError(error.message, Code.InvalidArgument);
                    }
                    throw error;
                }
                if (!next) {throw new ConnectError(`automation ${req.automation.id} not found`, Code.NotFound);}
                updated = next;
            }
            let apiToken = '';
            if (paths.includes('api_token')) {
                const on = req.automation.triggers.some(t => t.kind.case === 'api');
                if (!manager.createApiToken || !manager.deleteApiToken) {throw new ConnectError('API triggers are not served here', Code.Unimplemented);}
                if (on) {apiToken = await manager.createApiToken(workspaceId, updated.id);}
                else {await manager.deleteApiToken(workspaceId, updated.id);}
                updated = manager.getSchedule(workspaceId, updated.id) ?? updated;
            }
            if (paths.includes('source')) {
                const source = req.automation.source;
                if (source !== AutomationSource.USER && source !== AutomationSource.REPO) {throw new ConnectError('source must be USER or REPO', Code.InvalidArgument);}
                const destination = source === AutomationSource.REPO ? 'repo' : 'user';
                if (destination === 'repo') {
                    const onError = repoOnBlockError(updated.events);
                    if (onError) {throw new ConnectError(onError, Code.InvalidArgument);}
                }
                if (!manager.moveSchedule) {throw new ConnectError('moving automations is not served here', Code.Unimplemented);}
                try {
                    updated = await manager.moveSchedule(workspaceId, updated.id, destination);
                } catch (error) {
                    throw new ConnectError(error instanceof Error ? error.message : 'Failed to move the automation', Code.InvalidArgument);
                }
            }
            return { automation: toAutomation(workspaceId, updated, true), apiToken };
        },

        async deleteAutomation(req) {
            if (ralphKeyOf(req.id)) {throw new ConnectError('a Ralph session can\'t be deleted; stop it with RunAutomation ralph_stop', Code.InvalidArgument);}
            const chat = chatKey(req.id);
            if (chat) {
                await deps.chats!.remove(chat.workspaceId, chat.key, req.id);
                return {};
            }
            const { workspaceId, entry } = await find(req.id);
            try {
                const removed = entry.source === 'repo'
                    ? await manager.removeRepoSchedule(workspaceId, entry.id)
                    : await manager.removeSchedule(workspaceId, entry.id);
                if (!removed) {throw new ConnectError(`automation ${req.id} not found`, Code.NotFound);}
            } catch (error) {
                if (error instanceof ConnectError) {throw error;}
                const message = error instanceof Error ? error.message : 'Failed to delete the automation';
                throw new ConnectError(message, /not found|not available/.test(message) ? Code.NotFound : Code.Internal);
            }
            return {};
        },

        async runAutomation(req) {
            const ralphKey = ralphKeyOf(req.id);
            if (req.ralphAction.case && !ralphKey) {throw new ConnectError('ralph actions need a Ralph session id', Code.InvalidArgument);}
            if (ralphKey) {return ralph.run(ralphKey.repoId, ralphKey.sessionId, req.ralphAction);}
            const dreamsId = decodeAutomationId(req.id);
            if (dreamsId?.scheduleId === DREAMS_AUTOMATION_KEY) {return dreams.run(dreamsId.workspaceId);}
            notForChats(req.id, 'run by hand');
            const { workspaceId, entry } = await find(req.id);
            let run: ScheduleRunRecord;
            try {
                run = await manager.triggerRun(workspaceId, entry.id, req.text || undefined);
            } catch (error) {
                throw new ConnectError(error instanceof Error ? error.message : 'Failed to start a run', Code.NotFound);
            }
            process.stderr.write(`[Schedule] manual-run scheduleId=${entry.id} repoId=${workspaceId}\n`);
            return { automation: toAutomation(workspaceId, manager.getSchedule(workspaceId, entry.id) ?? entry, true), run: toAutomationRun(run) };
        },

        async listAutomationRuns(req) {
            if (chatKey(req.id) || ralphKeyOf(req.id)) {return { runs: [] };}
            const { workspaceId, entry } = await find(req.id);
            return { runs: manager.getRunHistory(workspaceId, entry.id).map(toAutomationRun) };
        },

        checkCronExpression(req) {
            const report = inspectCron(req.expression, new Date(), serverTimeZone());
            return {
                error: report.error ?? '',
                text: report.error ? '' : report.description,
                // A new or changed expression is strict: refused means no next run.
                nextRunAt: report.next && !report.error ? timestampFromDate(report.next) : undefined,
                timeZone: serverTimeZone(),
            };
        },

        listDreamCards: req => dreams.listDreamCards(req),
        updateDreamCard: req => dreams.updateDreamCard(req),
    };
    /** CreateAutomation{validate_only, refine_prompt}: the draft with a model's rewrite of its prompt. */
    async function refinePrompt(workspaceId: string, automation: Automation, hint: string) {
        if (!deps.extras) {throw new ConnectError('prompt refinement is not served here', Code.Unimplemented);}
        await ensureLoaded(workspaceId).catch(() => { /* refinement needs only the folder */ });
        try {
            const action = automation.action;
            const { refined, raw } = await deps.extras.refine(workspaceId, { instructions: action?.prompt ?? '', hint, model: action?.model ?? '' });
            return { automation: { ...automation, action: { ...(action ?? create(AutomationActionSchema)), prompt: refined } }, rawPrompt: raw };
        } catch (error) {
            if (!(error instanceof RefineError)) {throw error;}
            const code = { invalid: Code.InvalidArgument, unavailable: Code.Unavailable, timeout: Code.DeadlineExceeded, failed: Code.Internal }[error.kind];
            throw new ConnectError(error.message, code);
        }
    }

    router.service(AutomationService, impl);
}
