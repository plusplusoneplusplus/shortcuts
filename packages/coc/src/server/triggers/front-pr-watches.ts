/**
 * Pull request watches when coc-server owns them
 * (`COC_STORE_OWNER_PR_WATCHES=server`, `rust/server/src/pr_watches.rs`).
 *
 * Here the rows are still added and changed, and each change is then named to
 * coc-server, which reads the row and sets the clock. When a watch is due it
 * asks this process for the repo, reads the pull request, decides, and asks
 * this process to reach the watch's chat; with
 * `COC_STORE_OWNER_CHAT_DELIVERY=server` only to add to a turn that runs. When
 * a chat's turn ends it also looks for the pull requests the chat opened.
 * Watches travel as JSON text, so their keys stay in the order they are stored
 * in.
 */
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { FrontRegistration } from '../front-events';
import { findStaleRepairReason, type TriggerManagerDeps, type TriggerWatches } from './trigger-manager';
import type { Trigger, TriggerChangeEvent } from './trigger-types';

/** A repair by hand reads the pull request and its failed jobs' logs first. */
const REPAIR_NOW_TIMEOUT_MS = 10 * 60_000;

export interface FrontPrWatchesDeps extends Omit<TriggerManagerDeps, 'scheduler' | 'now' | 'resolveEvaluator'> {
    /** The repo of a watch and the account to read it with, never a token. */
    repoScope?: (watch: { workspaceId: string; originId: string }) => Promise<{ repoId: string; scope: object }>;
}

export class FrontPrWatches implements TriggerWatches {
    constructor(
        private readonly deps: FrontPrWatchesDeps,
        private readonly channel: Pick<InternalChannelClient, 'call'> = internalChannel(),
    ) {}

    /** coc-server starts the clocks once this server is healthy. */
    armAll(): void {}

    arm({ id }: Trigger): void {
        this.tell('changed', { id });
    }

    disarm(id: string): void {
        this.tell('changed', { id });
    }

    shutdownAll(): void {
        this.tell('stop', {});
    }

    onActionComplete(id: string, success: boolean, deliveryId?: string): Promise<void> {
        return this.channel.call('pr_watches', 'done', { id, success, deliveryId });
    }

    findStaleRepairReason(id: string, deliveryId: string): Promise<string | undefined> {
        return findStaleRepairReason(this.deps, id, deliveryId);
    }

    releaseStaleRepair(id: string, deliveryId: string, reason: string): Promise<void> {
        return this.channel.call('pr_watches', 'release', { id, deliveryId, reason });
    }

    async repairNow(id: string): Promise<void> {
        const { error } = await this.channel.call<{ error: string | null }>('pr_watches', 'repair_now', { id }, REPAIR_NOW_TIMEOUT_MS);
        if (error) {throw new Error(error);}
    }

    /**
     * A chat's turn ended: the pull requests it opened are bound to it, and with
     * `autoFix` those of a project's thread are watched. Never throws, since the
     * turn has its result; the chat's next turn looks at all of them again.
     */
    async turnEnded(chatId: string, autoFix: boolean): Promise<void> {
        try {
            await this.channel.call('pr_watches', 'turn_ended', { chatId, autoFix });
        } catch (error) {
            getLogger().warn(LogCategory.AI, `[PrWatches] The pull requests of ${chatId} were not all bound and watched: ${message(error)}`);
        }
    }

    async repo(workspaceId: string, originId: string): Promise<object> {
        if (!this.deps.repoScope) {throw new Error('no repo is known for the pull request watches');}
        return this.deps.repoScope({ workspaceId, originId });
    }

    /** Send the fix a watch holds to its chat. */
    async deliver(trigger: Trigger): Promise<void> {
        const receipt = trigger.event.monitor === 'ci-failure' ? trigger.event.repairDelivery : undefined;
        if (!receipt) {throw new Error(`watch ${trigger.id} holds no fix`);}
        await this.deps.actionExecutor.execute(trigger, trigger.action, receipt.prompt, receipt.prAutoFix);
    }

    async steer(trigger: Trigger, receiptId: string, text: string): Promise<boolean> {
        return await this.deps.steer?.(trigger, receiptId, text) ?? false;
    }

    async notify(trigger: Trigger, receiptId: string, text: string): Promise<boolean> {
        return await this.deps.notify?.(trigger, receiptId, text) ?? false;
    }

    async settled(trigger: Trigger, settled: { status: 'merged' | 'closed'; prNumber: string }): Promise<void> {
        await this.deps.onPrSettled?.(trigger, settled);
    }

    /** Tell the pages that a watch changed. */
    changed(type: string, id: string): void {
        const trigger = this.deps.store.getById(id);
        if (trigger) {this.deps.emit?.({ type: type as TriggerChangeEvent['type'], trigger });}
    }

    /** The row is stored already, so coc-server reads it at its next start even if this call is lost. */
    private tell(op: string, body: object): void {
        this.channel.call('pr_watches', op, body).catch(error => {
            getLogger().error(LogCategory.AI, `[PrWatches] coc-server did not take ${op}: ${message(error)}`);
        });
    }
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** What coc-server's watches tell and ask this process; `prWatches` is undefined while this process owns them. */
export function prWatchesFrontRegistration({ prWatches }: { prWatches: FrontPrWatches | undefined }): FrontRegistration {
    const watches = () => {
        if (!prWatches) {throw new Error('coc-server does not own the pull request watches');}
        return prWatches;
    };
    const watchOf = (body: Record<string, unknown>) => typeof body.trigger === 'string' ? JSON.parse(body.trigger) as Trigger : undefined;
    /** A failure is part of the answer: coc-server records it on the watch. */
    const answer = async <T extends object>(work: () => Promise<T | void>) => {
        try {
            return await work() ?? {};
        } catch (error) {
            return { error: message(error) };
        }
    };
    const note = (send: 'steer' | 'notify') => async (body: Record<string, unknown>) => {
        const trigger = watchOf(body);
        const { receiptId, text } = body;
        return trigger && typeof receiptId === 'string' && typeof text === 'string' ? watches()[send](trigger, receiptId, text) : undefined;
    };
    return {
        events: {
            'pr-watch-changed': { fields: ['type', 'id'], handle: ({ type, id }) => watches().changed(type, id) },
        },
        queries: {
            'pr-watch-repo': async ({ workspaceId, originId }) =>
                typeof workspaceId === 'string' && typeof originId === 'string' ? answer(() => watches().repo(workspaceId, originId)) : undefined,
            'pr-watch-deliver': async body => {
                const trigger = watchOf(body);
                return trigger && answer(() => watches().deliver(trigger));
            },
            'pr-watch-steer': note('steer'),
            'pr-watch-notify': note('notify'),
            'pr-watch-settled': async body => {
                const trigger = watchOf(body);
                if (!trigger || typeof body.settled !== 'string') {return undefined;}
                await watches().settled(trigger, JSON.parse(body.settled));
                return {};
            },
        },
    };
}
