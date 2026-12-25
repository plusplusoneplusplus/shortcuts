/** The enqueue contract every "Resolve with AI" chat relies on. */

import { describe, it, expect, vi } from 'vitest';
import { enqueueCommentResolution } from '@plusplusoneplusplus/coc-native';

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
