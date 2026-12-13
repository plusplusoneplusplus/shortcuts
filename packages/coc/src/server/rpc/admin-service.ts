import { create, fromJson, toJson, type JsonObject, type JsonValue } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate, ValueSchema } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    AdminService, LogEntrySchema, LogLevel, SettingRuntime, SettingSchema, SettingSource, SettingType, type LogEntry, type Setting,
} from '@plusplusoneplusplus/coc-api';
import { ADMIN_SETTING_DEFINITIONS, getConfigValueAtPath, type AdminSettingDefinition } from '@plusplusoneplusplus/coc-client';
import { loopbackJson } from './loopback';

export interface AdminServiceDeps {
    /** This server's own REST base URL; every call goes through its admin and log routes. */
    getLocalBaseUrl: () => string;
}

interface AdminConfigJson {
    resolved?: Record<string, unknown>;
    sources?: Record<string, string>;
    defaults?: Record<string, unknown>;
    revision?: number;
    effects?: { field: string; requiresRestart: boolean }[];
}

interface LogEntryJson { ts: string; level: string | number; component?: string; sessionId?: string; msg?: string; [key: string]: unknown }

const SOURCE: Record<string, SettingSource> = { default: SettingSource.DEFAULT, file: SettingSource.FILE, runtime: SettingSource.RUNTIME };
const RUNTIME: Record<string, SettingRuntime> = {
    live: SettingRuntime.LIVE, reloadable: SettingRuntime.RELOADABLE, restartRequired: SettingRuntime.RESTART_REQUIRED,
};
const TYPE: Record<string, SettingType> = {
    boolean: SettingType.BOOLEAN, string: SettingType.STRING, number: SettingType.NUMBER, enum: SettingType.ENUM, custom: SettingType.OTHER,
};
const LEVEL_NAMES = ['', 'trace', 'debug', 'info', 'warn', 'error', 'fatal'];
const PINO_LEVELS: Record<number, LogLevel> = {
    10: LogLevel.TRACE, 20: LogLevel.DEBUG, 30: LogLevel.INFO, 40: LogLevel.WARN, 50: LogLevel.ERROR, 60: LogLevel.FATAL,
};

/** JSON for a config value; undefined (absent) becomes null. */
function json(value: unknown): JsonValue {
    return value === undefined ? null : JSON.parse(JSON.stringify(value)) as JsonValue;
}

export function toSetting(def: AdminSettingDefinition, config: AdminConfigJson): Setting {
    const spec = def.value;
    const ui = def.ui;
    const fallback = config.defaults ? getConfigValueAtPath(config.defaults, def.key) : def.default;
    return create(SettingSchema, {
        key: def.key,
        value: fromJson(ValueSchema, json(getConfigValueAtPath(config.resolved ?? {}, def.key))),
        defaultValue: fromJson(ValueSchema, json(fallback)),
        source: SOURCE[config.sources?.[def.key] ?? 'default'] ?? SettingSource.UNSPECIFIED,
        runtime: RUNTIME[def.runtime] ?? SettingRuntime.UNSPECIFIED,
        type: TYPE[spec.kind] ?? SettingType.OTHER,
        enumValues: spec.kind === 'enum' ? [...spec.values] : [],
        nullable: 'nullable' in spec && spec.nullable === true,
        label: ui?.label ?? '', hint: ui?.hint ?? '', tab: ui ? ui.tab ?? 'features' : '', group: ui?.group ?? '',
        order: ui?.order ?? 0, badge: ui?.badge ?? '', dependsOn: ui?.dependsOn ?? '',
    });
}

export function toLogEntry(e: LogEntryJson): LogEntry {
    const { ts, level, component, sessionId, msg, ...rest } = e;
    const ms = Date.parse(ts);
    return create(LogEntrySchema, {
        time: Number.isFinite(ms) ? timestampFromDate(new Date(ms)) : undefined,
        level: typeof level === 'number' ? PINO_LEVELS[level] ?? LogLevel.UNSPECIFIED : Math.max(0, LEVEL_NAMES.indexOf(level)) as LogLevel,
        component: component ?? '', sessionId: sessionId ?? '', message: msg ?? '',
        fields: json(rest) as JsonObject,
    });
}

export function createAdminService(deps: AdminServiceDeps): ServiceImpl<typeof AdminService> {
    const call = <T>(pathname: string, method = 'GET', body?: unknown) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname, method, body);
    const definitions = new Map(ADMIN_SETTING_DEFINITIONS.map(d => [d.key, d]));

    return {
        async listSettings(req) {
            const config = await call<AdminConfigJson>('/api/admin/config');
            const settings = ADMIN_SETTING_DEFINITIONS.map(d => toSetting(d, config)).filter(s => !req.tab || s.tab === req.tab);
            return { settings, revision: BigInt(config.revision ?? 0) };
        },

        async updateSettings(req) {
            const keys = Object.keys(req.values);
            if (keys.length === 0) {throw new ConnectError('no settings given', Code.InvalidArgument);}
            const unknown = keys.filter(k => !definitions.has(k));
            if (unknown.length) {throw new ConnectError(`not editable settings: ${unknown.join(', ')}`, Code.InvalidArgument);}
            const body = Object.fromEntries(keys.map(k => [k, toJson(ValueSchema, req.values[k])]));
            const config = await call<AdminConfigJson>('/api/admin/config', 'PUT', body);
            return {
                settings: keys.map(k => toSetting(definitions.get(k)!, config)),
                revision: BigInt(config.revision ?? 0),
                restartRequired: (config.effects ?? []).some(e => e.requiresRestart),
            };
        },

        async listLogs(req) {
            const q = new URLSearchParams();
            if (req.minLevel) {q.set('level', LEVEL_NAMES[req.minLevel] ?? '');}
            if (req.component) {q.set('component', req.component);}
            if (req.sessionId) {q.set('sessionId', req.sessionId);}
            if (req.query) {q.set('search', req.query);}
            if (req.before) {q.set('before', timestampDate(req.before).toISOString());}
            if (req.limit > 0) {q.set('limit', String(Math.min(req.limit, 1000)));}
            const qs = q.toString();
            const { entries } = await call<{ entries: LogEntryJson[] }>(`/api/logs/history${qs ? `?${qs}` : ''}`);
            return { entries: entries.map(toLogEntry) };
        },

        async restartServer() {
            await call('/api/admin/restart', 'POST');
            return {};
        },
    };
}

export function registerAdminService(router: ConnectRouter, deps: AdminServiceDeps): void {
    router.service(AdminService, createAdminService(deps));
}
