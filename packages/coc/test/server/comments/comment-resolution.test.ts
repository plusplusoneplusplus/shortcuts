/**
 * The shared Resolve with AI path: adapters, the two prompt shapes, and the
 * enqueue contract every comment kind relies on.
 */

import { describe, it, expect, vi } from 'vitest';
import type { DiffComment } from '@plusplusoneplusplus/coc-shared';
import {
    diffCommentResolveItem,
    enqueueCommentResolution,
    noteCommentResolveItem,
    taskCommentResolveItem,
} from '@plusplusoneplusplus/coc-native';
import type { TaskComment } from '../../../src/server/tasks/comments/task-comments-manager';
import type { NoteComment } from '../../../src/server/notes/notes-comments-handler';

const taskComment = (overrides: Partial<TaskComment> = {}): TaskComment => ({
    id: 't1', filePath: 'docs/readme.md',
    selection: { startLine: 5, startColumn: 1, endLine: 5, endColumn: 20 },
    selectedText: 'Some text', comment: 'Fix this', status: 'open',
    createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z', replies: [],
    ...overrides,
} as TaskComment);

const diffComment = (overrides: Partial<DiffComment> = {}): DiffComment => ({
    id: 'd1',
    context: { repositoryId: 'repo', filePath: 'src/app.ts', oldRef: 'abc^', newRef: 'abc' },
    selection: { diffLineStart: 10, diffLineEnd: 12, side: 'right', startColumn: 0, endColumn: 20 },
    selectedText: 'const x = 1;', comment: 'Use let', status: 'open',
    createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
    ...overrides,
} as DiffComment);

const noteComment: NoteComment = {
    id: 'n1', status: 'open', createdAt: '2024-01-02T00:00:00Z', updatedAt: '2024-01-02T00:02:00Z',
    anchor: { quotedText: 'the quoted span', prefix: 'before ', suffix: ' after' },
    selectedText: 'the quoted span',
    comment: 'Tighten this',
    replies: [
        { id: 'r', author: 'You', text: 'Agreed', createdAt: '2024-01-02T00:01:00Z' },
        { id: 'e', author: 'You', text: '   ', createdAt: '2024-01-02T00:02:00Z' },
    ],
};

describe('adapters', () => {
    it('turns a task comment into a line-located item with its thread', () => {
        expect(taskCommentResolveItem(taskComment({
            author: 'Ana', category: 'style', tags: ['a'], aiResponse: 'prev',
            replies: [{ id: 'r', author: 'Bo', text: 'ok', createdAt: '' }],
        }))).toEqual({
            id: 't1', location: 'Line 5', selectedText: 'Some text', comment: 'Fix this',
            author: 'Ana', category: 'style', tags: ['a'], previousAiResponse: 'prev',
            replies: [{ author: 'Bo', text: 'ok' }], order: 5,
        });
    });

    it('labels diff comments by diff line, and whole-file comments without selected text', () => {
        expect(diffCommentResolveItem(diffComment())).toMatchObject({ location: 'Diff line 10', selectedText: 'const x = 1;', order: 10 });
        const whole = diffCommentResolveItem(diffComment({ scope: 'file' } as Partial<DiffComment>));
        expect(whole.location).toBe('Whole file');
        expect(whole.selectedText).toBeUndefined();
    });

    it('maps a note comment with its anchor context and replies', () => {
        const result = noteCommentResolveItem(noteComment);
        expect(result).toMatchObject({
            id: 'n1', selectedText: 'the quoted span', contextBefore: 'before ', contextAfter: ' after', comment: 'Tighten this',
        });
        expect(result.replies.map(r => r.text)).toEqual(['Agreed', '   ']);
    });
});

describe('enqueueCommentResolution', () => {
    it('enqueues a chat with the resolve-comments tool on the workspace queue', () => {
        const enqueue = vi.fn(() => 'task-1');
        const bridge = {
            getOrCreateBridge: vi.fn(),
            registry: { getQueueForRepo: vi.fn(() => ({ enqueue })) },
        } as any;
        const id = enqueueCommentResolution(bridge, {
            workspaceId: 'ws', rootPath: '/repo', prompt: 'P', mode: 'ask', files: ['docs/a.md'],
            binding: { resolveComments: { documentUri: 'docs/a.md' } }, skills: ['s'], displayName: 'Resolve comments: docs/a.md',
        });
        expect(id).toBe('task-1');
        expect(bridge.getOrCreateBridge).toHaveBeenCalledWith('/repo');
        expect(bridge.registry.getQueueForRepo).toHaveBeenCalledWith('/repo');
        const input = (enqueue.mock.calls[0] as any[])[0];
        expect(input).toMatchObject({
            type: 'chat', repoId: 'ws', displayName: 'Resolve comments: docs/a.md',
            payload: {
                kind: 'chat', mode: 'ask', prompt: 'P', tools: ['resolve-comments'], workspaceId: 'ws', workingDirectory: '/repo',
                context: { resolveComments: { documentUri: 'docs/a.md' }, skills: ['s'] },
            },
        });
        expect(input.payload.context.files).toHaveLength(1);
        expect(input.payload.context.files[0]).toMatch(/docs[\\/]a\.md$/);
    });

    it('leaves files and skills out when there are none', () => {
        const enqueue = vi.fn(() => 'id');
        const bridge = { getOrCreateBridge: vi.fn(), registry: { getQueueForRepo: () => ({ enqueue }) } } as any;
        enqueueCommentResolution(bridge, { workspaceId: 'ws', rootPath: '/r', prompt: 'P', mode: 'autopilot', binding: { b: 1 }, displayName: 'd' });
        expect((enqueue.mock.calls[0] as any[])[0].payload.context).toEqual({ b: 1 });
    });
});
