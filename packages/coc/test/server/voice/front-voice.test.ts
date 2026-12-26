import { expect, it, vi } from 'vitest';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';

const askCopilot = vi.hoisted(() => vi.fn(async () => '[]'));
vi.mock('../../../src/server/voice/dictation-ai-fixes', () => ({ askCopilot }));

import { voiceFrontRegistration } from '../../../src/server/voice/front-voice';

it('gives coc-server the live voice configuration and asks the AI model for it', async () => {
    let voice: object | undefined;
    const queries = voiceFrontRegistration({ dataDir: '/data', config: () => ({ voice }) as ResolvedCLIConfig }).queries!;
    expect(await queries['voice-context']({})).toEqual({ dataDir: '/data', config: {} });
    voice = { enabled: true };
    expect(await queries['voice-context']({})).toEqual({ dataDir: '/data', config: { enabled: true } });
    expect(await queries['dictation-ai']({ prompt: 'fix this' })).toEqual({ reply: '[]' });
    expect(askCopilot).toHaveBeenCalledExactlyOnceWith('fix this', 4000);
});
