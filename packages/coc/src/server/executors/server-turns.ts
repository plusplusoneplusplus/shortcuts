/**
 * Chat turns that run in coc-server (`rust/server/src/chat_runner.rs`), from
 * the side of this Node server.
 *
 * coc-server's queue has every task run on the `run-task` stream
 * (`queue/queue-link.ts`), and names the providers whose turns it can run. The
 * lifecycle here goes on around such a turn as around any other: it creates the
 * chat or marks it running, stores the user's message, and afterwards does the
 * title, the waiting messages and the rest. Only the middle differs: where an
 * executor would send the message to its provider, {@link ServerTurns.run}
 * hands the chat to coc-server, which prepares the turn, runs it and writes it,
 * and says how it ended with the `turn-ended` query.
 *
 * Whether coc-server runs the turn is settled before it starts
 * ({@link ServerTurns.takes}). A turn it has begun is never run here instead.
 *
 * A dream runs there in the same way ({@link ServerTurns.dream},
 * `rust/server/src/dreams.rs`), when dreams are coc-server's.
 *
 * It also compacts the chats of those providers ({@link ServerTurns.compact}),
 * whether they were asked to in the queue or not.
 */
import { internalChannel, storeOwner, turnOwner, type ChatContextUsage, type DreamRunJob, type DreamRunResult, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import type { QueuedTask } from '@plusplusoneplusplus/forge';
import type { SteeringBoundary } from '@plusplusoneplusplus/coc-shared/coc';
import { getCodexBaseUrl, type Attachment, type BackgroundTasksInfo, type CompactResult, type SendMessageOptions } from '../../agents';
import { isChatPayload, isDreamRunPayload, type ChatProvider } from '../tasks/task-types';
import type { McpOAuthRequiredEvent } from './chat-turn-runner';

const AREA = 'chat_turns';

/** The chat as the turn found it, before this turn changed what is stored about it. */
export interface ServerTurnStart {
    processId: string;
    provider: ChatProvider;
    metadata?: object;
    /** Whether a sign-in an MCP server wants can be shown. */
    signIns: boolean;
}

/** How the turn ended. Its reply and the chat's state are stored by then. */
export interface ServerTurnEnd {
    outcome: 'done' | 'failed' | 'cancelled';
    /** Why it failed. */
    message?: string;
    /** The answer; of a dream, its {@link DreamRunResult} as JSON text. */
    response?: string;
    sessionId?: string;
}

/** What a compaction by coc-server came to. The chat's state is stored by then. */
export type ServerCompaction =
    /** `usage` is the chat's new context usage, when it is known. */
    | { result: CompactResult; usage: ChatContextUsage | null }
    | { error: string; unsupported: boolean };

/** The result of a new chat's turn that ran in coc-server: the lifecycle has nothing left to store. */
export class ServerTurnResult {
    readonly response: string;
    readonly sessionId: string | undefined;

    constructor(end: ServerTurnEnd) {
        if (end.outcome === 'failed') {throw new Error(end.message ?? 'The turn failed in coc-server');}
        this.response = end.response ?? '';
        this.sessionId = end.sessionId;
    }
}

/** What happens in a turn that this process keeps itself. The rest coc-server stores and publishes. */
export type ServerTurnEvent =
    /** Its reply is about to be stored, and it took a message on the way. */
    | { kind: 'steered' }
    | { kind: 'prepared'; systemPrompt?: string; /** To record on the chat; `null` for none, absent to leave it. */ chatEffort?: string | null }
    | { kind: 'backgroundTasks'; value: BackgroundTasksInfo }
    | { kind: 'tools'; value: Parameters<NonNullable<SendMessageOptions['onToolInventory']>>[0] }
    | { kind: 'signIn'; value: McpOAuthRequiredEvent };

interface Offer {
    providers: ReadonlySet<string>;
    send: (line: unknown) => void;
    onEvent?: (event: ServerTurnEvent) => void;
    ended?: (end: ServerTurnEnd) => void;
}

function isEnd(value: unknown): value is ServerTurnEnd {
    const { outcome, message } = (value ?? {}) as Record<string, unknown>;
    return (outcome === 'done' || outcome === 'failed' || outcome === 'cancelled')
        && (message === undefined || typeof message === 'string');
}

/** The tasks coc-server offered to run, by task id. */
export class ServerTurns {
    readonly #offers = new Map<string, Offer>();
    /** Messages on their way into a turn. */
    readonly #steers = new Set<Promise<unknown>>();
    /** The stops coc-server has not answered yet, by chat. */
    readonly #stops = new Map<string, Promise<unknown>>();

    constructor(private readonly channel: () => InternalChannelClient = internalChannel) {}

    /** coc-server runs `task`'s turn when it is one of `providers`; `send` reaches it while the task runs. */
    offer(taskId: string, providers: readonly string[], send: (line: unknown) => void): () => void {
        const offer: Offer = { providers: new Set(providers), send };
        this.#offers.set(taskId, offer);
        return () => { if (this.#offers.get(taskId) === offer) {this.#offers.delete(taskId);} };
    }

    /**
     * Whether coc-server runs this turn, with the scripts and actions the task
     * has around it: every chat of a provider it can run, and every dream it asked to run.
     */
    takes(task: QueuedTask, provider: ChatProvider): boolean {
        return !!this.#offers.get(task.id)?.providers.has(provider) && (isChatPayload(task.payload) || isDreamRunPayload(task.payload));
    }

    /** Whether coc-server ran the turn of this task, which goes on around it. */
    hasRun(taskId: string): boolean {
        return !!this.#offers.get(taskId)?.ended;
    }

    /** Have coc-server run the turn, to its end. */
    run(task: QueuedTask, start: ServerTurnStart, onEvent: (event: ServerTurnEvent) => void): Promise<ServerTurnEnd> {
        const { processId, provider, metadata, signIns } = start;
        const enqueuedAt = task.createdAt;
        const payload = { ...task.payload, provider };
        // As JSON text, which keeps the keys in this order.
        return this.#hand(task, { processId, metadata, signIns, enqueuedAt, payload: JSON.stringify(payload), config: JSON.stringify(task.config) }, onEvent);
    }

    /** Have coc-server run the dream, to its end; rejects when it fails. */
    async dream(task: QueuedTask, job: DreamRunJob): Promise<DreamRunResult> {
        const { outcome, message, response } = await this.#hand(task, { job: JSON.stringify(job), codexBaseUrl: getCodexBaseUrl() });
        if (outcome !== 'done' || response === undefined) {throw new Error(message ?? 'The dream failed in coc-server');}
        return JSON.parse(response) as DreamRunResult;
    }

    #hand(task: QueuedTask, turn: object, onEvent?: (event: ServerTurnEvent) => void): Promise<ServerTurnEnd> {
        const offer = this.#offers.get(task.id);
        if (!offer || offer.ended) {
            return Promise.resolve({ outcome: 'failed', message: 'coc-server is no longer waiting for this turn.' });
        }
        return new Promise(resolve => {
            offer.onEvent = onEvent;
            offer.ended = resolve;
            offer.send({ turn });
        });
    }

    /** The `turn-event` query. */
    async event(body: Record<string, unknown>): Promise<Record<string, never> | undefined> {
        const event = body.event as ServerTurnEvent | undefined;
        if (typeof body.task !== 'string' || typeof event?.kind !== 'string') {return undefined;}
        if (event.kind === 'steered') {
            await Promise.allSettled(this.#steers);
            // Whoever sent one stores it as soon as it hears that it was taken.
            await new Promise(resolve => setTimeout(resolve));
            return {};
        }
        this.#offers.get(body.task)?.onEvent?.(event);
        return {};
    }

    /** The `turn-ended` query. */
    async ended(body: Record<string, unknown>): Promise<Record<string, never> | undefined> {
        if (typeof body.task !== 'string' || !isEnd(body.end)) {return undefined;}
        this.#offers.get(body.task)?.ended?.(body.end);
        return {};
    }

    /** Stop the chat's turn; it still ends as any other. Resolves once that end is stored, or takes long. */
    async stop(processId: string): Promise<void> {
        const stop = this.channel().call(AREA, 'stop', { processId });
        this.#stops.set(processId, stop);
        try {
            await stop;
        } finally {
            if (this.#stops.get(processId) === stop) {this.#stops.delete(processId);}
        }
    }

    /** Resolves once no {@link stop} of the chat is under way, so that what the user sends next comes after the stopped reply. */
    async stopped(processId: string): Promise<void> {
        await this.#stops.get(processId)?.catch(() => undefined);
    }

    /** Send a message into the chat's running turn; false when it did not take it. */
    async steer(processId: string, steeringId: string | undefined, text: string, attachments: readonly Attachment[] = []): Promise<boolean | SteeringBoundary> {
        const steer = this.channel().call(AREA, 'steer', { processId, steeringId, text, attachments });
        this.#steers.add(steer);
        try {
            return await steer as boolean | SteeringBoundary;
        } finally {
            this.#steers.delete(steer);
        }
    }

    /** Whether coc-server compacts a chat of `provider`: it does when it runs such chats from its queue. */
    compacts(provider: ChatProvider): boolean {
        return (provider === 'copilot' || provider === 'claude')
            && storeOwner('queue') === 'server' && turnOwner(provider) === 'server';
    }

    /** Have coc-server compact an idle chat, whose status is `priorStatus` again afterwards. */
    compact(processId: string, priorStatus: string, instructions?: string): Promise<ServerCompaction> {
        // As long as the provider takes.
        return this.channel().call(AREA, 'compact', { processId, priorStatus, instructions }, 0);
    }

    /**
     * Let go of what coc-server keeps running for the chat's next turn. Before
     * a turn runs here: two processes must not work on one session.
     */
    async leave(task: QueuedTask, processId: string): Promise<void> {
        if (this.#offers.get(task.id)?.providers.size) {await this.channel().call(AREA, 'leave', { processId });}
    }

    /** Release the chat's warm client when this server owns whole chat turns. */
    async closeWarm(processIds: readonly string[]): Promise<void> {
        if (!processIds.length) return;
        if (storeOwner('queue') === 'server' && storeOwner('sqlite') === 'server'
            && (turnOwner('copilot') === 'server' || turnOwner('claude') === 'server' || turnOwner('codex') === 'server')) {
            await this.channel().call(AREA, 'leave', { processIds });
        }
    }
}

let shared: ServerTurns | undefined;

/** The server's one {@link ServerTurns}: its queue link offers, its executors take. */
export function serverTurns(): ServerTurns {
    return shared ??= new ServerTurns();
}
