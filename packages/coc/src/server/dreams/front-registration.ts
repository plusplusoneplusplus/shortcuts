/** What coc-server's dreams (`rust/server/src/dreams.rs`, `services/dream_cards.rs`) ask and tell this process. */
import type { DreamRunRecord } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';
import { getErrorMessage } from '../shared/fs-utils';

export interface DreamsFrontDeps {
    enabled: () => boolean;
    /** The dream settings as they are now. */
    settings: () => { idleCheckIntervalMs?: number; minIdleMs?: number } | undefined;
    /** The repos with dreams on. */
    repos: () => Promise<string[]>;
    /** Queue a dream because the repo is idle, or a person asked for it; answers the task. */
    enqueueRun: (workspaceId: string, trigger: 'idle' | 'manual') => Promise<Record<string, unknown>>;
    onRunChanged: (run: DreamRunRecord) => void;
    /** Resolves once coc-server has every change of the queue up to now. */
    queueStored?: () => Promise<void>;
}

export function dreamsFrontRegistration({ enabled, settings, repos, enqueueRun, onRunChanged, queueStored }: DreamsFrontDeps): FrontRegistration {
    return {
        queries: {
            'dreams-enabled': async () => enabled(),
            /** Which repos to look at, and when to ask again. */
            'dreams-idle': async () => {
                await queueStored?.();
                const { idleCheckIntervalMs: intervalMs, minIdleMs } = settings() ?? {};
                return { intervalMs, minIdleMs, repos: enabled() ? await repos() : [] };
            },
            'dreams-enqueue': async ({ repo, manual }) => {
                if (typeof repo !== 'string') {return undefined;}
                try {
                    return { id: (await enqueueRun(repo, manual === true ? 'manual' : 'idle')).id };
                } catch (error) {
                    if (manual !== true) {throw error;}
                    // The person who asked reads why.
                    return { error: getErrorMessage(error) };
                }
            },
            'dream-run-changed': async ({ run }) => {
                onRunChanged(run as DreamRunRecord);
                return {};
            },
        },
    };
}
