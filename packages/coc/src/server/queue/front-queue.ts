/**
 * What `coc-server`'s queue calls (`rust/server/src/services/chat_queue.rs`)
 * need of this server while it still makes every change of a queue first: which
 * queue a repo has, the settings of all queues together, what a new chat's
 * model depends on, and one change at a time. Those about a queue answer only
 * once every change made here so far is stored, so
 * `coc-server`'s copy is as new as the answer.
 */
import { getProcessInfo, type CreateTaskInput, type QueuedTask, type TaskQueueManager } from '@plusplusoneplusplus/forge';
import { getServerLogger } from '../logging/server-logger';
import { serverTurns } from '../executors/server-turns';
import { sdkServiceRegistry } from '../../agents';
import type { FrontRegistration } from '../front-events';
import {
    getManagerByRepoIdentifier, getOrCreateManagerByRepoIdentifier, normalizeGlobalQueueState,
    type QueueGlobalState, type QueueRouteContext,
} from '../routes/queue-shared';
import { allowsBrowserMode, type QueueEnqueueOps } from '../routes/queue-enqueue';
import { resolveChatProvider } from '../tasks/task-types';
import { backgroundCommandsTracker } from '../streaming/background-tasks-registry';
import { QueueOpError, type createQueueOps } from './queue-ops';
import { QUEUE_OPERATIONS, type QueueLink } from './queue-link';

type Operation = typeof QUEUE_OPERATIONS[number];
type GlobalSettings = Partial<Omit<QueueGlobalState, 'resumeInProgress'>>;

export type FrontQueue = ReturnType<typeof createFrontQueue>;

export function createFrontQueue(ctx: QueueRouteContext, ops: Pick<ReturnType<typeof createQueueOps>, 'cancel'> & Pick<QueueEnqueueOps, 'add'>) {
    const { bridge, store, state } = ctx;

    /**
     * A message sent after a turn took up those that waited, but before its
     * task was over, still waits: give it its turn. One behind a chat's failed
     * first turn stays, as the turn left it.
     */
    function takeUpMessages(task: QueuedTask | undefined): void {
        const chat = task?.processId;
        if (!store || !chat || (task.status === 'failed' && !task.payload.processId)) {return;}
        void getProcessInfo(store, chat).then(async process => {
            const workspaceId = process?.metadata?.workspaceId;
            if (workspaceId && process.pendingMessages?.length) {await bridge.recoverPendingMessages(workspaceId, chat);}
        }).catch(error => getServerLogger().warn({ err: error, chat }, 'messages that wait in the chat were not taken up'));
    }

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
            if (one && (op === 'markCompleted' || op === 'markFailed')) {takeUpMessages(one.getTask(String(given[0])));}
            return { results };
        },

        /** What a new chat's provider, model and effort depend on. `starts`: it is a chat's first turn, which Auto may route; `models`: its tier needs the provider's list. */
        async newChat({ workspaceId, provider: named, starts, models }: Record<string, unknown>): Promise<object> {
            const provider = resolveChatProvider(named) ?? ctx.getDefaultProvider?.() ?? 'copilot';
            const autoRouting = ctx.isAutoProviderRoutingActive?.() === true;
            const routedLater = starts === true && !named && autoRouting;
            return {
                autoRouting,
                defaultProvider: provider,
                browser: typeof workspaceId === 'string' && allowsBrowserMode(ctx, workspaceId),
                tiers: ctx.getEffortTiersForProvider?.(provider) ?? null,
                // The list is best effort: without it the turn finds out what the provider has.
                models: models === true && !routedLater
                    ? await Promise.resolve().then(() => sdkServiceRegistry.getOrThrow(provider).listModels()).catch(() => null)
                    : null,
            };
        },

        /** Why a chat can't move to `provider` now, or null when it can. */
        async provider({ provider: named }: Record<string, unknown>): Promise<object | undefined> {
            const provider = resolveChatProvider(named);
            if (!provider) {return undefined;}
            try {
                await ctx.validateProvider?.(provider);
                return { unavailable: null };
            } catch (error) {
                return { unavailable: error instanceof Error ? error.message : `Provider '${provider}' is unavailable` };
            }
        },

        /**
         * Queue a task that coc-server checked and prepared; `task` is its JSON text, which keeps the order of its keys.
         * `root`, when given, is the queue's folder, chosen as the router's `enqueueAdmitted` chooses it.
         */
        async add(link: QueueLink, { task, root }: Record<string, unknown>): Promise<object | undefined> {
            if (typeof task !== 'string' || (root !== undefined && typeof root !== 'string')) {return undefined;}
            try {
                const id = await ops.add(JSON.parse(task) as CreateTaskInput, root);
                await link.stored();
                return { id };
            } catch (error) {
                if (error instanceof QueueOpError) {return { refused: error.message };}
                throw error;
            }
        },

        /**
         * Have a chat's workspace ready as the router does before it queues a task (`prepareChatWorkspace`):
         * the sandbox whose checkout is ready, or null; and this process's working directory, where a task
         * with no folder goes. A refusal answers why, as the router's caller would read it.
         */
        async workspace({ workspaceId }: Record<string, unknown>): Promise<object> {
            try {
                const sandbox = await bridge.prepareChatWorkspace(typeof workspaceId === 'string' ? workspaceId : undefined);
                return {
                    cwd: process.cwd(),
                    sandbox: sandbox ? { id: sandbox.id, workspaceId: sandbox.workspaceId, rootPath: sandbox.rootPath } : null,
                };
            } catch (error) {
                return { refused: error instanceof Error ? error.message : String(error) };
            }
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

        /** End the work of a task that is marked failed; coc-server waits for its end. */
        stopWork({ task: id }: Record<string, unknown>): object | undefined {
            if (typeof id !== 'string') {return undefined;}
            const task = [...bridge.registry.getAllQueues().values()].map(manager => manager.getTask(id)).find(Boolean);
            if (task) {bridge.stopTaskWork(task);}
            return {};
        },
    };
}

/** The queries of `coc-server` about the task queues it owns. */
export function queueFrontRegistration({ queueLink: link, queue }: {
    queueLink: QueueLink | undefined;
    queue: FrontQueue | undefined;
}): FrontRegistration {
    return link ? {
        queries: {
            /** Start the task coc-server picked; `started` is false when the queue has changed since. */
            'queue-start': body => link.startNext(body),
            'queue-context': async body => queue?.context(link, body),
            'queue-new-chat': async body => queue?.newChat(body),
            'queue-provider': async body => queue?.provider(body),
            'queue-add': async body => queue?.add(link, body),
            'queue-workspace': async body => queue?.workspace(body),
            'queue-cancel': async body => queue?.cancel(link, body),
            'queue-stop-work': async body => queue?.stopWork(body),
            'queue-change': async body => queue?.change(link, body),
            'turn-ended': body => serverTurns().ended(body),
            'turn-event': body => serverTurns().event(body),
        },
        streams: { 'run-task': (body, send) => link.runTask(body, send) },
    } : {};
}
