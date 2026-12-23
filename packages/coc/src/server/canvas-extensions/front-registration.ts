/** What coc-server's list of canvas extensions (`rust/server/src/services/extension_service.rs`) asks this process for. */
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import { canvasExtensionFolders } from './discovery';

export function canvasExtensionsFrontRegistration({ dataDir, store, config }: {
    dataDir: string;
    store: ProcessStore;
    config: () => ResolvedCLIConfig;
}): FrontRegistration {
    return {
        queries: {
            /** The folders a workspace's extensions are in; none while they are turned off. */
            'canvas-extension-folders': async ({ repoId }) => typeof repoId === 'string' && repoId
                ? canvasExtensionFolders({ config: config(), store, dataDir, workspaceId: repoId })
                : undefined,
        },
    };
}
