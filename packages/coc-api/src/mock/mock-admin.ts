import { clone, create, fromJson, toJson, type JsonValue, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate, ValueSchema } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    AdminService, LogEntrySchema, LogLevel, SettingRuntime, SettingSchema, SettingSource, SettingType, type LogEntry, type Setting,
} from '../gen/coc/v1/admin_pb';

const value = (json: JsonValue) => fromJson(ValueSchema, json);

export function defaultMockSettings(): Setting[] {
    const setting = (key: string, type: SettingType, current: JsonValue, fallback: JsonValue, extra: MessageInitShape<typeof SettingSchema> = {}) => create(SettingSchema, {
        key, type, value: value(current), defaultValue: value(fallback),
        source: JSON.stringify(current) === JSON.stringify(fallback) ? SettingSource.DEFAULT : SettingSource.FILE,
        runtime: SettingRuntime.LIVE, ...extra,
    });
    return [
        setting('chat.followUpSuggestions', SettingType.BOOLEAN, true, true, { label: 'Follow-up suggestions', hint: 'Suggest replies after each turn.', tab: 'chat', group: 'uiChat', order: 1 }),
        setting('theme', SettingType.ENUM, 'dark', 'auto', { enumValues: ['auto', 'light', 'dark'], label: 'Theme', tab: 'appearance', group: 'uiGeneral', order: 1 }),
        setting('sandboxes.hostEnabled', SettingType.BOOLEAN, false, false, { label: 'Host sandboxes for other servers', tab: 'sandboxes', group: 'sandboxes', order: 1 }),
        setting('sandboxes.maxSandboxes', SettingType.NUMBER, 4, 4, { label: 'Most sandboxes at once', tab: 'sandboxes', group: 'sandboxes', order: 2, dependsOn: 'sandboxes.hostEnabled' }),
        setting('serve.port', SettingType.NUMBER, 4000, 4000, { runtime: SettingRuntime.RESTART_REQUIRED, badge: 'restart' }),
        setting('defaultModel', SettingType.STRING, null, null, { nullable: true, label: 'Default model', tab: 'ai', group: 'aiModes', order: 1 }),
    ];
}

export function defaultMockLogs(): LogEntry[] {
    const start = Date.parse('2026-12-13T06:00:00.000Z');
    const levels = [LogLevel.INFO, LogLevel.DEBUG, LogLevel.WARN, LogLevel.INFO, LogLevel.ERROR];
    const components = ['http', 'queue', 'ai-service', 'http', 'queue'];
    return levels.map((level, i) => create(LogEntrySchema, {
        time: timestampFromDate(new Date(start + i * 1000)), level, component: components[i],
        message: `mock log line ${i + 1}`, fields: { line: i + 1 },
    })).reverse();
}

function check(s: Setting, json: JsonValue): string | undefined {
    if (json === null) {return s.nullable ? undefined : `${s.key} can't be cleared`;}
    switch (s.type) {
        case SettingType.BOOLEAN: return typeof json === 'boolean' ? undefined : `${s.key} must be a boolean`;
        case SettingType.NUMBER: return typeof json === 'number' ? undefined : `${s.key} must be a number`;
        case SettingType.STRING: return typeof json === 'string' ? undefined : `${s.key} must be a string`;
        case SettingType.ENUM: return typeof json === 'string' && s.enumValues.includes(json) ? undefined : `${s.key} must be one of ${s.enumValues.join(', ')}`;
        default: return undefined;
    }
}

export function createMockAdminService(settings: Setting[], logs: LogEntry[]): ServiceImpl<typeof AdminService> {
    let revision = 1n;
    return {
        listSettings: (req) => ({
            settings: settings.filter(s => !req.tab || s.tab === req.tab).map(s => clone(SettingSchema, s)),
            revision,
        }),
        updateSettings: (req) => {
            const entries = Object.entries(req.values);
            if (entries.length === 0) {throw new ConnectError('no settings given', Code.InvalidArgument);}
            const errors: string[] = [];
            const targets = entries.map(([key, v]) => {
                const s = settings.find(x => x.key === key);
                if (!s) {errors.push(`${key} is not an editable setting`); return undefined;}
                const err = check(s, toJson(ValueSchema, v));
                if (err) {errors.push(err);}
                return { s, v };
            });
            if (errors.length) {throw new ConnectError(errors.join('; '), Code.InvalidArgument);}
            for (const t of targets) {
                const { s, v } = t!;
                const cleared = toJson(ValueSchema, v) === null;
                s.value = clone(ValueSchema, cleared ? s.defaultValue ?? v : v);
                s.source = cleared ? SettingSource.DEFAULT : SettingSource.FILE;
            }
            revision += 1n;
            return {
                settings: targets.map(t => clone(SettingSchema, t!.s)),
                revision,
                restartRequired: targets.some(t => t!.s.runtime === SettingRuntime.RESTART_REQUIRED),
            };
        },
        listLogs: (req) => {
            const query = req.query.toLowerCase();
            const before = req.before ? timestampDate(req.before).getTime() : Infinity;
            const limit = Math.min(req.limit || 200, 1000);
            return {
                entries: logs.filter(e =>
                    e.level >= (req.minLevel || LogLevel.TRACE)
                    && (!req.component || e.component === req.component)
                    && (!req.sessionId || e.sessionId === req.sessionId)
                    && (!query || `${e.message} ${e.component} ${e.sessionId}`.toLowerCase().includes(query))
                    && (!e.time || timestampDate(e.time).getTime() < before),
                ).slice(0, limit).map(e => clone(LogEntrySchema, e)),
            };
        },
        restartServer: () => ({}),
    };
}
