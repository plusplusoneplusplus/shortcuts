/**
 * What ExtensionService's handlers in `coc-server` ask this process for on
 * every request (`rust/server/src/services/extension_service.rs`): the data
 * directory, the live settings they go by, whether the repo exists, where the
 * GitHub tokens are kept (never a token), and the folders a plugin's local path
 * is relative to.
 */

import * as os from 'os';
import * as path from 'path';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { githubTokenStoreOptions } from '../accounts/github-tokens';
import { featureFlags } from '../feature-flags';
import type { FrontRegistration } from '../front-events';
import { canSearchConversations, llmToolFlags } from '../llm-tools/llm-tools-config-ops';
import { createSkillOps } from '../skills/skill-ops';

export function extensionContextFrontRegistration({ dataDir, store, config, cronEnabled }: {
    dataDir: string;
    store: ProcessStore;
    config: () => ResolvedCLIConfig;
    /** Whether crons were on when the server started. */
    cronEnabled: boolean;
}): FrontRegistration {
    const skills = createSkillOps({ store, dataDir });
    const query = async ({ repoId }: Record<string, unknown>): Promise<object | undefined> => {
        if (typeof repoId !== 'string') {return undefined;}
        const live = config();
        return {
            dataDir: path.resolve(dataDir),
            tokenStore: githubTokenStoreOptions(dataDir),
            cwd: process.cwd(),
            home: os.homedir(),
            repoFound: repoId !== '' && (await store.getWorkspaces()).some(w => w.id === repoId),
            pluginsEnabled: live.plugins?.enabled === true,
            autoDetect: skills.autoDetect,
            toolFlags: llmToolFlags(featureFlags(live), cronEnabled),
            conversationRetrievalAvailable: canSearchConversations(store),
        };
    };
    /** The live settings ExtensionService's handlers go by. */
    return { queries: { 'extension-context': query } };
}
