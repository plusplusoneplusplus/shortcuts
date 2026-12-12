import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createRouter } from '../../../src/server/shared/router';
import { registerPluginRoutes } from '../../../src/server/plugins/plugin-routes';
import { PluginService } from '../../../src/server/plugins/plugin-service';
import type { Route } from '../../../src/server/types';
import { fakeGitHub, sha } from './fake-github';

describe('plugin routes', () => {
    let dataDir: string;
    let server: http.Server;
    let base: string;
    let enabled: boolean;

    beforeEach(async () => {
        enabled = true;
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-plugin-routes-'));
        const github = fakeGitHub({
            'acme/market': {
                token: 't',
                refs: { main: sha(1) },
                commits: { [sha(1)]: {
                    '.claude-plugin/marketplace.json': JSON.stringify({ name: 'team', owner: { name: 'x' }, plugins: [{ name: 'p', source: './p' }] }),
                    'p/.claude-plugin/plugin.json': JSON.stringify({ name: 'p', version: '1.0.0' }),
                    'p/skills/s/SKILL.md': 'x',
                } },
            },
        });
        const service = new PluginService(dataDir, { tokenFor: async url => url.endsWith('/acme/market') ? { token: 't', login: 'me' } : {}, fetch: github.fetch });
        const routes: Route[] = [];
        registerPluginRoutes(routes, { dataDir, isEnabled: () => enabled, service });
        server = http.createServer(createRouter({ routes, spaHtml: '' }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const call = async (method: string, pathname: string, body?: unknown) => {
        const res = await fetch(`${base}${pathname}`, {
            method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: await res.json().catch(() => null) };
    };

    it('is hidden while plugins.enabled is off', async () => {
        enabled = false;
        expect((await call('GET', '/api/plugins')).status).toBe(404);
        expect((await call('POST', '/api/plugins/install', { spec: 'p@team' })).status).toBe(404);
    });

    it('adds a marketplace, installs, toggles and removes a plugin', async () => {
        expect((await call('GET', '/api/plugins')).body).toEqual({
            plugins: [], marketplaces: [], enablement: { global: {}, projects: {}, chats: {} }, settings: { autoUpdate: false },
        });
        expect((await call('POST', '/api/plugins/marketplaces', {})).status).toBe(400);
        const added = await call('POST', '/api/plugins/marketplaces', { source: 'acme/market' });
        expect(added).toMatchObject({ status: 201, body: { name: 'team', fetchedWith: 'me' } });
        expect((await call('GET', '/api/plugins/catalog?marketplace=team')).body.plugins).toEqual([expect.objectContaining({ id: 'p@team', installed: false })]);

        expect((await call('POST', '/api/plugins/install', { spec: 'p@team' }))).toMatchObject({ status: 201, body: { id: 'p@team', version: '1.0.0' } });
        expect((await call('POST', '/api/plugins/install', { spec: 'p@team' })).status).toBe(400);
        expect((await call('POST', '/api/plugins/install', { spec: 'x@nowhere' })).status).toBe(404);

        expect((await call('PUT', `/api/plugins/${encodeURIComponent('p@team')}/enabled`, { scope: 'chat', key: 'c1', enabled: false })).status).toBe(200);
        expect((await call('PUT', `/api/plugins/${encodeURIComponent('p@team')}/enabled`, { scope: 'chat', enabled: false })).status).toBe(400);
        expect((await call('PUT', `/api/plugins/${encodeURIComponent('p@team')}/enabled`, { scope: 'everywhere', enabled: true })).status).toBe(400);
        expect((await call('GET', '/api/plugins')).body.enablement.chats).toEqual({ c1: { 'p@team': false } });

        expect((await call('PUT', '/api/plugins/settings', { autoUpdate: true })).body).toEqual({ autoUpdate: true });
        expect((await call('PUT', '/api/plugins/marketplaces/team/auto-update', { autoUpdate: null })).status).toBe(200);
        expect((await call('POST', '/api/plugins/check-updates', {})).body).toEqual({ results: [] });
        expect((await call('POST', `/api/plugins/${encodeURIComponent('p@team')}/update`)).body).toEqual({ result: null });

        expect((await call('DELETE', '/api/plugins/marketplaces/team')).status).toBe(400);
        expect((await call('DELETE', `/api/plugins/${encodeURIComponent('p@team')}?deleteData=1`)).status).toBe(200);
        expect((await call('DELETE', '/api/plugins/marketplaces/team')).status).toBe(200);
        expect((await call('GET', '/api/plugins')).body.plugins).toEqual([]);
    });

    it('reports an unreadable private repo as a 400 with the reason', async () => {
        const res = await call('POST', '/api/plugins/marketplaces', { source: 'acme/secret' });
        expect(res).toMatchObject({ status: 400, body: { error: expect.stringMatching(/No connected account can read acme\/secret/) } });
    });
});
