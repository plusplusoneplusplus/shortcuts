/**
 * Local stub routes for surfaces the container does not run itself.
 *
 * The container has no local queue or notifications — those come from agents via
 * the proxy — so these endpoints return empty shapes. User preferences
 * (SettingService at USER scope) are persisted as JSON in the container data dir.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ResolvedContainerConfig } from '../../config';
import { type RouteTable, sendJson, readBody } from '../http-util';

export function installStubRoutes(table: RouteTable, config: ResolvedContainerConfig): void {
    // Queue stub (container has no local queue — per-agent queues via proxy)
    table.on('GET', '/api/queue', ({ res }) => {
        sendJson(res, { tasks: [], stats: { pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0 } });
    });

    // Queue repos stub
    table.on('GET', '/api/queue/repos', ({ res }) => {
        sendJson(res, { repos: [] });
    });

    // User preferences — the dashboard's SettingService calls at USER scope,
    // answered in Connect JSON and persisted as JSON in the container data dir.
    // Other scopes belong to agents (reached through the agent proxy).
    const prefsPath = path.join(config.serve.dataDir, 'preferences.json');
    const readPrefs = (): Record<string, unknown> => {
        try { return JSON.parse(fs.readFileSync(prefsPath, 'utf8')); } catch { return {}; }
    };
    const isUserScope = (body: any) => body?.scope?.kind === 'SETTING_SCOPE_KIND_USER';
    const unimplemented = (res: Parameters<typeof sendJson>[0]) =>
        sendJson(res, { code: 'unimplemented', message: 'The container only serves user settings' }, 501);
    table.on('POST', '/rpc/coc.v1.SettingService/GetSettings', async ({ req, res }) => {
        const body = await readBody(req) as any;
        if (!isUserScope(body)) { unimplemented(res); return; }
        const prefs = readPrefs();
        const keys: string[] = Array.isArray(body.keys) ? body.keys : [];
        sendJson(res, { values: keys.length ? Object.fromEntries(keys.filter(k => k in prefs).map(k => [k, prefs[k]])) : prefs });
    });
    table.on('POST', '/rpc/coc.v1.SettingService/UpdateSettings', async ({ req, res }) => {
        const body = await readBody(req) as any;
        if (!isUserScope(body)) { unimplemented(res); return; }
        const merged: Record<string, unknown> = { ...readPrefs(), ...(body.values ?? {}) };
        for (const key of Array.isArray(body.removeKeys) ? body.removeKeys : []) { delete merged[key]; }
        fs.writeFileSync(prefsPath, JSON.stringify(merged, null, 2));
        sendJson(res, { values: merged });
    });

    // Notifications stub
    table.on('GET', '/api/notifications', ({ res }) => {
        sendJson(res, { notifications: [] });
    });
}
