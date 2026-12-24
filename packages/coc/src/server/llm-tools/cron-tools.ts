/**
 * `cron` (create, cancel and list a conversation's recurring follow-ups) and
 * `scheduleWakeup` (one delayed follow-up). Both tools are native; the cron
 * store, its timers and the task queue are bound here, unless coc-server owns the
 * timers and runs the tools (`rust/server/src/agent_tools/timers.rs`).
 */

import type { CronChangeEvent, CronEntry, CronStore } from '../cron/cron-types';
import type { CronEventEmit, CronTimers } from '../cron/cron-executor';
import { storeOwner } from '@plusplusoneplusplus/coc-native';
import { callNativeToolSync, nativeTool } from './native-tool';

/** With its timers here a tool stays whole here: they may not run between its steps. */
const served = () => storeOwner('chat_timers') === 'server';

export interface CronToolDeps {
    store: CronStore;
    executor: CronTimers;
    /** The processId of the current conversation. */
    processId: string;
    /** Resolve workspace ID for the process (used at cron creation time). */
    resolveWorkspaceId: (processId: string) => Promise<string | undefined>;
    /** Optional emitter for broadcasting cron state changes via WebSocket. */
    emit?: CronEventEmit;
}

export interface WakeupToolDeps {
    executor: CronTimers;
    /** The processId of the current conversation. */
    processId: string;
    /** Resolve workspace ID for the process. */
    resolveWorkspaceId: (processId: string) => Promise<string | undefined>;
    /** Enqueue a one-shot follow-up via TaskQueueManager. */
    enqueueWakeup: (opts: {
        processId: string;
        prompt: string;
        delayMs: number;
        wakeupId: string;
        model?: string;
        workspaceId?: string;
    }) => void;
}

/**
 * Parse a human-friendly duration into milliseconds: "30s", "5m", "2h", "1d",
 * "1.5h", or a number of milliseconds.
 */
export function parseDuration(input: string | number): number {
    return callNativeToolSync('cron.parseDuration', { input });
}

export function createCronTool({ store, executor, processId, resolveWorkspaceId, emit }: CronToolDeps) {
    const tool = nativeTool<{ action: 'create' | 'cancel' | 'list'; [arg: string]: unknown }>('cron', {
        // Only create waits (for the workspace id); a tick must not land inside a cancel.
        sync: args => args?.action !== 'create',
        served: served(),
        context: () => ({ processId }),
        host: {
            'cron.workspaceId': () => resolveWorkspaceId(processId),
            'cron.insert': (cron: CronEntry) => { store.insert(cron); },
            'cron.arm': (cron: CronEntry) => { executor.armTimer(cron); },
            'cron.disarm': (id: string) => { executor.disarmTimer(id); },
            'cron.get': (id: string) => store.getById(id),
            'cron.update': (cron: CronEntry) => { store.update(cron); },
            'cron.ofChat': () => store.getByProcess(processId),
            'cron.changed': (event: CronChangeEvent) => { emit?.(event); },
        },
    });
    return { tool };
}

export function createScheduleWakeupTool({ processId, resolveWorkspaceId, enqueueWakeup }: WakeupToolDeps) {
    const tool = nativeTool<{ prompt: string; delay: string | number; model?: string }>('scheduleWakeup', {
        served: served(),
        context: () => ({ processId }),
        host: {
            'cron.workspaceId': () => resolveWorkspaceId(processId),
            'wakeup.enqueue': (wakeup: Parameters<typeof enqueueWakeup>[0]) => { enqueueWakeup(wakeup); },
        },
    });
    return { tool };
}
