/**
 * What `coc-server`'s queue calls (`rust/server/src/services/chat_queue.rs`)
 * need of this server while it still makes every change of a queue first: which
 * queue a repo has, the settings of all queues together, and one change at a
 * time. Both answer only once every change made here so far is stored, so
 * `coc-server`'s copy is as new as the answer.
 */
import type { TaskQueueManager } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import {
    getManagerByRepoIdentifier, getOrCreateManagerByRepoIdentifier, normalizeGlobalQueueState,
    type QueueGlobalState, type QueueRouteContext,
} from '../routes/queue-shared';
import { backgroundCommandsTracker } from '../streaming/background-tasks-registry';
import { QueueOpError, type createQueueOps } from './queue-ops';
import { QUEUE_OPERATIONS, type QueueLink } from './queue-link';

type Operation = typeof QUEUE_OPERATIONS[number];
type GlobalSettings = Partial<Omit<QueueGlobalState, 'resumeInProgress'>>;

export type FrontQueue = ReturnType<typeof createFrontQueue>;

export function createFrontQueue(ctx: QueueRouteContext, ops: Pick<ReturnType<typeof createQueueOps>, 'cancel'>) {
    const { bridge, store, state } = ctx;
    return {
        /** `queue`: the id of the repo's queue, made when `create`; null when it has none. */
        async context(link: QueueLink, { repoId, create }: Record<string, unknown>): Promise<object | undefined> {
            if (typeof repoId !== 'string') {return undefined;}
            const manager = !repoId ? undefined : create === true
                ? await getOrCreateManagerByRepoIdentifier(repoId, bridge, store, state)
                : await getManagerByRepoIdentifier(repoId, bridge, store);
            await link.stored();
            normalizeGlobalQueueState(state);
            const { resumeInProgress: _, ...global } = state;
            return {
                queue: (manager && link.idOf(manager)) ?? null,
                global,
                commands: backgroundCommandsTracker.processIds(),
                botControl: ctx.botManagedConversationsEnabled?.() === true,
            };
        },

        /**
         * Make one change in `queue`, or in every queue when it is null, with `global` as the settings for new queues.
         * `args` is a list, or its JSON text where the order of the keys is stored.
         */
        async change(link: QueueLink, { queue, op, args: list, global }: Record<string, unknown>): Promise<object | undefined> {
            const args: unknown = typeof list === 'string' ? JSON.parse(list) : list;
            const one = typeof queue === 'number' ? link.managerOf(queue) : undefined;
            if (!QUEUE_OPERATIONS.includes(op as Operation) || !Array.isArray(args) || (queue !== null && !one)) {return undefined;}
            for (const [key, value] of Object.entries((global ?? {}) as GlobalSettings)) {Object.assign(state, { [key]: value ?? undefined });}
            // JSON has no undefined; only a task delay means something by null.
            const given = op === 'setTaskDelayMinutes' ? args : args.map(arg => arg ?? undefined);
            const results = (one ? [one] : [...bridge.registry.getAllQueues().values()])
                .map(manager => (manager[op as Operation] as (this: TaskQueueManager, ...args: unknown[]) => unknown).apply(manager, given) ?? null)
                // A task is only named: coc-server has its own copy.
                .map(result => typeof result === 'object' && result !== null ? true : result);
            await link.stored();
            return { results };
        },

        /** Cancel a task that may have started meanwhile: then its turn ends too. */
        async cancel(link: QueueLink, { task }: Record<string, unknown>): Promise<object | undefined> {
            if (typeof task !== 'string') {return undefined;}
            try {
                ops.cancel(task);
            } catch (error) {
                if (error instanceof QueueOpError) {return { cancelled: false };}
                throw error;
            }
            await link.stored();
            return { cancelled: true };
        },
    };
}

/** The queries of `coc-server` about the task queues it owns. */
export function queueFrontRegistration({ queueLink: link, queue }: { queueLink: QueueLink | undefined; queue: FrontQueue | undefined }): FrontRegistration {
    return link ? {
        queries: {
            /** Start the task coc-server picked; `started` is false when the queue has changed since. */
            'queue-start': body => link.startNext(body),
            'queue-context': async body => queue?.context(link, body),
            'queue-cancel': async body => queue?.cancel(link, body),
            'queue-change': async body => queue?.change(link, body),
        },
        streams: { 'run-task': (body, send) => link.runTask(body, send) },
    } : {};
}
