import { afterEach, describe, expect, it } from 'vitest';
import { CocClient, CommentsClient } from '../../src';
import { startMockServer, type MockServer } from '../mock-server';
import { createMockAdapter } from './helpers';

const selection = { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 };
const storageKey = 'a'.repeat(64);

describe('CommentsClient', () => {
  it('addresses file comments by kind and task path key', async () => {
    const adapter = createMockAdapter({ comments: [], comment: { id: 'c1' }, reply: { id: 'r1' }, counts: { 'a.md': 1 } });
    const client = new CommentsClient(adapter);

    await client.list('repo/a', 'file', 'folder/task.md');
    await client.get('repo/a', 'file', 'folder/task.md', 'comment/1');
    await client.create('repo/a', 'file', 'folder/task.md', { filePath: 'folder/task.md', selection, selectedText: 'x', comment: 'fix' });
    await client.update('repo/a', 'file', 'folder/task.md', 'comment/1', { status: 'resolved' });
    await client.addReply('repo/a', 'file', 'folder/task.md', 'comment/1', { text: 'reply', author: 'me' });
    await client.askAI('repo/a', 'file', 'folder/task.md', 'comment/1', { commandId: 'clarify' });
    await client.resolve('repo/a', 'file', 'folder/task.md', { documentContent: '# Doc', commentId: 'comment/1' });
    await client.delete('repo/a', 'file', 'folder/task.md', 'comment/1');
    await expect(client.counts('repo/a', 'file')).resolves.toEqual({ 'a.md': 1 });

    const key = { kind: 'file', key: 'folder/task.md' };
    expect(adapter.calls).toMatchObject([
      { path: '/workspaces/repo%2Fa/comments', options: { query: key } },
      { path: '/workspaces/repo%2Fa/comments/comment%2F1', options: { query: key } },
      { path: '/workspaces/repo%2Fa/comments', options: { method: 'POST', query: key, body: { comment: 'fix' } } },
      { path: '/workspaces/repo%2Fa/comments/comment%2F1', options: { method: 'PATCH', query: key, body: { status: 'resolved' } } },
      { path: '/workspaces/repo%2Fa/comments/comment%2F1/replies', options: { method: 'POST', query: key, body: { text: 'reply' } } },
      { path: '/workspaces/repo%2Fa/comments/comment%2F1/ask-ai', options: { method: 'POST', query: key, body: { commandId: 'clarify' } } },
      { path: '/workspaces/repo%2Fa/comments/resolve', options: { method: 'POST', query: key, body: { commentId: 'comment/1' } } },
      { path: '/workspaces/repo%2Fa/comments/comment%2F1', options: { method: 'DELETE', query: key } },
      { path: '/workspaces/repo%2Fa/comments/counts', options: { query: { kind: 'file' } } },
    ]);
  });

  it('lists, counts and totals diff comments across a workspace', async () => {
    const adapter = createMockAdapter({ comments: [{ id: 'c1' }], counts: { 'src/a.ts': 2 }, totals: { abc: 3 } });
    const client = new CommentsClient(adapter);

    await expect(client.listAll('repo-a', 'diff', { oldRef: 'abc^', newRef: 'abc' })).resolves.toEqual([{ id: 'c1' }]);
    await client.counts('repo-a', 'diff', { oldRef: 'abc^', newRef: 'abc', status: ['open', 'resolved'] });
    await expect(client.totals('repo-a', 'diff', { commits: ['abc', 'def'], status: 'open' })).resolves.toEqual({ abc: 3 });
    await client.create('repo-a', 'diff', undefined, { context: {}, scope: 'file', selectedText: '', comment: 'fix' });

    expect(adapter.calls).toMatchObject([
      { path: '/workspaces/repo-a/comments', options: { query: { kind: 'diff', oldRef: 'abc^', newRef: 'abc' } } },
      { path: '/workspaces/repo-a/comments/counts', options: { query: { kind: 'diff', oldRef: 'abc^', newRef: 'abc', status: 'open,resolved' } } },
      { path: '/workspaces/repo-a/comments/totals', options: { query: { kind: 'diff', commits: 'abc,def', status: 'open' } } },
      { path: '/workspaces/repo-a/comments', options: { method: 'POST', query: { kind: 'diff', key: undefined }, body: { scope: 'file' } } },
    ]);
  });

  it('scopes note comments by path and notes root, and edits replies', async () => {
    const adapter = createMockAdapter({ comment: { id: 'c1' }, reply: { id: 'r1' }, taskId: 'task-1' });
    const client = new CommentsClient(adapter);
    const note = { key: 'Notebook/Page.md', root: 'docs/notes' };
    const anchor = { quotedText: 'x', prefix: '', suffix: '' };

    await client.list('repo-a', 'note', note);
    await client.create('repo-a', 'note', note, { anchor, comment: 'Hi' });
    await client.update('repo-a', 'note', 'Page.md', 'c1', { status: 'open', resolvedAt: null });
    await client.updateReply('repo-a', 'note', note, 'c1', 'r/1', 'Edited');
    await client.deleteReply('repo-a', 'note', note, 'c1', 'r/1');
    await client.resolve('repo-a', 'note', note, { documentContent: '# Doc', commentId: 'c1' });

    expect(adapter.calls).toMatchObject([
      { path: '/workspaces/repo-a/comments', options: { query: { kind: 'note', key: 'Notebook/Page.md', root: 'docs/notes' } } },
      { path: '/workspaces/repo-a/comments', options: { method: 'POST', query: { kind: 'note', key: 'Notebook/Page.md', root: 'docs/notes' }, body: { anchor, comment: 'Hi' } } },
      { path: '/workspaces/repo-a/comments/c1', options: { method: 'PATCH', query: { kind: 'note', key: 'Page.md' }, body: { status: 'open', resolvedAt: null } } },
      { path: '/workspaces/repo-a/comments/c1/replies/r%2F1', options: { method: 'PATCH', query: { kind: 'note', root: 'docs/notes' }, body: { text: 'Edited' } } },
      { path: '/workspaces/repo-a/comments/c1/replies/r%2F1', options: { method: 'DELETE', query: { kind: 'note', key: 'Notebook/Page.md' } } },
      { path: '/workspaces/repo-a/comments/resolve', options: { method: 'POST', query: { kind: 'note', root: 'docs/notes' }, body: { documentContent: '# Doc', commentId: 'c1' } } },
    ]);
  });

  it('addresses artifact comments by record id', async () => {
    const adapter = createMockAdapter({ comment: { id: 'c1' }, comments: [] });
    const client = new CommentsClient(adapter);

    await client.list('repo-a', 'artifact', 'doc-123');
    await client.create('repo-a', 'artifact', 'doc-123', { selectedText: 'alpha', comment: 'Rename' });
    await client.update('repo-a', 'artifact', 'doc-123', 'c1', { status: 'sent' });

    expect(adapter.calls).toMatchObject([
      { path: '/workspaces/repo-a/comments', options: { query: { kind: 'artifact', key: 'doc-123' } } },
      { path: '/workspaces/repo-a/comments', options: { method: 'POST', query: { kind: 'artifact', key: 'doc-123' }, body: { selectedText: 'alpha', comment: 'Rename' } } },
      { path: '/workspaces/repo-a/comments/c1', options: { method: 'PATCH', query: { kind: 'artifact', key: 'doc-123' }, body: { status: 'sent' } } },
    ]);
  });

  it('returns empty collections when the server omits them', async () => {
    const client = new CommentsClient(createMockAdapter({}));
    await expect(client.list('repo-a', 'diff', storageKey)).resolves.toEqual([]);
    await expect(client.counts('repo-a', 'diff')).resolves.toEqual({});
    await expect(client.totals('repo-a', 'diff', { commits: [] })).resolves.toEqual({});
  });
});

describe('CommentsClient mock server contract', () => {
  let mock: MockServer | undefined;

  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it('sends kind and key as query parameters over HTTP', async () => {
    mock = await startMockServer();
    mock.on('GET', '/api/workspaces/repo-a/comments', { body: { comments: [] } });
    mock.on('PATCH', '/api/workspaces/repo-a/comments/comment%2Fid', { body: { comment: { id: 'comment/id', status: 'resolved' } } });
    mock.on('POST', '/api/workspaces/repo-a/comments/resolve', { status: 202, body: { taskId: 'task-1', totalCount: 2 } });
    const client = new CocClient({ baseUrl: mock.url, fetch: globalThis.fetch });

    await expect(client.comments.listAll('repo-a', 'diff', { oldRef: 'abc^', newRef: 'abc' })).resolves.toEqual([]);
    await expect(client.comments.update('repo-a', 'diff', storageKey, 'comment/id', { status: 'resolved' }))
      .resolves.toEqual({ id: 'comment/id', status: 'resolved' });
    await expect(client.comments.resolve('repo-a', 'diff', undefined, { oldRef: 'abc^', newRef: 'abc' }))
      .resolves.toEqual({ taskId: 'task-1', totalCount: 2 });

    expect(mock.requests[0]).toMatchObject({ method: 'GET', path: '/api/workspaces/repo-a/comments', query: { kind: 'diff', oldRef: 'abc^', newRef: 'abc' } });
    expect(mock.requests[1]).toMatchObject({ method: 'PATCH', query: { kind: 'diff', key: storageKey }, body: { status: 'resolved' } });
    expect(mock.requests[2]).toMatchObject({ method: 'POST', query: { kind: 'diff' }, body: { oldRef: 'abc^', newRef: 'abc' } });
  });
});
