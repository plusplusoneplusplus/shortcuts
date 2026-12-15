/**
 * Adapts a ChatService UpdateChat (mask "metadata") onto a test spy shaped
 * `(chatId, { set, unset? })`, so tests can keep asserting the metadata
 * patch: keys sent as null land in `unset`, the rest in `set`.
 */
export function metadataPatchVia(spy: (...args: any[]) => any) {
    return async (req: { chat?: { id?: string; metadata?: Record<string, unknown> } }) => {
        const id = req.chat?.id ?? '';
        const set: Record<string, unknown> = {};
        const unset: string[] = [];
        for (const [k, v] of Object.entries(req.chat?.metadata ?? {})) {
            if (v === null || v === undefined) {unset.push(k);} else {set[k] = v;}
        }
        const r = await spy(id, unset.length ? { set, unset } : { set });
        return { chat: { id, metadata: r?.process?.metadata ?? {} } };
    };
}
