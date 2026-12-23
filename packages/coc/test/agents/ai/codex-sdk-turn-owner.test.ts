/**
 * CodexSDKService with COC_TURN_OWNER_CODEX=server: turns go to coc-server
 * through a RemoteCodexClient, and when coc-server is not there the turn
 * fails, saying so, and nothing runs in this process. With the switch off the
 * in-process client runs it. coc's rust-front-codex-turns conformance test
 * runs the same turns through a real coc-server.
 */

import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexAppServerClient, configureInternalChannel, RemoteCodexClient } from '@plusplusoneplusplus/coc-native';
import { CodexSDKService } from '../../../src/agents/codex-sdk-service';

const FAKE = path.resolve(__dirname, '../../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');

function makeService(owner: 'node' | 'server', log: string): { svc: CodexSDKService; shared: unknown } {
    const svc = new CodexSDKService();
    const internals = svc as unknown as {
        readTurnOwner: () => string; resolveCodexSpawn: () => unknown; codexCtor: unknown; sdk: unknown;
        availabilityCache: unknown; createAppServerClient: (options: { idleClose?: boolean }) => unknown;
    };
    internals.readTurnOwner = () => owner;
    internals.resolveCodexSpawn = () => ({ command: process.execPath, prefixArgs: [FAKE], env: { ...process.env, FAKE_CODEX_LOG: log } });
    internals.codexCtor = function () { /* availability marker */ };
    internals.sdk = internals.createAppServerClient({ idleClose: true });
    internals.availabilityCache = { available: true };
    return { svc, shared: internals.sdk };
}

describe('CodexSDKService turn owner', () => {
    let svc: CodexSDKService | undefined;
    afterEach(() => { svc?.dispose(); svc = undefined; configureInternalChannel(undefined); });

    it('runs turns in this process when Node owns them', async () => {
        const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-owner-')), 'log');
        const made = makeService('node', log);
        svc = made.svc;
        expect(made.shared).toBeInstanceOf(CodexAppServerClient);
        const result = await svc.sendMessage({ prompt: 'hello', workingDirectory: os.tmpdir() });
        expect(result).toMatchObject({ success: true, response: 'echo: hello' });
        expect(fs.readFileSync(log, 'utf8')).toContain('spawn');
    });

    for (const warm of [false, true]) {
        it(`fails a ${warm ? 'warm' : 'cold'} turn, never running it here, when coc-server is not there`, async () => {
            const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-owner-')), 'log');
            const made = makeService('server', log);
            svc = made.svc;
            expect(made.shared).toBeInstanceOf(RemoteCodexClient);
            const result = await svc.sendMessage({
                prompt: 'hello', workingDirectory: os.tmpdir(), ...(warm ? { keepWarm: true, warmKey: 'chat-1' } : {}),
            });
            expect(result.success).toBe(false);
            expect(result.error).toBe('Codex turn could not run in coc-server (COC_TURN_OWNER_CODEX=server): coc-server internal channel is not configured (not running behind coc-server)');
            expect(fs.existsSync(log)).toBe(false);
        });
    }
});
