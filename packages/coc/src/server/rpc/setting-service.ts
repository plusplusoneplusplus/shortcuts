import { fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema, type Value } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { SettingScopeKind, SettingService, SettingSource, type SettingScope } from '@plusplusoneplusplus/coc-api';
import { ADMIN_SETTING_DEFINITIONS, getConfigValueAtPath, TaskOpError, validateCustomSetting } from '@plusplusoneplusplus/coc-native';
import type { RuntimeConfigService, RuntimeConfigSnapshot } from '../../config/runtime-config-service';
import { proxyProblem } from '../../agents/proxy-check';
import { applyRepoPreferencesLiveEffects, type RepoPreferencesLiveEffectsOptions } from '../preferences/live-effects';
import {
    applyGlobalPreferencesPatch,
    applyRepoPreferencesPatch,
    readGlobalPreferences,
    readPreferences,
    readRepoPreferences,
    updatePreferences,
    updateRepoPreferences,
    type GlobalPreferences,
    type PerRepoPreferences,
} from '../preferences-handler';
import { createAccountRpcs } from './account-settings';
import { createSettingKeys } from './setting-keys';
import type { AccountsService } from '../accounts/accounts-service';
import type { TasksFileOps } from '../tasks/tasks-file-ops';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { PromptSuggestionOps } from '../processes/prompt-suggestion-ops';

export interface SettingServiceDeps extends RepoPreferencesLiveEffectsOptions {
    /** Holds preferences.json and the per-repo preference files. */
    dataDir: string;
    /** The config file behind SERVER scope. */
    runtimeConfig: Pick<RuntimeConfigService, 'getSnapshot' | 'updateConfig' | 'defaults'>;
    /** WORKSPACE-scope `tasks.*` keys: the repo's task folders. */
    tasks?: TasksFileOps;
    /** Connected accounts; defaults to the data dir's AccountsService. */
    accounts?: AccountsService;
    /** Resolves workspace ids for the WORKSPACE `instructions.*` keys. */
    store?: Pick<ProcessStore, 'getWorkspaces'>;
    promptSuggestions?: PromptSuggestionOps;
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

/** A JSON value; undefined (absent) becomes null. */
const value = (v: unknown): Value => fromJson(ValueSchema, v === undefined ? null : JSON.parse(JSON.stringify(v)) as JsonValue);

const toValues = (entries: [string, unknown][]): Record<string, Value> =>
    Object.fromEntries(entries.filter(([, v]) => v !== undefined).map(([k, v]) => [k, value(v)]));

const TASK_CODE: Record<number, Code> = {
    400: Code.InvalidArgument,
    403: Code.PermissionDenied,
    404: Code.NotFound,
    409: Code.AlreadyExists,
};

/** Runs a task operation, turning its HTTP-style status into a Connect code. */
async function tasksCall<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        if (err instanceof TaskOpError) {throw new ConnectError(err.message, TASK_CODE[err.statusCode] ?? Code.Internal);}
        throw err;
    }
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
    const typed = createSettingKeys(deps);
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

    const service: ServiceImpl<typeof SettingService> = {
        ...createAccountRpcs(deps.dataDir, deps.accounts, deps.store),

        async checkClaudeProxy({ baseUrl }) {
            const invalid = baseUrl ? validateCustomSetting('claude.baseUrl', baseUrl) : 'Enter the proxy address first.';
            if (invalid) {throw new ConnectError(invalid, Code.InvalidArgument);}
            const problem = await proxyProblem(baseUrl);
            if (problem) {throw new ConnectError(problem.message, problem.answered ? Code.FailedPrecondition : Code.Unavailable);}
            return {};
        },

        async getSettings(req) {
            const typedNames = req.keys.filter(k => typed.has(req.scope, k));
            const keys = req.keys.filter(k => !typed.has(req.scope, k));
            const answer = await readStored(req.scope, keys, typedNames.length > 0);
            if (typedNames.length === 0) {return answer;}
            return { ...answer, values: { ...answer.values, ...toValues(await typed.read(req.scope!, typedNames)) } };
        },

        async updateSettings(req) {
            const written = Object.entries(req.values).map(([k, v]) => [k, toJson(ValueSchema, v)] as [string, JsonValue]);
            if (written.length === 0 && req.removeKeys.length === 0) {throw new ConnectError('no settings given', Code.InvalidArgument);}
            const typedWrites: [string, JsonValue | undefined][] = [
                ...written.filter(([k]) => typed.has(req.scope, k)),
                ...req.removeKeys.filter(k => typed.has(req.scope, k)).map(k => [k, undefined] as [string, undefined]),
            ];
            if (typedWrites.length === 0) {return updateStored(req.scope, written, req.removeKeys);}
            await typed.write(req.scope!, typedWrites);
            const stored = written.filter(([k]) => !typed.has(req.scope, k));
            const removed = req.removeKeys.filter(k => !typed.has(req.scope, k));
            const answer = stored.length || removed.length
                ? await updateStored(req.scope, stored, removed)
                : { ...await readStored(req.scope, [], false), restartRequired: false };
            const values = toValues(await typed.read(req.scope!, [...new Set(typedWrites.map(([k]) => k))]));
            return { ...answer, values: { ...answer.values, ...values } };
        },
    };
    return service;

    /** GetSettings over the config file (SERVER) or a preferences file; `typedOnly` skips the
     *  "no keys means everything" read when only typed keys were named. */
    async function readStored(scopeIn: SettingScope | undefined, keys: string[], typedOnly: boolean) {
        if (scopeIn?.kind === SettingScopeKind.SERVER) {
            const answer = serverAnswer(deps.runtimeConfig.getSnapshot(), keys);
            return typedOnly && keys.length === 0 ? { ...answer, values: {} } : answer;
        }
        const scope = prefsScope(scopeIn);
        const taskKeys = keys.filter(isTaskKey);
        const answer = prefsAnswer(readPrefs(scope), keys.filter(k => !isTaskKey(k)));
        if (typedOnly && keys.length === 0) {return { ...answer, values: {} };}
        if (taskKeys.length === 0) {return answer;}
        return { ...answer, values: { ...answer.values, ...await taskValues(scope, taskKeys) } };
    }

    async function updateStored(scopeIn: SettingScope | undefined, written: [string, JsonValue][], removeKeys: string[]) {
        const req = { scope: scopeIn, removeKeys };
        if (req.scope?.kind === SettingScopeKind.SERVER) {
            const patch: Record<string, JsonValue> = Object.fromEntries(written);
            const unknown = [...Object.keys(patch), ...req.removeKeys].filter(k => !editable.has(k));
            if (unknown.length) {throw new ConnectError(`not editable settings: ${unknown.join(', ')}`, Code.InvalidArgument);}
            let result;
            try {
                // Removed keys are dropped from the file, not written as null, which most settings refuse.
                result = await deps.runtimeConfig.updateConfig(patch, req.removeKeys);
            } catch (err) {
                // The check is coc-server's when it keeps the settings, and its errors say so.
                throw new ConnectError((err as Error).message.replace(/^coc-server: /, ''), Code.InvalidArgument);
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
            let preferences: GlobalPreferences = {};
            await updatePreferences(deps.dataDir, file => {
                const current: Record<string, unknown> = { ...(file.global ?? {}) };
                for (const k of req.removeKeys) {delete current[k];}
                ({ preferences } = applyGlobalPreferencesPatch(current as GlobalPreferences, values));
                return { ...file, global: preferences };
            });
            return { ...prefsAnswer(preferences, []), restartRequired: false };
        }
        let preferences: PerRepoPreferences = {};
        let patch: PerRepoPreferences = {};
        await updateRepoPreferences(deps.dataDir, scope.id, existing => {
            const current: Record<string, unknown> = { ...existing };
            for (const k of req.removeKeys) {delete current[k];}
            ({ preferences, patch } = applyRepoPreferencesPatch(current as PerRepoPreferences, values));
            return preferences;
        });
        applyRepoPreferencesLiveEffects({
            ...deps,
            kind: req.removeKeys.length ? 'replace' : 'patch',
            workspaceId: scope.id,
            preferences,
            patch,
        });
        return { ...prefsAnswer(preferences, []), restartRequired: false };
    }
}

export function registerSettingService(router: ConnectRouter, deps: SettingServiceDeps): void {
    router.service(SettingService, createSettingService(deps));
}
