/**
 * New project goal: dropped files land in the project files folder pinned,
 * and the goal starts the project chat (ChatService.CreateChat, Ask mode).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const createChat = vi.fn();
vi.mock('../../../../src/react/api/rpc', () => ({
    createRpcClient: () => ({ createChat }),
    rpcTargetForBaseUrl: (baseUrl?: string) => baseUrl ?? 'local',
}));
const uploadProjectFile = vi.fn();
const pinProjectFile = vi.fn();
vi.mock('../../../../src/react/features/projects-shell/projectFilesService', () => ({
    uploadProjectFile: (...args: unknown[]) => uploadProjectFile(...args),
    pinProjectFile: (...args: unknown[]) => pinProjectFile(...args),
}));

import { ChatMode } from '@plusplusoneplusplus/coc-api';
import { goalPrompt, startProjectWithGoal } from '../../../../src/react/features/projects-shell/projectActions';

beforeEach(() => {
    vi.clearAllMocks();
    createChat.mockResolvedValue({ chat: { id: 'queue_1' } });
    uploadProjectFile.mockImplementation(async (_g: string, _f: string, file: File) => ({ path: file.name }));
    pinProjectFile.mockResolvedValue({ pinnedFiles: [] });
});

describe('startProjectWithGoal', () => {
    it('starts the project chat in Ask mode with the goal', async () => {
        await expect(startProjectWithGoal('group-p', '  Ship the parser  ', [])).resolves.toBe('queue_1');
        expect(createChat).toHaveBeenCalledWith({ projectId: 'group-p', mode: ChatMode.ASK, text: 'Ship the parser' });
        expect(uploadProjectFile).not.toHaveBeenCalled();
    });

    it('uploads and pins each file, then names them in the first message', async () => {
        const files = [new File(['a'], 'spec.md'), new File(['b'], 'data.csv')];
        await startProjectWithGoal('group-p', 'Build it', files, 'http://remote:4000');
        expect(uploadProjectFile).toHaveBeenCalledWith('group-p', '', files[0], 'http://remote:4000');
        expect(pinProjectFile).toHaveBeenCalledWith('group-p', 'spec.md', true, 'http://remote:4000');
        expect(pinProjectFile).toHaveBeenCalledWith('group-p', 'data.csv', true, 'http://remote:4000');
        expect(createChat.mock.calls[0][0].text).toBe('Build it\n\nFiles I added to the project files (pinned): `spec.md`, `data.csv`');
    });

    it('refuses an empty goal before touching the server', async () => {
        await expect(startProjectWithGoal('group-p', '   ', [new File(['a'], 'x.md')])).rejects.toThrow('Describe what you want to work on.');
        expect(uploadProjectFile).not.toHaveBeenCalled();
        expect(createChat).not.toHaveBeenCalled();
    });

    it('fails when the server returns no chat', async () => {
        createChat.mockResolvedValue({});
        await expect(startProjectWithGoal('group-p', 'Go', [])).rejects.toThrow('The project chat did not start.');
    });
});

describe('goalPrompt', () => {
    it('is the goal alone when no files came with it', () => {
        expect(goalPrompt(' Fix CI ', [])).toBe('Fix CI');
    });
});
