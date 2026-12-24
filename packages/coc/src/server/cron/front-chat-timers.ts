/**
 * Crons and wake-ups when coc-server owns their timers
 * (`COC_STORE_OWNER_CHAT_TIMERS=server`, `rust/server/src/chat_timers.rs`).
 *
 * Here the rows are still added and changed, and each change is then named to
 * coc-server, which reads the row and sets the clock. When one is due it asks
 * this process to send the message, unless it sends messages itself
 * (`COC_STORE_OWNER_CHAT_DELIVERY=server`), and says what became of the timer.
 */
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { FrontRegistration } from '../front-events';
import type { CronEventEmit, CronTimers } from './cron-executor';
import { sendCronMessage, type CronMessageDeps } from './cron-message';
import type { CronChangeEvent, CronStore } from './cron-types';
import { sendWakeupMessage, type WakeupEventEmit, type WakeupMessageDeps, type WakeupTimers } from './wakeup-executor';
import type { WakeupChangeEvent, WakeupStore } from './wakeup-types';

export interface FrontChatTimersDeps extends CronMessageDeps, WakeupMessageDeps {
    crons: CronStore;
    wakeups: WakeupStore;
    emit: CronEventEmit;
    emitWakeup?: WakeupEventEmit;
}

export class FrontChatTimers {
    constructor(
        private readonly deps: FrontChatTimersDeps,
        private readonly channel: Pick<InternalChannelClient, 'call'> = internalChannel(),
    ) {}

    readonly crons: CronTimers = {
        armTimer: ({ id }) => this.tell('changed', { kind: 'cron', id }),
        disarmTimer: id => this.tell('changed', { kind: 'cron', id }),
        onTickComplete: (id, success) => this.channel.call('chat_timers', 'cron_done', { id, success }),
        shutdownAll: () => this.tell('stop', {}),
    };

    readonly wakeups: WakeupTimers = {
        arm: ({ id }) => this.tell('changed', { kind: 'wakeup', id }),
        cancel: id => {
            const cancelled = this.deps.wakeups.cancel(id);
            if (cancelled) {
                this.tell('changed', { kind: 'wakeup', id });
                this.changed('wakeup-cancelled', id);
            }
            return cancelled;
        },
        fireNow: (id, note) => {
            if (this.deps.wakeups.getById(id)?.status !== 'pending') {return false;}
            this.tell('fire_now', { id, note });
            return true;
        },
    };

    /** Send a due cron's message. */
    async fireCron(id: string): Promise<void> {
        const cron = this.deps.crons.getById(id);
        if (!cron) {throw new Error(`no cron ${id}`);}
        await sendCronMessage(this.deps, cron);
    }

    /** Run a due wake-up's turn; answers why it failed. */
    async fireWakeup(id: string, note?: string): Promise<{ error?: string }> {
        try {
            const wakeup = this.deps.wakeups.getById(id);
            if (!wakeup) {throw new Error(`no wake-up ${id}`);}
            await sendWakeupMessage(this.deps, wakeup, note);
            return {};
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            getLogger().error(LogCategory.AI, `[ChatTimers] Failed to execute wakeup ${id}: ${message}`);
            return { error: message };
        }
    }

    /** Tell the pages that a timer changed. */
    changed(type: string, id: string): void {
        if (type.startsWith('cron-')) {
            const cron = this.deps.crons.getById(id);
            if (cron) {this.deps.emit({ type: type as CronChangeEvent['type'], cron });}
            return;
        }
        const wakeup = this.deps.wakeups.getById(id);
        if (wakeup) {this.deps.emitWakeup?.({ type: type as WakeupChangeEvent['type'], wakeup });}
    }

    /** The row is stored already, so coc-server reads it at its next start even if this call is lost. */
    private tell(op: string, body: object): void {
        this.channel.call('chat_timers', op, body).catch(error => {
            getLogger().error(LogCategory.AI, `[ChatTimers] coc-server did not take ${op}: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
}

/** What coc-server's timers tell and ask this process; `chatTimers` is undefined while crons are off. */
export function chatTimersFrontRegistration({ chatTimers }: { chatTimers: FrontChatTimers | undefined }): FrontRegistration {
    const text = (value: unknown) => typeof value === 'string' && value !== '' ? value : undefined;
    const timers = () => {
        if (!chatTimers) {throw new Error('coc-server does not own the chat timers');}
        return chatTimers;
    };
    return {
        events: {
            'chat-timer-changed': { fields: ['type', 'id'], handle: ({ type, id }) => timers().changed(type, id) },
        },
        queries: {
            'chat-timers-on': async () => chatTimers !== undefined,
            'cron-fire': async body => {
                const id = text(body.id);
                if (!id) {return undefined;}
                await timers().fireCron(id);
                return true;
            },
            'wakeup-fire': async body => {
                const id = text(body.id);
                return id ? timers().fireWakeup(id, text(body.note)) : undefined;
            },
        },
    };
}
