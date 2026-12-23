/** Copilot turns are stored and streamed the same by Node and by coc-server (`written-turns.ts`). */
import * as path from 'path';
import { CopilotSDKService } from '../../src/agents/copilot-sdk-service';
import { CopilotCliClient } from '../../src/agents/copilot-cli/client';
import { compareWrittenTurns } from './written-turns';

const FAKE = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/copilot/fake-cli.cjs');

function service(owner: 'node' | 'server', log: string): CopilotSDKService {
    const svc = new CopilotSDKService();
    const internals = svc as unknown as {
        availabilityCache: unknown;
        createClient: (cwd?: string, env?: Record<string, string>) => Promise<CopilotCliClient>;
    };
    internals.availabilityCache = { available: true, sdkPath: FAKE };
    internals.createClient = async (cwd, env) => new CopilotCliClient({
        command: process.execPath,
        args: [FAKE],
        cwd,
        env: { ...process.env as Record<string, string>, ...env, FAKE_COPILOT_LOG: log },
        turnOwner: owner,
    });
    return svc;
}

compareWrittenTurns({
    provider: 'Copilot',
    service,
    turns: [
        ['a plain turn', { prompt: 'hello there' }, false],
        ['a turn with a tool', { prompt: 'use a tool' }, false],
        ['a slow tool that reports progress and fails', { prompt: 'use a slow tool' }, false],
        ['a checklist and a compaction', { prompt: 'todos and compaction' }, false],
        ['a failed turn', { prompt: 'please fail' }, false],
        ['a stopped turn', { prompt: 'please wait' }, true],
        ['a stopped turn with a shell', { prompt: 'start a shell' }, true],
    ],
});
