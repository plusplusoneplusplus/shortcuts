import { clone, create, fromJson, toJson, type JsonObject, type JsonValue, type MessageInitShape } from '@bufbuild/protobuf';
import { ValueSchema, type Value } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    SettingDefinitionSchema, SettingRuntime, SettingScopeKind, SettingService, SettingSource, SettingType,
    type SettingDefinition, type SettingScope,
} from '../gen/coc/v1/setting_pb';
import { createMockAccounts } from './mock-accounts';
import { createMockIntegrations } from './mock-integrations';

const value = (json: JsonValue) => fromJson(ValueSchema, json);

export function defaultMockSettingDefinitions(): SettingDefinition[] {
    const def = (key: string, type: SettingType, fallback: JsonValue, extra: MessageInitShape<typeof SettingDefinitionSchema> = {}) => create(SettingDefinitionSchema, {
        key, type, defaultValue: value(fallback), scopes: [SettingScopeKind.SERVER], runtime: SettingRuntime.LIVE, ...extra,
    });
    return [
        def('chat.followUpSuggestions', SettingType.BOOLEAN, true, { label: 'Follow-up suggestions', hint: 'Suggest replies after each turn.', tab: 'chat', group: 'uiChat', order: 1 }),
        def('theme', SettingType.ENUM, 'auto', { enumValues: ['auto', 'light', 'dark'], label: 'Theme', tab: 'appearance', group: 'uiGeneral', order: 1 }),
        def('sandboxes.hostEnabled', SettingType.BOOLEAN, false, { label: 'Host sandboxes for other servers', tab: 'sandboxes', group: 'sandboxes', order: 1 }),
        def('sandboxes.maxSandboxes', SettingType.NUMBER, 4, { label: 'Most sandboxes at once', tab: 'sandboxes', group: 'sandboxes', order: 2, dependsOn: 'sandboxes.hostEnabled' }),
        def('serve.port', SettingType.NUMBER, 4000, { runtime: SettingRuntime.RESTART_REQUIRED, badge: 'restart' }),
        def('defaultModel', SettingType.STRING, null, { nullable: true, label: 'Default model', tab: 'ai', group: 'aiModes', order: 1 }),
    ];
}

/** The value at a dot path, or undefined. */
export function getAtPath(obj: JsonObject, path: string): JsonValue | undefined {
    let cur: JsonValue | undefined = obj;
    for (const part of path.split('.')) {
        if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) {return undefined;}
        cur = (cur as JsonObject)[part];
    }
    return cur;
}

function setAtPath(obj: JsonObject, path: string, v: JsonValue | undefined): void {
    const parts = path.split('.');
    let cur = obj;
    for (const part of parts.slice(0, -1)) {
        const next = cur[part];
        if (next === null || typeof next !== 'object' || Array.isArray(next)) {cur[part] = {};}
        cur = cur[part] as JsonObject;
    }
    const last = parts[parts.length - 1];
    if (v === undefined) {delete cur[last];} else {cur[last] = v;}
}

function check(d: SettingDefinition, json: JsonValue): string | undefined {
    if (json === null) {return d.nullable ? undefined : `${d.key} can't be cleared`;}
    switch (d.type) {
        case SettingType.BOOLEAN: return typeof json === 'boolean' ? undefined : `${d.key} must be a boolean`;
        case SettingType.NUMBER: return typeof json === 'number' ? undefined : `${d.key} must be a number`;
        case SettingType.STRING: return typeof json === 'string' ? undefined : `${d.key} must be a string`;
        case SettingType.ENUM: return typeof json === 'string' && d.enumValues.includes(json) ? undefined : `${d.key} must be one of ${d.enumValues.join(', ')}`;
        default: return undefined;
    }
}

const toValues = (entries: [string, JsonValue | undefined][]): Record<string, Value> =>
    Object.fromEntries(entries.filter((e): e is [string, JsonValue] => e[1] !== undefined).map(([k, v]) => [k, value(v)]));

/**
 * Settings at every scope, kept in memory. SERVER keys are the definitions'
 * dot keys, stored in one nested config object; the other scopes are flat
 * preference objects.
 */
export function createMockSettingService(definitions: SettingDefinition[], repoIds?: () => string[]): ServiceImpl<typeof SettingService> {
    const byKey = new Map(definitions.map(d => [d.key, d]));
    const config: JsonObject = {};
    for (const d of definitions) {setAtPath(config, d.key, toJson(ValueSchema, d.defaultValue ?? value(null)));}
    setAtPath(config, 'theme', 'dark');
    const fileKeys = new Set<string>(['theme']);
    const prefs = new Map<string, JsonObject>();
    let revision = 1n;

    const prefsKey = (scope: SettingScope | undefined): string => {
        switch (scope?.kind) {
            case SettingScopeKind.USER: return 'user';
            case SettingScopeKind.WORKSPACE:
            case SettingScopeKind.PROJECT:
                if (!scope.id) {throw new ConnectError('scope.id is required', Code.InvalidArgument);}
                return `${scope.kind}:${scope.id}`;
            case SettingScopeKind.CHAT: throw new ConnectError('no chat-scoped settings yet', Code.Unimplemented);
            default: throw new ConnectError('scope.kind is required', Code.InvalidArgument);
        }
    };
    const serverAnswer = (keys: string[]) => ({
        values: toValues(keys.length ? keys.map(k => [k, getAtPath(config, k)]) : Object.entries(config)),
        defaults: Object.fromEntries(definitions.map(d => [d.key, clone(ValueSchema, d.defaultValue ?? value(null))])),
        sources: Object.fromEntries(definitions.map(d => [d.key, fileKeys.has(d.key) ? SettingSource.FILE : SettingSource.DEFAULT])),
        revision,
    });

    return {
        ...createMockAccounts(),
        ...createMockIntegrations(repoIds),
        listSettingDefinitions: (req) => ({
            definitions: definitions
                .filter(d => !req.scope || d.scopes.includes(req.scope))
                .filter(d => !req.tab || d.tab === req.tab)
                .map(d => clone(SettingDefinitionSchema, d)),
        }),
        getSettings: (req) => {
            if (req.scope?.kind === SettingScopeKind.SERVER) {return serverAnswer(req.keys);}
            const obj = prefs.get(prefsKey(req.scope)) ?? {};
            return { values: toValues(req.keys.length ? req.keys.map(k => [k, obj[k]]) : Object.entries(obj)), defaults: {}, sources: {}, revision: 0n };
        },
        updateSettings: (req) => {
            const entries = Object.entries(req.values).map(([k, v]) => [k, toJson(ValueSchema, v)] as [string, JsonValue]);
            if (entries.length === 0 && req.removeKeys.length === 0) {throw new ConnectError('no settings given', Code.InvalidArgument);}
            if (req.scope?.kind === SettingScopeKind.SERVER) {
                const writes: [string, JsonValue][] = [...entries, ...req.removeKeys.map(k => [k, null] as [string, JsonValue])];
                const errors = writes.flatMap(([k, v]) => {
                    const d = byKey.get(k);
                    if (!d) {return [`${k} is not an editable setting`];}
                    const err = check(d, v);
                    return err ? [err] : [];
                });
                if (errors.length) {throw new ConnectError(errors.join('; '), Code.InvalidArgument);}
                for (const [k, v] of writes) {
                    const d = byKey.get(k)!;
                    setAtPath(config, k, v === null ? toJson(ValueSchema, d.defaultValue ?? value(null)) : v);
                    if (v === null) {fileKeys.delete(k);} else {fileKeys.add(k);}
                }
                revision += 1n;
                return { ...serverAnswer([]), restartRequired: writes.some(([k]) => byKey.get(k)!.runtime === SettingRuntime.RESTART_REQUIRED) };
            }
            const key = prefsKey(req.scope);
            const obj: JsonObject = { ...(prefs.get(key) ?? {}) };
            for (const [k, v] of entries) {obj[k] = v;}
            for (const k of req.removeKeys) {delete obj[k];}
            prefs.set(key, obj);
            return { values: toValues(Object.entries(obj)), defaults: {}, sources: {}, revision: 0n, restartRequired: false };
        },
    };
}
