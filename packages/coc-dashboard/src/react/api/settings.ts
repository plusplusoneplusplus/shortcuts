/**
 * Settings and preferences over SettingService RPC, for any server.
 *
 * Every function takes the `CocClient` whose server it should reach (the SPA client by default, `adminServer.client`
 * for the admin target, a clone's client for a cloned workspace); the RPC goes to that client's base URL through its
 * fetch. Answers keep the shapes the dashboard used to get from the REST preferences and admin-config routes, so
 * callers and their caches stay as they were.
 */

import { fromJson, toJson, type JsonObject, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema, type Value } from '@bufbuild/protobuf/wkt';
import { ConnectError } from '@connectrpc/connect';
import { ServerService, SettingScopeKind, SettingService, SettingSource } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import type { AdminConfigResponse, AdminConfigUpdate, GlobalPreferences, PerRepoPreferences } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClient } from './cocClient';
import { createRpcClient } from './rpc';

/** The part of a CocClient that says where its server is. */
export type SettingsOwner = Pick<CocClient, 'options'>;

const SOURCE_NAMES: Record<number, string> = {
    [SettingSource.DEFAULT]: 'default', [SettingSource.FILE]: 'file', [SettingSource.RUNTIME]: 'runtime',
};

function targetOf(owner: SettingsOwner = getSpaCocClient()) {
    const { baseUrl, apiBasePath, fetch } = owner.options;
    return { apiBase: `${baseUrl}${apiBasePath}`, fetch };
}

const toObject = (values: Record<string, Value>): JsonObject =>
    Object.fromEntries(Object.entries(values).map(([k, v]) => [k, toJson(ValueSchema, v)]));

const toValues = (obj: object): Record<string, Value> =>
    Object.fromEntries(Object.entries(obj)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, fromJson(ValueSchema, JSON.parse(JSON.stringify(v)) as JsonValue)]));

/** Connect errors become plain Errors carrying the server's message. */
async function call<T>(run: () => Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

const settings = (owner?: SettingsOwner) => createRpcClient(SettingService, targetOf(owner));
const USER = { kind: SettingScopeKind.USER };
const workspace = (id: string) => ({ kind: SettingScopeKind.WORKSPACE, id });

export interface PromptAutocompleteStatus {
    model?: string;
    error?: string;
}

/** Live diagnostics, read only by the typing-suggestion settings. */
export function getPromptAutocompleteStatus(owner?: SettingsOwner): Promise<PromptAutocompleteStatus> {
    return call(async () => {
        const key = 'promptAutocomplete.status';
        const response = await settings(owner).getSettings({ scope: { kind: SettingScopeKind.SERVER }, keys: [key] });
        const status = toObject(response.values)[key];
        if (!status || typeof status !== 'object' || Array.isArray(status)) {return {};}
        return {
            ...(typeof status.model === 'string' ? { model: status.model } : {}),
            ...(typeof status.error === 'string' ? { error: status.error } : {}),
        };
    });
}

// ── User (global) preferences ───────────────────────────────────────────

export function getUserPreferences(owner?: SettingsOwner): Promise<GlobalPreferences> {
    return call(async () => toObject((await settings(owner).getSettings({ scope: USER })).values) as GlobalPreferences);
}

/** Merges `patch` into the user's preferences; answers the merged preferences. */
export function patchUserPreferences(patch: object, owner?: SettingsOwner): Promise<GlobalPreferences> {
    return call(async () => toObject((await settings(owner).updateSettings({ scope: USER, values: toValues(patch) })).values) as GlobalPreferences);
}

/** Replaces the user's preferences with `preferences`. */
export function replaceUserPreferences(preferences: GlobalPreferences, owner?: SettingsOwner): Promise<GlobalPreferences> {
    return call(async () => {
        const client = settings(owner);
        const current = await client.getSettings({ scope: USER });
        const removeKeys = Object.keys(current.values).filter(k => (preferences as Record<string, unknown>)[k] === undefined);
        return toObject((await client.updateSettings({ scope: USER, values: toValues(preferences), removeKeys })).values) as GlobalPreferences;
    });
}

// ── Workspace (per-repo / per-project) preferences ──────────────────────

export function getWorkspaceSettings(workspaceId: string, owner?: SettingsOwner): Promise<PerRepoPreferences> {
    return call(async () => toObject((await settings(owner).getSettings({ scope: workspace(workspaceId) })).values) as PerRepoPreferences);
}

/** Merges `patch` into one workspace's preferences; answers the merged preferences. */
export function patchWorkspaceSettings(workspaceId: string, patch: PerRepoPreferences, owner?: SettingsOwner): Promise<PerRepoPreferences> {
    return call(async () => toObject((await settings(owner).updateSettings({ scope: workspace(workspaceId), values: toValues(patch) })).values) as PerRepoPreferences);
}

// ── Server config (the config file) ─────────────────────────────────────

function toConfigResponse(res: { values: Record<string, Value>; defaults: Record<string, Value>; sources: Record<string, SettingSource>; revision: bigint }): AdminConfigResponse {
    return {
        resolved: toObject(res.values) as AdminConfigResponse['resolved'],
        sources: Object.fromEntries(Object.entries(res.sources).map(([k, s]) => [k, SOURCE_NAMES[s] ?? 'default'])),
        defaults: toObject(res.defaults),
        revision: Number(res.revision),
    };
}

/** The resolved server config, its defaults and sources, and where it lives. */
export function getServerConfig(owner?: SettingsOwner): Promise<AdminConfigResponse> {
    return call(async () => {
        const target = targetOf(owner);
        const [res, server] = await Promise.all([
            createRpcClient(SettingService, target).getSettings({ scope: { kind: SettingScopeKind.SERVER } }),
            createRpcClient(ServerService, target).getServer({}),
        ]);
        return { ...toConfigResponse(res), configFilePath: server.server?.configFilePath ?? '', dataDir: server.server?.dataDir ?? '' };
    });
}

/** Writes settings to the server's config file; a null value clears a nullable setting. */
export function updateServerConfig(update: AdminConfigUpdate, owner?: SettingsOwner): Promise<AdminConfigResponse> {
    return call(async () => {
        const values = Object.fromEntries(Object.entries(update)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, fromJson(ValueSchema, v as JsonValue)]));
        const res = await settings(owner).updateSettings({ scope: { kind: SettingScopeKind.SERVER }, values });
        return { ...toConfigResponse(res), restartRequired: res.restartRequired };
    });
}

/** Asks the server to reach a Claude proxy, saved or not. Throws with a message to show when it can't. */
export function checkClaudeProxy(baseUrl: string, owner?: SettingsOwner): Promise<void> {
    return call(async () => { await settings(owner).checkClaudeProxy({ baseUrl }); });
}
