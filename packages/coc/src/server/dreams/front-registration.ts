/** What coc-server's dreams (`rust/server/src/dreams.rs`, `services/dream_cards.rs`) ask and tell this process. */
import type { DreamRunRecord } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';

export interface DreamsFrontDeps {
    enabled: () => boolean;
    /** The dream settings as they are now. */
    settings: () => { idleCheckIntervalMs?: number; minIdleMs?: number } | undefined;
    /** The repos with dreams on. */
    repos: () => Promise<string[]>;
    /** Queue a dream because the repo is idle. */
    enqueueIdleRun: (workspaceId: string) => Promise<unknown>;
    onRunChanged: (run: DreamRunRecord) => void;
    /** Resolves once coc-server has every change of the queue up to now. */
    queueStored?: () => Promise<void>;
}

export function dreamsFrontRegistration({ enabled, settings, repos, enqueueIdleRun, onRunChanged, queueStored }: DreamsFrontDeps): FrontRegistration {
    return {
        queries: {
            'dreams-enabled': async () => enabled(),
            /** Which repos to look at, and when to ask again. */
            'dreams-idle': async () => {
                await queueStored?.();
                const { idleCheckIntervalMs: intervalMs, minIdleMs } = settings() ?? {};
                return { intervalMs, minIdleMs, repos: enabled() ? await repos() : [] };
            },
            'dreams-enqueue': async ({ repo }) => {
                if (typeof repo !== 'string') {return undefined;}
                await enqueueIdleRun(repo);
                return {};
            },
            'dream-run-changed': async ({ run }) => {
                onRunChanged(run as DreamRunRecord);
                return {};
            },
        },
    };
}
