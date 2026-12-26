/**
 * Crons and wake-ups: coc-server keeps their timers (`rust/server/src/chat_timers.rs`).
 *
 * Here the rows are still added and changed, and each change is then named to
 * coc-server, which reads the row and sets the clock. When one is due it sends
 * the message itself and says what became of the timer.
 */
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { FrontRegistration } from '../front-events';
import type { CronChangeEvent, CronEventEmit, CronStore, CronTimers } from './cron-types';
import type { WakeupChangeEvent, WakeupEventEmit, WakeupStore, WakeupTimers } from './wakeup-types';

export interface FrontChatTimersDeps {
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
    const timers = () => {
        if (!chatTimers) {throw new Error('crons are off');}
        return chatTimers;
    };
    return {
        events: {
            'chat-timer-changed': { fields: ['type', 'id'], handle: ({ type, id }) => timers().changed(type, id) },
        },
        queries: {
            'chat-timers-on': async () => chatTimers !== undefined,
        },
    };
}
