import { CocToolRuntime } from '@plusplusoneplusplus/coc-agent-sdk';
import { describe, it, expect } from 'vitest';
import { createSuggestFollowUpsTool } from '../../../src/server/llm-tools/suggest-follow-ups-tool';

describe('createSuggestFollowUpsTool', () => {
    it('returns a tool with name "suggest_follow_ups"', () => {
        const tool = createSuggestFollowUpsTool();
        expect(tool.name).toBe('suggest_follow_ups');
    });

    it('has description, parameters, and handler properties', () => {
        const tool = createSuggestFollowUpsTool();
        expect(tool.description).toBeDefined();
        expect(typeof tool.description).toBe('string');
        expect(tool.parameters).toBeDefined();
        expect(tool.handler).toBeDefined();
        expect(typeof tool.handler).toBe('function');
    });

    it('tells the model to write its answer as visible text before calling', () => {
        // Regression: Claude sometimes left the whole answer in thinking and only
        // called this tool, so the chat showed nothing but a closing line.
        const tool = createSuggestFollowUpsTool();
        expect(tool.description).toMatch(/full answer as normal visible text before calling this tool/);
    });

    it('forbids narrating the suggestions in text', () => {
        // Regression: models announced ("Here are some suggestions"), re-listed, or
        // commented after the call ("I suggested three follow-ups") even though the
        // tool already renders the chips.
        const { description } = createSuggestFollowUpsTool();
        expect(description).toContain('The tool shows the suggestions to the user directly, so never mention them in your text');
        expect(description).toMatch(/no lead-in/);
        expect(description).toMatch(/no list or recap of them/);
        expect(description).toMatch(/no comment after the call/);
        expect(description).toContain('call the tool with no filler text');
        expect(description).toContain('keep task details the user needs in your answer');
        expect(description).not.toMatch(/always call this tool/);
    });

    it('parameters match the expected JSON schema', () => {
        const tool = createSuggestFollowUpsTool();
        const params = tool.parameters as Record<string, unknown>;
        expect(params).toEqual({
            type: 'object',
            properties: {
                suggestions: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 3,
                    maxItems: 3,
                    description: '3 short follow-up action phrases the user might take next (imperative, not questions)',
                },
            },
            required: ['suggestions'],
        });
    });

    it('handler returns exactly 3 suggestions unchanged', async () => {
        const tool = createSuggestFollowUpsTool();
        const input = { suggestions: ['Q1', 'Q2', 'Q3'] };
        const result = await tool.handler(input);
        expect(result).toEqual({ suggestions: ['Q1', 'Q2', 'Q3'] });
    });

    it('handler is a passthrough — output equals input (deep equality)', async () => {
        const tool = createSuggestFollowUpsTool();
        const input = { suggestions: ['How does auth work?', 'Show me the API routes', 'Generate the fix'] };
        const result = await tool.handler(input);
        expect(result).toEqual(input);
    });

});
