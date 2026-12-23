import { TeamsReactionHistory, type TeamsIc3Cursor, type TeamsIc3Session } from '@plusplusoneplusplus/coc-native';

const maxPages = 100;

/** Read only the exact source chat through its account-pinned native session. */
export async function collectTeamsReactionContext(
    reader: Pick<TeamsIc3Session, 'request'>,
    source: { readonly chatId: string; readonly messageId: string },
    signal: AbortSignal,
): Promise<{ messageContext: string; sourceText: string; sourceHtml?: string }> {
    signal.throwIfAborted();
    const { chatId, messageId } = source;
    const history = new TeamsReactionHistory(chatId, messageId);
    const lifetime = new AbortController();
    const readSignal = AbortSignal.any([signal, lifetime.signal]);
    const timer = setTimeout(() => lifetime.abort(new Error('Teams reaction context read timed out.')), 60_000);
    let cursor: TeamsIc3Cursor | undefined;
    try {
        for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
            readSignal.throwIfAborted();
            const { page } = await reader.request<'readMessages'>({ kind: 'readMessages', conversationId: chatId, cursor }, { signal: readSignal });
            readSignal.throwIfAborted();
            if (!history.add(page)) break;
            if (page.next === cursor) throw new Error('Teams reaction history cursor did not advance.');
            cursor = page.next;
        }
        readSignal.throwIfAborted();
        return history.finish();
    } finally { clearTimeout(timer); }
}
