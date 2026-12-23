/** Codex turns are stored and streamed the same by Node and by coc-server (`written-turns.ts`). */
import * as os from 'os';
import * as path from 'path';
import { CodexSDKService } from '../../src/agents/codex-sdk-service';
import { compareWrittenTurns } from './written-turns';

const FAKE = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');

function service(owner: 'node' | 'server', log: string): CodexSDKService {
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
    return svc;
}

compareWrittenTurns({
    provider: 'Codex',
    service,
    turns: [
        ['a plain turn', { prompt: 'hello there', model: 'gpt-5' }, false],
        ['streamed text', { prompt: 'stream please' }, false],
        ['a file change and a checklist', { prompt: 'write files', workingDirectory: os.tmpdir() }, false],
        ['a failed turn', { prompt: 'please fail' }, false],
        ['a stopped turn', { prompt: 'please wait' }, true],
    ],
});
