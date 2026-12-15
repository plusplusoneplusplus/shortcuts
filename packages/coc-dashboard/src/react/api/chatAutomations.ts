/**
 * A chat's own automations over AutomationService: its loops (crons the agent
 * started), its one-time wake-ups and its pull request watches (CI auto-fix). Aimed at the same server
 * (and through the same fetch) as the clone-aware `CocClient` the caller holds.
 *
 * `cronsApi(client)` and `triggersApi(client)` keep the shapes of the removed
 * `/api/workspaces/:id/crons*` and `/triggers*` routes (raw ids, `CronEntry`,
 * `Trigger`), so components and their caches keep working unchanged.
 */

import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    AutomationRunStatus, AutomationService, AutomationState, decodeAutomationId, encodeAutomationId,
    type Automation,
} from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { CreateTriggerRequest, CronEntry, CronStatus, Trigger, TriggerOutcome, TriggerStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

const CRON = 'chat-cron:';
const WATCH = 'chat-watch:';
const WAKEUP = 'chat-wakeup:';
const OUTCOMES: ReadonlySet<string> = new Set<TriggerOutcome>(['fired', 'closed-unmerged', 'skipped', 'error']);

export interface CronsApi {
    list(workspaceId: string): Promise<CronEntry[]>;
    listAll(): Promise<CronEntry[]>;
    pause(workspaceId: string, cronId: string, reason?: string): Promise<{ cron: CronEntry }>;
    resume(workspaceId: string, cronId: string): Promise<{ cron: CronEntry }>;
    delete(workspaceId: string, cronId: string): Promise<{ deleted: true }>;
}

/** A chat's pending one-time wake-up (the agent's scheduleWakeup tool). */
export interface ChatWakeup {
    id: string;
    workspaceId: string;
    processId: string;
    /** First line of the prompt. */
    name: string;
    prompt: string;
    firesAt: string | null;
    createdAt: string | null;
}

export interface WakeupsApi {
    /** Pending wake-ups of every chat in the workspace, soonest first. */
    list(workspaceId: string): Promise<ChatWakeup[]>;
    /** Cancel a pending wake-up; a no-op once it has fired. */
    cancel(workspaceId: string, wakeupId: string): Promise<{ cancelled: true }>;
}

export interface TriggersApi {
    list(workspaceId: string): Promise<Trigger[]>;
    create(workspaceId: string, request: CreateTriggerRequest): Promise<Trigger>;
    /** Send the chat one fix for the PR's current failed checks now, without keeping a watch. */
    repairCi(workspaceId: string, request: CreateTriggerRequest): Promise<Trigger>;
    pause(workspaceId: string, triggerId: string): Promise<{ trigger: Trigger }>;
    resume(workspaceId: string, triggerId: string): Promise<{ trigger: Trigger }>;
    delete(workspaceId: string, triggerId: string): Promise<{ deleted: true }>;
}

/** The RPC target behind a CocClient: its REST base and its fetch. */
function targetOf(client: Pick<CocClient, 'options'>): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

const iso = (t: Timestamp | undefined): string | null => (t ? timestampDate(t).toISOString() : null);
const workspaceOf = (a: Automation) => a.repoId || a.projectId;
const rawId = (a: Automation, prefix: string) => (decodeAutomationId(a.id)?.scheduleId ?? '').slice(prefix.length);
const isKind = (a: Automation, prefix: string) => (decodeAutomationId(a.id)?.scheduleId ?? '').startsWith(prefix);

export function toCronEntry(a: Automation): CronEntry {
    const interval = a.triggers.find(t => t.kind.case === 'interval')?.kind.value as { intervalMs: bigint } | undefined;
    const status: CronStatus = a.state === AutomationState.ACTIVE ? 'active'
        : a.state === AutomationState.PAUSED ? 'paused'
            : a.stateReason === 'expired' ? 'expired' : 'cancelled';
    return {
        id: rawId(a, CRON),
        processId: a.chatId,
        description: a.name,
        intervalMs: Number(interval?.intervalMs ?? 0n),
        status,
        createdAt: iso(a.createdAt) ?? '',
        lastTickAt: iso(a.lastRun?.startedAt),
        nextTickAt: iso(a.nextRunAt),
        tickCount: a.runCount,
        consecutiveFailures: a.lastRun?.status === AutomationRunStatus.FAILED ? 1 : 0,
        expiresAt: iso(a.expiresAt) ?? '',
        pausedReason: status === 'paused' ? a.stateReason || null : null,
        prompt: a.action?.prompt ?? '',
        model: a.action?.model || null,
    };
}

export function toTrigger(a: Automation): Trigger {
    const pr = a.triggers.find(t => t.kind.case === 'pullRequest')?.kind.value as
        { originId: string; prId: string; fixConflicts: boolean; repairStatus?: string; gaveUp?: boolean } | undefined;
    const outcome = OUTCOMES.has(a.stateReason) ? a.stateReason as TriggerOutcome : undefined;
    const status: TriggerStatus = a.state === AutomationState.ACTIVE ? 'active'
        : a.state === AutomationState.PAUSED ? 'paused'
            : a.stateReason === 'expired' ? 'expired' : 'disarmed';
    return {
        id: rawId(a, WATCH),
        workspaceId: workspaceOf(a),
        processId: a.chatId,
        status,
        event: {
            type: 'condition-monitor', monitor: 'ci-failure',
            originId: pr?.originId ?? '', prId: pr?.prId ?? '',
            pollIntervalMs: 0, lastSeenChecks: {},
            repairScope: pr?.fixConflicts ? 'ci-and-conflicts' : 'ci',
            ...(pr?.repairStatus ? { repairStatus: pr.repairStatus } : {}),
            ...(pr?.gaveUp ? { repairGaveUp: true } : {}),
        },
        action: { type: 'send-message', processId: a.chatId, prompt: '', mode: 'autopilot' },
        inFlight: a.running,
        createdAt: iso(a.createdAt) ?? '',
        expiresAt: iso(a.expiresAt),
        lastTickAt: null,
        nextTickAt: iso(a.nextRunAt),
        revision: 0,
        ...(outcome ? { outcome } : {}),
    };
}

export function toChatWakeup(a: Automation): ChatWakeup {
    const once = a.triggers.find(t => t.kind.case === 'once')?.kind.value as { firesAt?: Timestamp } | undefined;
    return {
        id: rawId(a, WAKEUP),
        workspaceId: workspaceOf(a),
        processId: a.chatId,
        name: a.name,
        prompt: a.action?.prompt ?? '',
        firesAt: iso(once?.firesAt ?? a.nextRunAt),
        createdAt: iso(a.createdAt),
    };
}

function rpc(client: Pick<CocClient, 'options'>) {
    return createRpcClient(AutomationService, targetOf(client));
}

async function setState(client: Pick<CocClient, 'options'>, id: string, state: AutomationState): Promise<Automation> {
    const { automation } = await rpc(client).updateAutomation({ automation: { id, state }, updateMask: { paths: ['state'] } });
    return automation!;
}

const scope = (workspaceId: string) => (workspaceId.startsWith('group-') ? { projectId: workspaceId } : { repoId: workspaceId });

export function cronsApi(client: Pick<CocClient, 'options'>): CronsApi {
    const id = (workspaceId: string, cronId: string) => encodeAutomationId(workspaceId, CRON + cronId);
    return {
        async list(workspaceId) {
            const { automations } = await rpc(client).listAutomations({ ...scope(workspaceId), projectOnly: true, includeChats: true, skipLastRun: true });
            return automations.filter(a => isKind(a, CRON)).map(toCronEntry);
        },
        async listAll() {
            const { automations } = await rpc(client).listAutomations({ includeChats: true, skipLastRun: true });
            return automations.filter(a => isKind(a, CRON)).map(toCronEntry);
        },
        async pause(workspaceId, cronId) {
            return { cron: toCronEntry(await setState(client, id(workspaceId, cronId), AutomationState.PAUSED)) };
        },
        async resume(workspaceId, cronId) {
            return { cron: toCronEntry(await setState(client, id(workspaceId, cronId), AutomationState.ACTIVE)) };
        },
        async delete(workspaceId, cronId) {
            await rpc(client).deleteAutomation({ id: id(workspaceId, cronId) });
            return { deleted: true };
        },
    };
}

export function triggersApi(client: Pick<CocClient, 'options'>): TriggersApi {
    const id = (workspaceId: string, triggerId: string) => encodeAutomationId(workspaceId, WATCH + triggerId);
    const create = async (workspaceId: string, request: CreateTriggerRequest, runOnce: boolean) => {
        const { automation } = await rpc(client).createAutomation({
            ...scope(workspaceId), chatId: request.processId, runOnce,
            automation: { triggers: [{ kind: { case: 'pullRequest', value: {
                originId: request.event.originId, prId: request.event.prId, fixConflicts: request.event.repairScope === 'ci-and-conflicts',
            } } }] },
        });
        return toTrigger(automation!);
    };
    return {
        async list(workspaceId) {
            const { automations } = await rpc(client).listAutomations({ ...scope(workspaceId), projectOnly: true, includeChats: true, skipLastRun: true });
            return automations.filter(a => isKind(a, WATCH)).map(toTrigger);
        },
        create: (workspaceId, request) => create(workspaceId, request, false),
        repairCi: (workspaceId, request) => create(workspaceId, request, true),
        async pause(workspaceId, triggerId) {
            return { trigger: toTrigger(await setState(client, id(workspaceId, triggerId), AutomationState.PAUSED)) };
        },
        async resume(workspaceId, triggerId) {
            return { trigger: toTrigger(await setState(client, id(workspaceId, triggerId), AutomationState.ACTIVE)) };
        },
        async delete(workspaceId, triggerId) {
            await rpc(client).deleteAutomation({ id: id(workspaceId, triggerId) });
            return { deleted: true };
        },
    };
}

export function wakeupsApi(client: Pick<CocClient, 'options'>): WakeupsApi {
    return {
        async list(workspaceId) {
            const { automations } = await rpc(client).listAutomations({ ...scope(workspaceId), projectOnly: true, includeChats: true, skipLastRun: true });
            return automations
                .filter(a => isKind(a, WAKEUP) && a.state === AutomationState.ACTIVE)
                .map(toChatWakeup)
                .sort((x, y) => (x.firesAt ?? '').localeCompare(y.firesAt ?? ''));
        },
        async cancel(workspaceId, wakeupId) {
            await rpc(client).deleteAutomation({ id: encodeAutomationId(workspaceId, WAKEUP + wakeupId) });
            return { cancelled: true };
        },
    };
}
