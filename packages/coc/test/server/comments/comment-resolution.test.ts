/**
 * The shared Resolve with AI path: adapters, the two prompt shapes, and the
 * enqueue contract every comment kind relies on.
 */

import { describe, it, expect, vi } from 'vitest';
import type { DiffComment } from '@plusplusoneplusplus/coc-shared';
import {
    buildDiffResolvePrompt,
    buildDocumentResolvePrompt,
    diffCommentResolveItem,
    enqueueCommentResolution,
    noteCommentResolveItem,
    taskCommentResolveItem,
    type ResolveCommentItem,
} from '../../../src/server/comments/comment-resolution';
import type { TaskComment } from '../../../src/server/tasks/comments/task-comments-manager';
import type { NoteComment } from '../../../src/server/notes/notes-comments-types';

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

const item = (overrides: Partial<ResolveCommentItem> = {}): ResolveCommentItem => ({
    id: 'x', comment: 'c', replies: [], order: 0, ...overrides,
});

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

describe('buildDocumentResolvePrompt', () => {
    it('lists items in document order with their fields and the resolve tool rules', () => {
        const prompt = buildDocumentResolvePrompt({
            displayPath: 'docs/readme.md',
            absolutePath: '/repo/docs/readme.md',
            items: [
                taskCommentResolveItem(taskComment({ id: 'late', selection: { startLine: 9, startColumn: 1, endLine: 9, endColumn: 2 } })),
                taskCommentResolveItem(taskComment({ id: 'early', author: '  Ana  ', tags: [' a ', ''], aiResponse: 'prev', replies: [{ id: 'r', author: '', text: 'hi', createdAt: '' }] })),
            ],
        });
        expect(prompt.indexOf('`early`')).toBeLessThan(prompt.indexOf('`late`'));
        expect(prompt).toContain('## File: docs/readme.md');
        expect(prompt).toContain('The document is located at: /repo/docs/readme.md');
        expect(prompt).toContain('Read it using your tools before making changes.');
        expect(prompt).toContain('### Comment 1 (Line 5)');
        expect(prompt).toContain('**Author:** Ana\n');
        expect(prompt).toContain('**Tags:** a\n');
        expect(prompt).toContain('**Previous AI Response:**\nprev');
        expect(prompt).toContain('**Replies:**\n> hi');
        expect(prompt).toContain('`resolve_comment`');
        expect(prompt).not.toContain('Additional Context from User');
    });

    it('embeds the document content when given and appends trimmed user context last', () => {
        const prompt = buildDocumentResolvePrompt({
            displayPath: 'page.md', documentContent: '# Doc', items: [noteCommentResolveItem(noteComment)], userContext: '  be brief  ',
        });
        expect(prompt).toContain('```markdown\n# Doc\n```');
        expect(prompt).not.toContain('Read it using your tools');
        expect(prompt).toContain('**Context before:** …before ');
        expect(prompt).toContain('**Replies:**\n> You: Agreed\n\n');
        expect(prompt.trimEnd().endsWith('## Additional Context from User\n\nbe brief')).toBe(true);
    });

    it('trims author and category once and omits them when whitespace-only', () => {
        const prompt = buildDocumentResolvePrompt({ displayPath: 'p', items: [item({ author: '  Ana ', category: ' style ' })] });
        expect(prompt).toContain('**Author:** Ana\n');
        expect(prompt).toContain('**Category:** style\n');
        const blank = buildDocumentResolvePrompt({ displayPath: 'p', items: [item({ author: '  ', category: ' ' })] });
        expect(blank).not.toContain('**Author:**');
        expect(blank).not.toContain('**Category:**');
    });

    it('skips an empty comment body', () => {
        expect(buildDocumentResolvePrompt({ displayPath: 'p', items: [item({ comment: '  ' })] })).not.toContain('**Comment:**');
    });
});

describe('buildDiffResolvePrompt', () => {
    it('groups items by file, names the refs and asks for tools', () => {
        const prompt = buildDiffResolvePrompt({
            files: [
                { filePath: 'src/a.ts', items: [diffCommentResolveItem(diffComment({ id: 'a' }))] },
                { filePath: 'src/empty.ts', items: [] },
                { filePath: 'src/b.ts', items: [diffCommentResolveItem(diffComment({ id: 'b' }))] },
            ],
            oldRef: 'abc^', newRef: 'abc', userContext: 'ctx',
        });
        expect(prompt).toContain('### File 1: `src/a.ts`');
        expect(prompt).toContain('### File 2: `src/b.ts`');
        expect(prompt).not.toContain('src/empty.ts');
        expect(prompt).toContain('`abc^` to `abc`');
        expect(prompt).toContain('#### Comment 1 (Diff line 10)');
        expect(prompt).toContain('comments can span files');
        expect(prompt).toContain('## Additional Context from User\n\nctx');
    });

    it('returns an empty prompt when no file has an item', () => {
        expect(buildDiffResolvePrompt({ files: [{ filePath: 'a', items: [] }], oldRef: 'a', newRef: 'b' })).toBe('');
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
