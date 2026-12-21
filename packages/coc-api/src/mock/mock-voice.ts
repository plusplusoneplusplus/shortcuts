/**
 * Mock voice dictation: whisper.cpp "installed" with a small model catalog.
 * Downloads finish at once; transcription answers a fixed phrase.
 */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { VoiceModelSchema, VoiceSchema, type ServerService, type Voice } from '../gen/coc/v1/server_pb';

type VoiceRpcs = Pick<ServiceImpl<typeof ServerService>, 'installVoice' | 'deleteVoiceModel' | 'transcribeVoice' | 'fixDictation' | 'recordDictationFix'> & { voice(): Voice };

const CATALOG = [
    { id: 'tiny.en', sizeMb: 75, englishOnly: true, note: 'Fastest', recommended: false },
    { id: 'base.en', sizeMb: 142, englishOnly: true, note: 'Default', recommended: false },
    { id: 'large-v3-turbo', sizeMb: 1624, englishOnly: false, note: 'Best quality', recommended: true },
];

export function createMockVoice(): VoiceRpcs {
    const downloaded = new Set(['base.en']);
    const voice = (): Voice => create(VoiceSchema, {
        enabled: true, engine: 'whisper-cpp', ready: true, live: false, model: 'base.en', modelDownloaded: downloaded.has('base.en'),
        binary: '/mock/bin/whisper-cli', installer: 'none',
        models: CATALOG.map(m => create(VoiceModelSchema, { ...m, downloaded: downloaded.has(m.id), sizeBytes: BigInt(downloaded.has(m.id) ? m.sizeMb * 1024 * 1024 : 0) })),
    });
    const known = (model: string) => {
        if (!CATALOG.some(m => m.id === model)) {throw new ConnectError(`unknown model ${model}`, Code.InvalidArgument);}
    };
    return {
        voice,
        installVoice: (req) => {
            if (!req.model) {throw new ConnectError('whisper.cpp is already installed', Code.AlreadyExists);}
            known(req.model);
            downloaded.add(req.model);
            return { voice: voice() };
        },
        deleteVoiceModel: (req) => {
            known(req.model);
            downloaded.delete(req.model);
            return { voice: voice() };
        },
        transcribeVoice: (req) => {
            if (req.audio.length < 44) {throw new ConnectError('Expected a WAV recording', Code.InvalidArgument);}
            return { text: 'Hello from the mock server.' };
        },
        fixDictation: (req) => ({ text: req.text, terms: [] }),
        recordDictationFix: (req) => ({ recorded: req.dictated === req.sent ? 0 : 1 }),
    };
}
