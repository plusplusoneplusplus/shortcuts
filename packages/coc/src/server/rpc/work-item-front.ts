/** What coc-server's WorkItemService asks this server (`rust/server/src/services/work_item_service.rs`). */
import type { FrontRegistration } from '../front-events';

export function workItemFrontRegistration({ dataDir }: { dataDir: string }): FrontRegistration {
    return {
        queries: {
            /** This server's data directory, which never changes while it runs. */
            'data-dir': async () => ({ dataDir }),
        },
    };
}
