import { describe, expect, it, vi } from 'vitest';
import type { CopilotCliClient as CopilotClient } from '../../../src/agents/copilot-cli/client';
import { RequestRunner } from '../../../src/agents/request-runner';
import { SessionManager } from '../../../src/agents/session-manager';
import { createMockSession } from '../helpers/mock-sdk';
import { cocToolBridgeServer } from '../../../src/agents/llm-tools/bridge-server';

describe('CoC canvas ownership', () => {
    it.each(['create', 'resume', 'fallback'] as const)(
        'keeps native loading and rendering opted out on %s without excluding CoC tools',
        async mode => {
            const session = createMockSession();
            const client = {
                createSession: vi.fn().mockResolvedValue(session),
                resumeSession: mode === 'fallback'
                    ? vi.fn().mockRejectedValue(new Error('Missing session'))
                    : vi.fn().mockResolvedValue(session),
                stop: vi.fn(),
            };
            const tools = ['list_canvas_capabilities', 'manage_canvas', 'invoke_canvas_action']
                .map(name => ({ name, handler: vi.fn() }));
            const runner = new RequestRunner(
                async () => ({ available: true }),
                async () => client as unknown as CopilotClient,
                new SessionManager(),
            );
            const result = await runner.send({
                prompt: 'fixture', tools, loadDefaultMcpConfig: false,
                ...(mode !== 'create' ? { sessionId: 'previous-session' } : {}),
            });
            expect(result.success).toBe(true);
            const configs = [
                ...client.createSession.mock.calls.map(([config]) => config),
                ...client.resumeSession.mock.calls.map(([, config]) => config),
            ];
            expect(configs).toHaveLength(mode === 'fallback' ? 2 : 1);
            for (const config of configs) {
                expect(config).not.toHaveProperty('requestExtensions');
                expect(config).not.toHaveProperty('requestCanvasRenderer');
                expect(config).not.toHaveProperty('enableConfigDiscovery');
                expect(config).not.toHaveProperty('tools');
                expect(Object.keys(config.mcpServers)).toEqual(['coc_llm_tools']);
                expect(config.mcpServers.coc_llm_tools.tools).toEqual(['*']);
                expect(config).not.toHaveProperty('excludedTools');
            }
            expect(cocToolBridgeServer.activeCount).toBe(0);
        },
    );
});
