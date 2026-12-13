/**
 * `update_checklist` tool: the AI keeps a short progress checklist for the
 * work it is doing. Each call replaces the whole list; the dashboard reads the
 * latest successful call from the transcript and shows it as a checklist card,
 * so nothing else is stored.
 */

import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';

export type ChecklistStepStatus = 'done' | 'in_progress' | 'pending';

export interface ChecklistArgs {
    title?: string;
    steps: Array<{ text: string; status: ChecklistStepStatus }>;
}

export const CHECKLIST_TOOL_DESCRIPTION =
    'Show the user a progress checklist for multi-step work. Post it when you start (every step pending, the first in_progress), ' +
    'then call again with the whole list each time a step finishes or starts. Steps run in order and name only your own work. ' +
    'Skip it for a quick answer or a one-step change.';

const STATUSES: readonly ChecklistStepStatus[] = ['done', 'in_progress', 'pending'];
const MAX_STEPS = 30;
const MAX_TEXT = 200;

export function createChecklistTool() {
    return defineTool<ChecklistArgs>('update_checklist', {
        description: CHECKLIST_TOOL_DESCRIPTION,
        parameters: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'A short header for the list, e.g. "Fix Safari export"' },
                steps: {
                    type: 'array',
                    description: 'Every step, in order',
                    items: {
                        type: 'object',
                        properties: {
                            text: { type: 'string', description: 'What the step does, under 200 characters' },
                            status: { type: 'string', enum: [...STATUSES] },
                        },
                        required: ['text', 'status'],
                    },
                },
            },
            required: ['steps'],
        },
        handler: async ({ steps }) => {
            if (!Array.isArray(steps) || steps.length === 0) throw new Error('Expected at least one step');
            if (steps.length > MAX_STEPS) throw new Error(`Expected at most ${MAX_STEPS} steps`);
            for (const step of steps) {
                const text = typeof step?.text === 'string' ? step.text.trim() : '';
                if (!text || text.length > MAX_TEXT) throw new Error(`Each step needs text of 1 to ${MAX_TEXT} characters`);
                if (!STATUSES.includes(step.status)) throw new Error('Each step status is done, in_progress or pending');
            }
            const done = steps.filter(step => step.status === 'done').length;
            return { updated: true, done, total: steps.length };
        },
    });
}
