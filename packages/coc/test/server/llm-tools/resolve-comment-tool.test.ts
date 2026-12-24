/**
 * Unit tests for the createResolveCommentTool factory.
 */

import { describe, it, expect } from 'vitest';
import { createResolveCommentTool } from '../../../src/server/llm-tools/resolve-comment-tool';

// Minimal invocation stub for handler calls
const invocationStub = {
    sessionId: 'session-1',
    toolCallId: 'call-1',
    toolName: 'resolve_comment',
    arguments: {},
};

describe('createResolveCommentTool', () => {
    it('handler records resolved IDs', () => {
        const { tool, getResolvedIds } = createResolveCommentTool();

        const result = tool.handler({ commentId: 'c1', summary: 'fixed typo' }, invocationStub);

        expect(result).toEqual({ resolved: true, commentId: 'c1' });
        expect(getResolvedIds()).toEqual(['c1']);
    });

    it('multiple calls accumulate', () => {
        const { tool, getResolvedIds } = createResolveCommentTool();

        tool.handler({ commentId: 'c1', summary: 'fix 1' }, invocationStub);
        tool.handler({ commentId: 'c2', summary: 'fix 2' }, invocationStub);
        tool.handler({ commentId: 'c3', summary: 'fix 3' }, invocationStub);

        expect(getResolvedIds()).toEqual(['c1', 'c2', 'c3']);
    });
});
