/**
 * End to end: a real execution server serves the chat tools at /mcp once
 * `features.mcpServer` is switched on through the admin API, with no restart.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createExecutionServer } from '../../../src/server/index';

type Server = Awaited<ReturnType<typeof createExecutionServer>>;

describe('CoC MCP server (end to end)', () => {
    let server: Server | undefined;
    let dataDir: string;
    let configPath: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-mcp-e2e-'));
        configPath = path.join(dataDir, 'config.yaml');
    });

    afterEach(async () => {
        await server?.close();
        server = undefined;
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    async function start(mcp?: boolean): Promise<string> {
        server = await createExecutionServer({ port: 0, host: '127.0.0.1', store: new SqliteProcessStore({ dbPath: ':memory:' }), dataDir, configPath, mcp });
        const base = `http://127.0.0.1:${server.port}`;
        // list_workspaces lists registered repos (ProjectService.ListRepos).
        const repo = await fetch(`${base}/rpc/coc.v1.ProjectService/CreateRepo`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'repo', rootPath: dataDir }),
        });
        expect(repo.status).toBe(200);
        return base;
    }

    async function listWorkspaces(base: string): Promise<unknown> {
        const client = new Client({ name: 'e2e', version: '1.0.0' });
        await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
        try {
            const result = await client.callTool({ name: 'list_workspaces', arguments: {} }) as { content: Array<{ text: string }>; isError?: boolean };
            expect(result.isError).not.toBe(true);
            return JSON.parse(result.content[0].text).workspaces;
        } finally {
            await client.close();
        }
    }

    /** SettingService.UpdateSettings at SERVER scope, in Connect JSON. */
    function turnMcpServerOff(base: string): Promise<Response> {
        return fetch(`${base}/rpc/coc.v1.SettingService/UpdateSettings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values: { 'features.mcpServer': false } }),
        });
    }

    it('is on by default and turns off live through the admin setting', async () => {
        const base = await start();
        expect(await listWorkspaces(base)).toEqual(expect.arrayContaining([expect.objectContaining({ id: expect.any(String) })]));

        const put = await turnMcpServerOff(base);
        expect(put.status).toBe(200);
        expect((await put.json()).values.features.mcpServer).toBe(false);

        const off = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        expect(off.status).toBe(404);
    });

    it('serves when started with --mcp even with the saved setting off', async () => {
        const base = await start(true);
        const put = await turnMcpServerOff(base);
        expect(put.status).toBe(200);
        expect(await listWorkspaces(base)).toEqual(expect.arrayContaining([expect.objectContaining({ id: expect.any(String) })]));
    });
});
