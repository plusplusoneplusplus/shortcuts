import { describe, expect, it } from 'vitest';
import { ArtifactsClient, CocClient } from '../../src';
import type { Artifact } from '../../src';
import { createMockAdapter } from './helpers';

const ARTIFACT: Artifact = {
  id: 'plan-abc123',
  workspaceId: 'ws-1',
  title: 'Plan',
  kind: 'markdown',
  revision: 2,
  createdAt: '2026-12-11T00:00:00.000Z',
  updatedAt: '2026-12-11T00:00:01.000Z',
  lastEditor: 'ai',
  content: '# Plan',
};

describe('ArtifactsClient', () => {
  it('lists artifacts, optionally for one chat', async () => {
    const adapter = createMockAdapter({ artifacts: [ARTIFACT] });
    const client = new ArtifactsClient(adapter);
    expect(await client.list('ws/1')).toEqual([ARTIFACT]);
    expect(await client.list('ws/1', { processId: 'chat 1' })).toEqual([ARTIFACT]);
    expect(adapter.calls.map(call => call.path)).toEqual([
      '/workspaces/ws%2F1/artifacts',
      '/workspaces/ws%2F1/artifacts?processId=chat+1',
    ]);
  });

  it('returns an empty list when the server omits it', async () => {
    expect(await new ArtifactsClient(createMockAdapter({})).list('ws')).toEqual([]);
  });

  it('gets and saves one artifact with encoded segments', async () => {
    const adapter = createMockAdapter({ artifact: ARTIFACT });
    const client = new ArtifactsClient(adapter);
    expect(await client.get('ws', 'a/b')).toEqual(ARTIFACT);
    expect(await client.save('ws', 'a/b', { content: 'x', expectedRevision: 2 })).toEqual(ARTIFACT);
    expect(adapter.calls).toEqual([
      { path: '/workspaces/ws/artifacts/a%2Fb', options: undefined },
      { path: '/workspaces/ws/artifacts/a%2Fb', options: { method: 'PUT', body: { content: 'x', expectedRevision: 2 } } },
    ]);
  });

  it('reads versions', async () => {
    const adapter = createMockAdapter({ versions: [{ revision: 1 }], version: { revision: 1, content: 'a' } });
    const client = new ArtifactsClient(adapter);
    expect(await client.listVersions('ws', 'a')).toEqual([{ revision: 1 }]);
    expect(await client.getVersion('ws', 'a', 1)).toEqual({ revision: 1, content: 'a' });
    expect(adapter.calls.map(call => call.path)).toEqual(['/workspaces/ws/artifacts/a/versions', '/workspaces/ws/artifacts/a/versions/1']);
  });

  it('manages comments', async () => {
    const comment = { id: 'c/1', anchorText: 'a', body: 'b', status: 'open', createdAt: 't', updatedAt: 't' };
    const adapter = createMockAdapter({ comments: [comment], comment });
    const client = new ArtifactsClient(adapter);
    expect(await client.listComments('ws', 'a', { status: 'open' })).toEqual([comment]);
    expect(await client.addComment('ws', 'a', { anchorText: 'a', body: 'b' })).toEqual(comment);
    expect(await client.setCommentStatus('ws', 'a', 'c/1', 'resolved')).toEqual(comment);
    await client.deleteComment('ws', 'a', 'c/1');
    expect(adapter.calls).toEqual([
      { path: '/workspaces/ws/artifacts/a/comments?status=open', options: undefined },
      { path: '/workspaces/ws/artifacts/a/comments', options: { method: 'POST', body: { anchorText: 'a', body: 'b' } } },
      { path: '/workspaces/ws/artifacts/a/comments/c%2F1', options: { method: 'PATCH', body: { status: 'resolved' } } },
      { path: '/workspaces/ws/artifacts/a/comments/c%2F1', options: { method: 'DELETE' } },
    ]);
  });

  it('is exposed on the CoC client', () => {
    expect(new CocClient({ baseUrl: 'http://localhost:1' }).artifacts).toBeInstanceOf(ArtifactsClient);
  });
});
