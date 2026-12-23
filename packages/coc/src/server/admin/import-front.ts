/**
 * This server's part of an import that `coc-server` runs
 * (`rust/server/src/data_transfer.rs`): the queue, the open canvases and the
 * pages are here. The front calls the steps in this order, `import-end` also
 * when an earlier one failed.
 */
import { getProcessInfo, type ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import { notifyRepoPreferencesChanged } from '../preferences-handler';
import { getErrorMessage } from '../shared/fs-utils';
import type { AdminDataOps } from './admin-data-ops';

export interface ImportFrontDeps {
    dataDir: string;
    store: ProcessStore;
    admin: Pick<AdminDataOps, 'broadcast' | 'importSteps'>;
}

const texts = (value: unknown): string[] => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];

export function importFrontRegistration({ dataDir, store, admin }: ImportFrontDeps): FrontRegistration {
    const { importSteps } = admin;
    /** Lets canvases open again. */
    let release: (() => void) | undefined;
    const releaseCanvases = () => {
        release?.();
        release = undefined;
    };
    return {
        queries: {
            /** Before the front deletes all data: close the canvases and empty the queue, whose changes are then stored. */
            'import-begin': async () => {
                const held = await importSteps.closeCanvases();
                try {
                    await importSteps.resetQueue();
                } catch (error) {
                    held?.();
                    throw error;
                }
                releaseCanvases();
                release = held;
                return {};
            },
            /** The front deleted all data. */
            'import-wiped': async () => {
                releaseCanvases();
                store.onProcessChange?.({ type: 'processes-cleared' });
                return {};
            },
            /** The front put the data back; `queueError`: why the queue could not be read again. */
            'import-end': async ({ mode, chatIds, repoIds }) => {
                releaseCanvases();
                let queueError: string | null = null;
                if (mode === 'replace') {
                    try {
                        importSteps.restoreQueue();
                    } catch (error) {
                        queueError = getErrorMessage(error);
                    }
                }
                for (const id of texts(chatIds)) {
                    const process = await getProcessInfo(store, id);
                    if (process) {store.onProcessChange?.({ type: 'process-added', process });}
                }
                for (const id of texts(repoIds)) {notifyRepoPreferencesChanged(dataDir, id);}
                admin.broadcast({ type: 'data-imported', timestamp: Date.now(), mode });
                return { queueError };
            },
        },
    };
}
