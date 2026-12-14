import { vi } from 'vitest';

// Comments go over CommentService (api/comments). Component tests fake them
// either as `client.comments.<op>` (a CommentsApi) on the client they hand
// in, or as fetches to the old `/api/workspaces/:ws/comments` routes; route
// `commentsApi(client)` to the first, else to a test-only REST client
// (test/helpers/rest-comments-client.ts). Tests of api/comments itself call
// `vi.unmock` on this module.
vi.mock('../../src/react/api/comments', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/comments')>();
    const { restCommentsFor } = await import('../helpers/rest-comments-client');
    return {
        ...actual,
        commentsApi: ((client: { comments?: unknown; options: never }) => client.comments ?? restCommentsFor(client)) as unknown as typeof actual.commentsApi,
    };
});
