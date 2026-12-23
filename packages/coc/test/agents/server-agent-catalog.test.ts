import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentLaunch, forgetServerAgentModels, serverAgentModels, serverAgentQuota } from '../../src/agents/server-agent-catalog';

describe('server agent catalog', () => {
    afterEach(() => { vi.unstubAllEnvs(); });

    it('says a launch as what differs from this environment, so its secrets are not named', () => {
        vi.stubEnv('CATALOG_SECRET', 'hidden');
        vi.stubEnv('CATALOG_DROPPED', 'x');
        const { CATALOG_DROPPED: _dropped, ...env } = process.env;
        const launch = agentLaunch('tool', ['a'], { ...env, CATALOG_ADDED: '1', CATALOG_UNSET: undefined });
        expect(launch).toEqual({ command: 'tool', args: ['a'], set: { CATALOG_ADDED: '1' }, unset: ['CATALOG_DROPPED'] });
        expect(JSON.stringify(launch)).not.toContain('hidden');
    });

    it('asks coc-server, and throws what the tool answered', async () => {
        const launch = agentLaunch('tool', []);
        const answers: unknown[] = [{ json: '[{"id":"m"}]' }, { error: 'not signed in' }, {}, { providers: [], lastUpdated: 'now' }];
        const call = vi.fn(async () => answers.shift());
        const channel = { call } as never;
        expect(await serverAgentModels('codex', launch, channel)).toEqual([{ id: 'm' }]);
        await expect(serverAgentModels('codex', launch, channel)).rejects.toThrow('not signed in');
        await forgetServerAgentModels('codex', channel);
        expect(await serverAgentQuota([{ id: 'codex', enabled: true, launch }], channel)).toEqual({ providers: [], lastUpdated: 'now' });
        expect(call.mock.calls.map(args => (args as unknown[]).slice(0, 3))).toEqual([
            ['agent_catalog', 'models', { provider: 'codex', launch }],
            ['agent_catalog', 'models', { provider: 'codex', launch }],
            ['agent_catalog', 'forget', { provider: 'codex' }],
            ['agent_catalog', 'quota', { providers: [{ id: 'codex', enabled: true, launch }] }],
        ]);
    });
});
