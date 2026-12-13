/**
 * `update_project_instructions` — lets a project orchestrator rewrite its own
 * project's instructions (the standing rules every chat in the project reads).
 *
 * It is the one setting an orchestrator may change, and only for the project
 * it belongs to: the project id is bound by the server, never taken from the
 * model. The dashboard renders a finished call as an inline
 * "Updated project instructions · Manage" row rather than a tool card.
 */

import { defineTool, type Tool } from '@plusplusoneplusplus/coc-agent-sdk';

export const UPDATE_PROJECT_INSTRUCTIONS_TOOL_NAME = 'update_project_instructions';

/** Longest instructions accepted (same limit as the Project settings dialog). */
export const UPDATE_PROJECT_INSTRUCTIONS_MAX_LENGTH = 16_000;

/** Server-bound capability that reads and writes a project's instructions. */
export interface ProjectInstructionsCapability {
    /** Current instructions, or `undefined` when the project has none. Throws when the project does not exist. */
    read(projectId: string): Promise<string | undefined> | string | undefined;
    /** Replace the instructions (`''` clears them) and notify open dashboards. */
    write(projectId: string, instructions: string): Promise<void>;
}

export interface UpdateProjectInstructionsArgs {
    instructions: string;
}

export interface UpdateProjectInstructionsResult {
    updated: true;
    /** Characters saved (0 when cleared). */
    length: number;
    cleared?: true;
    /** The text before this update, so the change can be undone or shown. */
    previous?: string;
}

export function createUpdateProjectInstructionsTool(deps: {
    projectId: string;
    instructions: ProjectInstructionsCapability;
}): Tool<UpdateProjectInstructionsArgs> {
    return defineTool<UpdateProjectInstructionsArgs>(UPDATE_PROJECT_INSTRUCTIONS_TOOL_NAME, {
        description:
            'Replace this project\'s instructions: the standing rules every chat and thread in the project reads on each turn. '
            + 'Use it when the user asks you to add, change or remove a standing rule. Pass the COMPLETE new text: start from the current '
            + 'instructions (shown in your project context), keep everything the user did not ask to change, and edit only what they asked. '
            + `At most ${UPDATE_PROJECT_INSTRUCTIONS_MAX_LENGTH.toLocaleString('en-US')} characters. An empty string clears them.`,
        parameters: {
            type: 'object',
            properties: {
                instructions: {
                    type: 'string',
                    description: 'The full new project instructions.',
                },
            },
            required: ['instructions'],
        },
        handler: async (args): Promise<UpdateProjectInstructionsResult | { error: string }> => {
            const text = typeof args?.instructions === 'string' ? args.instructions : undefined;
            if (text === undefined) return { error: 'instructions must be a string' };
            if (text.length > UPDATE_PROJECT_INSTRUCTIONS_MAX_LENGTH) {
                return { error: `instructions must be at most ${UPDATE_PROJECT_INSTRUCTIONS_MAX_LENGTH} characters (got ${text.length})` };
            }
            try {
                const previous = await deps.instructions.read(deps.projectId);
                const next = text.trim() ? text : '';
                await deps.instructions.write(deps.projectId, next);
                return {
                    updated: true,
                    length: next.length,
                    ...(next ? {} : { cleared: true as const }),
                    ...(previous ? { previous } : {}),
                };
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
}
