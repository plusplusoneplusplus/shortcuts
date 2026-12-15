import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { Code, ConnectError } from '@connectrpc/connect';
import { SettingService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerSettingService } from '../../../src/server/rpc/setting-service';

describe('SettingService repo instructions and integration credentials', () => {
    let dataDir: string;
    let repoRoot: string;
    let server: http.Server;
    let client: ReturnType<typeof createCocClient<typeof SettingService>>;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-settings-rpc-'));
        repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-settings-repo-'));
        const store = { getWorkspaces: async () => [{ id: 'repo/a', name: 'a', rootPath: repoRoot }] };
        const handle = createRpcHandler(router => registerSettingService(router, {
            dataDir, store: store as never,
            runtimeConfig: { getSnapshot: () => ({}), updateConfig: async () => ({}), defaults: {} } as never,
        }));
        server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        client = createCocClient(SettingService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
    });

    afterEach(async () => {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    const code = (p: Promise<unknown>) => p.then(() => Code.Ok, e => ConnectError.from(e).code);
    const file = (name: string) => path.join(repoRoot, '.github', 'coc', name);

    it('reads, writes and deletes the instruction files per mode', async () => {
        const empty = (await client.getRepoInstructions({ repoId: 'repo/a' })).instructions;
        expect([empty?.base, empty?.ask, empty?.autopilot]).toEqual([undefined, undefined, undefined]);

        const written = await client.updateRepoInstructions({
            repoId: 'repo/a', instructions: { base: 'Be brief.', ask: '' }, updateMask: { paths: ['base', 'ask'] },
        });
        expect(written.instructions).toMatchObject({ base: 'Be brief.', ask: '' });
        expect(written.instructions?.autopilot).toBeUndefined();
        expect(fs.readFileSync(file('instructions.md'), 'utf-8')).toBe('Be brief.');
        expect(fs.readFileSync(file('instructions-ask.md'), 'utf-8')).toBe('');

        // A masked mode left unset deletes its file; unmasked modes stay.
        const deleted = await client.updateRepoInstructions({ repoId: 'repo/a', instructions: {}, updateMask: { paths: ['ask'] } });
        expect(deleted.instructions).toMatchObject({ base: 'Be brief.' });
        expect(deleted.instructions?.ask).toBeUndefined();
        expect(fs.existsSync(file('instructions-ask.md'))).toBe(false);
        // Deleting a missing file is not an error.
        await client.updateRepoInstructions({ repoId: 'repo/a', updateMask: { paths: ['autopilot'] } });
    });

    it('rejects unknown repos and bad masks', async () => {
        expect(await code(client.getRepoInstructions({ repoId: 'nope' }))).toBe(Code.NotFound);
        expect(await code(client.getRepoInstructions({ repoId: '' }))).toBe(Code.InvalidArgument);
        expect(await code(client.updateRepoInstructions({ repoId: 'repo/a', updateMask: { paths: [] } }))).toBe(Code.InvalidArgument);
        expect(await code(client.updateRepoInstructions({ repoId: 'repo/a', updateMask: { paths: ['plan'] } }))).toBe(Code.InvalidArgument);
    });

    it('saves integration credentials without reading secrets back', async () => {
        expect((await client.getIntegrationCredentials({})).credentials).toMatchObject({ adoOrgUrl: '', hasTavilyApiKey: false });
        const saved = await client.updateIntegrationCredentials({ updateMask: { paths: ['tavily_api_key'] }, tavilyApiKey: 'tvly-secret' });
        expect(saved.credentials).toMatchObject({ adoOrgUrl: '', hasTavilyApiKey: true });
        const ado = await client.updateIntegrationCredentials({ updateMask: { paths: ['ado_org_url'] }, adoOrgUrl: ' https://dev.azure.com/org ' });
        expect(ado.credentials).toMatchObject({ adoOrgUrl: 'https://dev.azure.com/org', hasTavilyApiKey: true });
        expect(JSON.stringify(await client.getIntegrationCredentials({}))).not.toContain('tvly-secret');
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'providers.json'), 'utf-8')).providers).toEqual({
            tavily: { apiKey: 'tvly-secret' }, ado: { orgUrl: 'https://dev.azure.com/org' },
        });
        expect(await code(client.updateIntegrationCredentials({ updateMask: { paths: ['ado_org_url'] }, adoOrgUrl: ' ' }))).toBe(Code.InvalidArgument);
        expect(await code(client.updateIntegrationCredentials({ updateMask: { paths: ['github_token'] } }))).toBe(Code.InvalidArgument);
        expect(await code(client.updateIntegrationCredentials({}))).toBe(Code.InvalidArgument);
    });
});
