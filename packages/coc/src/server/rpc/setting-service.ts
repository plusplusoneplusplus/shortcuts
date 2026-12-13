import { create, fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema, type Value } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    SettingDefinitionSchema, SettingRuntime, SettingScopeKind, SettingService, SettingSource, SettingType,
    type SettingDefinition, type SettingScope,
} from '@plusplusoneplusplus/coc-api';
import { ADMIN_SETTING_DEFINITIONS, getConfigValueAtPath, type AdminSettingDefinition } from '@plusplusoneplusplus/coc-client';
import type { RuntimeConfigService, RuntimeConfigSnapshot } from '../../config/runtime-config-service';
import { applyRepoPreferencesLiveEffects, type RepoPreferencesLiveEffectsOptions } from '../preferences/live-effects';
import { applyGlobalPreferencesPatch, applyRepoPreferencesPatch } from '../preferences/merge-policy';
import { readGlobalPreferences, readPreferences, readRepoPreferences, writePreferences, writeRepoPreferences } from '../preferences/repository';
import type { GlobalPreferences, PerRepoPreferences } from '../preferences/schema';

export interface SettingServiceDeps extends RepoPreferencesLiveEffectsOptions {
    /** Holds preferences.json and the per-repo preference files. */
    dataDir: string;
    /** The config file behind SERVER scope. */
    runtimeConfig: Pick<RuntimeConfigService, 'getSnapshot' | 'updateConfig' | 'defaults'>;
}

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

    return {
        listSettingDefinitions(req) {
            if (req.scope && req.scope !== SettingScopeKind.SERVER) {return { definitions: [] };}
            const defaults = deps.runtimeConfig.defaults;
            return {
                definitions: ADMIN_SETTING_DEFINITIONS
                    .map(d => toSettingDefinition(d, defaults))
                    .filter(d => !req.tab || d.tab === req.tab),
            };
        },

        getSettings(req) {
            if (req.scope?.kind === SettingScopeKind.SERVER) {return serverAnswer(deps.runtimeConfig.getSnapshot(), req.keys);}
            return prefsAnswer(readPrefs(prefsScope(req.scope)), req.keys);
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
