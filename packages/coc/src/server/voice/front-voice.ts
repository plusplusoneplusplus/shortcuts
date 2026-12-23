/**
 * Voice dictation when `coc-server` owns it (`COC_STORE_OWNER_VOICE=server`):
 * the engines, downloads and learned fixes run there
 * (`rust/server/src/voice.rs` in coc-native), and these are the same
 * operations over the internal channel. The configuration goes with every call.
 */
import { fromJsonString } from '@bufbuild/protobuf';
import { VoiceSchema } from '@plusplusoneplusplus/coc-api';
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';

import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { FrontRegistration } from '../front-events';
import { askCopilot, DICTATION_AI_TIMEOUT_MS, fixDictationWithAI } from './dictation-ai-fixes';
import { VoiceOpError, type VoiceOps, type VoiceOpsDeps } from './voice-ops';

type Answer<T> = { value: T } | { error: { kind: VoiceOpError['kind']; message: string } };

/** A first clip downloads its model, so a transcription may take long. */
const TRANSCRIBE_TIMEOUT_MS = 60 * 60 * 1000;

export function createFrontVoiceOps(
    deps: Pick<VoiceOpsDeps, 'dataDir' | 'getConfig' | 'askAI'>,
    channel: Pick<InternalChannelClient, 'call'> = internalChannel(),
): VoiceOps {
    const call = async <T>(op: string, body: object = {}, timeoutMs?: number): Promise<T> => {
        const answer = await channel.call<Answer<T>>('voice', op, { ...body, dataDir: deps.dataDir, config: deps.getConfig() ?? {} }, timeoutMs);
        if ('error' in answer) {throw new VoiceOpError(answer.error.kind, answer.error.message);}
        return answer.value;
    };
    const voice = async (op: string, body?: object) => fromJsonString(VoiceSchema, await call<string>(op, body));
    return {
        status: () => voice('status'),
        install: model => voice('install', { model }),
        deleteModel: model => voice('delete-model', { model }),
        transcribe: (wav, prompt, context) => call('transcribe', { audio: wav.toString('base64'), prompt, context }, TRANSCRIBE_TIMEOUT_MS),
        async fix(text, context) {
            const { known, ...fixed } = await call<{ text: string; terms: string[]; known: string[] | null }>('fix', { text, context });
            return known ? { ...fixed, text: await fixDictationWithAI(fixed.text, { context, terms: known, ask: deps.askAI }) } : fixed;
        },
        recordFix: (dictated, sent) => call('record-fix', { dictated, sent }),
    };
}

/** What `coc-server`'s voice methods ask this server. */
export function voiceFrontRegistration({ dataDir, config }: { dataDir: string; config: () => ResolvedCLIConfig }): FrontRegistration {
    return {
        queries: {
            /** The live voice configuration and the data directory. */
            'voice-context': async () => ({ dataDir, config: config().voice ?? {} }),
            /** The AI model's reply to a prompt about misheard words; none when it could not answer. */
            'dictation-ai': async ({ prompt }) => typeof prompt === 'string' ? { reply: await askCopilot(prompt, DICTATION_AI_TIMEOUT_MS) } : undefined,
        },
    };
}
