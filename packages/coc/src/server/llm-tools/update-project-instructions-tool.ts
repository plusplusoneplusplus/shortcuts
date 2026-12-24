/**
 * `update_project_instructions` — lets a project orchestrator rewrite its own
 * project's instructions (the standing rules every chat in the project reads).
 *
 * It is the one setting an orchestrator may change, and only for the project
 * it belongs to: the project id is bound by the server, never taken from the
 * model. The dashboard renders a finished call as an inline
 * "Updated project instructions · Manage" row rather than a tool card.
 */

import { nativeTool } from './native-tool';

/** Server-bound capability that reads and writes a project's instructions. */
export interface ProjectInstructionsCapability {
    /** Current instructions, or `undefined` when the project has none. Throws when the project does not exist. */
    read(projectId: string): Promise<string | undefined> | string | undefined;
    /** Replace the instructions (`''` clears them) and notify open dashboards. */
    write(projectId: string, instructions: string): Promise<void>;
}

export function createUpdateProjectInstructionsTool({ projectId, instructions }: {
    projectId: string;
    instructions: ProjectInstructionsCapability;
}) {
    return nativeTool<{ instructions: string }>('update_project_instructions', {
        served: true,
        context: () => ({ projectId }),
        host: {
            'instructions.read': () => instructions.read(projectId),
            'instructions.write': (text: string) => instructions.write(projectId, text),
        },
    });
}
