import { describe, expect, it, vi } from 'vitest';
import {
    CocToolRuntime,
    resolveInputSchema,
    normalizeToolResult,
    errorResult,
} from '../../../src/agents/llm-tools/coc-tool-runtime';
import { defineTool } from '../../../src/agents/types';
import type { Tool, ToolInvocation, ToolResultObject, ToolResultType } from '../../../src/agents/types';

function tool(name: string, overrides: Partial<Tool<any>> = {}): Tool<any> {
    return {
        name,
        description: `desc for ${name}`,
        parameters: { type: 'object', properties: { foo: { type: 'string' } }, required: ['foo'] },
        handler: vi.fn(async () => `handled ${name}`),
        ...overrides,
    } as Tool<any>;
}

describe('CocToolRuntime', () => {
    describe('listTools', () => {
        it('limits executable discovery to handlers without changing declaration metadata', () => {
            const runtime = new CocToolRuntime([tool('executable'), tool('declaration', { handler: undefined })]);
            expect(runtime.listTools(true).map(tool => tool.name)).toEqual(['executable']);
            expect(runtime.listTools().map(tool => tool.name)).toEqual(['executable', 'declaration']);
        });
        it('exposes exactly the (already-filtered) tools it was constructed with', () => {
            const runtime = new CocToolRuntime([tool('ask_user'), tool('search_conversations')]);
            const names = runtime.listTools().map(d => d.name).sort();
            expect(names).toEqual(['ask_user', 'search_conversations']);
            expect(runtime.size).toBe(2);
            expect(runtime.hasTool('ask_user')).toBe(true);
            expect(runtime.hasTool('not_enabled')).toBe(false);
        });

        it('does not expose a tool that was filtered out upstream', () => {
            // Only the enabled tool is passed in (preference filtering happens in coc).
            const runtime = new CocToolRuntime([tool('ask_user')]);
            expect(runtime.hasTool('tavily_web_search')).toBe(false);
            expect(runtime.listTools()).toHaveLength(1);
        });

        it('carries name, description and JSON-schema inputSchema', () => {
            const runtime = new CocToolRuntime([tool('ask_user')]);
            const [descriptor] = runtime.listTools();
            expect(descriptor.name).toBe('ask_user');
            expect(descriptor.description).toBe('desc for ask_user');
            expect(descriptor.inputSchema).toMatchObject({
                type: 'object',
                properties: { foo: { type: 'string' } },
                required: ['foo'],
            });
        });

        it('returns an empty list after disposal', () => {
            const runtime = new CocToolRuntime([tool('ask_user')]);
            runtime.dispose();
            expect(runtime.listTools()).toEqual([]);
            expect(runtime.size).toBe(0);
        });
    });

    describe('executeTool', () => {
        it.each(['success', 'failure', 'denied', 'timeout', 'rejected'] as const)(
            'preserves every field of a %s envelope', async resultType => {
                const raw = { resultType, textResultForLlm: 'full text', error: resultType === 'success' ? undefined : 'error',
                    structuredContent: { nested: ['complete'] }, binaryResultsForLlm: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }],
                    toolTelemetry: { properties: { marker: 'retained' } } };
                const runtime = new CocToolRuntime([tool('complete', { handler: async () => raw })]);
                expect(await runtime.executeTool('complete', {})).toBe(raw);
            });

        it('preserves structured objects and propagates handler errors', async () => {
            const raw = { nested: { rows: [1, 2] } };
            const runtime = new CocToolRuntime([
                tool('structured', { handler: async () => raw }),
                tool('throws', { handler: async () => { throw new Error('visible failure'); } }),
            ]);
            expect(await runtime.executeTool('structured', {})).toBe(raw);
            await expect(runtime.executeTool('throws', {})).rejects.toThrow('visible failure');
            await expect(runtime.executeTool('missing', {})).rejects.toThrow('Unknown tool');
        });

        it('passes cancellation to the handler and aborts it on disposal', async () => {
            let started!: (signal: AbortSignal) => void;
            const ready = new Promise<AbortSignal>(resolve => { started = resolve; });
            const runtime = new CocToolRuntime([tool('wait', { handler: async (_args, invocation) => {
                const signal = invocation.signal!;
                started(signal);
                return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
            } })]);
            const pending = runtime.executeTool('wait', {});
            const rejected = expect(pending).rejects.toThrow();
            const signal = await ready;
            runtime.dispose();
            await rejected;
            expect(signal.aborted).toBe(true);
            await expect(runtime.executeTool('wait', {})).rejects.toThrow('disposed');
        });
    });

    describe('callTool', () => {
        it('invokes the original handler with a synthesized invocation envelope', async () => {
            const handler = vi.fn(async () => 'ok');
            const runtime = new CocToolRuntime(
                [tool('create_update_work_item', { handler })],
                { sessionId: 'sess-1', workspaceId: 'ws-1', processId: 'proc-1' },
            );

            const result = await runtime.callTool('create_update_work_item', { title: 'x' });

            expect(result).toEqual({ content: [{ type: 'text', text: 'ok' }], isError: false });
            expect(handler).toHaveBeenCalledTimes(1);
            const [args, invocation] = handler.mock.calls[0] as [unknown, ToolInvocation];
            expect(args).toEqual({ title: 'x' });
            expect(invocation.sessionId).toBe('sess-1');
            expect(invocation.toolName).toBe('create_update_work_item');
            expect(typeof invocation.toolCallId).toBe('string');
            expect(invocation.arguments).toEqual({ title: 'x' });
        });

        it('preserves the pre-bound workspace/process context closure', async () => {
            // CoC factories bake context into the closure; the runtime must call
            // that exact closure rather than re-binding context.
            const captured: string[] = [];
            const boundWorkspace = 'ws-pre-bound';
            const factory = () => tool('add_diff_comment', {
                handler: async () => { captured.push(boundWorkspace); return 'done'; },
            });
            const runtime = new CocToolRuntime([factory()]);

            await runtime.callTool('add_diff_comment', {});
            expect(captured).toEqual(['ws-pre-bound']);
        });

        it('returns an error result for an unknown tool without throwing', async () => {
            const runtime = new CocToolRuntime([tool('ask_user')]);
            const result = await runtime.callTool('nope', {});
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Unknown tool: nope');
        });

        it('returns an error result for a declaration-only tool (no handler) without throwing', async () => {
            // SDK >= 1.0.0 allows handler-less tool declarations; the runtime
            // only executes in-process closures, so such a tool must fail the
            // call gracefully instead of crashing the bridge.
            const runtime = new CocToolRuntime([tool('declared_only', { handler: undefined })]);
            expect(runtime.hasTool('declared_only')).toBe(true);
            const result = await runtime.callTool('declared_only', {});
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('has no handler');
        });

        it('captures handler exceptions as an error result', async () => {
            const runtime = new CocToolRuntime([
                tool('boom', { handler: async () => { throw new Error('kaboom'); } }),
            ]);
            const result = await runtime.callTool('boom', {});
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toBe('kaboom');
        });

        it('JSON-stringifies structured handler results (e.g. ask_user responses)', async () => {
            const responses = [{ questionId: 'q1', answer: 'yes', skipped: false }];
            const runtime = new CocToolRuntime([
                tool('ask_user', { handler: async () => responses }),
            ]);
            const result = await runtime.callTool('ask_user', { questions: [] });
            expect(result.isError).toBe(false);
            expect(JSON.parse(result.content[0].text)).toEqual(responses);
        });

        it('blocks until a deferred (ask_user-style) handler resolves, then returns the answer', async () => {
            // Mirror ask_user: the handler returns a Promise resolved externally.
            let resolveAnswer!: (value: unknown) => void;
            const pending = new Promise(resolve => { resolveAnswer = resolve; });
            const runtime = new CocToolRuntime([
                tool('ask_user', { handler: async () => pending }),
            ]);

            const callPromise = runtime.callTool('ask_user', { questions: [{ q: 'go?' }] });

            let settled = false;
            void callPromise.then(() => { settled = true; });
            await Promise.resolve();
            expect(settled).toBe(false); // still blocked, no answer yet

            resolveAnswer([{ questionId: 'q1', answer: true, skipped: false }]);
            const result = await callPromise;
            expect(result.isError).toBe(false);
            expect(JSON.parse(result.content[0].text)).toEqual([
                { questionId: 'q1', answer: true, skipped: false },
            ]);
        });

        it('returns an error result after disposal', async () => {
            const runtime = new CocToolRuntime([tool('ask_user')]);
            runtime.dispose();
            const result = await runtime.callTool('ask_user', {});
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('disposed');
        });

        it('passes the caller signal and toolCallId into the invocation', async () => {
            let seen: ToolInvocation | undefined;
            const runtime = new CocToolRuntime([tool('t', { handler: async (_args: unknown, inv: ToolInvocation) => { seen = inv; return 'ok'; } })]);
            const controller = new AbortController();
            await runtime.callTool('t', {}, { signal: controller.signal, toolCallId: 'call-7' });
            expect(seen?.toolCallId).toBe('call-7');
            expect(seen?.signal?.aborted).toBe(false);
            controller.abort();
            expect(seen?.signal?.aborted).toBe(true);
        });

        it('aborts the invocation signal of a still-running call on dispose', async () => {
            let signal: AbortSignal | undefined;
            const runtime = new CocToolRuntime([tool('t', {
                handler: (_args: unknown, inv: ToolInvocation) => {
                    signal = inv.signal;
                    return new Promise(resolve => inv.signal?.addEventListener('abort', () => resolve('stopped')));
                },
            })]);
            const pending = runtime.callTool('t', {});
            expect(signal?.aborted).toBe(false);
            runtime.dispose();
            expect((await pending).content[0].text).toBe('stopped');
        });
    });

    describe('resolveInputSchema', () => {
        it('passes through a raw JSON-schema object and normalizes to an object schema', () => {
            const schema = resolveInputSchema({ parameters: { type: 'object', properties: { a: { type: 'number' } } } });
            expect(schema).toEqual({ type: 'object', properties: { a: { type: 'number' } } });
        });

        it('forces type:object and properties for a non-object schema', () => {
            const schema = resolveInputSchema({ parameters: { description: 'no type' } as Record<string, unknown> });
            expect(schema.type).toBe('object');
            expect(schema.properties).toEqual({});
        });

        it('defaults to an empty object schema when parameters are omitted', () => {
            const schema = resolveInputSchema({ parameters: undefined });
            expect(schema).toEqual({ type: 'object', properties: {} });
        });

        it('calls toJSONSchema() for Zod-like schemas', () => {
            const zodLike = {
                _output: undefined,
                toJSONSchema: () => ({ type: 'object', properties: { z: { type: 'boolean' } } }),
            };
            const schema = resolveInputSchema({ parameters: zodLike as never });
            expect(schema).toEqual({ type: 'object', properties: { z: { type: 'boolean' } } });
        });
    });

    describe('normalizeToolResult', () => {
        it('retains inline screenshot images for MCP providers without serializing base64 into text', () => {
            const result: ToolResultObject = {
                resultType: 'success', textResultForLlm: 'ok',
                binaryResultsForLlm: [{ type: 'image', data: 'anBlZw==', mimeType: 'image/jpeg', description: 'Screenshot' }],
            };
            expect(normalizeToolResult(result)).toEqual({
                content: [{ type: 'text', text: 'ok' }, { type: 'image', data: 'anBlZw==', mimeType: 'image/jpeg' }],
                isError: false,
            });
        });

        it('retains error classification when an inline image accompanies an error', () => {
            expect(normalizeToolResult({
                resultType: 'failure', textResultForLlm: 'failed',
                binaryResultsForLlm: [{ type: 'image', data: 'anBlZw==', mimeType: 'image/jpeg' }],
            }).isError).toBe(true);
        });

        it.each([
            { type: 'resource', data: 'anBlZw==', mimeType: 'image/jpeg' },
            { type: 'image', data: '', mimeType: 'image/jpeg' },
            { type: 'image', data: 'invalid base64', mimeType: 'image/jpeg' },
            { type: 'image', data: 'anBlZw==', mimeType: 'text/html' },
        ])('surfaces invalid/unsupported binary results instead of dropping them: %j', binary => {
            const result = normalizeToolResult({ resultType: 'success', textResultForLlm: 'ok', binaryResultsForLlm: [binary] });
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toMatch(/binary tool/);
        });

        it('wraps strings', () => {
            expect(normalizeToolResult('hi')).toEqual({ content: [{ type: 'text', text: 'hi' }], isError: false });
        });

        it('maps a ToolResultObject success', () => {
            expect(normalizeToolResult({ textResultForLlm: 'done', resultType: 'success' }))
                .toEqual({ content: [{ type: 'text', text: 'done' }], isError: false });
        });

        it('maps a ToolResultObject failure to isError', () => {
            const r = normalizeToolResult({ textResultForLlm: 'bad', resultType: 'failure', error: 'nope' });
            expect(r.isError).toBe(true);
            expect(r.content[0].text).toBe('bad');
        });

        it('maps every error ToolResultType (incl. the natively-owned "timeout") to isError', () => {
            const errorTypes: ToolResultType[] = ['failure', 'rejected', 'denied', 'timeout'];
            for (const resultType of errorTypes) {
                const r = normalizeToolResult({ textResultForLlm: `r-${resultType}`, resultType } as ToolResultObject);
                expect(r.isError, `resultType=${resultType}`).toBe(true);
                expect(r.content[0].text).toBe(`r-${resultType}`);
            }
            // "success" is the only non-error classification.
            expect(normalizeToolResult({ textResultForLlm: 'ok', resultType: 'success' }).isError).toBe(false);
        });

        it('treats null/undefined as empty success', () => {
            expect(normalizeToolResult(null)).toEqual({ content: [{ type: 'text', text: '' }], isError: false });
            expect(normalizeToolResult(undefined)).toEqual({ content: [{ type: 'text', text: '' }], isError: false });
        });

        it('builds an error result via errorResult()', () => {
            expect(errorResult('x')).toEqual({ content: [{ type: 'text', text: 'x' }], isError: true });
        });
    });

    describe('native defineTool contract', () => {
        it('produces a plain provider-neutral Tool object the runtime can list and call', async () => {
            // Zod-like schema: any object exposing toJSONSchema() (native ZodSchema).
            const zodLike = {
                _output: undefined as unknown,
                toJSONSchema: () => ({ type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }),
            };
            const handler = vi.fn(async () => 'created');
            const tool = defineTool('create_update_work_item', {
                description: 'Create a work item',
                parameters: zodLike as never,
                handler,
                overridesBuiltInTool: true,
            });

            // defineTool is a pure data-merge — no SDK runtime wrapping.
            expect(tool).toEqual({
                name: 'create_update_work_item',
                description: 'Create a work item',
                parameters: zodLike,
                handler,
                overridesBuiltInTool: true,
            });

            const runtime = new CocToolRuntime([tool], { sessionId: 'sess-9' });
            const [descriptor] = runtime.listTools();
            expect(descriptor.name).toBe('create_update_work_item');
            expect(descriptor.description).toBe('Create a work item');
            // Zod-like schema is resolved via toJSONSchema().
            expect(descriptor.inputSchema).toEqual({
                type: 'object',
                properties: { name: { type: 'string' } },
                required: ['name'],
            });

            const result = await runtime.callTool('create_update_work_item', { name: 'x' });
            expect(result).toEqual({ content: [{ type: 'text', text: 'created' }], isError: false });
            // Handler receives the native ToolInvocation envelope.
            const [, invocation] = handler.mock.calls[0] as [unknown, ToolInvocation];
            expect(invocation.sessionId).toBe('sess-9');
            expect(invocation.toolName).toBe('create_update_work_item');
            expect(invocation.arguments).toEqual({ name: 'x' });
        });
    });
});
