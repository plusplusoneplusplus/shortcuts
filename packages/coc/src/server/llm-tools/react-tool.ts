/**
 * `react` tool: the AI adds one emoji reaction to the user message it is
 * answering. The dashboard reads the call from the reply's tool calls and
 * shows the emoji under the user's bubble, so nothing else is stored.
 */

import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';

export const REACT_TOOL_DESCRIPTION =
    'React to the user message you are answering with one emoji, shown under their message. ' +
    'Use it rarely, for moments like thanks, good news or finished work (e.g. 🎉). It never replaces your reply.';

export function createReactTool() {
    return defineTool<{ emoji: string }>('react', {
        description: REACT_TOOL_DESCRIPTION,
        parameters: {
            type: 'object',
            properties: { emoji: { type: 'string', description: 'A single emoji, e.g. 🎉' } },
            required: ['emoji'],
        },
        handler: async ({ emoji }) => {
            const value = typeof emoji === 'string' ? emoji.trim() : '';
            if (!value || value.length > 16 || /[\p{L}\p{N}\s]/u.test(value)) {
                throw new Error('Expected a single emoji');
            }
            return { reacted: value };
        },
    });
}
