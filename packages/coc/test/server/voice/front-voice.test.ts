import { describe, expect, it, vi } from 'vitest';
import { createFrontVoiceOps } from '../../../src/server/voice/front-voice';
import { VoiceOpError } from '../../../src/server/voice/voice-ops';

function ops(answers: Record<string, unknown>, askAI = vi.fn(async () => undefined as string | undefined)) {
    const call = vi.fn(async (_store: string, op: string) => answers[op] as never);
    return { call, askAI, voice: createFrontVoiceOps({ dataDir: '/data', getConfig: () => ({ enabled: true }), askAI }, { call }) };
}

describe('voice that coc-server owns', () => {
    it('sends the live configuration with every call and reads the voice state', async () => {
        const { call, voice } = ops({ status: { value: '{"enabled":true,"models":[{"id":"tiny","sizeBytes":"3"}]}' }, transcribe: { value: 'hello' } });
        expect(await voice.status()).toMatchObject({ enabled: true, models: [{ id: 'tiny', sizeBytes: 3n }] });
        expect(await voice.transcribe(Buffer.from('RIFF'), undefined, 'chat')).toBe('hello');
        const context = { dataDir: '/data', config: { enabled: true } };
        expect(call.mock.calls).toEqual([
            ['voice', 'status', context, undefined],
            ['voice', 'transcribe', { audio: 'UklGRg==', prompt: undefined, context: 'chat', ...context }, 3_600_000],
        ]);
    });

    it('asks the AI model here, only when coc-server says there is something to ask', async () => {
        const fixed = { text: 'sink it', terms: ['GitHub'] };
        const asked = ops({ fix: { value: { ...fixed, known: ['CoC', 'GitHub'] } } }, vi.fn(async () => '[{"find":"sink","replace":"sync"}]'));
        expect(await asked.voice.fix('sink it')).toEqual({ text: 'sync it', terms: ['GitHub'] });
        expect(asked.askAI.mock.calls[0]).toEqual([expect.stringContaining('<terms>CoC, GitHub</terms>'), 4000]);
        const off = ops({ fix: { value: { ...fixed, known: null } } });
        expect(await off.voice.fix('sink it')).toEqual(fixed);
        expect(off.askAI).not.toHaveBeenCalled();
    });

    it('hands refusals on', async () => {
        const { voice } = ops({ install: { error: { kind: 'busy', message: 'whisper.cpp is already installing' } } });
        const refused = await voice.install().catch(error => error);
        expect(refused).toBeInstanceOf(VoiceOpError);
        expect(refused).toMatchObject({ kind: 'busy', message: 'whisper.cpp is already installing' });
    });
});
