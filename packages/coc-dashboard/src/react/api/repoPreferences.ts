import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { PerRepoPreferences } from '@plusplusoneplusplus/coc-shared/coc';
import { getWorkspaceSettings, patchWorkspaceSettings } from './settings';
import { configCacheKey, getOrFetchConfig, invalidateConfig, peekConfig } from './staticConfigCache';

/** The client whose server holds the preferences (SettingService, WORKSPACE scope). */
export type PreferencesOwner = Pick<CocClient, 'options'>;

export const REPO_PREFERENCES_TTL_MS = 30_000;

const ownerIds = new WeakMap<object, number>();
let nextOwnerId = 0;

function preferencesKey(client: PreferencesOwner, workspaceId: string): string {
    // Include the API prefix: container agents can share an origin but own different preferences.
    let owner: string;
    if (typeof client.options?.baseUrl === 'string' && typeof client.options?.apiBasePath === 'string') {
        owner = JSON.stringify([client.options.baseUrl.replace(/\/+$/, ''), client.options.apiBasePath]);
    } else {
        // Clients without transport options keep their own identity.
        let id = ownerIds.get(client);
        if (id === undefined) {
            id = ++nextOwnerId;
            ownerIds.set(client, id);
        }
        owner = `client:${id}`;
    }
    return configCacheKey.repoPreferences(workspaceId, owner);
}

export function peekRepoPreferences(client: PreferencesOwner, workspaceId: string): PerRepoPreferences | undefined {
    return peekConfig(preferencesKey(client, workspaceId), REPO_PREFERENCES_TTL_MS);
}

export function getRepoPreferences(client: PreferencesOwner, workspaceId: string): Promise<PerRepoPreferences> {
    return getOrFetchConfig(
        preferencesKey(client, workspaceId),
        () => getWorkspaceSettings(workspaceId, client),
        REPO_PREFERENCES_TTL_MS,
    );
}

export async function patchRepoPreferences(
    client: PreferencesOwner,
    workspaceId: string,
    patch: PerRepoPreferences,
): Promise<PerRepoPreferences> {
    const result = await patchWorkspaceSettings(workspaceId, patch, client);
    invalidateRepoPreferences(client, workspaceId);
    return result;
}

/** Same as patchRepoPreferences (kept for callers that name it an update). */
export const updateRepoPreferences = patchRepoPreferences;

export function invalidateRepoPreferences(client: PreferencesOwner, workspaceId: string): void {
    invalidateConfig(preferencesKey(client, workspaceId));
}
