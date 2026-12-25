import { describe, expect, it } from 'vitest';
import { agentProvidersFrontRegistration } from '../../src/server/agent-providers/front-agent-providers';

describe('agent-launch', () => {
    const service = (command: string) => () => ({ catalogLaunch: async () => ({ command }) });
    const { queries } = agentProvidersFrontRegistration({
        agentProviders: {
            agentProviders: {
                runtimeConfigService: { config: { claude: { enabled: true }, codex: { enabled: false } } },
                getCopilotSdkService: service('copilot'), getClaudeSdkService: service('claude'), getCodexSdkService: service('codex'),
            },
        } as never,
    });

    it('says how the tool of a provider that is turned on starts', async () => {
        const launch = (provider: string) => queries!['agent-launch']({ provider });
        expect(await launch('claude')).toMatchObject({ command: 'claude' });
        expect(await launch('copilot')).toMatchObject({ command: 'copilot' });
        expect(await launch('codex')).toEqual({ error: 'codex is not turned on' });
        expect(await launch('nobody')).toEqual({ error: 'nobody is not turned on' });
    });
});
