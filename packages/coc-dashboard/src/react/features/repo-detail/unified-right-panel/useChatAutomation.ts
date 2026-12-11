/**
 * useChatAutomation — a chat's crons, CI auto-fix monitors and Sentinel rules,
 * read from the chat's owning server and kept live from its socket.
 *
 * The panel calls this for the selected chat so the Automation tab label can
 * show a count before the page mounts; the page reads the same result.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { CocClient, CronEntry, Trigger, UsageLimitRetryState } from '@plusplusoneplusplus/coc-client';
import { readUsageLimitRetryState } from '@plusplusoneplusplus/coc-client';
import { getCocClientForWorkspace, resolveCloneRoute } from '../../../repos/cloneRegistry';
import { isCronEnabled } from '../../../utils/config';
import {
    buildChatAutomation,
    summarizeChatAutomation,
    type ChatAutomationGroup,
    type ChatAutomationItem,
    type ChatAutomationOwner,
    type ChatAutomationSummary,
} from './chatAutomationModel';

/** Polling backstop for missed socket events, while the window is visible. */
const POLL_MS = 30_000;

export interface ChatAutomationState {
    groups: { group: ChatAutomationGroup; items: ChatAutomationItem[] }[];
    summary: ChatAutomationSummary;
    loading: boolean;
    /** A read failure, or null. Rows from the last good read stay. */
    error: string | null;
    /** The owning server is a remote clone that is not connected. */
    unavailable: boolean;
    refresh(): void;
    pause(item: ChatAutomationItem): Promise<void>;
    resume(item: ChatAutomationItem): Promise<void>;
    remove(item: ChatAutomationItem): Promise<void>;
}

function errorMessage(error: unknown, fallback: string): string {
    const message = (error as { message?: unknown } | null)?.message;
    return typeof message === 'string' && message ? message : fallback;
}

/** Whether a socket message is about this chat's automation. */
export function isChatAutomationEvent(message: unknown, owner: Pick<ChatAutomationOwner, 'ownerWorkspaceId' | 'processId'>): boolean {
    const event = message as { type?: unknown; workspaceId?: unknown; processId?: unknown; cron?: { processId?: unknown }; trigger?: { processId?: unknown } } | null;
    if (typeof event?.type !== 'string') return false;
    if (!event.type.startsWith('cron') && !event.type.startsWith('trigger') && !event.type.startsWith('wakeup')
        && event.type !== 'sentinel-todos-changed') return false;
    if (typeof event.workspaceId === 'string' && event.workspaceId !== owner.ownerWorkspaceId) return false;
    const processId = event.processId ?? event.cron?.processId ?? event.trigger?.processId;
    return typeof processId !== 'string' || processId === owner.processId;
}

const EMPTY_SUMMARY: ChatAutomationSummary = { live: 0, active: 0, paused: 0 };

export function useChatAutomation(owner: ChatAutomationOwner | null): ChatAutomationState {
    const ref = owner === null ? undefined
        : owner.ownerRoutingRef === null ? undefined : owner.ownerRoutingRef ?? owner.ownerWorkspaceId;
    // Resolved only for a chat with an owner, so panels without one touch no clone routing.
    const unavailable = owner !== null && resolveCloneRoute(ref).kind === 'unresolved-remote';
    const client = useMemo<CocClient | null>(() => owner === null || unavailable ? null : getCocClientForWorkspace(ref),
        [owner, unavailable, ref]);
    const ownerWorkspaceId = owner?.ownerWorkspaceId ?? null;
    const processId = owner?.processId ?? null;
    const sentinel = owner?.sentinel === true;

    const [crons, setCrons] = useState<CronEntry[]>([]);
    const [triggers, setTriggers] = useState<Trigger[]>([]);
    const [sentinelRules, setSentinelRules] = useState<Trigger[]>([]);
    const [usageLimitRetry, setUsageLimitRetry] = useState<UsageLimitRetryState | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const sequence = useRef(0);

    const load = useCallback(async () => {
        if (client === null || ownerWorkspaceId === null || processId === null) return;
        const seq = ++sequence.current;
        const failures: string[] = [];
        const read = <T,>(promise: Promise<T>, fallback: T, label: string): Promise<T> =>
            promise.catch(failure => { failures.push(errorMessage(failure, `Could not read ${label}.`)); return fallback; });
        const [nextCrons, nextTriggers, nextRules, nextProcess] = await Promise.all([
            isCronEnabled() ? read(client.crons.list(ownerWorkspaceId), null as CronEntry[] | null, 'schedules') : Promise.resolve([] as CronEntry[]),
            read(client.triggers.list(ownerWorkspaceId), null as Trigger[] | null, 'PR watches'),
            sentinel ? read(client.triggers.listSentinelTodo(ownerWorkspaceId, processId), null as Trigger[] | null, 'Sentinel rules')
                : Promise.resolve([] as Trigger[]),
            // A usage-limit auto-retry lives on the chat's metadata (and needs wakeups).
            isCronEnabled()
                ? Promise.resolve().then(() => client.processes.get(processId, { workspace: ownerWorkspaceId, exclude: 'conversation' })).catch(() => null)
                : Promise.resolve(null),
        ]);
        if (seq !== sequence.current) return;
        // A failed source keeps its last good rows rather than looking empty.
        if (nextCrons) setCrons(nextCrons);
        if (nextTriggers) setTriggers(nextTriggers);
        if (nextRules) setSentinelRules(nextRules);
        if (nextProcess) setUsageLimitRetry(readUsageLimitRetryState(nextProcess.process?.metadata as Record<string, unknown> | undefined) ?? null);
        setError(failures.length > 0 ? failures[0] : null);
        setLoading(false);
    }, [client, ownerWorkspaceId, processId, sentinel]);

    useEffect(() => {
        sequence.current++;
        setCrons([]);
        setTriggers([]);
        setSentinelRules([]);
        setUsageLimitRetry(null);
        setError(null);
        if (client === null || ownerWorkspaceId === null || processId === null) {
            setLoading(false);
            return;
        }
        setLoading(true);
        void load();
        const target = { ownerWorkspaceId, processId };
        const connection = client.events.connect({
            workspaceId: ownerWorkspaceId,
            onMessage: message => { if (isChatAutomationEvent(message, target)) void load(); },
        });
        const timer = setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, POLL_MS);
        return () => { sequence.current++; connection.close(); clearInterval(timer); };
    }, [client, load, ownerWorkspaceId, processId]);

    const groups = useMemo(() => owner === null ? [] : buildChatAutomation({ owner, crons, triggers, sentinelRules, usageLimitRetry }),
        [owner, crons, triggers, sentinelRules, usageLimitRetry]);
    const summary = useMemo(() => groups.length === 0 ? EMPTY_SUMMARY : summarizeChatAutomation(groups), [groups]);

    const act = useCallback(async (item: ChatAutomationItem, action: 'pause' | 'resume' | 'remove') => {
        if (client === null || ownerWorkspaceId === null || processId === null) return;
        try {
            await runAutomationAction(client, ownerWorkspaceId, item, action, processId);
            setError(null);
        } catch (failure) {
            setError(errorMessage(failure, 'Could not update this automation.'));
        }
        await load();
    }, [client, ownerWorkspaceId, processId, load]);

    return useMemo(() => ({
        groups, summary, loading, error, unavailable,
        refresh: () => { void load(); },
        pause: (item: ChatAutomationItem) => act(item, 'pause'),
        resume: (item: ChatAutomationItem) => act(item, 'resume'),
        remove: (item: ChatAutomationItem) => act(item, 'remove'),
    }), [groups, summary, loading, error, unavailable, load, act]);
}

/**
 * Pause, resume or remove one row. Trigger rows carry their own chat; a
 * usage-limit retry needs the chat's `processId`.
 */
export async function runAutomationAction(
    client: CocClient,
    workspaceId: string,
    item: ChatAutomationItem,
    action: 'pause' | 'resume' | 'remove',
    processId?: string,
): Promise<void> {
    if (item.source === 'usage-limit-retry') {
        if (!processId) throw new Error('A usage-limit retry needs its chat.');
        // "Resume" on a waiting retry means retry now; it has no pause.
        if (action === 'remove') await client.processes.cancelUsageLimitRetry(processId);
        else if (action === 'resume') await client.processes.retryUsageLimitNow(processId);
        return;
    }
    if (item.source === 'cron') {
        const id = item.cron.id;
        if (action === 'pause') await client.crons.pause(workspaceId, id);
        else if (action === 'resume') await client.crons.resume(workspaceId, id);
        else await client.crons.delete(workspaceId, id);
        return;
    }
    const trigger = item.trigger;
    if (trigger.binding) {
        const owner = trigger.processId;
        if (action === 'pause') await client.triggers.pauseSentinelTodo(workspaceId, owner, trigger.id, trigger.revision);
        else if (action === 'resume') await client.triggers.resumeSentinelTodo(workspaceId, owner, trigger.id, trigger.revision);
        else await client.triggers.removeSentinelTodo(workspaceId, owner, trigger.id, trigger.revision);
        return;
    }
    if (action === 'pause') await client.triggers.pause(workspaceId, trigger.id);
    else if (action === 'resume') await client.triggers.resume(workspaceId, trigger.id);
    else await client.triggers.delete(workspaceId, trigger.id);
}

/**
 * The selected chat's automation, provided by the panel so the
 * `coc://automation` page reads the same state as its tab label.
 */
export interface ChatAutomationView {
    chatId: string | null;
    automation: ChatAutomationState;
    /** Opens a Sentinel rule's To-do item; absent outside a Sentinel chat. */
    openTodoItem?: (itemId: string) => void;
}

export const ChatAutomationContext = createContext<ChatAutomationView | null>(null);

export function useChatAutomationView(): ChatAutomationView | null {
    return useContext(ChatAutomationContext);
}
