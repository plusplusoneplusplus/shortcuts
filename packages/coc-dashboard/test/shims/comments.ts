import { vi } from 'vitest';

// Comments go over CommentService (api/comments). Component tests fake them
// as `client.comments.<op>` (a CommentsApi) on the client they hand in. Route
// `commentsApi(client)` there. Tests of api/comments itself call `vi.unmock`
// on this module.
vi.mock('../../src/react/api/comments', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/comments')>();
    return {
        ...actual,
        commentsApi: ((client: { comments: unknown }) => client.comments) as unknown as typeof actual.commentsApi,
    };
});
