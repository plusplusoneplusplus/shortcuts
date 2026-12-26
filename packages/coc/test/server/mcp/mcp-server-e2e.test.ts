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
import { COC_ENTRY, rustFrontUnavailable, startRustFront, type RustFront } from '../../conformance/targets';

const why = rustFrontUnavailable();

// The settings are only in coc-server, so both processes run.
describe.skipIf(why !== undefined)(`CoC MCP server (end to end)${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront | undefined;
    let dir: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-mcp-e2e-'));
    });

    afterEach(async () => {
        await front?.close();
        front = undefined;
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }, 60_000);

    async function start(...options: string[]): Promise<string> {
        const entry = path.join(dir, 'entry.cjs');
        fs.writeFileSync(entry, `process.argv.push(...${JSON.stringify(options)});\nrequire(${JSON.stringify(COC_ENTRY)});\n`);
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SETTINGS: 'server', COC_SERVICE_OWNER_SETTING_SERVICE: 'server' }, false, undefined, [], entry);
        return front.url;
    }

    async function toolNames(base: string): Promise<string[]> {
        const client = new Client({ name: 'e2e', version: '1.0.0' });
        await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
        try {
            return (await client.listTools()).tools.map(tool => tool.name);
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
        expect(await toolNames(base)).toContain('list_workspaces');

        const put = await turnMcpServerOff(base);
        expect(put.status).toBe(200);
        expect((await put.json()).values.features.mcpServer).toBe(false);

        const off = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        expect(off.status).toBe(404);
    }, 60_000);

    it('serves when started with --mcp even with the saved setting off', async () => {
        const base = await start('--mcp');
        const put = await turnMcpServerOff(base);
        expect(put.status).toBe(200);
        expect(await toolNames(base)).toContain('list_workspaces');
    }, 60_000);
});
