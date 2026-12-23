/**
 * The MCP connections of tool scripts held by coc-server
 * (COC_STORE_OWNER_MCP_CLIENT=server) must do what Node's do: the suite of the
 * Node scope runs against a coc-server. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as path from 'path';
import type { MCPServerConfig } from '../../src/agents';
import { FrontMcpScope } from '../../src/server/llm-tools/front-mcp-scope';
import { mcpScriptScopeSuite } from '../server/llm-tools/mcp-script-scope-suite';
import { rustFrontUnavailable, startFrontBesideStandIn, type StandInFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();
const FIXTURE = path.resolve('test/server/llm-tools/fixtures/fake-mcp-server.cjs');

describe.skipIf(why !== undefined)(`Rust front MCP client${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: StandInFront;
    beforeAll(async () => { front = await startFrontBesideStandIn({ COC_STORE_OWNER_MCP_CLIENT: 'server' }); }, 30_000);
    afterAll(() => front.close());

    mcpScriptScopeSuite('the scope', () => front.channel);

    it('fails clearly when coc-server goes away, and takes the servers with it', async () => {
        const own = await startFrontBesideStandIn({ COC_STORE_OWNER_MCP_CLIENT: 'server' });
        const servers = { fake: { command: process.execPath, args: [FIXTURE], tools: ['*'] } as MCPServerConfig };
        const scope = new FrontMcpScope({ servers, connectTimeoutMs: 15_000 }, own.channel);
        const pid = Number(await scope.callTool('fake', 'pid', {}));
        await own.close();
        expect(() => process.kill(pid, 0)).toThrow();
        await expect(scope.callTool('fake', 'pid', {})).rejects.toThrow('coc-server internal channel unreachable');
    }, 60_000);
});
