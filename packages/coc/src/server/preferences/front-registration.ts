/**
 * What `coc-server` asks and tells about settings: its SettingService and
 * ExtensionService (`rust/server/src/services/`) read and save the files; the
 * live config and page notices are this server's.
 */
import { internalChannel } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { RuntimeConfigService } from '../../config/runtime-config-service';
import type { FrontRegistration } from '../front-events';
import { notifyRepoPreferencesChanged } from '../preferences-handler';
import type { TasksFileOps } from '../tasks/tasks-file-ops';
import { TRUSTED_READ_ONLY_DIRS } from '../tasks/tasks-handler-utils';

export interface SettingsFrontDeps {
    dataDir: string;
    store: Pick<ProcessStore, 'getWorkspaces'>;
    runtimeConfig: Pick<RuntimeConfigService, 'config' | 'configPath' | 'revision' | 'sources' | 'saved'>;
    tasks?: Pick<TasksFileOps, 'foldersChanged'>;
}

export function repoPreferencesFrontRegistration(deps: SettingsFrontDeps): FrontRegistration {
    const { dataDir, store, runtimeConfig } = deps;
    return {
        events: {
            /** The front saved the config file; `snapshot`: the live config after it, as JSON. */
            'config-saved': { fields: ['snapshot'], handle: ({ snapshot }) => runtimeConfig.saved(snapshot) },
            /** The front saved a repo's preferences from the LLM tool settings. */
            'repo-preferences-changed': { fields: ['workspaceId'], handle: ({ workspaceId }) => notifyRepoPreferencesChanged(dataDir, workspaceId) },
            /** The front saved a repo's settings; `sync`: "changed" when its notes sync may have to start again. */
            'repo-settings-saved': {
                fields: ['workspaceId', 'sync'],
                handle: ({ workspaceId: repoId, sync }) => {
                    notifyRepoPreferencesChanged(dataDir, repoId);
                    const channel = internalChannel();
                    Promise.all([
                        channel.call('git_ops', 'auto_pull_changed', { repoId }),
                        channel.call('notes_sync', 'changed', { repoId, sync: sync === 'changed' }),
                    ]).catch((error: unknown) => {
                        process.stderr.write(`[preferences] Failed to apply the settings of '${repoId}': ${error instanceof Error ? error.message : String(error)}\n`);
                    });
                },
            },
            /** The front saved a repo's extra task folders. */
            'task-settings-saved': { fields: ['workspaceId'], handle: ({ workspaceId }) => deps.tasks?.foldersChanged(workspaceId) },
        },
        queries: {
            /** What only this server knows about the settings; `repoId`: the repo whose folder is needed. */
            'settings-context': async ({ repoId }) => {
                const repo = repoId ? (await store.getWorkspaces()).find(w => w.id === repoId) : undefined;
                const { host, port } = runtimeConfig.config.serve ?? {};
                return {
                    dataDir,
                    configPath: runtimeConfig.configPath,
                    revision: runtimeConfig.revision,
                    address: runtimeConfig.sources['serve.port'] === 'runtime' ? { host, port } : null,
                    repoRoot: repo?.rootPath ?? null,
                    trustedDirs: TRUSTED_READ_ONLY_DIRS,
                };
            },
        },
    };
}
