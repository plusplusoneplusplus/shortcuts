/**
 * ClaudeSDKService with COC_TURN_OWNER_CLAUDE=server: queries go to
 * coc-server through `remoteQuery`, and when coc-server is not there the
 * turn fails, saying so, and the CLI never starts in this process. The
 * in-process query is unchanged. coc's rust-front-claude-turns conformance
 * test runs the same turns through a real coc-server.
 */

import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { configureInternalChannel } from '@plusplusoneplusplus/coc-native';
import { ClaudeSDKService } from '../../../src/agents/claude-sdk-service';
import { query, remoteQuery } from '../../../src/agents/claude-cli/query';

/** A CLI that only leaves a mark when started. */
function markingCli(): { cli: string; mark: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-owner-'));
    const mark = path.join(dir, 'started');
    const cli = path.join(dir, 'claude.cjs');
    fs.writeFileSync(cli, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(mark)}, 'x');\n`);
    fs.chmodSync(cli, 0o755);
    return { cli, mark };
}

function makeService(queryFn: unknown, cli: string): ClaudeSDKService {
    const svc = new ClaudeSDKService();
    const internals = svc as unknown as { queryFn: unknown; availabilityCache: unknown; resolveClaudeExecutablePath: () => string };
    internals.queryFn = queryFn;
    internals.availabilityCache = { available: true };
    internals.resolveClaudeExecutablePath = () => cli;
    return svc;
}

describe('ClaudeSDKService turn owner', () => {
    let svc: ClaudeSDKService | undefined;
    afterEach(async () => { await svc?.cleanup(); svc = undefined; configureInternalChannel(undefined); });

    it('runs the CLI in this process when Node owns the turns', () => {
        // Without the switch `query` is the in-process client.
        expect(query).not.toBe(remoteQuery);
    });

    for (const live of [false, true]) {
        it(`fails a ${live ? 'live' : 'cold'} turn, never starting the CLI here, when coc-server is not there`, async () => {
            const { cli, mark } = markingCli();
            svc = makeService(remoteQuery, cli);
            const result = await svc.sendMessage({
                prompt: 'hello', workingDirectory: os.tmpdir(),
                ...(live ? { keepWarm: true, pinWarm: true, warmKey: 'chat-1' } : {}),
            });
            expect(result.success).toBe(false);
            expect(result.error).toBe('Claude turn could not run in coc-server (COC_TURN_OWNER_CLAUDE=server): coc-server internal channel is not configured (not running behind coc-server)');
            await new Promise(resolve => setTimeout(resolve, 100));
            expect(fs.existsSync(mark)).toBe(false);
        });
    }

    it('fails model discovery the same way, never here', async () => {
        const { cli, mark } = markingCli();
        const handle = remoteQuery({ prompt: (async function* () { /* none */ })(), options: { pathToClaudeCodeExecutable: cli } });
        await expect(handle.supportedModels()).rejects.toThrow('COC_TURN_OWNER_CLAUDE=server');
        await handle.return();
        expect(fs.existsSync(mark)).toBe(false);
    });
});
