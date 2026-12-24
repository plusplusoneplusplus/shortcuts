/**
 * Chat turns `coc-server` writes itself (`rust/server/src/turn_writes.rs`):
 * a Claude or Codex turn that runs there (`COC_TURN_OWNER_<PROVIDER>=server`)
 * in the chat database it owns (`COC_STORE_OWNER_SQLITE=server`). From {@link TurnWrites.begin}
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
import { domainProcessUpdate, domainTurnJson, reviveDomainTurns, reviveProcess, type NativeDomainObject } from './process-store';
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
const REPLY_EVENTS = new Set(['chunk', 'tool-start', 'tool-complete', 'tool-failed', 'tool-progress']);
/** Tries at storing a final turn whose process updates are made from the chat's head, which may change meanwhile. */
const FINISH_TRIES = 10;

/** The process updates stored with a final turn: fixed, or made from the chat's head. */
export type TurnWritesUpdates = object | ((current: NativeDomainObject) => object | undefined) | undefined;

/** How the approval gate settled a gated tool call (coc's `LlmToolApprovalRecord`). */
export interface TurnWritesApproval {
    toolName: string;
    toolCallId?: string;
    outcome: string;
}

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

/** The tool call of the reply's newest row for call `id`. */
function latestCall(live: TurnWritesLive | undefined, id: string): NativeDomainObject | undefined {
    for (const item of [...live?.timeline ?? []].reverse()) {
        const call = item.toolCall as NativeDomainObject | undefined;
        if (call?.id === id) return call;
    }
    return undefined;
}

function failure(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);
    return new Error(message.includes(SWITCH) ? message : `coc-server could not write this turn (${SWITCH}): ${message}`);
}

/** The chats whose turns coc-server writes now; one per process store. */
export class TurnWrites {
    readonly #channel: () => InternalChannelClient;
    readonly #turns = new Map<string, Owned>();
    /** Begins still waiting for coc-server's live turn. */
    readonly #starting = new Map<string, Promise<void>>();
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
     * A turn that is still running stays as it is: a turn that sends several
     * messages (`/goal` rounds) is one turn, followed from its first round,
     * as coc-server's `LiveTurns::begin` keeps an unfinished turn. With `waiting`
     * it has no reply to store until coc-server runs it.
     */
    async begin(processId: string, waiting = false): Promise<void> {
        const bus = this.#bus;
        if (!bus) throw new Error(`coc-server cannot write this turn (${SWITCH}): no process store follows it`);
        const starting = this.#starting.get(processId);
        if (starting) {
            await starting.catch(() => undefined);
            return this.begin(processId, waiting);
        }
        const prior = this.#turns.get(processId);
        if (prior?.phase === 'running') return;
        const started = this.#start(bus, processId, waiting, prior);
        this.#starting.set(processId, started);
        try {
            await started;
        } finally {
            if (this.#starting.get(processId) === started) this.#starting.delete(processId);
        }
    }

    async #start(bus: TurnWritesBus, processId: string, waiting: boolean, prior: Owned | undefined): Promise<void> {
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
            const event = JSON.parse(line.event) as { type: string; status?: unknown; duration?: unknown };
            if (typeof line.item === 'string') this.#apply(owned, event, reviveItem(JSON.parse(line.item)));
            else if (event.type === 'tool-progress') this.#progress(owned, event as { type: string; toolCallId?: unknown; progressMessage?: unknown });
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
        void this.#channel().stream(AREA, 'follow', { processId, begin: true, ...(waiting ? { waiting } : {}) }, onLine, owned.stream.signal)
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
     * Updates made from the chat's head (`additionalUpdates(current)`) are made
     * from the head coc-server reads, and stored only while it is still the
     * head, in the same transaction; made again when it changed.
     */
    async finish(processId: string, turn: object, updates: TurnWritesUpdates): Promise<{ turnIndex: number; allTurns: NativeDomainObject[] } | undefined> {
        const owned = this.#turns.get(processId);
        if (!owned) throw new Error(`coc-server does not write the turn of ${processId} (${SWITCH})`);
        if (owned.phase === 'running') owned.phase = 'finished';
        const turnJson = domainTurnJson(turn);
        // An empty head asks coc-server for the chat's head first.
        let head = typeof updates === 'function' ? '' : undefined;
        for (let tries = 0; tries < FINISH_TRIES; tries++) {
            const made = typeof updates === 'function' && head ? updates(reviveProcess(JSON.parse(head) as NativeDomainObject)) : updates;
            const update = made && typeof made !== 'function' && Object.keys(made).length > 0 ? domainProcessUpdate(made) : undefined;
            const answer = await this.#ordered(owned, () => this.#channel().call(AREA, 'finish', {
                processId,
                turnJson,
                filterStreaming: true,
                ...(update ? { updatesJson: update.json, updateKeys: update.keys } : {}),
                ...(head !== undefined ? { headJson: head } : {}),
            })) as { turnIndex: number; allTurns: string } | { head: string } | null;
            if (answer && 'head' in answer) { head = answer.head; continue; }
            owned.live = undefined;
            return answer ? { turnIndex: answer.turnIndex, allTurns: reviveDomainTurns(answer.allTurns) } : undefined;
        }
        throw failure(`the chat changed ${FINISH_TRIES} times while its final turn was stored`);
    }

    /**
     * How the approval gate settled a gated tool call of an owned chat: on its
     * running row now, and on its end row and event. `false` when the chat is
     * not owned.
     */
    approval(processId: string, record: TurnWritesApproval): boolean {
        const owned = this.#turns.get(processId);
        if (!owned) return false;
        if (owned.phase !== 'running') return true;
        void this.#ordered(owned, () => this.#channel().call(AREA, 'approval', { processId, ...record }))
            .then(answer => {
                const stamped = (answer as { stamped?: string | null } | null)?.stamped;
                const call = stamped ? latestCall(owned.live, stamped) : undefined;
                if (call) call.approvalOutcome = record.outcome;
            })
            .catch(error => this.#log(`coc-server did not take approval for ${processId}: ${failure(error).message}`));
        return true;
    }

    /**
     * A call a tool script made, as a row of an owned chat's reply. Node makes
     * it, so its own event ({@link emit}) is not in the run's outputs.
     */
    nested(processId: string, event: object): void {
        const owned = this.#turns.get(processId);
        if (owned?.phase === 'running') this.#call(processId, owned, 'nested', { eventJson: JSON.stringify(event) });
    }

    /**
     * What CoC's tools note on the reply of a turn that coc-server runs by
     * itself: Node gave it the tools and follows nothing of it.
     */
    noteOn(processId: string): { approval(record: TurnWritesApproval): void; nested(event: object): void } {
        let chain = Promise.resolve();
        const call = (op: string, body: object): void => {
            chain = chain.then(() => this.#channel().call(AREA, op, { processId, ...body }))
                .then(() => undefined, error => this.#log(`coc-server did not take ${op} for ${processId}: ${failure(error).message}`));
        };
        return {
            approval: record => call('approval', record),
            nested: event => call('nested', { eventJson: JSON.stringify(event) }),
        };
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

    #reviveLive(live: TurnWritesLive): TurnWritesLive {
        live.timeline.forEach(reviveItem);
        return live;
    }

    /** A running call's progress, on its newest row in place, as coc-server put it. */
    #progress(owned: Owned, event: { toolCallId?: unknown; progressMessage?: unknown }): void {
        const call = typeof event.toolCallId === 'string' ? latestCall(owned.live, event.toolCallId) : undefined;
        if (call) call.progressMessage = event.progressMessage;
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
