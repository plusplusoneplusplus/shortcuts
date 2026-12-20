import { describe, expect, it } from 'vitest';
import { CopilotHttpClient, CopilotSDKService } from '@plusplusoneplusplus/coc-agent-sdk';
import { createDecisionService } from '../../../src/server/decisions/decision-service';
import { createSystemOneTool } from '../../../src/server/llm-tools/system-one-tool';

/** Opt-in paid inference using the Copilot CLI login; never used in ordinary CI. */
// Default to gpt-6-luna (every Copilot plan lists it); set COC_COPILOT_HTTP_LIVE_MODEL to check another responses model.
const LIVE_MODEL = process.env.COC_COPILOT_HTTP_LIVE_MODEL || 'gpt-6-luna';
const RESPONSES_MODELS = [...new Set(['gpt-6-luna', LIVE_MODEL])];
describe.skipIf(process.env.COC_COPILOT_HTTP_LIVE !== '1')('live direct Copilot smoke', () => {
    it('checks both wire APIs and strict schema output on the public host', async () => {
        const client = new CopilotHttpClient();
        try {
            const wires = [...RESPONSES_MODELS.map(model => [model, 'responses'] as const), ['gpt-4.1', 'chat-completions'] as const];
            for (const [model, api] of wires) {
                const result = await client.complete({ model, api, messages: [{ role: 'user', content: 'Answer exactly: ready' }], timeoutMs: 30_000 });
                expect(result.effectiveModel).toBe(model); expect(result.text.trim()).toBe('ready');
                console.info(JSON.stringify({ experiment: 'direct-live', model, api, durationMs: result.diagnostics.durationMs, timings: result.diagnostics.timings }));
            }
            const schema = await client.complete({ model: LIVE_MODEL, api: 'responses', messages: [{ role: 'user', content: 'Return an object with answer equal to yes.' }],
                jsonSchema: { name: 'answer', strict: true, schema: { type: 'object', properties: { answer: { type: 'string', enum: ['yes', 'no'] } }, required: ['answer'], additionalProperties: false } } });
            expect(JSON.parse(schema.text)).toEqual({ answer: 'yes' });
        } finally { client.dispose(); }
    });
    it('measures real system_one for short/near-limit sources and concurrent workspaces', async () => {
        const service = new CopilotSDKService({ transformTransport: 'direct' });
        const decisions = createDecisionService(service);
        const samples: { scenario: string; durationMs: number }[] = [];
        async function evaluate(scenario: string, text: string, workspaceId: string) {
            const { tool } = createSystemOneTool({ service: decisions, workspaceId, workingDirectory: process.cwd(), getLedger: () => ({ list: async () => [{ id: 'source', name: 'fixture', result: text, status: 'completed', current: true }] } as any) });
            const args = { sources: text.length > 4000 ? [{ tool: 'fixture' }] : [{ text }], questions: {
                safe: { type: 'noul' as const, instructions: 'Does the source explicitly report success?' },
                status: { type: 'choice' as const, instructions: 'Classify the status.', criteria: { success: 'Succeeded', failure: 'Failed' } },
                quality: { type: 'score' as const, instructions: 'Rate the evidence quality.', criteria: ['low', 'medium', 'high'] },
            } };
            const started = performance.now();
            const raw = await tool.handler!(args, { sessionId: 'live-test', toolCallId: 'system-one', toolName: 'system_one', arguments: args });
            const output = JSON.parse(raw as string);
            expect(output).not.toHaveProperty('error'); expect(output.model).toBe('gpt-6-luna'); expect(Object.keys(output.answers)).toEqual(['safe', 'status', 'quality']);
            samples.push({ scenario, durationMs: Math.round(performance.now() - started) });
        }
        try {
            await evaluate('short', 'The build succeeded and all tests passed.', 'live-short');
            // The ledger path exercises source bounding near the 64 KB tool-result limit.
            const nearLimit = 'Successful build evidence. '.repeat(2400);
            await evaluate('near-source-limit', nearLimit, 'live-long');
            await Promise.all([evaluate('concurrent-A', 'The build succeeded.', 'live-A'), evaluate('concurrent-B', 'The build failed.', 'live-B')]);
            const sorted = samples.map(s => s.durationMs).sort((a, b) => a - b);
            console.info(JSON.stringify({ experiment: 'system-one-live', samples, medianMs: (sorted[1] + sorted[2]) / 2 }));
        } finally { service.dispose(); }
    });
    it('reports real service and local failures with stable categories', async () => {
        const ask = { api: 'responses' as const, messages: [{ role: 'user' as const, content: 'Answer exactly: ready' }] };
        const outcome = async (client: CopilotHttpClient, input: Record<string, unknown>) => {
            try { const done = await client.complete({ ...ask, model: LIVE_MODEL, ...input } as any); return { ok: true, text: done.text.trim() }; }
            catch (error: any) { return { ok: false, code: error.code, inferenceDispatched: error.inferenceDispatched, message: error.message }; }
        };
        const cases: Record<string, unknown> = {};
        // A well-formed token the service does not know: rejected at the catalog, before inference.
        const unknownToken = new CopilotHttpClient({ credential: { source: 'resolver',
            resolve: async () => ({ token: 'gho_' + '0'.repeat(36), host: 'github.com', login: 'nobody' }) } });
        const client = new CopilotHttpClient();
        const absent = new CopilotHttpClient({ credential: { source: 'cli-config', account: 'active-cli-account' },
            bindings: { 'gpt-0-absent': { api: 'responses', outputLimitField: 'max_output_tokens', reportedModels: ['gpt-0-absent'] } } });
        try {
            cases.unknownToken = await outcome(unknownToken, {});
            cases.absentModel = await outcome(absent, { model: 'gpt-0-absent' });
            cases.unboundModel = await outcome(client, { model: 'gpt-0-absent' });
            cases.wrongApi = await outcome(client, { api: 'chat-completions' });
            cases.agentOption = await outcome(client, { tools: [] });
            cases.tooLarge = await outcome(client, { messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024) }] });
            cases.timeout = await outcome(client, { timeoutMs: 1 });
            const controller = new AbortController(); setTimeout(() => controller.abort(), 300);
            cases.cancelled = await outcome(client, { signal: controller.signal, messages: [{ role: 'user', content: 'Count from 1 to 400, one number per line.' }] });
            cases.schema = await outcome(client, { messages: [{ role: 'user', content: 'Return an object with answer equal to no.' }],
                jsonSchema: { name: 'answer', strict: true, schema: { type: 'object', properties: { answer: { type: 'string', enum: ['yes', 'no'] } }, required: ['answer'], additionalProperties: false } } });
            cases.chat = await outcome(client, { model: 'gpt-4.1', api: 'chat-completions', maxOutputTokens: 16 });
            cases.afterFailures = await outcome(client, {});
            console.info(JSON.stringify({ experiment: 'direct-live-errors', cases }));
            expect(cases.unknownToken).toMatchObject({ ok: false, inferenceDispatched: false });
            expect((cases.unknownToken as any).code).toMatch(/^DIRECT_(AUTH_FAILED|POLICY_DENIED)$/);
            expect(cases.absentModel).toMatchObject({ ok: false, code: 'DIRECT_UNSUPPORTED_MODEL', inferenceDispatched: false });
            expect(cases.unboundModel).toMatchObject({ ok: false, code: 'DIRECT_UNSUPPORTED_MODEL', inferenceDispatched: false });
            expect(cases.wrongApi).toMatchObject({ ok: false, code: 'DIRECT_UNSUPPORTED_MODEL', inferenceDispatched: false });
            expect(cases.agentOption).toMatchObject({ ok: false, code: 'DIRECT_NOT_ELIGIBLE', inferenceDispatched: false });
            expect(cases.tooLarge).toMatchObject({ ok: false, code: 'DIRECT_NOT_ELIGIBLE', inferenceDispatched: false });
            expect(cases.timeout).toMatchObject({ ok: false, code: 'DIRECT_TIMEOUT' });
            expect(cases.cancelled).toMatchObject({ ok: false, code: 'DIRECT_CANCELLED' });
            expect(cases.schema).toMatchObject({ ok: true, text: '{"answer":"no"}' });
            expect(cases.chat).toMatchObject({ ok: true });
            expect(cases.afterFailures).toMatchObject({ ok: true, text: 'ready' });
        } finally { unknownToken.dispose(); client.dispose(); absent.dispose(); }
    });
});
