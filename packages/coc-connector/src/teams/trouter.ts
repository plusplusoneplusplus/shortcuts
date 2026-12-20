import { randomUUID } from 'node:crypto';
import {
    parseTrouterFrameNative, trouterAccount, trouterFailureMessage, trouterRegistrarFailure, trouterRetryDelayMs,
} from '@plusplusoneplusplus/coc-native';
import { boundedIc3, Ic3CredentialStore } from '@plusplusoneplusplus/coc-native';
import type { Ic3TokenProvider } from '@plusplusoneplusplus/coc-native';

const ENDPOINT = 'wss://go.trouter.teams.microsoft.com/v4/c/';
const REGISTRAR = 'https://teams.cloud.microsoft/registrar/prod/V2/registrations';
const VERSION = '1415/26043019216';
const MAX_FRAME = 256 * 1024;

export interface TrouterWake {
    cause: 'message' | 'message-loss' | 'disconnect' | 'overflow';
    conversationId?: string;
    rootMessageId?: string;
}

export interface TeamsTrouterOptions {
    acquireToken?: Ic3TokenProvider;
    onState?: (state: 'connecting' | 'registered' | 'retrying' | 'stopped') => void;
    onError?: (error: TrouterNotificationError) => void;
    /** Untrusted live chat reaction data; the owner must verify identity, freshness and transitions. */
    onMessageUpdate?: (update: TrouterMessageUpdate) => void;
}

export interface TrouterMessageUpdate {
    conversationId: string;
    messageId: string;
    rootMessageId?: string;
    /** Uninterpreted EventMessage.time; receipt time and message creation time are not substitutes. */
    eventTime?: unknown;
    /** Native reaction payload, including removals. This is not an admission decision. */
    emotions: unknown;
}

export type TrouterFailure = 'credentials' | 'authentication' | 'socket' | 'disconnected'
    | 'protocol' | 'heartbeat-timeout' | 'registration-timeout' | 'registration-rejected' | 'registration-unavailable' | 'rate-limited';

export interface TrouterNotificationError {
    code: TrouterFailure;
    message: string;
}

export interface TrouterStatus {
    state: 'disabled' | 'connecting' | 'registered' | 'retrying' | 'stopped';
    error: TrouterNotificationError | null;
}

export interface TrouterSocket {
    readonly readyState: number;
    readonly bufferedAmount: number;
    send(data: string): void;
    close(): void;
    addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

export { trouterAccount };

export interface TrouterEffects {
    send: string[];
    registrationPath?: string;
    wake?: TrouterWake;
    messageUpdate?: TrouterMessageUpdate;
}

/** Notifications carry no admission authority, even when source identity is missing. */
export function parseTrouterFrame(raw: string, target: ((conversationId: string) => boolean) | null): TrouterEffects {
    const frame = parseTrouterFrameNative(raw);
    const result: TrouterEffects = { send: frame.send };
    if (frame.registrationPath) result.registrationPath = frame.registrationPath;
    if (frame.messageLoss) result.wake = { cause: 'message-loss' };
    const message = frame.message;
    if (!message || !target?.(message.conversationId)) return result;
    if (message.kind === 'message') {
        result.wake = { cause: 'message', conversationId: message.conversationId, rootMessageId: message.rootMessageId };
    } else {
        result.messageUpdate = {
            conversationId: message.conversationId, messageId: message.messageId as string,
            rootMessageId: message.rootMessageId, emotions: message.emotions,
        };
        if (message.hasEventTime) result.messageUpdate.eventTime = message.eventTime;
    }
    return result;
}

/** Instance-scoped, cancellable private-protocol ingress. No message writes. */
export class TrouterClient {
    private readonly credentials: Ic3CredentialStore;
    private readonly lifetime = new AbortController();
    private readonly registrationId = randomUUID();
    private socket?: TrouterSocket;
    private task?: Promise<void>;
    private generation = 0;
    private status: TrouterStatus = { state: 'stopped', error: null };

    constructor(private readonly options: TeamsTrouterOptions & {
        expectedAccount: { tenantId: string; objectId: string };
        target: () => ((conversationId: string) => boolean) | null;
        onWake: (wake: TrouterWake) => void;
        socketFactory?: (url: string) => TrouterSocket;
        fetch?: typeof fetch;
    }) {
        this.credentials = new Ic3CredentialStore({ acquireToken: options.acquireToken, expectedAccount: options.expectedAccount });
    }

    start(): void {
        this.task ??= this.run();
    }

    async stop(): Promise<void> {
        this.generation++;
        this.lifetime.abort();
        this.socket?.close();
        this.credentials.dispose();
        await this.task;
        this.status.error = null;
        this.state('stopped');
    }

    getStatus(): TrouterStatus {
        return { state: this.status.state, error: this.status.error ? { ...this.status.error } : null };
    }

    private state(value: Parameters<NonNullable<TeamsTrouterOptions['onState']>>[0]): void {
        this.status.state = value;
        if (value === 'registered') this.status.error = null;
        try { this.options.onState?.(value); } catch { /* Observers do not control ingress. */ }
    }

    private failed(code: TrouterFailure): void {
        const error = { code, message: trouterFailureMessage(code) };
        this.status.error = error;
        try { this.options.onError?.({ ...error }); } catch { /* Error observers do not control recovery. */ }
    }

    private wake(wake: TrouterWake): void {
        if (this.lifetime.signal.aborted) return;
        try {
            if (this.options.target()) this.options.onWake(wake);
        } catch { /* Wake observers cannot interrupt the protocol. */ }
    }

    private async run(): Promise<void> {
        let failures = 0;
        let gapSignaled = false;
        while (!this.lifetime.signal.aborted) {
            let retryAfter = 0;
            let failure: TrouterFailure = 'credentials';
            try {
                this.state('connecting');
                const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(30_000)]);
                const credential = await this.credentials.getForNotifications(signal);
                if (credential.expiresAt <= Date.now() + 120_000) throw new Error('Trouter credential lease too short');
                failure = 'socket';
                await this.session(credential.value, credential.expiresAt, () => {
                    failures = 0;
                    gapSignaled = false;
                    this.wake({ cause: 'disconnect' });
                });
            } catch (error) {
                if (error instanceof RegistrarError) retryAfter = error.retryAfterMs;
                if (!this.lifetime.signal.aborted) this.failed(error instanceof TrouterFailureError ? error.code : failure);
            }
            if (this.lifetime.signal.aborted) break;
            this.credentials.clear();
            if (!gapSignaled) {
                gapSignaled = true;
                this.wake({ cause: 'disconnect' });
            }
            this.state('retrying');
            const delay = trouterRetryDelayMs(failures++, retryAfter);
            await this.wait(delay);
        }
    }

    private async wait(delay: number): Promise<void> {
        const deadline = Date.now() + delay;
        while (!this.lifetime.signal.aborted && Date.now() < deadline) {
            await new Promise<void>(resolve => {
                const done = () => { clearTimeout(timer); this.lifetime.signal.removeEventListener('abort', done); resolve(); };
                const timer = setTimeout(done, Math.min(2_147_483_647, deadline - Date.now()));
                this.lifetime.signal.addEventListener('abort', done, { once: true });
                if (this.lifetime.signal.aborted) done();
            });
        }
    }

    private async session(token: string, expiresAt: number, registered: () => void): Promise<void> {
        const generation = ++this.generation;
        const url = new URL(ENDPOINT);
        for (const [key, value] of Object.entries({
            tc: JSON.stringify({ cv: '2026.16.01.1', ua: 'TeamsCDL', hr: '', v: VERSION }),
            timeout: '40', epid: randomUUID(), ccid: '', cor_id: randomUUID(), con_num: `${Date.now()}_0`,
        })) url.searchParams.set(key, value);
        const nativeSocket = (globalThis as unknown as { WebSocket: new (url: string) => TrouterSocket }).WebSocket;
        const socket = this.options.socketFactory?.(url.toString()) ?? new nativeSocket(url.toString());
        this.socket = socket;
        const session = new AbortController();
        const signal = AbortSignal.any([this.lifetime.signal, session.signal]);
        const active = () => !signal.aborted && generation === this.generation;
        let renewTimer: ReturnType<typeof setTimeout> | undefined;
        let registrationTimer: ReturnType<typeof setTimeout> | undefined;
        let registering = false;
        let isRegistered = false;
        try {
            await new Promise<void>((resolve, reject) => {
                const finish = (error?: unknown) => {
                    if (!active()) return;
                    error ? reject(error) : resolve();
                    session.abort();
                };
                const send = (frame: string) => {
                    if (!active()) return;
                    if (socket.bufferedAmount + Buffer.byteLength(frame) > MAX_FRAME) throw new Error('Trouter write overflow');
                    socket.send(frame);
                };
                signal.addEventListener('abort', () => resolve(), { once: true });
                registrationTimer = setTimeout(() => finish(new TrouterFailureError('registration-timeout')), 30_000);
                socket.addEventListener('open', () => {
                    if (!active()) return;
                    try {
                        send(`5:::${JSON.stringify({ name: 'user.authenticate', args: [{
                            headers: { Authorization: `Bearer ${token}`, 'X-Ms-Test-User': 'False' },
                        }] })}`);
                    } catch { finish(new TrouterFailureError('socket')); }
                });
                socket.addEventListener('error', () => finish(new TrouterFailureError('socket')));
                socket.addEventListener('close', () => finish(new TrouterFailureError('disconnected')));
                socket.addEventListener('message', event => {
                    if (!active()) return;
                    try {
                        if (typeof event.data !== 'string') throw new Error('Invalid Trouter data');
                        const effects = parseTrouterFrame(event.data, this.options.target());
                        effects.send.forEach(send);
                        if (effects.wake) this.wake(effects.wake);
                        if (effects.messageUpdate && isRegistered && this.options.target()?.(effects.messageUpdate.conversationId)) {
                            try { this.options.onMessageUpdate?.(effects.messageUpdate); }
                            catch { /* Update observers cannot interrupt the protocol. */ }
                        }
                        if (effects.registrationPath && !registering) {
                            registering = true;
                            void this.register(effects.registrationPath, token, signal).then(() => {
                                if (!active()) return;
                                registered();
                                isRegistered = true;
                                clearTimeout(registrationTimer);
                                this.state('registered');
                                clearTimeout(renewTimer);
                                renewTimer = setTimeout(() => finish(), Math.max(1,
                                    Math.min(55 * 60_000, expiresAt - Date.now() - 120_000)));
                            }, error => finish(error instanceof TrouterFailureError
                                ? error : new TrouterFailureError('registration-unavailable')));
                        }
                    } catch { finish(new TrouterFailureError('protocol')); }
                });
                if (signal.aborted) resolve();
            });
        } finally {
            session.abort();
            clearTimeout(renewTimer);
            clearTimeout(registrationTimer);
            socket.close();
            if (this.socket === socket) this.socket = undefined;
        }
    }

    private async register(path: string, token: string, parent: AbortSignal): Promise<void> {
        const signal = AbortSignal.any([parent, AbortSignal.timeout(10_000)]);
        signal.throwIfAborted();
        const response = await boundedIc3((this.options.fetch ?? fetch)(REGISTRAR, {
            method: 'POST', redirect: 'error', signal,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
                'x-ms-test-user': 'False', 'X-MS-Migration': 'True' },
            body: JSON.stringify({
                clientDescription: { appId: 'TeamsCDLWebWorker', aesKey: '', languageId: 'en-US',
                    platform: 'edge', templateKey: 'TeamsCDLWebWorker_2.6', platformUIVersion: VERSION },
                registrationId: this.registrationId, nodeId: '',
                transports: { TROUTER: [{ context: '', path, ttl: 3600 }] },
            }),
        }), signal);
        await response.body?.cancel();
        if (!response.ok) {
            const failure = trouterRegistrarFailure(response.status, response.headers.get('retry-after'));
            throw new RegistrarError(failure.code, failure.retryAfterMs);
        }
    }
}

class TrouterFailureError extends Error {
    constructor(readonly code: TrouterFailure) { super(trouterFailureMessage(code)); }
}

class RegistrarError extends TrouterFailureError {
    constructor(code: TrouterFailure, readonly retryAfterMs: number) { super(code); }
}
