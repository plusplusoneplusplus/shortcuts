import { loadNativeSdksAddon, NativeAddonLoadError } from './loader';

export type TrouterFailureCode = 'credentials' | 'authentication' | 'socket' | 'disconnected'
    | 'protocol' | 'heartbeat-timeout' | 'registration-timeout' | 'registration-rejected'
    | 'registration-unavailable' | 'rate-limited';

interface NativeMessage {
    kind: 'message' | 'update';
    conversationId: string;
    rootMessageId?: string | null;
    messageId?: string | null;
    emotionsJson?: string | null;
    eventTimeJson?: string | null;
}

interface NativeFrame {
    send: string[];
    registrationPath?: string | null;
    messageLoss: boolean;
    message?: NativeMessage | null;
}

interface TrouterAddon {
    trouterAccount(token: string): { tenantId: string; objectId: string } | null;
    trouterParseFrame(raw: string): NativeFrame;
    trouterFailureMessage(code: string): string;
    trouterRegistrarFailure(status: number, retryAfter: string | null, nowMs: number): { code: string; retryAfterMs: number };
    trouterRetryDelayMs(failures: number, retryAfterMs: number, jitter: number): number;
}

export interface TrouterFrameEffects {
    send: string[];
    registrationPath?: string;
    messageLoss: boolean;
    message?: {
        kind: 'message' | 'update';
        conversationId: string;
        rootMessageId?: string;
        messageId?: string;
        emotions?: unknown;
        eventTime?: unknown;
        hasEventTime: boolean;
    };
}

function addon(): TrouterAddon {
    const native = loadNativeSdksAddon() as Partial<TrouterAddon>;
    if (typeof native.trouterParseFrame !== 'function' || typeof native.trouterRetryDelayMs !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the Teams Trouter rules.\n' +
                'The binary predates them — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return native as TrouterAddon;
}

/** Tenant and object identity of a reader token; throws unless both are GUIDs. */
export function trouterAccount(token: string): { tenantId: string; objectId: string } {
    const account = addon().trouterAccount(token);
    if (!account) throw new Error('Trouter requires a reader credential with tenant and object identity');
    return account;
}

/** Reads one frame; throws when the connection must be dropped. */
export function parseTrouterFrameNative(raw: string): TrouterFrameEffects {
    const frame = addon().trouterParseFrame(raw);
    const message = frame.message;
    return {
        send: frame.send,
        registrationPath: frame.registrationPath ?? undefined,
        messageLoss: frame.messageLoss,
        message: message ? {
            kind: message.kind,
            conversationId: message.conversationId,
            rootMessageId: message.rootMessageId ?? undefined,
            messageId: message.messageId ?? undefined,
            emotions: message.emotionsJson == null ? undefined : JSON.parse(message.emotionsJson),
            hasEventTime: message.eventTimeJson != null,
            eventTime: message.eventTimeJson == null ? undefined : JSON.parse(message.eventTimeJson),
        } : undefined,
    };
}

export const trouterFailureMessage = (code: TrouterFailureCode): string => addon().trouterFailureMessage(code);

export const trouterRegistrarFailure = (status: number, retryAfter: string | null, nowMs = Date.now()):
    { code: TrouterFailureCode; retryAfterMs: number } =>
    addon().trouterRegistrarFailure(status, retryAfter, nowMs) as { code: TrouterFailureCode; retryAfterMs: number };

export const trouterRetryDelayMs = (failures: number, retryAfterMs: number, jitter = Math.random()): number =>
    addon().trouterRetryDelayMs(failures, retryAfterMs, jitter);
