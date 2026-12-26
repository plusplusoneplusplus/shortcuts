/**
 * Voice dictation runs in `coc-server` (`rust/server/src/voice.rs` in
 * coc-native): the engines, downloads and learned fixes. This server only
 * gives it the live configuration and asks the AI model.
 */
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { FrontRegistration } from '../front-events';
import { DICTATION_AI_TIMEOUT_MS } from '@plusplusoneplusplus/coc-native';
import { askCopilot } from './dictation-ai-fixes';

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
