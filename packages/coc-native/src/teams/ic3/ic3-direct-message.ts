import { IC3_SELF_CHAT, IC3_SOURCE_REPLY_TIMEOUT_MS, type Ic3DirectMessageOptions } from './ic3-direct-message-config';
import { boundedIc3, Ic3CredentialStore } from './ic3-credential';
import { TeamsOperationError, type TeamsFailureCode, type TeamsDestination } from '../operations';
import type { TransportSendOptions } from '../types';
import { NativeTeamsError } from '../../sdks';
import { ic3OneOnOneVerified } from '../../teams-ic3-policy';
import { ic3AccountsMatch, ic3SendCheck, ic3SourceReplyCheck, type Ic3Refusal } from '../../teams-ic3-client';

export type { Ic3DirectMessageOptions, Ic3DirectMessageRegion, Ic3TokenProvider }
    from './ic3-direct-message-config';

/** IC3 sends are never replayed: a failed response can still mean delivery. */
export class TeamsIc3SendError extends TeamsOperationError {
    constructor(message: string, code: TeamsFailureCode = 'network',
        outcome: 'not-attempted' | 'rejected' | 'unknown' = 'unknown', retryAfterMs?: number, retryable = false) {
        super(`Teams IC3 direct send ${message}`, 'ic3', code, outcome, retryAfterMs, retryable);
        this.name = 'TeamsIc3SendError';
    }
}

function sendRefusal(refusal: Ic3Refusal): TeamsIc3SendError {
    return new TeamsIc3SendError(refusal.message, refusal.code, refusal.outcome);
}

/** Experimental chatsvc sender with distinct verified-recipient and source-chat reply entry points. */
export class Ic3DirectMessageClient {
    private readonly credentials: Ic3CredentialStore;
    private readonly options: Ic3DirectMessageOptions;

    constructor(options: Ic3DirectMessageOptions = {}, credentials?: Ic3CredentialStore) {
        this.options = { ...options, expectedAccount: options.expectedAccount ? { ...options.expectedAccount } : undefined };
        try {
            this.credentials = credentials ?? new Ic3CredentialStore(options);
        } catch (error) {
            if (error instanceof TeamsOperationError) {
                throw new TeamsIc3SendError(error.message, error.code, error.outcome, error.retryAfterMs, error.retryable);
            }
            throw error;
        }
    }

    clearCredential(): void {
        this.credentials.clear();
    }

    dispose(): void {
        this.credentials.dispose();
    }

    async send(target: string | Extract<TeamsDestination, { kind: 'chat' }>, text: string,
        opts?: TransportSendOptions, caller?: AbortSignal, contentType: 'text' | 'html' = 'html'): Promise<string> {
        return this.sendMessage(target, text, opts, caller, undefined, undefined, contentType);
    }

    /** Trusted inbound owners recheck exact source access on their pinned reader before each reply. */
    async sendToSourceChat(chatId: string, text: string,
        verifyAccess: (signal: AbortSignal) => Promise<void>, caller?: AbortSignal,
        threadRootId?: string): Promise<string> {
        const rejected = ic3SourceReplyCheck(chatId, threadRootId, !!this.options.expectedAccount,
            typeof verifyAccess === 'function');
        if (rejected) throw sendRefusal(rejected);
        return this.sendMessage(chatId, text, undefined, caller, verifyAccess, threadRootId);
    }

    private async sendMessage(target: string | Extract<TeamsDestination, { kind: 'chat' }>, text: string,
        opts?: TransportSendOptions, caller?: AbortSignal,
        sourceAccess?: (signal: AbortSignal) => Promise<void>, threadRootId?: string, contentType: 'text' | 'html' = 'html'): Promise<string> {
        const destination = typeof target === 'string' ? undefined : { ...target };
        const conversationId = typeof target === 'string' ? target : target.chatId;
        const rejected = ic3SendCheck({
            destinationKind: destination?.kind, conversationId, recipientId: destination?.recipientId,
            destinationConnectionId: destination?.connectionId, expectedConnectionId: this.options.connectionId,
            hasReply: opts?.replyToId !== undefined, hasMentions: opts?.mentions !== undefined,
            hasSourceAccess: !!sourceAccess, hasExpectedAccount: !!this.options.expectedAccount,
            hasVerifyChat: !!this.options.verifyChat, text: typeof text === 'string' ? text : undefined,
        });
        if (rejected) throw sendRefusal(rejected);
        try {
            return await this.credentials.run(async attempt => {
                const { signal } = attempt;
                const credential = await this.credentials.get(signal, true);
                signal.throwIfAborted();
                if (destination || sourceAccess) {
                    const account = this.options.expectedAccount!;
                    if (!ic3AccountsMatch(credential, account)) {
                        throw new TeamsOperationError('IC3 account identity mismatch', 'ic3', 'authentication', 'not-attempted');
                    }
                }
                if (sourceAccess) {
                    try {
                        await boundedIc3(sourceAccess(signal), signal);
                    } catch (error) {
                        throw new TeamsOperationError('Source chat access could not be verified',
                            'ic3', 'unavailable', 'not-attempted',
                            error instanceof NativeTeamsError ? error.retryAfterMs : undefined,
                            error instanceof NativeTeamsError && ['Authentication', 'Network', 'Timeout', 'RateLimited'].includes(error.code));
                    }
                    signal.throwIfAborted();
                }
                if (destination) {
                    let verified: Awaited<ReturnType<NonNullable<Ic3DirectMessageOptions['verifyChat']>>>;
                    try {
                        verified = await boundedIc3(this.options.verifyChat!(conversationId, signal), signal);
                    } catch {
                        throw new TeamsOperationError('Existing 1:1 verification unavailable; check MCP GetChat and ListChatMembers access',
                            'ic3', 'unavailable', 'not-attempted');
                    }
                    signal.throwIfAborted();
                    if (!ic3OneOnOneVerified(verified, conversationId, destination.connectionId!,
                        credential.objectId!, destination.recipientId!)) {
                        throw new TeamsOperationError('Destination is not the verified existing 1:1 chat for this account and recipient',
                            'ic3', 'invalid-target', 'not-attempted');
                    }
                }
                attempt.startWrite();
                return await this.credentials.sendMessage(signal, conversationId, text, threadRootId, contentType);
            }, caller, sourceAccess ? IC3_SOURCE_REPLY_TIMEOUT_MS : undefined);
        } catch (error) {
            if (error instanceof TeamsOperationError) {
                throw new TeamsIc3SendError(error.message, error.code, error.outcome, error.retryAfterMs, error.retryable);
            }
            throw new TeamsIc3SendError('failed; delivery may be unknown');
        }
    }
}
