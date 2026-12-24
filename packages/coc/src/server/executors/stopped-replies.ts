import type { ConversationTurn } from '@plusplusoneplusplus/forge';

/** A reply as it is stored: the turn and the chat's turns after it. */
export interface StoredReply {
    turn: ConversationTurn;
    allTurns: ConversationTurn[];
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
    stored: Promise<void>;
    finish: () => void;
    write?: WriteStopped;
    writing?: Promise<boolean>;
    result?: StoredReply;
}

/**
 * Keeps what the user sends after Stop behind the stopped reply of a Node turn.
 *
 * Stop stores the reply itself, at once, through the turn's own store path
 * (`store`), so it does not wait for the agent's processes to end and the
 * reply is durable before Stop answers and before the chat's lock is let go.
 * The turn's own final write then finds that reply and reuses it (`result`),
 * so there is one writer and nothing is stored twice. When Stop cannot store
 * it (no writer, or the write failed), `stored` tells when the turn stored
 * its own reply instead. Turns that coc-server runs are not tracked here: it
 * stores their reply before Stop returns.
 */
class StoppedReplies {
    readonly #open = new Map<string, Open>();

    /** A turn of the chat starts. `write` stores its stopped reply. */
    begin(chat: string, write?: WriteStopped): void {
        this.done(chat);
        let finish!: () => void;
        const stored = new Promise<void>(resolve => { finish = resolve; });
        const open: Open = {
            stored, finish, write,
            isOpen: () => this.#open.get(chat) === open && !open.result,
            record: reply => { open.result = reply; },
        };
        this.#open.set(chat, open);
    }

    /** The chat's reply is stored by the turn itself, or its turn is over without one. */
    done(chat: string): void {
        const open = this.#open.get(chat);
        if (!open) {return;}
        this.#open.delete(chat);
        open.finish();
    }

    /** Resolves once the turn stored its own reply; at once when none runs. */
    stored(chat: string): Promise<void> {
        return this.#open.get(chat)?.stored ?? Promise.resolve();
    }

    /**
     * Stores the stopped reply of the chat's running turn now. True when it is
     * stored (by this call or an earlier one); false when Stop must wait for
     * the turn to store it (no writer, or the write failed, which is logged).
     */
    async store(chat: string, onError: (error: unknown) => void): Promise<boolean> {
        const open = this.#open.get(chat);
        if (!open?.write) {return false;}
        open.writing ??= open.write(open).then(() => open.result !== undefined);
        try {
            return await open.writing;
        } catch (error) {
            open.writing = undefined;
            onError(error);
            return false;
        }
    }

    /** The reply Stop stored for the chat's running turn, if any. */
    result(chat: string): StoredReply | undefined {
        return this.#open.get(chat)?.result;
    }
}

const instance = new StoppedReplies();

export function stoppedReplies(): StoppedReplies {
    return instance;
}
