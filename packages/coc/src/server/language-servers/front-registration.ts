/**
 * What coc-server's language server calls (`rust/server/src/services/language_servers.rs`)
 * ask this process for: where the configuration is, and the sessions while they run here.
 */
import * as path from 'path';
import { languageServerHostFacts } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';
import { getActiveLanguageServerHost, type ActiveLanguageServerHost } from './active';

export function languageServersFrontRegistration({ dataDir }: { dataDir: string }, getHost: () => ActiveLanguageServerHost | undefined = getActiveLanguageServerHost): FrontRegistration {
    return {
        events: {
            /** The front saved a repo's configuration. */
            'language-servers-changed': {
                fields: ['repoId'],
                // The old processes may take seconds to stop; nobody waits for them.
                handle: ({ repoId }) => { void getHost()?.configChanged(repoId); },
            },
        },
        queries: {
            /** A repo's sessions, null without a host; with `retry`, after that session was restarted. */
            'language-servers': async ({ repoId, retry }) => {
                if (typeof repoId !== 'string' || !repoId) {return undefined;}
                const host = getHost();
                const retried = typeof retry === 'string' && await host?.retry(repoId, retry) === true;
                return {
                    dataDir: path.resolve(dataDir), facts: languageServerHostFacts(),
                    sessions: await host?.listStates(repoId) ?? null, retried,
                };
            },
        },
    };
}
