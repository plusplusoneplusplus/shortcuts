/** What coc-server's calls on artifacts roots (`rust/server/src/services/file_artifacts.rs`) tell this server. */
import type { FrontRegistration } from '../front-events';
import type { CanvasMutationService } from './canvas-mutation-service';

export function artifactsFrontRegistration({ canvases }: {
    canvases: Pick<CanvasMutationService, 'announceSaved'>;
}): FrontRegistration {
    return {
        events: {
            /** The front saved a record for the user: tell the open pages and the chat's timeline. */
            'artifact-saved': {
                fields: ['repoId', 'artifactId'],
                handle: ({ repoId, artifactId }) => canvases.announceSaved(repoId, artifactId),
            },
        },
    };
}
