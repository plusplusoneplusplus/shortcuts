/**
 * What coc-server asks this server about a project's repos: ProjectService
 * (`rust/server/src/services/project_service.rs`), and the turns it runs
 * (`rust/server/src/turn_prompt.rs`).
 */
import * as os from 'os';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import type { WorkspaceDirectory } from '../servers/workspace-directory';
import { getProjectRepoClones } from './project-repo-clones';

export interface ProjectClonesFrontDeps {
    dataDir: string;
    store: ProcessStore;
    /** The repos of this server and of the ones it is connected to. */
    workspaceDirectory: Pick<WorkspaceDirectory, 'list'>;
}

export function projectClonesFrontRegistration({ dataDir, store, workspaceDirectory }: ProjectClonesFrontDeps): FrontRegistration {
    return {
        queries: {
            /** This computer's name and the project repos being cloned. */
            'project-clones': async () => ({ hostname: os.hostname(), clones: getProjectRepoClones(dataDir, store).states() }),
            /** Starts the clone of a project's repo that has no checkout here. */
            'project-clone': async ({ projectId, itemId }) => {
                if (typeof projectId !== 'string' || typeof itemId !== 'string') {return undefined;}
                await getProjectRepoClones(dataDir, store).start(projectId, itemId);
                return {};
            },
            /** The repos a message can name as `#repo@server`; none when they can't be listed. */
            'repo-directory': async () => {
                const { entries } = await workspaceDirectory.list().catch(() => ({ entries: [] }));
                return { entries: entries.map(({ id, name, type, server, serverKind, online }) => ({ id, name, type, server, serverKind, online })) };
            },
        },
    };
}
