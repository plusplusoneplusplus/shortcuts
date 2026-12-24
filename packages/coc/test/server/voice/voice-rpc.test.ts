/**
 * How ServerService answers for voice: the codes of refusals, and a Node
 * server without coc-server. What voice does is tested where it runs
 * (coc-native's rust/core/tests/voice.rs and rust/server/tests/voice.rs).
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { Code, ConnectError } from '@connectrpc/connect';
import { ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerServerService } from '../../../src/server/rpc/server-service';
import { createMissingVoiceOps, VoiceOpError, type VoiceOps } from '../../../src/server/voice/voice-ops';

let server: http.Server | undefined;
afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
});

async function start(voice: VoiceOps) {
    const handleRpc = createRpcHandler(router => registerServerService(router, {
        getName: () => 'devbox', version: '1.0.0', identity: 'id', startedAt: new Date(), voice,
    }));
    server = http.createServer((req, res) => {
        if (!handleRpc(req, res)) { res.writeHead(404); res.end(); }
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
    return createCocClient(ServerService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server!.address() as AddressInfo).port}` }));
}

const failure = (work: Promise<unknown>) => work.then(() => { throw new Error('expected the call to fail'); }, (err: unknown) => ConnectError.from(err));

const missing = () => createMissingVoiceOps({ getConfig: () => ({ enabled: true, model: 'tiny.en' }) });

describe('voice over ServerService', () => {
    it('hands the clip and the text around it on, and answers the text', async () => {
        const asked: unknown[] = [];
        const client = await start({ ...missing(), transcribe: async (...args) => { asked.push(args); return 'hello'; } });
        expect((await client.transcribeVoice({ audio: Buffer.from('clip'), context: 'the chat' })).text).toBe('hello');
        expect(asked).toEqual([[Buffer.from('clip'), undefined, 'the chat']]);
    });

    it.each([
        ['disabled', Code.FailedPrecondition],
        ['invalid', Code.InvalidArgument],
        ['busy', Code.AlreadyExists],
        ['downloading', Code.FailedPrecondition],
        ['engine', Code.Unavailable],
        ['failed', Code.Internal],
    ] as const)('answers a code for a refusal that is "%s"', async (kind, code) => {
        const client = await start({ ...missing(), install: async () => { throw new VoiceOpError(kind, 'why'); } });
        expect(await failure(client.installVoice({}))).toMatchObject({ code, rawMessage: 'why' });
    });

    it('says what is missing on a Node server without coc-server', async () => {
        const client = await start(missing());
        const problem = expect.stringMatching(/^Voice needs CoC's Rust server\. Restart CoC/);
        const { server: info } = await client.getServer({ readMask: { paths: ['voice'] } });
        expect(info?.voice).toMatchObject({ enabled: true, ready: false, live: false, engine: 'whisper-cpp', model: 'tiny.en', installer: 'none', problem });
        for (const call of [
            client.installVoice({}), client.deleteVoiceModel({ model: 'tiny' }), client.transcribeVoice({ audio: Buffer.from('clip') }),
            client.fixDictation({ text: 'hi' }), client.recordDictationFix({ dictated: 'a', sent: 'b' }),
        ]) {
            expect(await failure(call)).toMatchObject({ code: Code.FailedPrecondition, rawMessage: problem });
        }
    });
});
