import type { ConversationTurn } from '@plusplusoneplusplus/forge';

/** A reply as it is stored: the turn and the chat's turns after it. */
export interface StoredReply {
    turn: ConversationTurn;
    allTurns: ConversationTurn[];
}

/**
 * How a turn is told apart from the chat's other turns: the turn's abort
 * controller, and the queue task it runs for (the lifecycle runner knows only
 * the task). A newer turn of the same chat has other values.
 */
export interface TurnRef {
    controller?: object;
    task?: string;
}

/** One running Node turn of a chat. */
export interface RunningTurn {
    /** True while this is still the chat's current turn and nothing stored its reply. */
    isOpen(): boolean;
    /** Marks the reply as stored; call it in the same write that stores it. */
    record(reply: StoredReply): void;
}

/**
 * Stores the reply of a running turn as it stands, through the turn's own
 * store path. It calls `turn.record` in the write itself, and stores nothing
 * when `turn.isOpen()` is false (the turn stored its reply on its own first).
 */
type WriteStopped = (turn: RunningTurn) => Promise<void>;

interface Open extends RunningTurn {
    chat: string;
    taskKey?: string;
    /** Position among the chat's turns: a higher one started later. */
    seq: number;
    stored: Promise<void>;
    finish: () => void;
    write?: WriteStopped;
    writing?: Promise<boolean>;
    result?: StoredReply;
}

/** Attempts to store a stopped reply, and the pause before each retry. */
const STORE_RETRY_MS = [200, 1_000];
/** Turns whose stopped reply Stop stored, kept by task for the late final write of the turn. */
const KEPT_BY_TASK = 64;
/** Chats whose latest turn is remembered, to tell a turn from a newer one. */
const LATEST_KEPT = 1_000;

const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref?.(); });

/**
 * Keeps what the user sends after Stop behind the stopped reply of a Node turn.
 *
 * Stop stores the reply itself, at once, through the turn's own store path
 * (`store`), so it does not wait for the agent's processes to end and the
 * reply is durable before Stop answers and before the chat's lock is let go.
 * The turn's own final write then finds that reply (`result`) and reuses it,
 * so there is one writer and nothing is stored twice. The turn is found by
 * what it is (controller, task), never by "the chat's current turn", so a
 * final write that comes late, after a newer turn of the chat started, still
 * reuses its own turn's reply and never touches the newer one. When Stop
 * cannot store the reply, `stored` tells when the turn stored its own. Turns
 * that coc-server runs are not tracked here: it stores their reply before
 * Stop returns.
 */
class StoppedReplies {
    readonly #current = new Map<string, Open>();
    readonly #byController = new WeakMap<object, Open>();
    readonly #byTask = new Map<string, Open>();
    readonly #latest = new Map<string, number>();

    /** A turn of the chat starts. `write` stores its stopped reply. */
    begin(chat: string, ref: TurnRef, write?: WriteStopped): void {
        const previous = this.#current.get(chat);
        if (previous) {this.#retire(previous);}
        let finish!: () => void;
        const stored = new Promise<void>(resolve => { finish = resolve; });
        const seq = (this.#latest.get(chat) ?? 0) + 1;
        this.#latest.delete(chat);
        this.#latest.set(chat, seq);
        if (this.#latest.size > LATEST_KEPT) {this.#latest.delete(this.#latest.keys().next().value as string);}
        const open: Open = {
            chat, seq, stored, finish, write,
            isOpen: () => this.#current.get(chat) === open && !open.result,
            record: reply => { open.result = reply; },
        };
        if (ref.task !== undefined) {open.taskKey = `${chat}\0${ref.task}`;}
        this.#current.set(chat, open);
        if (ref.controller) {this.#byController.set(ref.controller, open);}
        if (open.taskKey !== undefined) {this.#byTask.set(open.taskKey, open);}
    }

    /**
     * The turn stored its own reply, or is over without one. Without `ref`
     * it is the chat's current turn; with it, that turn, which may no longer
     * be current.
     */
    done(chat: string, ref?: TurnRef): void {
        const open = ref ? this.#find(chat, ref) : this.#current.get(chat);
        if (open) {this.#retire(open);}
    }

    /** Resolves once the chat's current turn stored its own reply; at once when none runs. */
    stored(chat: string): Promise<void> {
        return this.#current.get(chat)?.stored ?? Promise.resolve();
    }

    /**
     * Stores the stopped reply of the chat's current turn now, retrying a
     * failed write. True when it is stored (by this call or earlier); false
     * when there is nothing for Stop to store (no writer, or the turn is
     * over), so Stop waits for the turn instead. Throws the last error when
     * every attempt failed: the reply is then not stored.
     */
    async store(chat: string): Promise<boolean> {
        const open = this.#current.get(chat);
        if (!open?.write) {return false;}
        for (let attempt = 0; ; attempt++) {
            try {
                open.writing ??= open.write(open).then(() => open.result !== undefined);
                return await open.writing;
            } catch (error) {
                open.writing = undefined;
                if (attempt >= STORE_RETRY_MS.length) {throw error;}
                await pause(STORE_RETRY_MS[attempt]);
                if (!open.isOpen()) {return open.result !== undefined;}
            }
        }
    }

    /** The reply Stop stored for this turn, even when a newer turn of the chat runs. */
    result(chat: string, ref: TurnRef): StoredReply | undefined {
        return this.#find(chat, ref)?.result;
    }

    /** True when a newer turn of the chat started after this one, finished or not. */
    superseded(chat: string, ref: TurnRef): boolean {
        const open = this.#find(chat, ref);
        return open !== undefined && open.seq < (this.#latest.get(chat) ?? 0);
    }

    #find(chat: string, ref: TurnRef): Open | undefined {
        const byController = ref.controller ? this.#byController.get(ref.controller) : undefined;
        if (byController) {return byController;}
        return ref.task === undefined ? undefined : this.#byTask.get(`${chat}\0${ref.task}`);
    }

    #retire(open: Open): void {
        if (this.#current.get(open.chat) === open) {this.#current.delete(open.chat);}
        open.finish();
        if (open.taskKey === undefined) {return;}
        if (!open.result) {
            if (this.#byTask.get(open.taskKey) === open) {this.#byTask.delete(open.taskKey);}
            return;
        }
        while (this.#byTask.size > KEPT_BY_TASK) {
            const oldest = this.#byTask.keys().next().value as string;
            this.#byTask.delete(oldest);
        }
    }
}

const instance = new StoppedReplies();

export function stoppedReplies(): StoppedReplies {
    return instance;
}
