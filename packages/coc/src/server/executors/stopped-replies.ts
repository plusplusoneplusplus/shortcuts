/**
 * Tells when the reply of a chat's running turn is stored. After Stop, what
 * the user sends next must come after the stopped reply, so Stop (and the
 * chat's lock behind it) waits for this. Turns that coc-server runs are not
 * tracked here: it stores their reply before Stop returns.
 */
class StoppedReplies {
    readonly #open = new Map<string, { stored: Promise<void>; done: () => void }>();

    /** A turn of the chat starts. */
    begin(chat: string): void {
        this.done(chat);
        let done!: () => void;
        const stored = new Promise<void>(resolve => { done = resolve; });
        this.#open.set(chat, { stored, done });
    }

    /** The chat's reply is stored, or its turn is over without one. */
    done(chat: string): void {
        const open = this.#open.get(chat);
        if (!open) {return;}
        this.#open.delete(chat);
        open.done();
    }

    /** Resolves once the reply of the chat's running turn is stored; at once when none runs. */
    stored(chat: string): Promise<void> {
        return this.#open.get(chat)?.stored ?? Promise.resolve();
    }
}

const instance = new StoppedReplies();

export function stoppedReplies(): StoppedReplies {
    return instance;
}
