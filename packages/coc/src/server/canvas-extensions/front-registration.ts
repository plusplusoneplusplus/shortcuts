/**
 * What coc-server asks this process about canvas extensions: the list
 * (`rust/server/src/services/extension_service.rs`) and running a chat's
 * command (`services/chat_programs.rs`).
 */
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import type { CanvasExtensionOps } from './canvas-extension-ops';
import { canvasExtensionFolders } from './discovery';

export function canvasExtensionsFrontRegistration({ dataDir, store, config, canvasExtensions }: {
    dataDir: string;
    store: ProcessStore;
    config: () => ResolvedCLIConfig;
    canvasExtensions: Pick<CanvasExtensionOps, 'runCommand'>;
}): FrontRegistration {
    return {
        queries: {
            /** The folders a workspace's extensions are in; none while they are turned off. */
            'canvas-extension-folders': async ({ repoId }) => typeof repoId === 'string' && repoId
                ? canvasExtensionFolders({ config: config(), store, dataDir, workspaceId: repoId })
                : undefined,
        },
        streams: {
            /** Runs a slash command of the chat's extensions: one line, `{handled}` or `{error}`. Closing the stream cancels it. */
            'canvas-command': ({ workspaceId, chatId, name, args }, send) => {
                if (typeof workspaceId !== 'string' || typeof chatId !== 'string' || typeof name !== 'string' || typeof args !== 'string') {return undefined;}
                const closed = new AbortController();
                canvasExtensions.runCommand(workspaceId, chatId, name, args, closed.signal).then(
                    handled => send({ handled }),
                    (error: unknown) => send({ error: error instanceof Error ? error.message : String(error) }),
                );
                return () => closed.abort();
            },
        },
    };
}
