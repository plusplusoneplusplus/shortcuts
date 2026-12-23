/**
 * Chat turns `coc-server` writes itself (`rust/server/src/turn_writes.rs`):
 * a turn that runs there (`COC_TURN_OWNER_<PROVIDER>=server`) in the chat database
 * it owns (`COC_STORE_OWNER_SQLITE=server`). From {@link TurnWrites.begin}
 * until the turn's events end, this Node server writes nothing of that turn:
 *
 * - the reply's row and its live text and tool events are coc-server's,
 *   made from the run's outputs; Node's own copies are dropped;
 * - every other event Node makes for the chat is published there, in order;
 * - the final turn Node builds is stored there ({@link TurnWrites.finish}).
 *
 * The process store's event bus is fed from coc-server's live turn (one
 * `follow` stream per turn), so every reader in Node (SSE, the chat-activity
 * stream, ChatService) sees each event once, in coc-server's order, and
 * {@link TurnWrites.live} is the reply as of the last event the bus carried.
 *
 * No fallback: when coc-server cannot take the turn, it fails with an error
 * naming the switch; Node never writes it instead.
 */

import { internalChannel, type InternalChannelClient } from './internal-channel';
import { domainProcessUpdate, domainTurnJson, reviveDomainTurns, type NativeDomainObject } from './process-store';
import { storeOwner } from './store-owner';
import { turnOwner, type TurnProvider } from './turn-owner';

const AREA = 'turn_writes';
const SWITCH = 'COC_STORE_OWNER_SQLITE=server';
/**
 * How long a stored turn's events stay coc-server's after the executor let
 * go of the chat: what it publishes last (usage, `complete`) comes right
 * after, and a turn that never says `complete` is let go then.
 */
const RELEASE_AFTER_MS = 10_000;
/** The reply's own events: coc-server makes them from the run. */
const REPLY_EVENTS = new Set(['chunk', 'tool-start', 'tool-progress', 'tool-complete', 'tool-failed']);

/** Whether coc-server writes `provider`'s chat turns: it runs them and owns the chat database. */
export function serverWritesTurns(provider: TurnProvider): boolean {
    return turnOwner(provider) === 'server' && storeOwner('sqlite') === 'server';
}

/** Where the store's events go: its in-memory bus. */
export interface TurnWritesBus {
    event(processId: string, event: { type: string }): void;
    complete(processId: string, status: string, duration: string): void;
}

/** The reply so far, as `ProcessStore.getLiveStreamingTurn`. */
export interface TurnWritesLive {
    content: string;
    timeline: NativeDomainObject[];
}

interface Owned {
    /** `finished` once the final turn is stored; `closing` once its events end. */
    phase: 'running' | 'finished' | 'closing';
    live?: TurnWritesLive;
    /** Calls to coc-server, in order. */
    chain: Promise<void>;
    /** Events made while closing, for the bus once the stream ended. */
    held: Array<() => void>;
    ended: Promise<void>;
    stream: AbortController;
}

function reviveItem(item: NativeDomainObject): NativeDomainObject {
    item.timestamp = new Date(item.timestamp);
    const call = item.toolCall as NativeDomainObject | undefined;
    if (call) {
        call.startTime = new Date(call.startTime);
        if ('endTime' in call) call.endTime = new Date(call.endTime);
    }
    return item;
}

function failure(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);
    return new Error(message.includes(SWITCH) ? message : `coc-server could not write this turn (${SWITCH}): ${message}`);
}

/** The chats whose turns coc-server writes now; one per process store. */
export class TurnWrites {
    readonly #channel: () => InternalChannelClient;
    readonly #turns = new Map<string, Owned>();
    #bus: TurnWritesBus | undefined;
    #log: (message: string) => void = () => undefined;

    readonly #releaseAfterMs: number;

    constructor(channel: () => InternalChannelClient = internalChannel, releaseAfterMs = RELEASE_AFTER_MS) {
        this.#channel = channel;
        this.#releaseAfterMs = releaseAfterMs;
    }

    /** Feed `bus` with the events of the turns written in coc-server. */
    attach(bus: TurnWritesBus, log?: (message: string) => void): void {
        this.#bus = bus;
        if (log) this.#log = log;
    }

    /** Whether a store uses this: chat turns then ask coc-server to write them. */
    get attached(): boolean {
        return this.#bus !== undefined;
    }

    /** Whether `processId`'s turn is coc-server's to write now. */
    owns(processId: string): boolean {
        return this.#turns.has(processId);
    }

    /**
     * Hand `processId`'s turn to coc-server, before it runs: once this
     * resolves, the store's bus carries every event of the turn from there.
     */
    async begin(processId: string): Promise<void> {
        const bus = this.#bus;
        if (!bus) throw new Error(`coc-server cannot write this turn (${SWITCH}): no process store follows it`);
        const prior = this.#turns.get(processId);
        if (prior) {
            this.release(processId);
            await prior.ended;
        }
        let started!: () => void;
        let refused!: (error: Error) => void;
        const ready = new Promise<void>((resolve, reject) => { started = resolve; refused = reject; });
        let ended!: () => void;
        const owned: Owned = {
            phase: 'running', chain: Promise.resolve(), held: [],
            ended: new Promise<void>(resolve => { ended = resolve; }),
            stream: new AbortController(),
        };
        let first = true;
        const onLine = (raw: unknown): void => {
            const line = raw as { live?: string | null; event?: string; item?: string; finalized?: boolean };
            if (first) {
                first = false;
                this.#turns.set(processId, owned);
                owned.live = line.live ? this.#reviveLive(JSON.parse(line.live)) : undefined;
                started();
                return;
            }
            if (line.finalized) { owned.live = undefined; return; }
            if (typeof line.event !== 'string') return;
            const event = JSON.parse(line.event) as { type: string; status?: unknown; duration?: unknown; toolCallId?: unknown; progressMessage?: unknown };
            if (typeof line.item === 'string') this.#apply(owned, event, reviveItem(JSON.parse(line.item)));
            if (event.type === 'tool-progress') this.#progress(owned, event);
            if (event.type === 'complete') bus.complete(processId, String(event.status), String(event.duration));
            else bus.event(processId, event);
        };
        const close = (error?: unknown): void => {
            if (first) { refused(failure(error ?? 'the live turn ended before it started')); }
            else if (error && owned.phase !== 'closing' && !owned.stream.signal.aborted) {
                this.#log(`coc-server stopped carrying the events of ${processId}: ${failure(error).message}`);
            }
            if (this.#turns.get(processId) === owned) this.#turns.delete(processId);
            owned.phase = 'closing';
            for (const send of owned.held.splice(0)) send();
            ended();
        };
        void this.#channel().stream(AREA, 'follow', { processId, begin: true }, onLine, owned.stream.signal)
            .then(() => close(), close);
        await ready;
    }

    /** The reply so far, as the bus has carried it. */
    live(processId: string): TurnWritesLive | undefined {
        const live = this.#turns.get(processId)?.live;
        return live && { content: live.content, timeline: live.timeline.map(item => ({ ...item })) };
    }

    /**
     * An event Node made for an owned chat; `false` when the chat is not
     * owned. The reply's own events are coc-server's and are dropped here.
     */
    emit(processId: string, event: { type: string }): boolean {
        const owned = this.#turns.get(processId);
        if (!owned) return false;
        if (owned.phase === 'closing') {
            owned.held.push(() => this.#bus?.event(processId, event));
            return true;
        }
        if (REPLY_EVENTS.has(event.type)) return true;
        this.#call(processId, owned, 'publish', { eventJson: JSON.stringify(event) });
        return true;
    }

    /** The chat's `complete`: its events end after it. */
    complete(processId: string, status: string, duration: string): boolean {
        const owned = this.#turns.get(processId);
        if (!owned) return false;
        if (owned.phase === 'closing') {
            owned.held.push(() => this.#bus?.complete(processId, status, duration));
            return true;
        }
        owned.phase = 'closing';
        this.#call(processId, owned, 'publish', { eventJson: JSON.stringify({ type: 'complete', status, duration }) });
        return true;
    }

    /** Store the reply's row now; `streaming: false` settles it. */
    async flush(processId: string, streaming: boolean): Promise<void> {
        const owned = this.#turns.get(processId);
        if (!owned || owned.phase !== 'running') return;
        await this.#ordered(owned, () => this.#channel().call(AREA, 'flush', { processId, streaming }));
    }

    /**
     * Store the final turn (its `turnIndex` is set there) with the process
     * updates, as `appendConversationTurn`; `undefined` for a chat that is gone.
     */
    async finish(processId: string, turn: object, updates: object | undefined): Promise<{ turnIndex: number; allTurns: NativeDomainObject[] } | undefined> {
        const owned = this.#turns.get(processId);
        if (!owned) throw new Error(`coc-server does not write the turn of ${processId} (${SWITCH})`);
        if (owned.phase === 'running') owned.phase = 'finished';
        const update = updates ? domainProcessUpdate(updates) : undefined;
        const answer = await this.#ordered(owned, () => this.#channel().call(AREA, 'finish', {
            processId,
            turnJson: domainTurnJson(turn),
            filterStreaming: true,
            ...(update ? { updatesJson: update.json, updateKeys: update.keys } : {}),
        })) as { turnIndex: number; allTurns: string } | null;
        owned.live = undefined;
        return answer ? { turnIndex: answer.turnIndex, allTurns: reviveDomainTurns(answer.allTurns) } : undefined;
    }

    /**
     * The executor let go of the chat: a stored turn's events end with its
     * `complete`, or a little later for a turn that never says it.
     */
    turnEnded(processId: string): void {
        const owned = this.#turns.get(processId);
        if (owned?.phase !== 'finished') return;
        setTimeout(() => {
            if (this.#turns.get(processId) === owned) this.release(processId);
        }, this.#releaseAfterMs).unref?.();
    }

    /** End the chat's live turn in coc-server. */
    release(processId: string): void {
        const owned = this.#turns.get(processId);
        if (!owned || owned.phase === 'closing') return;
        owned.phase = 'closing';
        this.#call(processId, owned, 'release', {});
    }

    /** A call after every earlier one; its failure names the switch. */
    #ordered<T>(owned: Owned, run: () => Promise<T>): Promise<T> {
        const result = owned.chain.then(run);
        owned.chain = result.then(() => undefined, () => undefined);
        return result.catch(error => { throw failure(error); });
    }

    #call(processId: string, owned: Owned, op: string, body: Record<string, unknown>): void {
        owned.chain = owned.chain.then(
            () => this.#channel().call(AREA, op, { processId, ...body }).then(() => undefined),
        ).catch(error => {
            this.#log(`coc-server did not take ${op} for ${processId}: ${failure(error).message}`);
            // A turn that cannot be released there must still end here.
            if (op === 'release') owned.stream.abort();
        });
    }

    /** What a running call is doing now, on its newest row. */
    #progress(owned: Owned, event: { toolCallId?: unknown; progressMessage?: unknown }): void {
        const row = [...(owned.live?.timeline ?? [])].reverse()
            .find((item: { toolCall?: { id?: unknown } }) => item.toolCall?.id === event.toolCallId);
        if (row) row.toolCall = { ...row.toolCall, progressMessage: event.progressMessage };
    }

    #reviveLive(live: TurnWritesLive): TurnWritesLive {
        live.timeline.forEach(reviveItem);
        return live;
    }

    /** The item an event added to the reply, merged as coc-server merged it. */
    #apply(owned: Owned, event: { type: string; content?: unknown }, item: NativeDomainObject): void {
        const live = owned.live ??= { content: '', timeline: [] };
        if (event.type === 'chunk') live.content += String(event.content ?? '');
        const last = live.timeline.at(-1);
        if (last?.type === 'content' && item.type === 'content') last.content = `${last.content ?? ''}${item.content ?? ''}`;
        else live.timeline.push(item);
    }
}

let shared: TurnWrites | undefined;

/** The server's turn writes, shared by its process store and its providers. */
export function turnWrites(): TurnWrites {
    return shared ??= new TurnWrites();
}
