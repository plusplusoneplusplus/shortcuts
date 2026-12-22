/**
 * Global Admin System Prompt — Background Structured-Job Exclusions (AC-05)
 *
 * AC-05 is the complement of AC-03: the admin-configured global system prompt
 * must reach *user-facing* agent sessions, but it must NEVER leak into the
 * strict, background, structured jobs that own their entire system message via
 * `mode: 'replace'` (or run through the isolated `transform` boundary). Those
 * jobs ship a precise output contract to the model; an operator-wide free-text
 * instruction would corrupt the JSON/contract they depend on.
 *
 * Drives the Dream internal analyzer/critic with a spy SDK service and asserts
 * the `systemMessage` is `mode: 'replace'` with none of the labeled global
 * block (`<admin-global-system-prompt>`).
 *
 * The positive AC-03 coverage lives in `global-prompt-structured-paths.test.ts`.
 */

import { describe, it, expect } from 'vitest';
import { DreamInternalProcessExecutor } from '../../../src/server/executors/dream-internal-process-executor';
import { GLOBAL_SYSTEM_PROMPT_TAG } from '../../../src/server/executors/system-message-builder';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { createMockSDKService } from '../../helpers/mock-sdk-service';

/** The labeled wrapper any global-prompt injection would introduce. */
const GLOBAL_BLOCK_MARKER = `<${GLOBAL_SYSTEM_PROMPT_TAG}>`;

/** Read the first `sendMessage` call's options off a spy SDK service. */
function firstSendMessage(service: { sendMessage: unknown }): { systemMessage?: { mode: string; content: string } } {
    return (service.sendMessage as { mock: { calls: unknown[][] } }).mock.calls[0][0] as {
        systemMessage?: { mode: string; content: string };
    };
}

describe('global admin system prompt — background structured-job exclusions (AC-05)', () => {
    // ------------------------------------------------------------------
    // Dream internal analyzer/critic
    // ------------------------------------------------------------------
    describe('Dream internal process executor', () => {
        it('replaces the system message with only the dream prompt — no global block', async () => {
            const store = createMockProcessStore();
            const { service } = createMockSDKService({
                sendMessageResponse: {
                    success: true,
                    response: JSON.stringify({ candidates: [] }),
                    effectiveModel: 'claude-sonnet-4.6',
                },
            });
            const executor = new DreamInternalProcessExecutor({ store, aiService: service, provider: 'claude' });

            const dreamSystemPrompt = 'You are the CoC Dream analyzer.';
            await executor.runStep({
                purpose: 'analyzer',
                workspaceId: 'ws-dream-process',
                runId: 'dream-run-1',
                prompt: 'Analyze these conversations.',
                systemPrompt: dreamSystemPrompt,
                provider: 'claude',
                model: 'claude-sonnet-4.6',
                timeoutMs: 45_000,
            });

            const call = firstSendMessage(service);
            expect(call.systemMessage?.mode).toBe('replace');
            // The dream prompt is the WHOLE system message — nothing appended.
            expect(call.systemMessage?.content).toBe(dreamSystemPrompt);
            expect(call.systemMessage?.content ?? '').not.toContain(GLOBAL_SYSTEM_PROMPT_TAG);
        });
    });
});
