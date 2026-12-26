/**
 * Terminals when `coc-server` owns them (`COC_STORE_OWNER_TERMINALS=server`):
 * the shells run there (`rust/server/src/terminals.rs` in coc-native), and
 * `ServerService` manages them there too. `coc-server` answers
 * the live connections of this computer's pages itself; the others come here
 * first, for the phone and origin checks, and are then handed on.
 */
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';

import type { FrontRegistration } from '../front-events';

/** Whether the repo, registered or not, has any terminal, live or exited; without `coc-server` there is none. */
export async function hasTerminals(repoId: string, channel: Pick<InternalChannelClient, 'call' | 'configured'> = internalChannel()): Promise<boolean> {
    return channel.configured && channel.call<boolean>('terminals', 'has-any', { repoId });
}

/** What `coc-server`'s terminals ask this server. */
export function terminalFrontRegistration({ dataDir, store, terminalsEnabled }: { dataDir: string; store: ProcessStore; terminalsEnabled: boolean }): FrontRegistration {
    return {
        queries: {
            /** Whether terminals are on, and the folder of a repo; no `rootPath` for an unknown one. */
            'terminal-context': async ({ repoId }) => {
                const repo = (await store.getWorkspaces()).find(workspace => workspace.id === repoId);
                return { enabled: terminalsEnabled, dataDir, rootPath: repo?.rootPath };
            },
        },
    };
}
