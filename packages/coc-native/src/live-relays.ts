/**
 * Requests to one open dashboard window over `/ws`, decided natively
 * (`rust/core/src/live_relays`): which window serves a request, which answers
 * count, and when a waiting call ends. {@link LiveRelay} carries out what Rust
 * decides: it owns the sockets, promises, time limits and abort signals.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeLiveRelaysAddon {
    NativeBrowserRelay: typeof Bindings.NativeBrowserRelay;
    NativeDashboardRelay: typeof Bindings.NativeDashboardRelay;
    isBrowserReadAction: typeof Bindings.isBrowserReadAction;
}

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeLiveRelays(): NativeLiveRelaysAddon {
    const addon = loadNativeAddon() as unknown as NativeLiveRelaysAddon | null;
    if (typeof addon?.NativeBrowserRelay === 'function' && typeof addon.NativeDashboardRelay === 'function') {return addon;}
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the live relays capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether a browser action only looks at the page. */
export function isBrowserReadAction(action: string): boolean {
    return loadNativeLiveRelays().isBrowserReadAction(action);
}

/** One connected dashboard socket. */
export interface RelayClient {
    id: string;
    send(data: string): void;
}

export type RelayOp = { op: string } & Record<string, unknown>;

type Effect =
    | { send: number; text: string; onFail?: RelayOp }
    | { finish: string; ok?: unknown; error?: string; aborted?: true }
    | { clock: string; run: boolean }
    | { allow: 'once' | 'always'; workspaceId: string; processId: string; site: string };

export type RelayAnswer<T = object> = T & { effects: Effect[]; refused?: string; aborted?: true };

interface WaitingCall {
    signal?: AbortSignal;
    settle(outcome: { value: unknown } | { error: unknown }): void;
    clock(run: boolean): void;
}

export abstract class LiveRelay {
    /** Rust knows a socket by its number. */
    private readonly numbers = new WeakMap<RelayClient, number>();
    private readonly clients = new Map<number, RelayClient>();
    private lastNumber = 0;
    private readonly calls = new Map<string, WaitingCall>();

    protected constructor(private readonly native: { run(opJson: string): string }) {}

    /** Settings every operation runs under. */
    protected policy(): object | undefined { return undefined; }
    protected allowSite(_effect: { allow: 'once' | 'always'; workspaceId: string; processId: string; site: string }): void { /* only browser relays ask */ }

    /** Asks Rust, without carrying the effects out yet. */
    private ask<T>(op: RelayOp, client?: RelayClient): RelayAnswer<T> {
        const from = client && { client: this.numberOf(client), clientId: client.id };
        return JSON.parse(this.native.run(JSON.stringify({ ...op, ...from, policy: this.policy() }))) as RelayAnswer<T>;
    }

    /** Runs an operation. `accepted` is what a call resolves to when Rust only says its answer is valid. */
    protected run<T = object>(op: RelayOp, client?: RelayClient, accepted?: unknown): RelayAnswer<T> {
        const answer = this.ask<T>(op, client);
        this.carryOut(answer.effects, accepted);
        return answer;
    }

    /** Forgets a closed socket. */
    protected close(client: RelayClient): void {
        const number = this.numberOf(client);
        this.run({ op: 'disconnect' }, client);
        this.clients.delete(number);
    }

    /** Runs an operation that sends a request (`op.id`) and waits for its answer. */
    protected call<R, T>(
        op: RelayOp & { id: string }, limitMs: number, signal: AbortSignal | undefined,
        abortOp: (answer: RelayAnswer<T>) => RelayOp, started?: (answer: RelayAnswer<T>) => void,
    ): Promise<R> {
        const answer = this.ask<T>(op);
        if (answer.refused !== undefined || answer.aborted) {
            this.carryOut(answer.effects);
            return Promise.reject(answer.aborted ? signal!.reason : new Error(answer.refused));
        }
        started?.(answer);
        return new Promise<R>((resolve, reject) => {
            const abort = () => { this.run(abortOp(answer)); };
            let remaining = limitMs;
            let startedAt = 0;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const clock = (run: boolean) => {
                if (!run) {
                    clearTimeout(timer);
                    remaining = Math.max(0, remaining - (Date.now() - startedAt));
                    return;
                }
                startedAt = Date.now();
                timer = setTimeout(() => this.run({ op: 'timeout', id: op.id }), remaining);
                timer.unref();
            };
            clock(true);
            this.calls.set(op.id, {
                signal,
                clock,
                settle: outcome => {
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', abort);
                    if ('error' in outcome) {reject(outcome.error);} else {resolve(outcome.value as R);}
                },
            });
            signal?.addEventListener('abort', abort, { once: true });
            this.carryOut(answer.effects);
        });
    }

    private numberOf(client: RelayClient): number {
        let number = this.numbers.get(client);
        if (number === undefined) {this.numbers.set(client, number = ++this.lastNumber);}
        this.clients.set(number, client);
        return number;
    }

    private carryOut(effects: Effect[], accepted?: unknown): void {
        for (const effect of effects) {
            if ('send' in effect) {this.send(effect);}
            else if ('clock' in effect) {this.calls.get(effect.clock)?.clock(effect.run);}
            else if ('allow' in effect) {this.allowSite(effect);}
            else if (effect.aborted) {this.settle(effect.finish, { error: this.calls.get(effect.finish)?.signal?.reason });}
            else if (effect.error !== undefined) {this.settle(effect.finish, { error: new Error(effect.error) });}
            else {this.settle(effect.finish, { value: accepted ?? effect.ok });}
        }
    }

    private send(effect: { send: number; text: string; onFail?: RelayOp }): void {
        try {
            this.clients.get(effect.send)?.send(effect.text);
        } catch (error) {
            // The socket is gone; only a request someone waits on has more to do.
            if (!effect.onFail) {return;}
            this.run(effect.onFail);
            if (typeof effect.onFail.id === 'string') {this.settle(effect.onFail.id, { error });}
        }
    }

    private settle(id: string, outcome: { value: unknown } | { error: unknown }): void {
        const call = this.calls.get(id);
        if (!call) {return;}
        this.calls.delete(id);
        call.settle(outcome);
    }
}
