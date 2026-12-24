import type { CreateTaskInput } from '@plusplusoneplusplus/forge';
import { isEffortTierKey } from '../../agents';
import { resolveChatProvider, VALID_CHAT_PROVIDERS } from '../tasks/task-types';
import { QueueOpError } from '../queue/queue-ops';
import { getRestartUnsupportedReason, resolveEffortTierConfig } from './queue-enqueue';
import { serializeTask, type QueueRouteContext } from './queue-shared';

/**
 * A queued chat's provider (GetChat include_queue_providers, UpdateChat
 * queue.provider). Provider edits apply only to independent first turns still
 * in their queue. coc-server has the same rules in core `queue_ops/restart.rs`: change both.
 */
export function createQueueProviderOps(ctx: QueueRouteContext) {
    function editableTask(taskId: string) {
        const manager = ctx.bridge.findManagerForTask(taskId);
        const task = manager?.getTask(taskId);
        if (!manager || !task) {throw new QueueOpError(404, 'Task not found');}
        const editable = () => manager.getTask(taskId) === task && task.status === 'queued'
            && !task.payload.processId && !task.payload.resumedFrom
            && !getRestartUnsupportedReason(task.type, task.payload);
        if (!editable()) {throw new QueueOpError(409, 'Only queued independent Ask/Autopilot chats can change provider');}
        return { manager, task, editable };
    }

    return {
        /** The providers a queued chat can switch to, "auto" first when auto routing is on. */
        async providerChoices(taskId: string): Promise<string[]> {
            const { editable } = editableTask(taskId);
            const providers = await Promise.all([...VALID_CHAT_PROVIDERS].map(async provider => {
                try {
                    await ctx.validateProvider?.(provider);
                    return provider;
                } catch { return undefined; }
            }));
            if (!editable()) {throw new QueueOpError(409, 'Task is no longer queued');}
            return [
                ...(ctx.isAutoProviderRoutingActive?.() ? ['auto'] : []),
                ...providers.filter((p): p is NonNullable<typeof p> => !!p),
            ];
        },

        /** Switch a queued chat to `provider` ("auto" or a provider id). */
        async setProvider(taskId: string, provider: string): Promise<{ task: Record<string, unknown> }> {
            const { manager, task, editable } = editableTask(taskId);
            if (provider !== 'auto' && !resolveChatProvider(provider)) {throw new QueueOpError(400, 'Invalid provider');}
            try {
                if (provider === 'auto') {
                    if (!ctx.isAutoProviderRoutingActive?.()) {throw new Error('Auto provider routing is disabled');}
                } else {
                    await ctx.validateProvider?.(provider as Parameters<NonNullable<typeof ctx.validateProvider>>[0]);
                }
            } catch (error) {
                throw new QueueOpError(400, error instanceof Error ? error.message : 'Provider is unavailable');
            }

            // No awaits between this check and updateTask: the executor cannot start
            // the job while its provider/config are being replaced.
            if (!editable()) {throw new QueueOpError(409, 'Task is no longer queued');}
            const original = task.payload;
            const payload: Record<string, unknown> & { context: Record<string, unknown> } = {
                ...original,
                context: { ...(original.context as Record<string, unknown> | undefined) },
            };
            const config: CreateTaskInput['config'] & { effortTier?: unknown; afterEffortTier?: unknown } = { ...task.config };
            const current = payload.provider ?? ((payload.context.autoProviderRouting as { requested?: boolean } | undefined)?.requested ? 'auto' : undefined);
            if (current !== provider) {
                delete payload.provider;
                delete payload.model;
                delete payload.reasoningEffort;
                delete payload.context.autoProviderRouting;
                delete config.model;
                delete config.reasoningEffort;
                if (provider === 'auto') {payload.context.autoProviderRouting = { requested: true };}
                else {payload.provider = provider;}
                // A tier is user intent; resolve it against the new provider's map.
                const tier = config.afterEffortTier ?? config.effortTier;
                if (isEffortTierKey(tier)) {
                    config.effortTier = tier;
                    resolveEffortTierConfig({ ...task, payload, config }, ctx);
                }
                // The normal queue event persists the complete task and broadcasts it.
                manager.updateTask(taskId, { payload, config });
            }
            return { task: serializeTask(task) as Record<string, unknown> };
        },
    };
}

export type QueueProviderOps = ReturnType<typeof createQueueProviderOps>;
