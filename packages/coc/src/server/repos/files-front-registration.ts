/** What coc-server's FileService tells this server (`rust/server/src/services/file_service.rs`). */
import type { FrontRegistration } from '../front-events';
import { taskCache } from '../tasks/task-cache';

export function repoFilesFrontRegistration(): FrontRegistration {
    return {
        events: {
            /** The front changed files in a repo's task folders: scan them again. */
            'tasks-changed': { fields: ['repoId'], handle: ({ repoId }) => taskCache.invalidateWorkspace(repoId) },
        },
    };
}
