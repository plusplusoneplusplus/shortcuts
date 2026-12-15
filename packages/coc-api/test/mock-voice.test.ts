import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { ServerService, createCocClient, createCocTransport } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('mock voice on ServerService', () => {
    let server: MockCocServer;
    let client: ReturnType<typeof createCocClient<typeof ServerService>>;
    beforeAll(async () => {
        server = await startMockCocServer({ port: 0, replyDelayMs: 0 });
        client = createCocClient(ServerService, createCocTransport({ baseUrl: server.url }));
    });
    afterAll(async () => { await server.close(); });

    const codeOf = (work: Promise<unknown>) => work.then(() => undefined, (err: unknown) => ConnectError.from(err).code);

    it('reports a ready whisper.cpp engine with a model catalog', async () => {
        const { voice } = (await client.getServer({ readMask: { paths: ['voice'] } })).server ?? {};
        expect(voice?.engine).toBe('whisper-cpp');
        expect(voice?.models.length).toBeGreaterThan(0);
        expect(voice?.models.find(m => m.id === voice.model)?.downloaded).toBe(true);
    });

    it('downloads and deletes a model, rejecting unknown ones', async () => {
        const after = (await client.installVoice({ model: 'large-v3-turbo' })).voice;
        expect(after?.models.find(m => m.id === 'large-v3-turbo')?.downloaded).toBe(true);
        const removed = (await client.deleteVoiceModel({ model: 'large-v3-turbo' })).voice;
        expect(removed?.models.find(m => m.id === 'large-v3-turbo')?.downloaded).toBe(false);
        expect(await codeOf(client.installVoice({ model: 'huge' }))).toBe(Code.InvalidArgument);
    });

    it('transcribes a WAV clip and rejects one too short to hold a header', async () => {
        const wav = new Uint8Array(64);
        expect((await client.transcribeVoice({ audio: wav })).text).toBe('Hello from the mock server.');
        expect(await codeOf(client.transcribeVoice({ audio: new Uint8Array(4) }))).toBe(Code.InvalidArgument);
    });
});
