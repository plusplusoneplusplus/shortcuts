import type { TeamsIc3Session, TeamsIc3Message, TeamsIc3Chat, TeamsIc3Cursor, TeamsIc3Page } from '@plusplusoneplusplus/coc-native';

type Options = { cursor?: TeamsIc3Cursor; signal?: AbortSignal };
export interface Ic3ReadFixture {
    readChats(options?: Options): Promise<TeamsIc3Page<TeamsIc3Chat>>;
    readHistory(id: string, options?: Options): Promise<TeamsIc3Page<TeamsIc3Message>>;
    readThread(id: string, root: string, options?: Options): Promise<TeamsIc3Page<TeamsIc3Message>>;
}
/** Keep scenario fixtures concise while exercising the session request contract. */
export function ic3Reader<T extends Partial<Ic3ReadFixture>>(fixture: T): T & Pick<TeamsIc3Session, 'request'> {
    const { readChats, readHistory, readThread } = fixture;
    const request = (async (input: import('@plusplusoneplusplus/coc-native').TeamsIc3Request, options: Options = {}) => {
        if (input.kind === 'listChats') return { kind: 'chats', page: await readChats!({ cursor: input.cursor, ...options }) };
        if (input.kind === 'readMessages') {
            const args = { cursor: input.cursor, ...options };
            const page = input.threadRootId === undefined
                ? await readHistory!(input.conversationId, args)
                : await readThread!(input.conversationId, input.threadRootId, args);
            return { kind: 'messages', page };
        }
        throw new Error('Unexpected write in a read fixture.');
    }) as TeamsIc3Session['request'];
    return Object.assign({}, fixture, { request });
}
