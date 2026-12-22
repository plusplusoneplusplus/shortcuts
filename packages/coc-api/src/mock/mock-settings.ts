import { clone, fromJson, toJson, type JsonObject, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema, type Value } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { SettingScopeKind, SettingService, SettingSource, type SettingScope } from '../gen/coc/v1/setting_pb';
import { createMockAccounts } from './mock-accounts';
import { createMockIntegrations, type MockSettingKeys } from './mock-integrations';

const value = (json: JsonValue) => fromJson(ValueSchema, json);

/** A SERVER setting the mock knows: its type, default, and whether changing it needs a restart. */
export interface MockSettingDefinition {
    key: string;
    type: 'boolean' | 'number' | 'string' | 'enum';
    defaultValue: Value;
    enumValues?: string[];
    /** Accepts null, which clears it back to the default. */
    nullable?: boolean;
    restartRequired?: boolean;
}

export function defaultMockSettingDefinitions(): MockSettingDefinition[] {
    const def = (key: string, type: MockSettingDefinition['type'], fallback: JsonValue, extra: Partial<MockSettingDefinition> = {}): MockSettingDefinition => ({
        key, type, defaultValue: value(fallback), ...extra,
    });
    return [
        def('chat.followUpSuggestions', 'boolean', true),
        def('theme', 'enum', 'auto', { enumValues: ['auto', 'light', 'dark'] }),
        def('sandboxes.hostEnabled', 'boolean', false),
        def('sandboxes.maxSandboxes', 'number', 4),
        def('serve.port', 'number', 4000, { restartRequired: true }),
        def('defaultModel', 'string', null, { nullable: true }),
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

function check(d: MockSettingDefinition, json: JsonValue): string | undefined {
    if (json === null) {return d.nullable ? undefined : `${d.key} can't be cleared`;}
    switch (d.type) {
        case 'boolean': return typeof json === 'boolean' ? undefined : `${d.key} must be a boolean`;
        case 'number': return typeof json === 'number' ? undefined : `${d.key} must be a number`;
        case 'string': return typeof json === 'string' ? undefined : `${d.key} must be a string`;
        case 'enum': {
            const values = d.enumValues ?? [];
            return typeof json === 'string' && values.includes(json) ? undefined : `${d.key} must be one of ${values.join(', ')}`;
        }
    }
}

const toValues = (entries: [string, JsonValue | undefined][]): Record<string, Value> =>
    Object.fromEntries(entries.filter((e): e is [string, JsonValue] => e[1] !== undefined).map(([k, v]) => [k, value(v)]));

/**
 * Settings at every scope, kept in memory. SERVER keys are the definitions'
 * dot keys, stored in one nested config object; the other scopes are flat
 * preference objects.
 */
export function createMockSettingService(definitions: MockSettingDefinition[], repoIds?: () => string[]): ServiceImpl<typeof SettingService> {
    const byKey = new Map(definitions.map(d => [d.key, d]));
    const config: JsonObject = {};
    for (const d of definitions) {setAtPath(config, d.key, toJson(ValueSchema, d.defaultValue));}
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
        defaults: Object.fromEntries(definitions.map(d => [d.key, clone(ValueSchema, d.defaultValue)])),
        sources: Object.fromEntries(definitions.map(d => [d.key, fileKeys.has(d.key) ? SettingSource.FILE : SettingSource.DEFAULT])),
        revision,
    });

    const accounts = createMockAccounts();
    const typedSets: MockSettingKeys[] = [accounts.keys, createMockIntegrations(repoIds)];
    const typedFor = (scope: SettingScope | undefined, key: string) => typedSets.find(t => t.has(scope, key));
    const checkScope = (scope: SettingScope | undefined) => {
        if (scope?.kind !== SettingScopeKind.SERVER && !scope?.id) {throw new ConnectError('scope.id is required', Code.InvalidArgument);}
        return scope;
    };
    const readTyped = (scope: SettingScope | undefined, keys: string[]) =>
        toValues(keys.map(k => [k, typedFor(scope, k)!.read(checkScope(scope), k)]));

    const readStored = (scope: SettingScope | undefined, keys: string[]) => {
        if (scope?.kind === SettingScopeKind.SERVER) {return serverAnswer(keys);}
        const obj = prefs.get(prefsKey(scope)) ?? {};
        return { values: toValues(keys.length ? keys.map(k => [k, obj[k]]) : Object.entries(obj)), defaults: {}, sources: {}, revision: 0n };
    };

    return {
        ...accounts.rpcs,
        checkClaudeProxy: ({ baseUrl }) => {
            if (!baseUrl) {throw new ConnectError('Enter the proxy address first.', Code.InvalidArgument);}
            return {};
        },
        getSettings: (req) => {
            const typed = req.keys.filter(k => typedFor(req.scope, k));
            const stored = req.keys.filter(k => !typedFor(req.scope, k));
            const answer = readStored(req.scope, stored);
            if (typed.length === 0) {return answer;}
            return { ...answer, values: { ...(stored.length ? answer.values : {}), ...readTyped(req.scope, typed) } };
        },
        updateSettings: (req) => {
            const all = Object.entries(req.values).map(([k, v]) => [k, toJson(ValueSchema, v)] as [string, JsonValue]);
            if (all.length === 0 && req.removeKeys.length === 0) {throw new ConnectError('no settings given', Code.InvalidArgument);}
            const typed: [string, JsonValue | undefined][] = [
                ...all.filter(([k]) => typedFor(req.scope, k)),
                ...req.removeKeys.filter(k => typedFor(req.scope, k)).map(k => [k, undefined] as [string, undefined]),
            ];
            for (const [k, v] of typed) {typedFor(req.scope, k)!.write(checkScope(req.scope), k, v);}
            const entries = all.filter(([k]) => !typedFor(req.scope, k));
            const removeKeys = req.removeKeys.filter(k => !typedFor(req.scope, k));
            const answer = entries.length || removeKeys.length || typed.length === 0
                ? updateStored(req.scope, entries, removeKeys)
                : { ...readStored(req.scope, []), restartRequired: false };
            return { ...answer, values: { ...answer.values, ...readTyped(req.scope, [...new Set(typed.map(([k]) => k))]) } };
        },
    };

    function updateStored(scope: SettingScope | undefined, entries: [string, JsonValue][], removeKeys: string[]) {
        const req = { scope, removeKeys };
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
                setAtPath(config, k, v === null ? toJson(ValueSchema, d.defaultValue) : v);
                if (v === null) {fileKeys.delete(k);} else {fileKeys.add(k);}
            }
            revision += 1n;
            return { ...serverAnswer([]), restartRequired: writes.some(([k]) => byKey.get(k)!.restartRequired === true) };
        }
        const key = prefsKey(req.scope);
        const obj: JsonObject = { ...(prefs.get(key) ?? {}) };
        for (const [k, v] of entries) {obj[k] = v;}
        for (const k of req.removeKeys) {delete obj[k];}
        prefs.set(key, obj);
        return { values: toValues(Object.entries(obj)), defaults: {}, sources: {}, revision: 0n, restartRequired: false };
    }
}
