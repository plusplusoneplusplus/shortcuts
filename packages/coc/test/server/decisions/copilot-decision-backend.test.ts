import { describe, expect, it, vi } from 'vitest';
import type { ISDKService } from '@plusplusoneplusplus/coc-agent-sdk';
import { COPILOT_DECISION_MODEL, CopilotDecisionBackend } from '../../../src/server/decisions/copilot-decision-backend';
import { DecisionBackendError } from '../../../src/server/decisions/decision-backend';
import { validateDecisionRequest } from '../../../src/server/decisions/decision-validation';
import { DecisionService } from '../../../src/server/decisions/decision-service';
import { TypeSafeDecisionBackend } from '../../../src/server/decisions/typesafe-decision-backend';

const body = {
    state: { text: 'hello' },
    questions: {
        greet: { type: 'noul', instructions: 'Is this a greeting?' },
        tone: { type: 'choice', instructions: 'Tone?', criteria: { friendly: null, hostile: null } },
    },
};
const request = validateDecisionRequest(body);
const validText = JSON.stringify({
    answers: {
        greet: { type: 'noul', value: 0.9 },
        tone: { type: 'choice', probabilities: { friendly: 0.9, hostile: 0.1 } },
    },
});
const context = { workspaceId: 'ws-1', workingDirectory: '/repo/one' };

type TransformFn = ISDKService['transform'];

function ok(text: string, extra: Record<string, unknown> = {}) {
    return { success: true, text, effectiveModel: COPILOT_DECISION_MODEL, ...extra };
}

function createService(transform: TransformFn, available = true): ISDKService & { transform: ReturnType<typeof vi.fn> } {
    return {
        isTransformAvailable: vi.fn().mockResolvedValue(available ? { available: true } : { available: false, error: 'SDK missing' }),
        transform: vi.fn(transform),
    } as unknown as ISDKService & { transform: ReturnType<typeof vi.fn> };
}

async function expectDecisionError(promise: Promise<unknown>, code: string, status: number): Promise<DecisionBackendError> {
    const error = await promise.then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(DecisionBackendError);
    expect(error).toMatchObject({ code, status });
    return error as DecisionBackendError;
}

describe('CopilotDecisionBackend', () => {
    it('evaluates all questions in one isolated transform call with the fixed model and workspace cwd', async () => {
        const service = createService(async () => ok(validText, { tokenUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }));
        const response = await new CopilotDecisionBackend(service).evaluate(request, context);

        expect(service.isTransformAvailable).toHaveBeenCalledWith({ model: 'gpt-6-luna', loadDefaultMcpConfig: false });
        expect(service.transform).toHaveBeenCalledTimes(1);
        const [prompt, options] = service.transform.mock.calls[0];
        expect(prompt).toContain('"id": "greet"');
        expect(prompt).toContain('"id": "tone"');
        expect(options).toMatchObject({
            model: 'gpt-6-luna',
            cwd: '/repo/one',
            timeoutMs: 120_000,
            loadDefaultMcpConfig: false,
        });
        expect(options.signal).toBeInstanceOf(AbortSignal);
        expect(options.onPermissionRequest({ kind: 'shell' }, { sessionId: 's' })).toEqual({ kind: 'reject' });

        expect(response).toMatchObject({
            model: 'gpt-6-luna',
            backend: 'copilot',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            metadata: { confidenceKind: 'self_reported', attempts: 1 },
        });
        expect(response.answers.tone).toMatchObject({ type: 'choice', choice: 'friendly' });
    });

    it('does not retry after a valid response', async () => {
        const service = createService(async () => ok(validText));
        await new CopilotDecisionBackend(service).evaluate(request, context);
        expect(service.transform).toHaveBeenCalledTimes(1);
    });

    it('makes exactly one repair attempt with the invalid output and errors, and sums usage', async () => {
        const service = createService(async () => ok('oops', { tokenUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }));
        service.transform
            .mockResolvedValueOnce(ok('{"answers":{"greet":{"type":"noul","value":0.9}}}', { tokenUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }))
            .mockResolvedValueOnce(ok(validText, { tokenUsage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }));
        const response = await new CopilotDecisionBackend(service).evaluate(request, context);

        expect(service.transform).toHaveBeenCalledTimes(2);
        const repairPrompt = service.transform.mock.calls[1][0] as string;
        expect(repairPrompt).toContain('{"answers":{"greet":{"type":"noul","value":0.9}}}');
        expect(repairPrompt).toContain("answers is missing question id 'tone'");
        expect(repairPrompt).toContain('REQUIRED OUTPUT SHAPE');
        expect(service.transform.mock.calls[1][1]).toMatchObject({ model: 'gpt-6-luna', loadDefaultMcpConfig: false });
        expect(response.metadata.attempts).toBe(2);
        expect(response.usage).toEqual({ inputTokens: 4, outputTokens: 3, totalTokens: 7 });
    });

    it('returns a typed 502 after the second invalid response and never tries a third time', async () => {
        const service = createService(async () => ok('still not json'));
        const error = await expectDecisionError(new CopilotDecisionBackend(service).evaluate(request, context), 'DECISION_INVALID_OUTPUT', 502);
        expect(service.transform).toHaveBeenCalledTimes(2);
        expect((error.details as { errors: string[] }).errors[0]).toContain('not valid JSON');
    });

    it.each([
        'not json',
        '{"answers":{"greet":{"type":"noul","value":0.9}}}',
        '{"answers":{"greet":{"type":"noul","value":"yes"},"tone":{"type":"choice","probabilities":{"friendly":1,"hostile":0}}}}',
    ])('rejects malformed output without a repair inference when disabled: %s', async text => {
        const service = createService(async () => ok(validText));
        service.transform.mockResolvedValueOnce(ok(text));
        const decisions = new DecisionService([new CopilotDecisionBackend(service)]);

        const error = await expectDecisionError(
            decisions.evaluate(body, { ...context, allowOutputRepair: false }),
            'DECISION_INVALID_OUTPUT',
            502,
        );

        expect(service.transform).toHaveBeenCalledTimes(1);
        expect(error.message).toBe('Copilot returned invalid decision output after 1 attempt.');
        expect(error.details).toEqual({ errors: expect.any(Array) });
    });

    it('returns valid single-inference results with usage and duration through the shared service', async () => {
        const service = createService(async () => ok(validText, { tokenUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }));
        let now = 0;
        const decisions = new DecisionService([new CopilotDecisionBackend(service)], () => (now += 25));

        const response = await decisions.evaluate(body, { ...context, allowOutputRepair: false });

        expect(service.transform).toHaveBeenCalledTimes(1);
        expect(response).toMatchObject({
            answers: { tone: { type: 'choice', choice: 'friendly' } },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            metadata: { attempts: 1, durationMs: 25 },
        });
    });

    it('keeps repair policy isolated between concurrent workspace calls on one shared backend', async () => {
        const service = createService(async () => ok('invalid output'));
        const decisions = new DecisionService([new CopilotDecisionBackend(service)]);

        await Promise.all([
            expectDecisionError(
                decisions.evaluate(body, { ...context, allowOutputRepair: false }),
                'DECISION_INVALID_OUTPUT', 502,
            ),
            expectDecisionError(
                decisions.evaluate(body, { workspaceId: 'ws-2', workingDirectory: '/repo/two', allowOutputRepair: true }),
                'DECISION_INVALID_OUTPUT', 502,
            ),
        ]);

        expect(service.transform.mock.calls.filter(([, options]) => options?.cwd === context.workingDirectory)).toHaveLength(1);
        expect(service.transform.mock.calls.filter(([, options]) => options?.cwd === '/repo/two')).toHaveLength(2);
    });

    it.each([undefined, false])('rejects repair policy in request bodies (context allowOutputRepair=%s)', async allowOutputRepair => {
        const service = createService(async () => ok('invalid output'));
        const decisions = new DecisionService([new CopilotDecisionBackend(service)]);

        await expectDecisionError(
            decisions.evaluate({ ...body, allowOutputRepair: true }, { ...context, allowOutputRepair }),
            'DECISION_INVALID_REQUEST', 400,
        );
        await expectDecisionError(
            decisions.evaluate({ ...body, allowOutputRepair: false }, { ...context, allowOutputRepair }),
            'DECISION_INVALID_REQUEST', 400,
        );
        expect(service.transform).not.toHaveBeenCalled();
    });

    it.each(['gpt-4.1', 'gpt-5.4-mini'])('rejects effective model %s without falling back or retrying', async effectiveModel => {
        const service = createService(async () => ok(validText, { effectiveModel }));
        await expectDecisionError(new CopilotDecisionBackend(service).evaluate(request, context), 'DECISION_MODEL_MISMATCH', 502);
        expect(service.transform).toHaveBeenCalledTimes(1);
    });

    it.each([undefined, false])('maps unavailable and missing services to 503 (allowOutputRepair=%s)', async allowOutputRepair => {
        const unavailable = createService(async () => ok(validText), false);
        const invocationContext = { ...context, allowOutputRepair };
        const error = await expectDecisionError(new CopilotDecisionBackend(unavailable).evaluate(request, invocationContext), 'DECISION_BACKEND_UNAVAILABLE', 503);
        expect(error.message).toContain('SDK missing');
        expect(unavailable.transform).not.toHaveBeenCalled();
        await expectDecisionError(new CopilotDecisionBackend(undefined).evaluate(request, invocationContext), 'DECISION_BACKEND_UNAVAILABLE', 503);
    });

    it.each([undefined, false])('maps failed and throwing invocations to 502 (allowOutputRepair=%s)', async allowOutputRepair => {
        const invocationContext = { ...context, allowOutputRepair };
        const failed = createService(async () => ({ success: false, text: '', error: 'rate limited' }));
        const error = await expectDecisionError(new CopilotDecisionBackend(failed).evaluate(request, invocationContext), 'DECISION_UPSTREAM_FAILED', 502);
        expect(error.message).toContain('rate limited');
        const throwing = createService(async () => { throw new Error('socket closed'); });
        await expectDecisionError(new CopilotDecisionBackend(throwing).evaluate(request, invocationContext), 'DECISION_UPSTREAM_FAILED', 502);
        expect(failed.transform).toHaveBeenCalledTimes(1);
        expect(throwing.transform).toHaveBeenCalledTimes(1);
    });

    it.each([1, 2])('allows slow decisions with %i attempt(s), each within its own two-minute deadline', async attempts => {
        vi.useFakeTimers();
        try {
            let calls = 0;
            const service = createService(async () => {
                calls++;
                await new Promise<void>(resolve => setTimeout(resolve, 65_000));
                return ok(attempts === 2 && calls === 1 ? 'invalid output' : validText);
            });
            const result = new CopilotDecisionBackend(service).evaluate(request, context)
                .then(response => ({ response }), error => ({ error }));

            await vi.advanceTimersByTimeAsync(30_001);
            expect(service.transform.mock.calls[0][1]?.signal?.aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(65_000 * attempts - 30_001);

            expect(await result).toMatchObject({
                response: { metadata: { attempts }, answers: { greet: { type: 'noul', value: 0.9 } } },
            });
            expect(service.transform).toHaveBeenCalledTimes(attempts);
            for (const [, options] of service.transform.mock.calls) {
                expect(options?.timeoutMs).toBe(120_000);
                expect(options?.signal?.aborted).toBe(false);
            }
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([undefined, false])('times out at the default deadline (allowOutputRepair=%s)', async allowOutputRepair => {
        vi.useFakeTimers();
        try {
            let seenSignal: AbortSignal | undefined;
            const service = createService((_prompt, options) => {
                seenSignal = options?.signal;
                return new Promise(() => {});
            });
            const result = expectDecisionError(
                new CopilotDecisionBackend(service).evaluate(request, { ...context, allowOutputRepair }), 'DECISION_TIMEOUT', 504,
            );

            await vi.advanceTimersByTimeAsync(119_999);
            expect(seenSignal?.aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(1);

            expect((await result).message).toBe('Copilot decision call timed out after 120000ms.');
            expect(seenSignal?.aborted).toBe(true);
            expect(service.transform).toHaveBeenCalledTimes(1);
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('honors an explicit timeout override with 504 and aborts the in-flight transform', async () => {
        let seenSignal: AbortSignal | undefined;
        const service = createService((_prompt, options) => {
            seenSignal = options?.signal;
            return new Promise(() => {});
        });
        await expectDecisionError(new CopilotDecisionBackend(service, { timeoutMs: 20 }).evaluate(request, context), 'DECISION_TIMEOUT', 504);
        expect(seenSignal?.aborted).toBe(true);
    });

    it.each([undefined, false])('cancels when the caller signal aborts (allowOutputRepair=%s)', async allowOutputRepair => {
        const controller = new AbortController();
        let seenSignal: AbortSignal | undefined;
        const service = createService((_prompt, options) => {
            seenSignal = options?.signal;
            setTimeout(() => controller.abort(), 5);
            return new Promise(() => {});
        });
        await expectDecisionError(
            new CopilotDecisionBackend(service).evaluate(request, { ...context, signal: controller.signal, allowOutputRepair }),
            'DECISION_CANCELLED',
            499,
        );
        expect(seenSignal?.aborted).toBe(true);
        expect(service.transform).toHaveBeenCalledTimes(1);
    });

    it('cancels immediately when the caller signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();
        const service = createService(async () => ok(validText));
        await expectDecisionError(
            new CopilotDecisionBackend(service).evaluate(request, { ...context, signal: controller.signal }),
            'DECISION_CANCELLED',
            499,
        );
    });
});

describe('TypeSafeDecisionBackend', () => {
    it('returns a stable 501 without any I/O', async () => {
        const error = await expectDecisionError(new TypeSafeDecisionBackend().evaluate(), 'DECISION_BACKEND_NOT_IMPLEMENTED', 501);
        expect(error.message).toBe('The TypeSafe decision backend is not implemented.');
    });
});

describe('DecisionService', () => {
    it('selects the requested backend, defaulting to copilot, and stamps durationMs', async () => {
        const service = createService(async () => ok(validText));
        let now = 1_000;
        const decisions = new DecisionService([new CopilotDecisionBackend(service), new TypeSafeDecisionBackend()], () => (now += 250));
        const response = await decisions.evaluate(body, context);
        expect(response.backend).toBe('copilot');
        expect(response.metadata.durationMs).toBe(250);

        await expectDecisionError(decisions.evaluate({ ...body, backend: 'typesafe' }, context), 'DECISION_BACKEND_NOT_IMPLEMENTED', 501);
        expect(service.transform).toHaveBeenCalledTimes(1);
    });

    it('validates before calling any backend', async () => {
        const service = createService(async () => ok(validText));
        const decisions = new DecisionService([new CopilotDecisionBackend(service)]);
        await expectDecisionError(decisions.evaluate({ state: 's', questions: {} }, context), 'DECISION_INVALID_REQUEST', 400);
        expect(service.transform).not.toHaveBeenCalled();
    });

    it('normalizes unexpected backend errors to 502', async () => {
        const decisions = new DecisionService([{ name: 'copilot', evaluate: async () => { throw new Error('boom'); } }]);
        const error = await expectDecisionError(decisions.evaluate(body, context), 'DECISION_UPSTREAM_FAILED', 502);
        expect(error.message).toContain('boom');
    });
});
