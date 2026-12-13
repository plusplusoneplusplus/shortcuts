import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { SkillService, SkillSource, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerSkillService } from '../../src/server/rpc/skill-service';

/** Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
type Routes = Record<string, { status?: number; json: unknown }>;

describe('Connect RPC: SkillService', () => {
    let routes: Routes;
    let requests: { method: string; url: string; body: unknown }[];
    let restServer: http.Server;
    let rpcServer: http.Server;
    let baseUrl: string;

    beforeEach(async () => {
        routes = {};
        requests = [];
        restServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', c => { body += c; });
            req.on('end', () => {
                requests.push({ method: req.method ?? '', url: req.url ?? '', body: body ? JSON.parse(body) : undefined });
                const hit = routes[`${req.method} ${req.url}`];
                const text = typeof hit?.json === 'string';
                res.writeHead(hit?.status ?? (hit ? 200 : 404), { 'content-type': text ? 'text/plain' : 'application/json' });
                res.end(text ? hit!.json as string : JSON.stringify(hit ? hit.json : { error: 'Workspace not found' }));
            });
        });
        await new Promise<void>(resolve => restServer.listen(0, '127.0.0.1', resolve));
        const restUrl = `http://127.0.0.1:${(restServer.address() as AddressInfo).port}`;
        const handleRpc = createRpcHandler(router => registerSkillService(router, { getLocalBaseUrl: () => restUrl }));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        for (const server of [rpcServer, restServer]) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    const client = () => createCocClient(SkillService, createCocTransport({ baseUrl }));

    const config = (globalOff: string[], repoOff: string[]) => {
        routes['GET /api/skills/config'] = { json: { globalDisabledSkills: globalOff, globalSkillsDir: '/x' } };
        routes['GET /api/workspaces/ws1/skills-config'] = { json: { disabledSkills: repoOff, extraSkillFolders: [] } };
    };

    it('lists a repo\'s skills with sources and what is turned off', async () => {
        config(['draft'], ['impl']);
        routes['GET /api/workspaces/ws1/skills'] = { json: { skills: [
            { name: 'impl', description: 'Implement', source: 'repo', folderLabel: 'repo' },
            { name: 'draft', source: 'global', folderLabel: 'global' },
            { name: 'go', source: 'repo-group-member', folderLabel: 'api-repo' },
            { name: 'ok', source: 'bundled' },
        ] } };
        const { skills } = await client().listSkills({ repoId: 'ws1' });
        expect(skills.map(s => [s.name, s.source, s.sourceLabel, s.enabled])).toEqual([
            ['impl', SkillSource.REPO, 'repo', false], ['draft', SkillSource.GLOBAL, 'global', false],
            ['go', SkillSource.OTHER_REPO, 'api-repo', true], ['ok', SkillSource.BUNDLED, 'bundled', true],
        ]);
    });

    it('reads one skill with its body, globally and in a repo', async () => {
        config([], []);
        routes['GET /api/skills/draft'] = { json: { skill: { name: 'draft', promptBody: '# Draft', references: ['r.md'] } } };
        routes['GET /api/workspaces/ws1/skills/impl'] = { json: { skill: { name: 'impl', source: 'repo', promptBody: '# Impl', scripts: ['run.sh'] } } };
        expect((await client().getSkill({ repoId: '', name: 'draft' })).skill).toMatchObject({ body: '# Draft', references: ['r.md'], enabled: true });
        expect((await client().getSkill({ repoId: 'ws1', name: 'impl' })).skill).toMatchObject({ body: '# Impl', scripts: ['run.sh'] });
        await expect(client().getSkill({ repoId: 'ws1', name: '../x' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().getSkill({ repoId: 'ws1', name: 'nope' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('turns skills off and on for a repo and everywhere, and deletes', async () => {
        config(['a'], ['b']);
        routes['PUT /api/skills/config'] = { json: {} };
        routes['PUT /api/workspaces/ws1/skills-config'] = { json: {} };
        routes['DELETE /api/workspaces/ws1/skills/b'] = { json: { success: true } };
        await client().setSkillEnabled({ repoId: 'ws1', name: 'c', enabled: false });
        await client().setSkillEnabled({ repoId: '', name: 'a', enabled: true });
        await client().deleteSkill({ repoId: 'ws1', name: 'b' });
        expect(requests.filter(r => r.method !== 'GET').map(r => [r.method, r.url, r.body])).toEqual([
            ['PUT', '/api/workspaces/ws1/skills-config', { disabledSkills: ['b', 'c'] }],
            ['PUT', '/api/skills/config', { globalDisabledSkills: [] }],
            ['DELETE', '/api/workspaces/ws1/skills/b', undefined],
        ]);
    });
});
