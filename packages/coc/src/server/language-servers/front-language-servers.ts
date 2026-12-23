/**
 * Language servers when `coc-server` owns them
 * (`COC_STORE_OWNER_LANGUAGE_SERVERS=server`): they run there
 * (`rust/server/src/language_servers.rs` in coc-native), and this is what the
 * rest of this server needs of them, over the internal channel.
 */
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import {
    internalChannel, languageServerHostFactsWithBundled, type InternalChannelClient, type LanguageServerSessionState,
} from '@plusplusoneplusplus/coc-native';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { FrontRegistration } from '../front-events';
import { createFrontSockets } from '../shared/front-sockets';
import { setActiveLanguageServerHost, type ActiveLanguageServerHost } from './active';

/** Starting a server and stopping an old one may take this long. */
const SLOW_CALL_MS = 120_000;

export function createFrontLanguageServerHost(channel: Pick<InternalChannelClient, 'call'> = internalChannel()): ActiveLanguageServerHost {
    const call = <T>(op: string, repoId: string, sessionId?: string) =>
        channel.call<T>('language_servers', op, { repoId, sessionId }, SLOW_CALL_MS);
    return {
        listStates: repoId => call<LanguageServerSessionState[]>('states', repoId),
        retry: (repoId, sessionId) => call<boolean>('retry', repoId, sessionId),
        configChanged: async repoId => { await call('config-changed', repoId); },
        disposeWorkspace: async repoId => { await call('dispose', repoId); },
    };
}

/** The counterpart of `createLanguageServerInfrastructure`; `coc-server` ends its own processes. */
export function createFrontLanguageServers(channel: Pick<InternalChannelClient, 'call' | 'upgrade'> = internalChannel()) {
    const languageServerWsServer = createFrontSockets('language-server', channel);
    const unregister = setActiveLanguageServerHost(createFrontLanguageServerHost(channel));
    return {
        languageServerWsServer,
        dispose: async () => {
            languageServerWsServer.closeAll();
            unregister();
        },
    };
}

/** What `coc-server`'s language servers ask this server. */
export function languageServerContextFrontRegistration({ dataDir, store, config }: {
    dataDir: string;
    store: Pick<ProcessStore, 'getWorkspaces'>;
    config: () => Pick<ResolvedCLIConfig, 'languageServers'>;
}): FrontRegistration {
    return {
        queries: {
            /** This machine, the live bounds, and the folder of a repo; no `rootPath` for an unknown one. */
            'language-server-context': async ({ repoId, bundled }) => {
                const repo = (await store.getWorkspaces()).find(workspace => workspace.id === repoId);
                const { maxSessions, maxSessionsPerWorkspace } = config().languageServers;
                return {
                    dataDir: path.resolve(dataDir), facts: languageServerHostFactsWithBundled(bundled as string[]),
                    rootPath: repo?.rootPath, maxSessions, maxSessionsPerWorkspace,
                };
            },
        },
    };
}
