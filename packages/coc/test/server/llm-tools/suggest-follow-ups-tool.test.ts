import { describe, it, expect } from 'vitest';
import { createSuggestFollowUpsTool } from '../../../src/server/llm-tools/suggest-follow-ups-tool';

describe('createSuggestFollowUpsTool', () => {
    it('handler returns exactly 3 suggestions unchanged', async () => {
        const tool = createSuggestFollowUpsTool();
        const input = { suggestions: ['Q1', 'Q2', 'Q3'] };
        const result = await tool.handler(input);
        expect(result).toEqual({ suggestions: ['Q1', 'Q2', 'Q3'] });
    });
});
