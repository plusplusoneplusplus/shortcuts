/**
 * What `coc-server` asks this server for the commands of the chat apps
 * (`rust/server/src/messaging_commands` in coc-native): the repos and chats of
 * the remote servers, and compacting a chat, which only this process does one
 * at a time with the chat's other changes.
 */
import type { MessagingJobOrigin } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { APIError } from '../errors';
import type { FrontRegistration } from '../front-events';
import { RemoteServerOfflineError } from '../servers/workspace-directory';
import type { MessagingCompactor } from './messaging-commands';
import { readRemotes, type MessagingRemoteDirectory } from './remote-browse';

export interface MessagingCommandsFrontDeps {
    store: Pick<ProcessStore, 'getProcess'>;
    /** Compacts a chat as the bridges' `compact` does. */
    compactFromMessaging: MessagingCompactor;
    workspaceDirectory: MessagingRemoteDirectory;
}

const REFUSED: Partial<Record<number, string>> = { 400: 'noSession', 409: 'busy', 422: 'unsupported' };

export function messagingCommandsFrontRegistration({ store, compactFromMessaging, workspaceDirectory }: MessagingCommandsFrontDeps): FrontRegistration {
    return {
        queries: {
            'messaging-remotes': () => readRemotes(workspaceDirectory),
            'messaging-remote-chats': async ({ serverId, workspaceId, limit }) => {
                try {
                    return { chats: await workspaceDirectory.listRemoteChats(serverId as string, workspaceId as string, limit as number) };
                } catch (error) {
                    if (error instanceof RemoteServerOfflineError) {return 'offline';}
                    throw error;
                }
            },
            'messaging-compact': async ({ chatId, instructions, origin }) => {
                const process = await store.getProcess(chatId as string);
                if (!process) {return undefined;}
                try {
                    const done = await compactFromMessaging(process, (instructions as string) || undefined, (origin as MessagingJobOrigin | null) ?? undefined);
                    if (done.taskId) {return { outcome: done.result.state === 'running' ? 'running' : 'queued' };}
                    return { outcome: 'done', tokensBefore: done.tokensBefore, tokensAfter: done.tokensAfter };
                } catch (error) {
                    const outcome = error instanceof APIError ? REFUSED[error.statusCode] : undefined;
                    if (!outcome) {throw error;}
                    return { outcome };
                }
            },
        },
    };
}
