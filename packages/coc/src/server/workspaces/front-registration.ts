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
import { readRepoGroup } from './repo-group-workspace';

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
            /** Clones the repos of a project that have no checkout yet, when its chats run here; answers those that failed. */
            'project-clones-made': async body => {
                const projectId = String(body.projectId);
                const group = readRepoGroup(dataDir, projectId);
                const missing = group && !group.runOn && (group.remoteRepos ?? []).some(repo => !repo.workspaceId);
                return { failures: missing ? await getProjectRepoClones(dataDir, store).ensure(projectId) : [] };
            },
            /** The repos a message can name as `#repo@server`; none when they can't be listed. */
            'repo-directory': async () => {
                const { entries } = await workspaceDirectory.list().catch(() => ({ entries: [] }));
                return { entries: entries.map(({ id, name, type, server, serverKind, online }) => ({ id, name, type, server, serverKind, online })) };
            },
        },
    };
}
