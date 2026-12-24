/**
 * This server's part of an import, a wipe and a restart that `coc-server`
 * runs (`rust/server/src/data_transfer.rs`, `services/server_service.rs`): the
 * queue, the open canvases and the pages are here. The front calls the steps
 * in this order, one import or wipe at a time, and `import-end` and `wipe-end`
 * also when an earlier step failed.
 */
import { getProcessInfo, type ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import { notifyRepoPreferencesChanged } from '../preferences-handler';
import { getErrorMessage } from '../shared/fs-utils';
import type { AdminDataOps } from './admin-data-ops';

export interface AdminFrontDeps {
    dataDir: string;
    store: ProcessStore;
    admin: Pick<AdminDataOps, 'broadcast' | 'importSteps' | 'restart'>;
}

const texts = (value: unknown): string[] => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];

export function adminFrontRegistration({ dataDir, store, admin }: AdminFrontDeps): FrontRegistration {
    const { importSteps } = admin;
    /** Lets canvases open again. */
    let release: (() => void) | undefined;
    const releaseCanvases = () => {
        release?.();
        release = undefined;
    };
    const hold = (held: (() => void) | undefined) => {
        releaseCanvases();
        release = held;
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
                hold(held);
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
            /** Before the front deletes all data for good, unless it runs the canvases itself: close them. The queue stays, as in `AdminDataOps.wipe`. */
            'wipe-begin': async () => {
                hold(await importSteps.closeCanvases());
                return {};
            },
            /** `wiped`: the front deleted all data. */
            'wipe-end': async ({ wiped }) => {
                releaseCanvases();
                if (wiped === true) {
                    store.onProcessChange?.({ type: 'processes-cleared' });
                    admin.broadcast({ type: 'data-wiped', timestamp: Date.now() });
                }
                return {};
            },
            /** Ends this server with the restart code once this is answered; the front ends with the same. */
            restart: async () => {
                admin.restart();
                return {};
            },
        },
    };
}
