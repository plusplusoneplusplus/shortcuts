import { loadNativeSdksAddon, NativeAddonLoadError } from './loader';

export type Ic3SourceReaction = 'eyes' | 'checkmark' | 'crossmark';

export interface Ic3VerifiedChat {
    chatId: string;
    chatType: string;
    memberIds: readonly string[];
    connectionId: string;
}

export interface Ic3FailureMapping {
    code: string;
    outcome: 'not-attempted' | 'rejected' | 'unknown';
    retryable: boolean;
}

interface PolicyAddon {
    ic3SourceChatValid(chatId: string): boolean;
    ic3ThreadRootValid(chatId: string, threadRootId: string): boolean;
    ic3DirectTargetValid(chatId: string, connectionId?: string, expectedConnectionId?: string, recipientId?: string): boolean;
    ic3OneOnOneVerified(verified: Ic3VerifiedChat, chatId: string, connectionId: string, accountObjectId: string, recipientId: string): boolean;
    ic3SourceReaction(name: string): string | null;
    ic3FailureMapping(code: string, status: number | undefined, delivery: string): Ic3FailureMapping;
    ic3RequestWrites(kind: string): boolean;
}

function addon(): PolicyAddon {
    const native = loadNativeSdksAddon() as Partial<PolicyAddon>;
    if (typeof native.ic3SourceChatValid !== 'function' || typeof native.ic3SourceReaction !== 'function'
        || typeof native.ic3FailureMapping !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the Teams IC3 policy checks.\n' +
                'The binary predates them — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return native as PolicyAddon;
}

/** Self chat, group or 1:1 thread that a source reply may target. */
export const ic3SourceChatValid = (chatId: string): boolean => addon().ic3SourceChatValid(chatId);

export const ic3ThreadRootValid = (chatId: string, threadRootId: string): boolean =>
    addon().ic3ThreadRootValid(chatId, threadRootId);

export const ic3DirectTargetValid = (
    chatId: string, connectionId: string | undefined, expectedConnectionId: string | undefined, recipientId: string | undefined,
): boolean => addon().ic3DirectTargetValid(chatId, connectionId, expectedConnectionId, recipientId);

/** Provider evidence shows exactly the account and the recipient in this chat and connection. */
export const ic3OneOnOneVerified = (
    verified: Ic3VerifiedChat, chatId: string, connectionId: string, accountObjectId: string, recipientId: string,
): boolean => addon().ic3OneOnOneVerified(
    { ...verified, memberIds: [...(verified.memberIds ?? [])].map(id => (typeof id === 'string' ? id : '')) },
    chatId, connectionId, accountObjectId, recipientId);

/** The IC3 emoji key for a source reaction, or `null` when unsupported. */
export const ic3SourceReaction = (name: string): string | null => addon().ic3SourceReaction(name);

/** The failure code, delivery outcome and retry flag for a native Teams error. */
export const ic3FailureMapping = (code: string, status: number | undefined, delivery: string): Ic3FailureMapping =>
    addon().ic3FailureMapping(code, status, delivery);

/** Requests that change Teams state; an interrupted one may have been delivered. */
export const ic3RequestWrites = (kind: string): boolean => addon().ic3RequestWrites(kind);
