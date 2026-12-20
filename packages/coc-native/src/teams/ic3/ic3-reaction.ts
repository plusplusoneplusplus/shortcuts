import { setTimeout as delay } from 'node:timers/promises';
import { ic3SourceReaction } from '../../teams-ic3-policy';
import { ic3ChannelReactionCheck, ic3ReactionRetryWait, ic3SourceReactionCheck } from '../../teams-ic3-client';
import { Ic3CredentialStore, refused } from './ic3-credential';
import type { Ic3DirectMessageOptions, Ic3TokenProvider } from './ic3-direct-message-config';
import { TeamsOperationError } from '../operations';
import type { InboundTeamsMessage } from '../types';

export class Ic3ReactionClient {
    private readonly credentials: Ic3CredentialStore;
    private readonly sourceAccountPinned: boolean;
    private readonly lifetime = new AbortController();

    constructor(options: Ic3TokenProvider | Ic3DirectMessageOptions = {}, credentials?: Ic3CredentialStore) {
        this.sourceAccountPinned = typeof options !== 'function' && !!options.expectedAccount;
        this.credentials = credentials ?? new Ic3CredentialStore(
            typeof options === 'function' ? { acquireToken: options } : options);
    }

    clearCredential(): void {
        this.credentials.clear();
    }

    dispose(): void {
        this.lifetime.abort();
        this.credentials.dispose();
    }

    /** Trusted ingress supplies the exact message from a fresh, account-pinned native chat read. */
    async acknowledgeSourceMessage(chatId: string, messageId: string, caller?: AbortSignal): Promise<void> {
        const signal = AbortSignal.any([this.lifetime.signal, ...(caller ? [caller] : [])]);
        for (let attempt = 0; ; attempt++) {
            try {
                return await this.writeSourceReaction(chatId, messageId, 'eyes', signal, null);
            } catch (error) {
                const wait = error instanceof TeamsOperationError && !signal.aborted
                    ? ic3ReactionRetryWait(attempt, error.retryable, error.outcome, error.retryAfterMs) : null;
                if (wait === null) throw error;
                this.credentials.clear();
                try {
                    await delay(wait, undefined, { signal });
                } catch (error) {
                    if (!signal.aborted) throw error;
                    throw new TeamsOperationError('IC3 source acknowledgment cancelled',
                        'ic3', 'unavailable', 'not-attempted');
                }
            }
        }
    }

    /** The caller verifies the task outcome; this transport does not infer success or rejection. */
    async reactToSourceMessage(
        chatId: string, messageId: string, reaction: 'eyes' | 'checkmark' | 'crossmark', caller?: AbortSignal,
    ): Promise<void> {
        return this.writeSourceReaction(chatId, messageId, reaction, caller);
    }

    private async writeSourceReaction(
        chatId: string, messageId: string, reaction: 'eyes' | 'checkmark' | 'crossmark',
        caller?: AbortSignal, timeoutMs?: number | null,
    ): Promise<void> {
        const rejected = ic3SourceReactionCheck(reaction, this.sourceAccountPinned, chatId, messageId);
        if (rejected) throw refused(rejected);
        const emoji = ic3SourceReaction(reaction)!;
        await this.credentials.run(async attempt => {
            const { signal } = attempt;
            await this.credentials.get(signal);
            signal.throwIfAborted();
            attempt.startWrite();
            await this.credentials.setReaction(signal, chatId, messageId, emoji);
        }, caller, timeoutMs);
    }

    async reactToChannelMessage(msg: InboundTeamsMessage, caller?: AbortSignal): Promise<void> {
        try {
            const rejected = ic3ChannelReactionCheck(msg.channelId, msg.messageId);
            if (rejected) throw refused(rejected);
            await this.credentials.run(async attempt => {
                const { signal } = attempt;
                await this.credentials.get(signal);
                signal.throwIfAborted();
                attempt.startWrite();
                await this.credentials.setReaction(signal, msg.channelId!, msg.messageId, 'like');
            }, caller);
        } catch (error) {
            if (error instanceof TeamsOperationError) {
                throw new TeamsOperationError(`Teams channel Like reaction ${error.message}`, 'ic3',
                    error.code, error.outcome, error.retryAfterMs);
            }
            throw new TeamsOperationError('Teams channel Like reaction failed', 'ic3', 'network', 'unknown');
        }
    }
}
