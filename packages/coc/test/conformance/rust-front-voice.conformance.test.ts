/**
 * Voice dictation kept and answered by the Rust front
 * (COC_STORE_OWNER_VOICE=server, COC_SERVICE_OWNER_SERVER_SERVICE=server). Node
 * answers the same calls with the operations of coc-server, so both must say
 * the same. Nothing is downloaded. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

describe.skipIf(why !== undefined)(`Rust front voice${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_VOICE: 'server', COC_SERVICE_OWNER_SERVER_SERVICE: 'server' });
    });
    afterAll(() => front?.close());
    const same = (method: string, request: object, byFront = true) => sameServiceAnswer(front.url, ServerService, method, request, byFront);
    const client = () => createCocClient(ServerService, createCocTransport({ baseUrl: front.url }));

    it('refuses the same requests as Node', async () => {
        await same('installVoice', { model: 'huge' });
        await same('deleteVoiceModel', { model: 'huge' });
        await same('transcribeVoice', { audio: Buffer.alloc(64, 1).toString('base64') });
    });

    it('shows the state that GetServer shows', async () => {
        const { voice } = await same('deleteVoiceModel', { model: 'tiny' }) as { voice: { models: unknown[] } };
        expect(voice.models.length).toBeGreaterThan(3);
        const { server } = await client().getServer({ readMask: { paths: ['voice'] } });
        expect(server?.voice).toEqual((await client().deleteVoiceModel({ model: 'tiny' })).voice);
    });

    it('learns corrections from either side', async () => {
        // Each side records it once in both encodings.
        await same('recordDictationFix', { dictated: 'open the cock app', sent: 'open the CoC app' });
        expect(await same('fixDictation', { context: 'We use TypeScript.' })).toEqual({ terms: ['TypeScript'] });
        const { text } = await client().fixDictation({ text: 'restart cock' });
        expect(text).toBe('restart CoC');
    });
});
