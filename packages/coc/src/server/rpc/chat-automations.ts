/**
 * A chat's own automations on AutomationService: its loops (crons the agent
 * started), its one-time wake-ups (the agent's scheduleWakeup tool) and its
 * pull request watches (CI auto-fix triggers). They live in
 * their own stores; this maps them onto Automation and routes the verbs.
 */
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    AutomationActionKind, AutomationRunStatus, AutomationSchema, AutomationSource, AutomationState,
    encodeAutomationId,
    type Automation, type AutomationTrigger, type CreateAutomationRequest,
} from '@plusplusoneplusplus/coc-api';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { cancelCron, pauseCron, resolveCronForWorkspace, resumeCron, type CronOpsContext } from '../cron/cron-ops';
import type { CronEntry } from '../cron/cron-types';
import {
    CreateTriggerError, createPrWatch, deleteTrigger, listWorkspaceTriggers, repairPrNow, resolveTriggerForWorkspace, setTriggerStatus,
    type TriggerOpsContext,
} from '../triggers/trigger-ops';
import type { ConditionMonitorEvent, Trigger } from '../triggers/trigger-types';
import type { WakeupStore } from '../cron/wakeup-store';
import type { WakeupExecutor } from '../cron/wakeup-executor';
import type { WakeupEntry } from '../cron/wakeup-types';

export interface ChatAutomationDeps {
    crons?: CronOpsContext;
    triggers?: TriggerOpsContext;
    wakeups?: { store: Pick<WakeupStore, 'getById' | 'getByWorkspace' | 'getPending'>; executor: Pick<WakeupExecutor, 'cancel'> };
}

const CRON = 'chat-cron:';
const WATCH = 'chat-watch:';
const WAKEUP = 'chat-wakeup:';

/**
 * Wake-ups CoC schedules for itself (usage-limit auto-retry, resume after a
 * restart) rather than ones the agent asked for. They have their own surfaces.
 */
const INTERNAL_WAKEUP_PREFIXES = ['usage-retry_', 'restart-resume_'];

/** Whether a decoded automation id's schedule part names a chat automation. */
export function isChatAutomationKey(key: string): boolean {
    return key.startsWith(CRON) || key.startsWith(WATCH) || key.startsWith(WAKEUP);
}

/** A wake-up the agent asked for (not CoC's own retries or resumes). */
export function isAgentWakeup(wakeup: Pick<WakeupEntry, 'id'>): boolean {
    return !INTERNAL_WAKEUP_PREFIXES.some(prefix => wakeup.id.startsWith(prefix));
}

/** The first line of a prompt, cut to fit a list row. */
export function wakeupName(prompt: string): string {
    const line = prompt.split('\n').map(l => l.trim()).find(Boolean) ?? '';
    if (!line) {return 'Wake-up';}
    return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

const ts = (value: string | null | undefined) => {
    const date = value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

function place(workspaceId: string): { projectId: string; repoId: string } {
    return isRepoGroupWorkspaceId(workspaceId) ? { projectId: workspaceId, repoId: '' } : { projectId: '', repoId: workspaceId };
}

function trigger(kind: AutomationTrigger['kind']): AutomationTrigger {
    return { $typeName: 'coc.v1.AutomationTrigger', kind } as AutomationTrigger;
}

export function cronToAutomation(workspaceId: string, cron: CronEntry): Automation {
    const stopped = cron.status === 'cancelled' || cron.status === 'expired';
    return create(AutomationSchema, {
        id: encodeAutomationId(workspaceId, CRON + cron.id),
        name: cron.description,
        ...place(workspaceId),
        chatId: cron.processId,
        triggers: [trigger({ case: 'interval', value: { $typeName: 'coc.v1.IntervalTrigger', intervalMs: BigInt(cron.intervalMs) } })],
        action: { kind: AutomationActionKind.PROMPT, prompt: cron.prompt, model: cron.model ?? '' },
        state: cron.status === 'active' ? AutomationState.ACTIVE : cron.status === 'paused' ? AutomationState.PAUSED : AutomationState.STOPPED,
        stateReason: cron.status === 'paused' ? (cron.pausedReason ?? 'paused') : stopped ? cron.status : '',
        source: AutomationSource.USER,
        createdAt: ts(cron.createdAt),
        nextRunAt: cron.status === 'active' ? ts(cron.nextTickAt) : undefined,
        expiresAt: ts(cron.expiresAt),
        runCount: cron.tickCount,
        lastRun: cron.lastTickAt ? {
            status: cron.consecutiveFailures > 0 ? AutomationRunStatus.FAILED : AutomationRunStatus.SUCCEEDED,
            trigger: 'cron',
            startedAt: ts(cron.lastTickAt),
            chatId: cron.processId,
        } : undefined,
    });
}

export function wakeupToAutomation(workspaceId: string, wakeup: WakeupEntry): Automation {
    const pending = wakeup.status === 'pending';
    return create(AutomationSchema, {
        id: encodeAutomationId(workspaceId, WAKEUP + wakeup.id),
        name: wakeupName(wakeup.prompt),
        ...place(workspaceId),
        chatId: wakeup.processId,
        triggers: [trigger({ case: 'once', value: { $typeName: 'coc.v1.OnceTrigger', firesAt: ts(wakeup.firesAt) } })],
        action: { kind: AutomationActionKind.PROMPT, prompt: wakeup.prompt, model: wakeup.model ?? '' },
        state: pending ? AutomationState.ACTIVE : AutomationState.STOPPED,
        stateReason: pending ? '' : wakeup.status,
        source: AutomationSource.USER,
        createdAt: ts(wakeup.createdAt),
        nextRunAt: pending ? ts(wakeup.firesAt) : undefined,
        runCount: wakeup.status === 'fired' || wakeup.status === 'failed' ? 1 : 0,
        lastRun: wakeup.firedAt ? {
            status: wakeup.status === 'failed' ? AutomationRunStatus.FAILED : AutomationRunStatus.SUCCEEDED,
            trigger: 'wakeup',
            startedAt: ts(wakeup.firedAt),
            chatId: wakeup.processId,
            error: wakeup.failureReason ?? '',
        } : undefined,
    });
}

/** Whether a repair status says the monitor stopped and a person (or a new commit) must act. */
export function prRepairGaveUp(repairStatus: string | undefined): boolean {
    return !!repairStatus && /human action required|exhausted|ambiguous/i.test(repairStatus);
}

function watchEvent(t: Trigger): ConditionMonitorEvent | undefined {
    return t.event.type === 'condition-monitor' && t.event.monitor === 'ci-failure' ? t.event : undefined;
}

export function watchToAutomation(t: Trigger): Automation | undefined {
    const event = watchEvent(t);
    if (!event) {return undefined;}
    const stopped = t.status === 'disarmed' || t.status === 'expired' || !!t.outcome;
    return create(AutomationSchema, {
        id: encodeAutomationId(t.workspaceId, WATCH + t.id),
        name: `Fix CI on pull request ${event.prId}`,
        ...place(t.workspaceId),
        chatId: t.processId,
        triggers: [trigger({ case: 'pullRequest', value: {
            $typeName: 'coc.v1.PullRequestTrigger', originId: event.originId, prId: event.prId,
            fixConflicts: event.repairScope === 'ci-and-conflicts',
            repairStatus: event.repairStatus ?? '',
            gaveUp: prRepairGaveUp(event.repairStatus),
        } })],
        action: { kind: AutomationActionKind.PROMPT },
        state: stopped ? AutomationState.STOPPED : t.status === 'paused' ? AutomationState.PAUSED : AutomationState.ACTIVE,
        stateReason: t.outcome ?? (stopped || t.status === 'paused' ? t.status : ''),
        source: AutomationSource.USER,
        createdAt: ts(t.createdAt),
        running: !!t.inFlight,
        nextRunAt: t.status === 'active' ? ts(t.nextTickAt) : undefined,
        expiresAt: ts(t.expiresAt),
    });
}

export function createChatAutomations(deps: ChatAutomationDeps) {
    function cronsCtx(): CronOpsContext {
        if (!deps.crons) {throw new ConnectError('chat loops are off on this server', Code.Unimplemented);}
        return deps.crons;
    }
    function watchesCtx(): TriggerOpsContext {
        if (!deps.triggers) {throw new ConnectError('pull request watches are off on this server', Code.Unimplemented);}
        return deps.triggers;
    }

    async function find(workspaceId: string, key: string, id: string): Promise<{ cron?: CronEntry; watch?: Trigger; wakeup?: WakeupEntry }> {
        if (key.startsWith(WAKEUP)) {
            const wakeup = deps.wakeups?.store.getById(key.slice(WAKEUP.length));
            if (wakeup && wakeup.workspaceId === workspaceId && isAgentWakeup(wakeup)) {return { wakeup };}
        } else if (key.startsWith(CRON)) {
            const cron = deps.crons ? await resolveCronForWorkspace(deps.crons, workspaceId, key.slice(CRON.length)) : null;
            if (cron) {return { cron };}
        } else {
            const watch = deps.triggers ? resolveTriggerForWorkspace(deps.triggers.store, workspaceId, key.slice(WATCH.length)) : null;
            if (watch && watchEvent(watch)) {return { watch };}
        }
        throw new ConnectError(`automation ${id} not found`, Code.NotFound);
    }

    function toAutomation(workspaceId: string, found: { cron?: CronEntry; watch?: Trigger; wakeup?: WakeupEntry }): Automation {
        if (found.wakeup) {return wakeupToAutomation(workspaceId, found.wakeup);}
        return found.cron ? cronToAutomation(workspaceId, found.cron) : watchToAutomation(found.watch!)!;
    }

    return {
        /** Chat automations in these workspaces (every workspace when undefined), optionally one chat's. */
        list(workspaceIds: string[] | undefined, chatId: string): Automation[] {
            const out: Automation[] = [];
            const scopes = workspaceIds ?? [undefined];
            for (const ws of scopes) {
                if (deps.crons) {
                    const crons = ws ? deps.crons.store.getByWorkspace(ws) : deps.crons.store.getAll();
                    for (const cron of crons) {
                        const owner = ws ?? cron.workspaceId;
                        if (owner && (!chatId || cron.processId === chatId)) {out.push(cronToAutomation(owner, cron));}
                    }
                }
                if (deps.wakeups) {
                    // Only pending ones: a wake-up is done once it fires.
                    const wakeups = ws ? deps.wakeups.store.getByWorkspace(ws).filter(w => w.status === 'pending') : deps.wakeups.store.getPending();
                    for (const wakeup of wakeups) {
                        const owner = ws ?? wakeup.workspaceId;
                        if (owner && isAgentWakeup(wakeup) && (!chatId || wakeup.processId === chatId)) {out.push(wakeupToAutomation(owner, wakeup));}
                    }
                }
                if (deps.triggers) {
                    for (const t of listWorkspaceTriggers(deps.triggers.store, ws)) {
                        if (chatId && t.processId !== chatId) {continue;}
                        const a = watchToAutomation(t);
                        if (a) {out.push(a);}
                    }
                }
            }
            return out;
        },

        async get(workspaceId: string, key: string, id: string): Promise<Automation> {
            return toAutomation(workspaceId, await find(workspaceId, key, id));
        },

        async setState(workspaceId: string, key: string, id: string, state: AutomationState): Promise<Automation> {
            if (state !== AutomationState.ACTIVE && state !== AutomationState.PAUSED) {
                throw new ConnectError('a chat automation can only be set ACTIVE or PAUSED', Code.InvalidArgument);
            }
            const found = await find(workspaceId, key, id);
            if (found.wakeup) {throw new ConnectError('a wake-up can only be cancelled', Code.FailedPrecondition);}
            const error = found.cron
                ? (state === AutomationState.PAUSED ? pauseCron(cronsCtx(), found.cron) : resumeCron(cronsCtx(), found.cron))
                : setTriggerStatus(watchesCtx(), found.watch!, state === AutomationState.PAUSED ? 'paused' : 'active');
            if (error) {throw new ConnectError(error, Code.FailedPrecondition);}
            return toAutomation(workspaceId, found);
        },

        async remove(workspaceId: string, key: string, id: string): Promise<void> {
            const found = await find(workspaceId, key, id);
            if (found.wakeup) {
                // Already fired or cancelled: nothing left to stop.
                deps.wakeups!.executor.cancel(found.wakeup.id);
                return;
            }
            if (found.cron) {cancelCron(cronsCtx(), found.cron);}
            else {deleteTrigger(watchesCtx(), found.watch!);}
        },

        /** A pull request watch for a chat, or with run_once a one-time fix. */
        async create(req: CreateAutomationRequest): Promise<Automation> {
            const workspaceId = req.projectId || req.repoId;
            const triggers = req.automation?.triggers ?? [];
            const pr = triggers.length === 1 && triggers[0].kind.case === 'pullRequest' ? triggers[0].kind.value : undefined;
            if (!pr || !pr.originId || !pr.prId) {
                throw new ConnectError('a chat automation needs exactly one pull_request trigger with origin_id and pr_id', Code.InvalidArgument);
            }
            const ctx = watchesCtx();
            const body = {
                processId: req.chatId,
                event: { type: 'condition-monitor', monitor: 'ci-failure', originId: pr.originId, prId: pr.prId, repairScope: pr.fixConflicts ? 'ci-and-conflicts' : 'ci' },
            };
            try {
                const made = req.runOnce ? await repairPrNow(ctx, workspaceId, body) : await createPrWatch(ctx, workspaceId, body);
                return watchToAutomation(made)!;
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (error instanceof CreateTriggerError) {
                    throw new ConnectError(message, error.statusCode === 404 ? Code.NotFound
                        : error.statusCode === 403 ? Code.PermissionDenied
                            : error.statusCode === 409 ? Code.FailedPrecondition : Code.InvalidArgument);
                }
                throw new ConnectError(message, req.runOnce ? Code.FailedPrecondition : Code.Internal);
            }
        },
    };
}

export type ChatAutomations = ReturnType<typeof createChatAutomations>;
