/** The built-in prompts Admin > System Prompts lists. */

import { describe, it, expect } from 'vitest';
import { getPromptExtension, listPromptExtensions } from '../../src/server/rpc/prompt-extensions';

describe('built-in prompts', () => {
    it('are listed with their texts, and read one by one', () => {
        const prompts = listPromptExtensions();
        expect(prompts.map(p => p.id)).toEqual([
            'prompt:read-only-mode', 'prompt:task-creation', 'prompt:plan-generation', 'prompt:skill-prompt-wrapper', 'prompt:follow-up-suggestions',
        ]);
        for (const p of prompts) {
            expect(p.prompt?.text.trim(), p.id).toBeTruthy();
            expect(getPromptExtension(p.id.slice('prompt:'.length))).toEqual(p);
        }
        expect(() => getPromptExtension('nope')).toThrow(/not found/);
    });
});
