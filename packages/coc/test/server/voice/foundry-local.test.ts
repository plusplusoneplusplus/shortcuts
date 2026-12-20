import { describe, it, expect } from 'vitest';
import { parseFoundryEndpoint, pickFoundryWhisperModel, transcribeWithFoundry } from '../../../src/server/voice/foundry-local';

describe('parseFoundryEndpoint', () => {
    it('returns the loopback service URL', () => {
        expect(parseFoundryEndpoint('🟢 Model management service is running on http://127.0.0.1:5273/openai/status'))
            .toBe('http://127.0.0.1:5273');
        expect(parseFoundryEndpoint('running on http://localhost:6000')).toBe('http://localhost:6000');
    });

    it('ignores non-loopback URLs', () => {
        expect(parseFoundryEndpoint('see https://example.com/docs and http://10.0.0.5:5273')).toBeUndefined();
    });
});

describe('pickFoundryWhisperModel', () => {
    it('prefers an exact id, then a partial match, then any whisper model', () => {
        expect(pickFoundryWhisperModel(['phi-4', 'whisper-tiny'], 'whisper-tiny')).toBe('whisper-tiny');
        expect(pickFoundryWhisperModel(['openai-whisper-tiny-generic-cpu:1'], 'whisper-tiny')).toBe('openai-whisper-tiny-generic-cpu:1');
        expect(pickFoundryWhisperModel(['phi-4', 'whisper-medium'], 'whisper-tiny')).toBe('whisper-medium');
        expect(pickFoundryWhisperModel(['phi-4'], 'whisper-tiny')).toBeUndefined();
    });
});

describe('transcribeWithFoundry', () => {
    it('refuses a non-loopback endpoint', async () => {
        await expect(transcribeWithFoundry({ endpoint: 'http://192.168.1.2:5273', model: 'whisper-tiny', wav: Buffer.from('x') }))
            .rejects.toThrow(/localhost/);
    });

    it('posts the clip to the OpenAI-compatible transcription route and returns its text', async () => {
        const seen: string[] = [];
        const fakeFetch = (async (url: string, init?: RequestInit) => {
            seen.push(url);
            if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'whisper-tiny' }] });
            const form = init!.body as FormData;
            expect(form.get('model')).toBe('whisper-tiny');
            expect(form.get('file')).toBeInstanceOf(Blob);
            expect(form.get('prompt')).toBe('Fix the TypeScript');
            return Response.json({ text: ' hello world ' });
        }) as unknown as typeof fetch;
        const text = await transcribeWithFoundry({ endpoint: 'http://127.0.0.1:5273', model: 'whisper-tiny', wav: Buffer.from('RIFF'), prompt: 'Fix the TypeScript', fetchImpl: fakeFetch });
        expect(text).toBe('hello world');
        expect(seen).toEqual(['http://127.0.0.1:5273/v1/models', 'http://127.0.0.1:5273/v1/audio/transcriptions']);
    });

    it('explains how to get a model when none is loaded', async () => {
        const fakeFetch = (async () => Response.json({ data: [{ id: 'phi-4' }] })) as unknown as typeof fetch;
        await expect(transcribeWithFoundry({ endpoint: 'http://127.0.0.1:1', model: 'whisper-tiny', wav: Buffer.from('x'), fetchImpl: fakeFetch }))
            .rejects.toThrow(/foundry model download whisper-tiny/);
    });
});
