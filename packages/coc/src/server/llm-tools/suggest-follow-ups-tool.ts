/**
 * Factory that creates a `suggest_follow_ups` custom tool for the Copilot SDK.
 * Ordinary chats request three actions; opted-in Sentinel chats offer one to three
 * actions only when useful. The handler preserves their order and count.
 */

import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';

const FOLLOW_UP_ACTION_GUIDANCE =
    'Write your full answer as normal visible text before calling this tool — never leave the answer only in your reasoning. ' +
    'The tool shows the suggestions to the user directly, so never mention them in your text: no lead-in such as "Here are some suggestions", ' +
    'no list or recap of them, and no comment after the call such as "I suggested three follow-ups". ' +
    'If the suggestions are all you have to add, call the tool with no filler text. This covers only the suggestions; keep task details the user needs in your answer. ' +
    'Each suggestion is a short imperative action phrase, not a question.';

/** Tool description; also shown read-only in the admin prompt catalog. */
export const SUGGEST_FOLLOW_UPS_DESCRIPTION =
    'At the end of your response, call this to suggest exactly 3 follow-up actions. ' + FOLLOW_UP_ACTION_GUIDANCE;

export interface FollowUpSuggestion {
    suggestions: string[];
}

/**
 * Create a suggest_follow_ups custom tool definition for the Copilot SDK.
 * Pass the returned object in the `tools` array of SendMessageOptions / ISessionOptions.
 */
export function createSuggestFollowUpsTool() {
    return defineTool<FollowUpSuggestion>('suggest_follow_ups', {
        description: SUGGEST_FOLLOW_UPS_DESCRIPTION,
        parameters: {
            type: 'object',
            properties: {
                suggestions: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 3,
                    maxItems: 3,
                    description: `3 short follow-up action phrases the user might take next (imperative, not questions)`,
                },
            },
            required: ['suggestions'],
        },
        handler: async (args: FollowUpSuggestion) => {
            return { suggestions: args.suggestions };
        },
    });
}
