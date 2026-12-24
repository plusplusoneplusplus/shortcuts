import { describe, it, expect, vi } from 'vitest';
import { createUpdateProjectInstructionsTool } from '../../../src/server/llm-tools/update-project-instructions-tool';

function setup(current?: string) {
    const instructions = {
        read: vi.fn().mockReturnValue(current),
        write: vi.fn().mockResolvedValue(undefined),
    };
    const tool = createUpdateProjectInstructionsTool({ projectId: 'group-p', instructions });
    const call = (args: unknown) => tool.handler(args as never, {} as never);
    return { tool, instructions, call };
}

describe('update_project_instructions', () => {
    it('replaces the bound project\'s instructions and returns the previous text', async () => {
        const { tool, instructions, call } = setup('Old rule.');
        expect(tool.name).toBe('update_project_instructions');
        expect(await call({ instructions: 'Old rule.\nNew rule.' })).toEqual({ updated: true, length: 19, previous: 'Old rule.' });
        expect(instructions.read).toHaveBeenCalledWith('group-p');
        expect(instructions.write).toHaveBeenCalledWith('group-p', 'Old rule.\nNew rule.');
    });
});
