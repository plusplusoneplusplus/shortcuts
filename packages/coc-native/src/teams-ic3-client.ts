import { loadNativeSdksAddon, NativeAddonLoadError } from './loader';

export interface Ic3Refusal {
    message: string;
    code: 'unsupported' | 'invalid-target' | 'authentication';
    outcome: 'not-attempted';
}

export interface Ic3SendCheck {
    destinationKind?: string;
    conversationId: string;
    recipientId?: string;
    destinationConnectionId?: string;
    expectedConnectionId?: string;
    hasReply: boolean;
    hasMentions: boolean;
    hasSourceAccess: boolean;
    hasExpectedAccount: boolean;
    hasVerifyChat: boolean;
    text?: string;
}

export interface Ic3RunFailureInput {
    aborted: boolean;
    timedOut: boolean;
    writeStarted: boolean;
    kind: 'native' | 'load' | 'operation' | 'other';
    nativeCode?: string;
    status?: number;
    delivery?: string;
    retryAfterMs?: number;
}

export interface Ic3RunFailure {
    passthrough: boolean;
    message: string;
    code: string;
    outcome: 'not-attempted' | 'rejected' | 'unknown';
    retryAfterMs?: number;
    retryable: boolean;
}

interface ClientAddon {
    ic3SendCheck(check: Ic3SendCheck): Ic3Refusal | null;
    ic3SourceReplyCheck(chatId: string, threadRootId: string | undefined, pinned: boolean, hasVerifyAccess: boolean): Ic3Refusal | null;
    ic3SourceReactionCheck(reaction: string, pinned: boolean, chatId: string, messageId: string): Ic3Refusal | null;
    ic3ChannelReactionCheck(channelId: string | undefined, messageId: string | undefined): Ic3Refusal | null;
    ic3ReactionRetryWait(attempt: number, retryable: boolean, outcome: string, retryAfterMs: number | undefined): number | null;
    ic3RunFailure(input: Ic3RunFailureInput): Ic3RunFailure;
    ic3CredentialCheck(objectId: string | undefined, tenantId: string | undefined, displayName: string | undefined,
        requireSender: boolean, expectedTenantId: string | undefined, expectedObjectId: string | undefined): Ic3Refusal | null;
    ic3AccountsMatch(tenantId: string | undefined, objectId: string | undefined, expectedTenantId: string, expectedObjectId: string): boolean;
    ic3AccountPinValid(tenantId: string, objectId: string): boolean;
    ic3RegionValid(region: string): boolean;
    ic3Support(actionJson: string, connectionId: string, disposed: boolean): 'supported' | 'unsupported' | 'unavailable';
}

function addon(): ClientAddon {
    const native = loadNativeSdksAddon() as Partial<ClientAddon>;
    if (typeof native.ic3SendCheck !== 'function' || typeof native.ic3Support !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the Teams IC3 client rules.\n' +
                'The binary predates them — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return native as ClientAddon;
}

const orNull = <T>(value: T | null | undefined): T | null => value ?? null;

/** The first rule a send breaks before any credential is read. */
export const ic3SendCheck = (check: Ic3SendCheck): Ic3Refusal | null => orNull(addon().ic3SendCheck(check));

export const ic3SourceReplyCheck = (chatId: string, threadRootId: string | undefined, pinned: boolean,
    hasVerifyAccess: boolean): Ic3Refusal | null =>
    orNull(addon().ic3SourceReplyCheck(chatId, threadRootId, pinned, hasVerifyAccess));

export const ic3SourceReactionCheck = (reaction: string, pinned: boolean, chatId: string, messageId: string): Ic3Refusal | null =>
    orNull(addon().ic3SourceReactionCheck(reaction, pinned, chatId, messageId));

export const ic3ChannelReactionCheck = (channelId: string | undefined, messageId: string | undefined): Ic3Refusal | null =>
    orNull(addon().ic3ChannelReactionCheck(channelId, messageId));

/** Milliseconds before another acknowledgment attempt; `null` gives up. */
export const ic3ReactionRetryWait = (attempt: number, retryable: boolean, outcome: string,
    retryAfterMs: number | undefined): number | null =>
    orNull(addon().ic3ReactionRetryWait(attempt, retryable, outcome, retryAfterMs));

/** How a failed attempt is reported; anything after a write started may have been delivered. */
export const ic3RunFailure = (input: Ic3RunFailureInput): Ic3RunFailure => addon().ic3RunFailure(input);

export const ic3CredentialCheck = (claims: { objectId?: string; tenantId?: string; displayName?: string },
    requireSender: boolean, expected?: { tenantId: string; objectId: string }): Ic3Refusal | null =>
    orNull(addon().ic3CredentialCheck(claims.objectId, claims.tenantId, claims.displayName, requireSender,
        expected?.tenantId, expected?.objectId));

export const ic3AccountsMatch = (claims: { objectId?: string; tenantId?: string },
    expected: { tenantId: string; objectId: string }): boolean =>
    addon().ic3AccountsMatch(claims.tenantId, claims.objectId, expected.tenantId, expected.objectId);

export const ic3AccountPinValid = (account: { tenantId: unknown; objectId: unknown }): boolean =>
    typeof account.tenantId === 'string' && typeof account.objectId === 'string'
        && addon().ic3AccountPinValid(account.tenantId, account.objectId);

export const ic3RegionValid = (region: unknown): region is 'amer' | 'emea' | 'apac' =>
    typeof region === 'string' && addon().ic3RegionValid(region);

export const ic3Support = (action: unknown, connectionId: string, disposed: boolean): 'supported' | 'unsupported' | 'unavailable' =>
    addon().ic3Support(JSON.stringify(action) ?? 'null', connectionId, disposed);
