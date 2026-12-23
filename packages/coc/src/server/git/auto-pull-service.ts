/**
 * Composition root for server-side auto-pull.
 *
 * `AutoPullManager` owns *when* a tick fires and `runAutoPullTick` owns *what*
 * one does; both take their collaborators as plain function deps so they stay
 * unit-testable. This module is the one place that binds those deps to the real
 * process store, per-repo preferences and the safe pull (`safe-pull`), so the
 * wiring lives outside both.
 *
 * The pull is issued through a `GitOperationRunner` — the same kernel the manual
 * Pull button goes through — so the 409 single-flight guard, the `git-ops.json`
 * job record, cache invalidation, and the `git-changed` broadcast all behave
 * identically for an automatic pull.
 *
 * It pulls with `rebase: true, currentBranchOnly: true`, which is exactly what
 * the browser timer this feature replaces asked for.
 *
 * When `coc-server` owns the git operation jobs (`COC_STORE_OWNER_GIT_OPS=server`)
 * the timers and the pulls are its own (`rust/server/src/services/auto_pull.rs`):
 * this server then arms nothing, and only tells it about changed preferences.
 */

import { autoPullStatus, internalChannel, readAutoPullState, storeOwner, type AutoPullStatus } from '@plusplusoneplusplus/coc-native';

import { readRepoPreferences } from '../preferences-handler';
import { AutoPullManager, type AutoPullTimerApi, type AutoPullWorkspace } from './auto-pull-manager';
import { runAutoPullTick } from './auto-pull-tick';
import type { GitChangeBroadcaster } from './git-operation-runner';
import { createSafePullDepsFactory } from './safe-pull';

export interface CreateAutoPullManagerOptions {
    /** Root of the coc data dir — preferences and run state both live under it. */
    dataDir: string;
    /** Workspace enumeration; only `id` and `rootPath` are used. */
    processStore: { getWorkspaces(): Promise<readonly AutoPullWorkspace[]> };
    /** Late-bound websocket server so `git-changed` reaches open dashboards. */
    getWsServer?: () => GitChangeBroadcaster | undefined;
    /**
     * Timer surface, defaulting to `setTimeout`/`clearTimeout`. Injected by the
     * integration test so it can fire a real tick without waiting out a minute.
     */
    timerApi?: AutoPullTimerApi;
}

/** The automatic pulls, whichever process runs them. */
export interface AutoPulls {
    /** Arm the timers at start-up. */
    startAll(): Promise<void>;
    /** Go by a repo's preference as it is now. */
    configureWorkspace(workspaceId: string): Promise<void>;
    getStatus(workspaceId: string): AutoPullStatus | Promise<AutoPullStatus>;
    dispose(): void;
}

/** The automatic pulls of the process that owns the git operation jobs. */
export function createAutoPulls(options: CreateAutoPullManagerOptions): AutoPulls {
    return storeOwner('git_ops') === 'server' ? frontAutoPulls(options.dataDir) : createAutoPullManager(options);
}

function frontAutoPulls(dataDir: string): AutoPulls {
    const call = <T>(op: string, repoId: string) => internalChannel().call<T>('git_ops', op, { repoId });
    return {
        startAll: async () => {},
        configureWorkspace: async id => { await call('auto_pull_changed', id); },
        getStatus: async id => autoPullStatus(
            readRepoPreferences(dataDir, id).autoPull,
            readAutoPullState(dataDir, id),
            await call<string | null>('auto_pull_next_run', id) ?? undefined,
        ),
        dispose: () => {},
    };
}

/** Build a fully wired `AutoPullManager`. Arms nothing until `startAll()`. */
export function createAutoPullManager(options: CreateAutoPullManagerOptions): AutoPullManager {
    const { dataDir, processStore, getWsServer, timerApi } = options;
    const safePullDeps = createSafePullDepsFactory({ dataDir, getWsServer });

    return new AutoPullManager({
        dataDir,
        ...(timerApi ? { timerApi } : {}),
        listWorkspaces: () => processStore.getWorkspaces(),
        readAutoPullPreference: workspaceId => readRepoPreferences(dataDir, workspaceId).autoPull,
        runTick: workspace => runAutoPullTick({
            dataDir,
            ...safePullDeps(workspace.id, workspace.rootPath),
        }),
    });
}
