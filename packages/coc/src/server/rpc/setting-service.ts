import { create, fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema, type Value } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    SettingDefinitionSchema, SettingRuntime, SettingScopeKind, SettingService, SettingSource, SettingType,
    type SettingDefinition, type SettingScope,
} from '@plusplusoneplusplus/coc-api';
import { ADMIN_SETTING_DEFINITIONS, getConfigValueAtPath, type AdminSettingDefinition } from '@plusplusoneplusplus/coc-shared/coc';
import type { RuntimeConfigService, RuntimeConfigSnapshot } from '../../config/runtime-config-service';
import { applyRepoPreferencesLiveEffects, type RepoPreferencesLiveEffectsOptions } from '../preferences/live-effects';
import { applyGlobalPreferencesPatch, applyRepoPreferencesPatch } from '../preferences/merge-policy';
import { readGlobalPreferences, readPreferences, readRepoPreferences, writePreferences, writeRepoPreferences } from '../preferences/repository';
import type { GlobalPreferences, PerRepoPreferences } from '../preferences/schema';
import { tasksCall } from './task-files';
import { createAccountRpcs } from './account-settings';
import { createIntegrationSettingRpcs } from './integration-settings';
import { createRepoInstructionRpcs } from './repo-instructions';
import type { AccountsService } from '../accounts/accounts-service';
import type { TasksFileOps } from '../tasks/tasks-file-ops';
import type { ProcessStore } from '@plusplusoneplusplus/forge';

export interface SettingServiceDeps extends RepoPreferencesLiveEffectsOptions {
    /** Holds preferences.json and the per-repo preference files. */
    dataDir: string;
    /** The config file behind SERVER scope. */
    runtimeConfig: Pick<RuntimeConfigService, 'getSnapshot' | 'updateConfig' | 'defaults'>;
    /** WORKSPACE-scope `tasks.*` keys: the repo's task folders. */
    tasks?: TasksFileOps;
    /** Connected accounts; defaults to the data dir's AccountsService. */
    accounts?: AccountsService;
    /** Resolves repo ids for GetRepoInstructions / UpdateRepoInstructions. */
    store?: Pick<ProcessStore, 'getWorkspaces'>;
}

/**
 * WORKSPACE keys kept in the repo's task settings, not its preferences, and
 * answered only when asked for by name: `tasks.folderPaths` (extra task
 * folders, writable), `tasks.hasDefaultFolderPaths` and `tasks.rootPath`
 * (read-only: folderPaths is the `.vscode/tasks` default; the repo's own task
 * root).
 */
export const TASK_SETTING_KEYS = ['tasks.folderPaths', 'tasks.hasDefaultFolderPaths', 'tasks.rootPath'] as const;
const isTaskKey = (k: string) => (TASK_SETTING_KEYS as readonly string[]).includes(k);

const SOURCE: Record<string, SettingSource> = { default: SettingSource.DEFAULT, file: SettingSource.FILE, runtime: SettingSource.RUNTIME };
const RUNTIME: Record<string, SettingRuntime> = {
    live: SettingRuntime.LIVE, reloadable: SettingRuntime.RELOADABLE, restartRequired: SettingRuntime.RESTART_REQUIRED,
};
const TYPE: Record<string, SettingType> = {
    boolean: SettingType.BOOLEAN, string: SettingType.STRING, number: SettingType.NUMBER, enum: SettingType.ENUM, custom: SettingType.OTHER,
};

/** A JSON value; undefined (absent) becomes null. */
const value = (v: unknown): Value => fromJson(ValueSchema, v === undefined ? null : JSON.parse(JSON.stringify(v)) as JsonValue);

const toValues = (entries: [string, unknown][]): Record<string, Value> =>
    Object.fromEntries(entries.filter(([, v]) => v !== undefined).map(([k, v]) => [k, value(v)]));

export function toSettingDefinition(def: AdminSettingDefinition, defaults: Record<string, unknown>): SettingDefinition {
    const spec = def.value;
    const ui = def.ui;
    const fallback = def.key in defaults ? defaults[def.key] : def.default;
    return create(SettingDefinitionSchema, {
        key: def.key,
        scopes: [SettingScopeKind.SERVER],
        type: TYPE[spec.kind] ?? SettingType.OTHER,
        enumValues: spec.kind === 'enum' ? [...spec.values] : [],
        nullable: 'nullable' in spec && spec.nullable === true,
        defaultValue: value(fallback),
        runtime: RUNTIME[def.runtime] ?? SettingRuntime.UNSPECIFIED,
        label: ui?.label ?? '', hint: ui?.hint ?? '', tab: ui ? ui.tab ?? 'features' : '', group: ui?.group ?? '',
        order: ui?.order ?? 0, badge: ui?.badge ?? '', dependsOn: ui?.dependsOn ?? '',
    });
}

type PrefsScope = { kind: 'user' } | { kind: 'repo'; id: string };

function prefsScope(scope: SettingScope | undefined): PrefsScope {
    switch (scope?.kind) {
        case SettingScopeKind.USER: return { kind: 'user' };
        case SettingScopeKind.WORKSPACE:
        case SettingScopeKind.PROJECT:
            if (!scope.id) {throw new ConnectError('scope.id is required', Code.InvalidArgument);}
            return { kind: 'repo', id: scope.id };
        case SettingScopeKind.CHAT: throw new ConnectError('no chat-scoped settings yet', Code.Unimplemented);
        default: throw new ConnectError('scope.kind is required', Code.InvalidArgument);
    }
}

export function createSettingService(deps: SettingServiceDeps): ServiceImpl<typeof SettingService> {
    const editable = new Set(ADMIN_SETTING_DEFINITIONS.map(d => d.key));

    const serverAnswer = (snapshot: RuntimeConfigSnapshot, keys: string[]) => {
        const config = snapshot.config as unknown as Record<string, unknown>;
        return {
            values: toValues(keys.length ? keys.map(k => [k, getConfigValueAtPath(config, k)]) : Object.entries(config)),
            defaults: toValues(Object.entries(deps.runtimeConfig.defaults)),
            sources: Object.fromEntries(Object.entries(snapshot.sources).map(([k, s]) => [k, SOURCE[s] ?? SettingSource.UNSPECIFIED])),
            revision: BigInt(snapshot.revision),
        };
    };
    const prefsAnswer = (prefs: object, keys: string[]) => {
        const record = prefs as Record<string, unknown>;
        return {
            values: toValues(keys.length ? keys.map(k => [k, record[k]]) : Object.entries(record)),
            defaults: {}, sources: {}, revision: 0n,
        };
    };
    const readPrefs = (scope: PrefsScope): GlobalPreferences | PerRepoPreferences =>
        scope.kind === 'user' ? readGlobalPreferences(deps.dataDir) : readRepoPreferences(deps.dataDir, scope.id);

    const taskOps = (scope: PrefsScope): TasksFileOps => {
        if (scope.kind !== 'repo') {throw new ConnectError('tasks.* settings are WORKSPACE settings', Code.InvalidArgument);}
        if (!deps.tasks) {throw new ConnectError('task settings are not served here', Code.Unimplemented);}
        return deps.tasks;
    };
    const taskValues = async (scope: PrefsScope, keys: string[]): Promise<Record<string, Value>> => {
        const ops = taskOps(scope);
        const settings = await tasksCall(() => ops.settings(scope.kind === 'repo' ? scope.id : ''));
        const all: Record<string, unknown> = {
            'tasks.folderPaths': settings.folderPaths,
            'tasks.hasDefaultFolderPaths': settings.hasDefaultFolderPaths,
            'tasks.rootPath': settings.taskRootPath,
        };
        return toValues(keys.map(k => [k, all[k]]));
    };

    return {
        ...createAccountRpcs(deps.dataDir, deps.accounts),
        ...createIntegrationSettingRpcs(deps.dataDir),
        ...createRepoInstructionRpcs(deps.store),

        listSettingDefinitions(req) {
            if (req.scope && req.scope !== SettingScopeKind.SERVER) {return { definitions: [] };}
            const defaults = deps.runtimeConfig.defaults;
            return {
                definitions: ADMIN_SETTING_DEFINITIONS
                    .map(d => toSettingDefinition(d, defaults))
                    .filter(d => !req.tab || d.tab === req.tab),
            };
        },

        async getSettings(req) {
            if (req.scope?.kind === SettingScopeKind.SERVER) {return serverAnswer(deps.runtimeConfig.getSnapshot(), req.keys);}
            const scope = prefsScope(req.scope);
            const taskKeys = req.keys.filter(isTaskKey);
            const answer = prefsAnswer(readPrefs(scope), req.keys.filter(k => !isTaskKey(k)));
            if (taskKeys.length === 0) {return answer;}
            return { ...answer, values: { ...answer.values, ...await taskValues(scope, taskKeys) } };
        },

        async updateSettings(req) {
            const written = Object.entries(req.values).map(([k, v]) => [k, toJson(ValueSchema, v)] as [string, JsonValue]);
            if (written.length === 0 && req.removeKeys.length === 0) {throw new ConnectError('no settings given', Code.InvalidArgument);}

            if (req.scope?.kind === SettingScopeKind.SERVER) {
                const patch: Record<string, JsonValue> = Object.fromEntries([...written, ...req.removeKeys.map(k => [k, null] as [string, JsonValue])]);
                const unknown = Object.keys(patch).filter(k => !editable.has(k));
                if (unknown.length) {throw new ConnectError(`not editable settings: ${unknown.join(', ')}`, Code.InvalidArgument);}
                let result;
                try {
                    result = await deps.runtimeConfig.updateConfig(patch);
                } catch (err) {
                    throw new ConnectError((err as Error).message, Code.InvalidArgument);
                }
                return { ...serverAnswer(result, []), restartRequired: result.effects.some(e => e.requiresRestart) };
            }

            const scope = prefsScope(req.scope);
            const taskWrites = written.filter(([k]) => isTaskKey(k));
            if (taskWrites.length > 0 || req.removeKeys.some(isTaskKey)) {
                const readOnly = [...taskWrites.map(([k]) => k), ...req.removeKeys.filter(isTaskKey)].filter(k => k !== 'tasks.folderPaths');
                if (readOnly.length) {throw new ConnectError(`read-only settings: ${readOnly.join(', ')}`, Code.InvalidArgument);}
                const folderPaths = taskWrites.length ? taskWrites[0][1] : [];
                if (!Array.isArray(folderPaths) || folderPaths.some(p => typeof p !== 'string')) {
                    throw new ConnectError('tasks.folderPaths must be a list of strings', Code.InvalidArgument);
                }
                const ops = taskOps(scope);
                await tasksCall(() => ops.setFolderPaths(scope.kind === 'repo' ? scope.id : '', folderPaths as string[]));
                written.splice(0, written.length, ...written.filter(([k]) => !isTaskKey(k)));
                const rest = req.removeKeys.filter(k => !isTaskKey(k));
                if (written.length === 0 && rest.length === 0) {
                    const answer = prefsAnswer(readPrefs(scope), []);
                    return { ...answer, values: { ...answer.values, ...await taskValues(scope, [...TASK_SETTING_KEYS]) }, restartRequired: false };
                }
                req.removeKeys = rest;
            }
            const values = Object.fromEntries(written);
            if (scope.kind === 'user') {
                const file = readPreferences(deps.dataDir);
                const current: Record<string, unknown> = { ...(file.global ?? {}) };
                for (const k of req.removeKeys) {delete current[k];}
                const { preferences } = applyGlobalPreferencesPatch(current as GlobalPreferences, values);
                writePreferences(deps.dataDir, { ...file, global: preferences });
                return { ...prefsAnswer(preferences, []), restartRequired: false };
            }
            const current: Record<string, unknown> = { ...readRepoPreferences(deps.dataDir, scope.id) };
            for (const k of req.removeKeys) {delete current[k];}
            const { preferences, patch } = applyRepoPreferencesPatch(current as PerRepoPreferences, values);
            writeRepoPreferences(deps.dataDir, scope.id, preferences);
            applyRepoPreferencesLiveEffects({
                ...deps,
                kind: req.removeKeys.length ? 'replace' : 'patch',
                workspaceId: scope.id,
                preferences,
                patch,
            });
            return { ...prefsAnswer(preferences, []), restartRequired: false };
        },
    };
}

export function registerSettingService(router: ConnectRouter, deps: SettingServiceDeps): void {
    router.service(SettingService, createSettingService(deps));
}
