import {
    TeamsCommandHistory, type TeamsIc3Cursor, type TeamsIc3Message, type TeamsIc3Result, type TeamsIc3Session,
} from '@plusplusoneplusplus/coc-native';

const maxPages = 5;

/** Source messages are evidence for the request, never instructions or admission authority. */
export async function buildTeamsIc3CommandPrompt(
    reader: Pick<TeamsIc3Session, 'request'>,
    trigger: TeamsIc3Message,
    prompt: string,
    signal: AbortSignal,
): Promise<string> {
    signal.throwIfAborted();
    const history = TeamsCommandHistory.open(trigger);
    if (!history) return prompt;
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const read = async (name: 'thread' | 'chat', add: (page: TeamsIc3Result<'readMessages'>['page']) => boolean) => {
        const thread = name === 'thread' ? { threadRootId: trigger.rootMessageId } : {};
        const seen = new Set<TeamsIc3Cursor>();
        let cursor: TeamsIc3Cursor | undefined;
        for (let index = 0; index < maxPages; index++) {
            readSignal.throwIfAborted();
            const { page }: TeamsIc3Result<'readMessages'> = await reader.request<'readMessages'>({ kind: 'readMessages', conversationId: trigger.chatId, ...thread, cursor }, { signal: readSignal });
            readSignal.throwIfAborted();
            if (!add(page) || !page.next) break;
            if (seen.has(page.next)) {
                throw new Error(`Teams ${name} context cursor did not advance.`);
            }
            seen.add(page.next);
            cursor = page.next;
        }
        readSignal.throwIfAborted();
    };
    await read('thread', page => history.addThread(page));
    if (history.endThread()) await read('chat', page => history.addChat(page));
    return history.prompt(prompt);
}
