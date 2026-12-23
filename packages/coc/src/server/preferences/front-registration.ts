/** What coc-server's ExtensionService tells this server when it saves a repo's preferences (`rust/server/src/services/extension_service.rs`). */
import type { FrontRegistration } from '../front-events';
import { notifyRepoPreferencesChanged } from '../preferences-handler';

export function repoPreferencesFrontRegistration({ dataDir }: { dataDir: string }): FrontRegistration {
    return {
        events: {
            /** The front saved a repo's preferences. */
            'repo-preferences-changed': { fields: ['workspaceId'], handle: ({ workspaceId }) => notifyRepoPreferencesChanged(dataDir, workspaceId) },
        },
    };
}
