/** What coc-server's FileService tells this server (`rust/server/src/services/file_service.rs`). */
import type { FrontRegistration } from '../front-events';
import { taskCache } from '../tasks/task-cache';
import type { RepoTreeService } from './tree-service';

export function repoFilesFrontRegistration({ repoTreeService }: {
    repoTreeService: Pick<RepoTreeService, 'refreshFileIndexes'>;
}): FrontRegistration {
    return {
        events: {
            /** The front wrote, replaced or deleted files of a repo: walk its file indexes again. */
            'repo-files-changed': { fields: ['repoId'], handle: ({ repoId }) => repoTreeService.refreshFileIndexes(repoId) },
            /** The front changed files in a repo's task folders: scan them again. */
            'tasks-changed': { fields: ['repoId'], handle: ({ repoId }) => taskCache.invalidateWorkspace(repoId) },
        },
    };
}
