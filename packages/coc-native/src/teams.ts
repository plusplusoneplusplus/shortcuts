import { loadNativeAddon, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type TeamsIc3Account = Readonly<Bindings.TeamsIc3Account>;
export type TeamsIc3Credential = Bindings.TeamsIc3Credential;
export interface TeamsIc3CredentialProvider {
    getCredential(request: { purpose: 'read' | 'write'; forceRefresh: boolean; signal: AbortSignal }): Promise<TeamsIc3Credential>;
}
export type TeamsIc3SessionOptions = Omit<Bindings.TeamsIc3SessionOptions, 'region'> & {
    region: 'amer' | 'emea' | 'apac';
    credentials: TeamsIc3CredentialProvider;
};
export type TeamsIc3Cursor = Bindings.NativeTeamsIc3Cursor;
export type TeamsIc3Chat = Readonly<Bindings.TeamsIc3Chat>;
export type TeamsIc3Message = Readonly<Bindings.TeamsIc3Message>;
export type TeamsIc3Request = Bindings.TeamsIc3Request;
/** Which result each request kind resolves to. */
interface TeamsIc3ResultKinds {
    listChats: 'chats';
    readMessages: 'messages';
    sendMessage: 'sent';
    setReaction: 'reactionSet';
    editMessage: 'messageEdited';
    deleteMessage: 'messageDeleted';
    removeReaction: 'reactionRemoved';
    sendTyping: 'typingSent';
    markRead: 'readMarked';
}
export type TeamsIc3Result<K extends TeamsIc3Request['kind']> = Extract<Bindings.TeamsIc3Result, {
    kind: TeamsIc3ResultKinds[K];
}>;

/** Request kinds that change provider state; an interrupted one may have been delivered. */
const writeKinds: ReadonlySet<TeamsIc3Request['kind']> = new Set<TeamsIc3Request['kind']>([
    'sendMessage', 'setReaction', 'editMessage', 'deleteMessage', 'removeReaction', 'sendTyping', 'markRead',
]);
export type TeamsIc3Page<T> = Readonly<{ items: readonly T[]; next?: TeamsIc3Cursor; rawCount: number }>;

export type NativeTeamsDelivery = 'NotAttempted' | 'Rejected' | 'Unknown';

const errorCodes = [
    'Configuration', 'Unsupported', 'InvalidTarget', 'Authentication', 'Permission',
    'NotFound', 'RateLimited', 'Rejected', 'Protocol', 'UnsafeCursor', 'Limit',
    'Cancelled', 'Closed', 'Timeout', 'Network',
] as const;
export type NativeTeamsErrorCode = typeof errorCodes[number];

export class NativeTeamsError extends Error {
    override readonly name = 'NativeTeamsError';
    constructor(
        readonly code: NativeTeamsErrorCode,
        readonly delivery: NativeTeamsDelivery = 'NotAttempted',
        readonly status?: number,
        readonly retryAfterMs?: number,
    ) {
        super(`Teams operation failed: ${code} (${delivery}).`);
    }
}

export function decodeNativeTeamsError(error: unknown): never {
    if (error instanceof NativeAddonLoadError || error instanceof NativeTeamsError) throw error;
    const match = /^\[teams-sdk:([A-Za-z]+):(NotAttempted|Rejected|Unknown):(\d{3})?:(\d+)?\]/
        .exec(error instanceof Error ? error.message : '');
    if (match && errorCodes.includes(match[1] as NativeTeamsErrorCode)) {
        throw new NativeTeamsError(
            match[1] as NativeTeamsErrorCode,
            match[2] as NativeTeamsDelivery,
            match[3] ? Number(match[3]) : undefined,
            match[4] ? Number(match[4]) : undefined,
        );
    }
    // An unclassified failure cannot establish that a write was not dispatched.
    throw new NativeTeamsError('Protocol', 'Unknown');
}

type TeamsAddon = Pick<typeof Bindings, 'NativeTeamsIc3Session'>;
export function loadNativeTeams(): TeamsAddon {
    const addon = loadNativeAddon() as Partial<TeamsAddon>;
    const session = addon.NativeTeamsIc3Session;
    if (typeof session !== 'function'
        || !['connect', 'request', 'cancel', 'dispose'].every(method => typeof Reflect.get(session.prototype, method) === 'function')) {
        throw new NativeAddonLoadError('@plusplusoneplusplus/coc-native: missing IC3 session capability. Rebuild with `npm run build:native -w packages/coc-native`.');
    }
    return { NativeTeamsIc3Session: session };
}

/** One account and credential source. Disposing the session leaves the caller-owned provider intact. */
export class TeamsIc3Session {
    private readonly native: Bindings.NativeTeamsIc3Session;
    private readonly lifetime = new AbortController();
    private readonly pending = new Map<number, { signal: AbortSignal; credentialReady: boolean }>();
    private nextId = 0;

    constructor(private readonly options: TeamsIc3SessionOptions) {
        try {
            if (!options || !['amer', 'emea', 'apac'].includes(options.region)
                || typeof options.credentials?.getCredential !== 'function'
                || (options.timeoutMs !== undefined && (!Number.isInteger(options.timeoutMs)
                    || options.timeoutMs < 100 || options.timeoutMs > 30_000))) throw new NativeTeamsError('Configuration');
            const owner = new WeakRef(this);
            this.native = new (loadNativeTeams().NativeTeamsIc3Session)(options, async request => {
                const session = owner.deref();
                const pending = session?.pending.get(request.requestId);
                const signal = pending?.signal;
                if (!signal || signal.aborted) throw new NativeTeamsError('Cancelled');
                const credential = await session!.options.credentials.getCredential({
                    purpose: request.purpose as 'read' | 'write', forceRefresh: request.forceRefresh, signal,
                });
                signal.throwIfAborted();
                pending!.credentialReady = true;
                return credential;
            });
        } catch (error) { decodeNativeTeamsError(error); }
    }

    async connect(signal?: AbortSignal): Promise<TeamsIc3Account> {
        try { return await this.run(async (_id, signal) => {
            const credential = await this.options.credentials.getCredential({ purpose: 'read', forceRefresh: false, signal })
                .catch(() => { throw new NativeTeamsError('Authentication'); });
            signal.throwIfAborted();
            return this.native.connect(credential);
        }, { signal }); }
        catch (error) { this.dispose(); throw error; }
    }

    request<K extends TeamsIc3Request['kind']>(request: TeamsIc3Request & { kind: K }, options: {
        signal?: AbortSignal; timeoutMs?: number;
    } = {}): Promise<TeamsIc3Result<K>> {
        return this.run(id => this.native.request(id, request, options.timeoutMs), options,
            writeKinds.has(request.kind)) as Promise<TeamsIc3Result<K>>;
    }

    private async run<T>(dispatch: (id: number, signal: AbortSignal) => Promise<T> | T, options: { signal?: AbortSignal; timeoutMs?: number }, write = false): Promise<T> {
        const timeout = options.timeoutMs ?? this.options.timeoutMs ?? 30_000;
        if (!Number.isInteger(timeout) || timeout < 100 || timeout > 300_000) throw new NativeTeamsError('Configuration');
        if (this.lifetime.signal.aborted) throw new NativeTeamsError('Closed');
        const deadline = new AbortController();
        const signal = AbortSignal.any([this.lifetime.signal, deadline.signal, ...(options.signal ? [options.signal] : [])]);
        if (this.nextId >= 0xffff_ffff) throw new NativeTeamsError('Limit');
        const id = ++this.nextId;
        let dispatched = false;
        const failure = () => new NativeTeamsError(this.lifetime.signal.aborted ? 'Closed' : deadline.signal.aborted ? 'Timeout' : 'Cancelled', write && dispatched && pending.credentialReady ? 'Unknown' : 'NotAttempted');
        let abort = () => {};
        const cancelled = new Promise<never>((_, reject) => {
            abort = () => { this.native.cancel(id); reject(failure()); };
            signal.addEventListener('abort', abort, { once: true });
        });
        const timer = setTimeout(() => deadline.abort(), timeout).unref();
        const pending = { signal, credentialReady: false };
        this.pending.set(id, pending);
        try {
            if (signal.aborted) throw failure();
            const promise = dispatch(id, signal);
            dispatched = true;
            const result = await Promise.race([promise, cancelled]);
            if (signal.aborted) throw failure();
            return result;
        } catch (error) { return decodeNativeTeamsError(error); }
        finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            deadline.abort();
            this.pending.delete(id);
        }
    }

    dispose(): void { this.lifetime.abort(); this.native.dispose(); }
}
