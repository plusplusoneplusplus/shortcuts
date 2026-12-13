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

    it('clears the instructions on an empty or blank string', async () => {
        const { instructions, call } = setup();
        expect(await call({ instructions: '   ' })).toEqual({ updated: true, length: 0, cleared: true });
        expect(instructions.write).toHaveBeenCalledWith('group-p', '');
    });

    it('rejects a missing or over-long text without writing', async () => {
        const { instructions, call } = setup();
        expect(await call({})).toEqual({ error: 'instructions must be a string' });
        expect(await call({ instructions: 'x'.repeat(16_001) })).toEqual({ error: expect.stringContaining('at most 16000') });
        expect(instructions.write).not.toHaveBeenCalled();
    });

    it('returns an error result instead of throwing', async () => {
        const { instructions, call } = setup();
        instructions.write.mockRejectedValue(new Error('Project not found'));
        expect(await call({ instructions: 'Rule' })).toEqual({ error: 'Project not found' });
    });
});
