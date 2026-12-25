import { describe, expect, it } from 'vitest';
import { APIError } from '../../src/server/errors';
import {
    AiSelectionParseError,
    isReasoningEffort,
    parseAiSelection,
    parseChatProvider,
    parseReasoningEffort,
} from '../../src/server/tasks/ai-selection';
import { parseAiSelection as parseRequestSelection } from '../../src/server/shared/ai-selection';
import { parseRalphAiSelection } from '../../src/server/ralph/ralph-options';

describe('shared AI selection parsing', () => {
    it('keeps omitted selections undefined without applying defaults', () => {
        const selection = parseAiSelection({});
        expect(Object.keys(selection)).toEqual(['provider', 'model', 'reasoningEffort']);
        expect(selection).toStrictEqual({ provider: undefined, model: undefined, reasoningEffort: undefined });
    });

    it.each(['copilot', 'codex', 'claude', 'freehand'])('accepts provider %s', provider => {
        expect(parseAiSelection({ provider }).provider).toBe(provider);
    });

    it.each(['low', 'medium', 'high', 'xhigh'])('accepts effort %s', reasoningEffort => {
        expect(parseAiSelection({ config: { reasoningEffort } }).reasoningEffort).toBe(reasoningEffort);
        expect(isReasoningEffort(reasoningEffort)).toBe(true);
    });

    it.each([null, '', 'auto', 'COPILOT', 1, false, {}, []])('rejects invalid provider %j', provider => {
        expect(() => parseChatProvider(provider)).toThrow(AiSelectionParseError);
        expect(() => parseChatProvider(provider)).toThrow(
            `Invalid provider: '${String(provider)}'. Valid providers: copilot, codex, claude, freehand`,
        );
    });

    it.each([null, '', 'max', 'HIGH', 1, false, {}, []])('rejects invalid effort %j', reasoningEffort => {
        expect(isReasoningEffort(reasoningEffort)).toBe(false);
        expect(() => parseReasoningEffort(reasoningEffort)).toThrow(
            `Invalid reasoningEffort: '${String(reasoningEffort)}'. Valid reasoningEffort values: low, medium, high, xhigh`,
        );
    });

    it.each([null, [], false, '', 1])('rejects malformed config %j', config => {
        expect(() => parseAiSelection({ config })).toThrow('config must be an object');
    });

    it('trims models, omits null/blank models and rejects non-string models', () => {
        expect(parseAiSelection({ config: { model: '  model-id  ' } }).model).toBe('model-id');
        for (const model of [undefined, null, '', '  ']) {
            expect(parseAiSelection({ config: { model } }).model).toBeUndefined();
        }
        for (const model of [1, false, {}, []]) {
            expect(() => parseAiSelection({ config: { model } })).toThrow('config.model must be a string');
        }
    });

    it('preserves provider/config/model/effort validation order', () => {
        expect(() => parseAiSelection({ provider: 'invalid', config: null })).toThrow('Invalid provider');
        expect(() => parseAiSelection({ config: { model: 1, reasoningEffort: 'invalid' } }))
            .toThrow('config.model must be a string');
    });

    it('converts only selection errors to HTTP 400', () => {
        try {
            parseRequestSelection({ provider: 'auto' });
            expect.unreachable();
        } catch (error) {
            expect(error).toBeInstanceOf(APIError);
            expect(error).toMatchObject({
                statusCode: 400,
                message: "Invalid provider: 'auto'. Valid providers: copilot, codex, claude, freehand",
            });
        }
    });
});

describe('caller-specific AI selection semantics', () => {
    it.each([undefined, null, [], 'invalid', { config: null }, { config: 3 }, { config: { model: 7 } }])(
        'Ralph tolerates non-record selections and unusable config/models: %j', body => {
            expect(parseRalphAiSelection(body)).toStrictEqual({
                value: {
                    provider: undefined, model: undefined, reasoningEffort: undefined,
                    effortTier: undefined, autoProviderRouting: undefined,
                },
            });
        },
    );

    it('Ralph retains nullish nested effort fallback, tier fallback and exact opt-in', () => {
        expect(parseRalphAiSelection({
            provider: 'codex',
            reasoningEffort: 'high',
            effortTier: 'low',
            config: { model: '  model-id  ', reasoningEffort: null, effortTier: null },
            autoProviderRouting: true,
        })).toStrictEqual({
            value: {
                provider: 'codex', model: 'model-id', reasoningEffort: 'high',
                effortTier: 'low', autoProviderRouting: true,
            },
        });
        expect(parseRalphAiSelection({
            reasoningEffort: 'invalid', config: { reasoningEffort: 'medium' }, autoProviderRouting: 'true',
        })).toMatchObject({ value: { reasoningEffort: 'medium', autoProviderRouting: false } });
    });

    it('Ralph preserves omitted versus explicitly disabled Auto selection', () => {
        expect(parseRalphAiSelection({})).toMatchObject({ value: { autoProviderRouting: undefined } });
        for (const autoProviderRouting of [false, null, '', 'true', 1]) {
            expect(parseRalphAiSelection({ autoProviderRouting }))
                .toMatchObject({ value: { autoProviderRouting: false } });
        }
    });

    it('Ralph returns detailed errors, rejecting empty effort rather than falling back', () => {
        expect(parseRalphAiSelection({ provider: null })).toStrictEqual({
            error: "Invalid provider: 'null'. Valid providers: copilot, codex, claude, freehand",
        });
        expect(parseRalphAiSelection({ config: { reasoningEffort: '' }, reasoningEffort: 'high' })).toStrictEqual({
            error: "Invalid reasoningEffort: ''. Valid reasoningEffort values: low, medium, high, xhigh",
        });
    });
});
