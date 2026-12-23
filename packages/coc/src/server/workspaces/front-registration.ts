/** What coc-server's ProjectService asks this server (`rust/server/src/services/project_service.rs`). */
import * as os from 'os';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import { getProjectRepoClones } from './project-repo-clones';

export function projectClonesFrontRegistration({ dataDir, store }: { dataDir: string; store: ProcessStore }): FrontRegistration {
    return {
        queries: {
            /** This computer's name and the project repos being cloned. */
            'project-clones': async () => ({ hostname: os.hostname(), clones: getProjectRepoClones(dataDir, store).states() }),
        },
    };
}
