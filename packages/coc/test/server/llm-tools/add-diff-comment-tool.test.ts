/**
 * Unit tests for the createAddDiffCommentTool factory.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AddDiffCommentDeps } from '../../../src/server/llm-tools/add-diff-comment-tool';
import { createAddDiffCommentTool } from '../../../src/server/llm-tools/add-diff-comment-tool';

// ============================================================================
// Mocks
// ============================================================================

const DIFF = `diff --git a/src/index.ts b/src/index.ts
--- a/src/index.ts
+++ b/src/index.ts
@@ -1,3 +1,4 @@
 import { foo } from './foo';
-import { bar } from './bar';
+import { bar } from './bar-v2';
+import { baz } from './baz';
 export function main() {}`;

const { execGitAsync } = vi.hoisted(() => ({ execGitAsync: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    execGitAsync,
}));

const invocationStub = {
    sessionId: 'session-1',
    toolCallId: 'call-1',
    toolName: 'add_diff_comment',
    arguments: {},
};

function createMockDeps(overrides?: Partial<AddDiffCommentDeps>): AddDiffCommentDeps {
    return {
        manager: {
            addComment: vi.fn().mockResolvedValue({
                id: 'comment-uuid-1',
                context: { repositoryId: 'ws-1', filePath: 'src/index.ts', oldRef: 'abc123^', newRef: 'abc123' },
                selection: { diffLineStart: 3, diffLineEnd: 4, side: 'added', startColumn: 0, endColumn: 0 },
                selectedText: "import { bar } from './bar-v2';",
                comment: 'Consider renaming',
                status: 'open',
                author: 'AI',
                tags: ['general'],
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
            }),
            hashContext: vi.fn().mockReturnValue('deadbeef'.repeat(8)),
        } as any,
        workspaceId: 'ws-1',
        commitHash: 'abc123',
        parentHash: 'abc122',
        workingDirectory: '/repo',
        getWsServer: vi.fn().mockReturnValue({
            broadcastProcessEvent: vi.fn(),
        }),
        ...overrides,
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('createAddDiffCommentTool', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        execGitAsync.mockReset().mockResolvedValue(DIFF);
    });

    it('handler calls manager.addComment with correct shape', async () => {
        const deps = createMockDeps();
        const { tool } = createAddDiffCommentTool(deps);

        const result = await tool.handler(
            {
                filePath: 'src/index.ts',
                lineStart: 2,
                lineEnd: 3,
                side: 'added',
                comment: 'Consider renaming this import',
            },
            invocationStub,
        );

        expect(result).toEqual({
            success: true,
            commentId: 'comment-uuid-1',
            filePath: 'src/index.ts',
        });

        expect(deps.manager.addComment).toHaveBeenCalledOnce();
        const [wsId, context, commentData] = (deps.manager.addComment as any).mock.calls[0];
        expect(wsId).toBe('ws-1');
        expect(context.repositoryId).toBe('ws-1');
        expect(context.filePath).toBe('src/index.ts');
        expect(context.oldRef).toBe('abc123^');
        expect(context.newRef).toBe('abc123');
        expect(commentData.author).toBe('AI');
        expect(commentData.status).toBe('open');
    });

    it('handler broadcasts WebSocket event', async () => {
        const deps = createMockDeps();
        const { tool } = createAddDiffCommentTool(deps);
        const broadcastSpy = deps.getWsServer!()!.broadcastProcessEvent;

        await tool.handler(
            {
                filePath: 'src/index.ts',
                lineStart: 2,
                side: 'added',
                comment: 'Review this',
            },
            invocationStub,
        );

        expect(broadcastSpy).toHaveBeenCalledOnce();
        expect(broadcastSpy).toHaveBeenCalledWith({
            type: 'diff-comment-updated',
            action: 'added',
            workspaceId: 'ws-1',
            storageKey: 'deadbeef'.repeat(8),
            comment: expect.objectContaining({ id: 'comment-uuid-1' }),
        });
    });

    it('tracks added comments for post-execution summary', async () => {
        const deps = createMockDeps();
        const { tool, getAddedComments } = createAddDiffCommentTool(deps);

        expect(getAddedComments()).toEqual([]);

        await tool.handler(
            {
                filePath: 'src/index.ts',
                lineStart: 2,
                side: 'added',
                comment: 'First comment',
                category: 'bug',
            },
            invocationStub,
        );

        const added = getAddedComments();
        expect(added).toHaveLength(1);
        expect(added[0]).toEqual({
            commentId: 'comment-uuid-1',
            filePath: 'src/index.ts',
            lineStart: 2,
            lineEnd: 2,
            category: 'bug',
        });
    });

    it('handler works when getWsServer returns undefined', async () => {
        const deps = createMockDeps({ getWsServer: () => undefined });
        const { tool } = createAddDiffCommentTool(deps);

        const result = await tool.handler(
            { filePath: 'src/index.ts', lineStart: 2, side: 'added', comment: 'c1' },
            invocationStub,
        );

        expect(result).toEqual({ success: true, commentId: 'comment-uuid-1', filePath: 'src/index.ts' });
    });
});
