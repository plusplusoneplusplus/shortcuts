/**
 * What coc-server's account and credential code asks this server and tells
 * it (`rust/server/src/accounts.rs`, `credentials.rs`): which account a repo
 * folder uses, where the GitHub tokens are kept, this server's repos on a
 * GitHub host, and that the accounts changed. An answer never holds a token.
 */
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import { githubReposOn } from '../rpc/account-settings';
import { notifyAccountsChanged } from './accounts-store';
import { accountContextForRoot } from './git-credentials';
import { githubTokenStoreOptions } from './github-tokens';

export function accountsFrontRegistration({ dataDir, store }: { dataDir: string; store: ProcessStore }): FrontRegistration {
    return {
        events: {
            /** The front changed the connected accounts. */
            'accounts-changed': { fields: [], handle: () => notifyAccountsChanged(dataDir) },
        },
        queries: {
            /** Which connected account the repo folder `root` uses, and where its tokens are kept. */
            'account-context': async ({ root }) => typeof root !== 'string' || !root ? undefined : {
                dataDir: path.resolve(dataDir),
                tokenStore: githubTokenStoreOptions(dataDir),
                context: await accountContextForRoot(dataDir, store, root) ?? null,
            },
            /** Where the GitHub tokens are kept. */
            'github-token-store': async () => githubTokenStoreOptions(dataDir),
            /** `owner/name` of this server's repos on the GitHub host `host`. */
            'github-repos': async ({ host }) => typeof host === 'string' && host ? githubReposOn(store, host) : undefined,
        },
    };
}
