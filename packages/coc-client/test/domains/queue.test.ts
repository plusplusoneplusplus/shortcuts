import { describe, expect, it } from 'vitest';
import { QueueClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('QueueClient', () => {
  it('calls the enqueue, task read, summarize and cancel endpoints', async () => {
    const adapter = createMockAdapter({ stats: {} });
    const client = new QueueClient(adapter);

    await client.enqueue({ type: 'chat', payload: { prompt: 'hi' } });
    await client.getTask('task/1');
    await client.images('task/1');
    await client.resolvedPrompt('task/1');
    await client.cancel('task/1');
    await client.summarize({
      processIds: ['proc/1', 'proc/2'],
      workspaceId: 'repo/a',
      userPrompt: 'focus on risks',
      lensChat: { inherited: true, source: 'features.commitChatLens' },
    });

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/queue',
      '/queue/task%2F1',
      '/queue/task%2F1/images',
      '/queue/task%2F1/resolved-prompt',
      '/queue/task%2F1',
      '/queue/summarize',
    ]);
    expect(adapter.calls[0].options?.body).toEqual({ type: 'chat', payload: { prompt: 'hi' } });
    expect(adapter.calls[5].options).toMatchObject({
      method: 'POST',
      body: {
        processIds: ['proc/1', 'proc/2'],
        workspaceId: 'repo/a',
        userPrompt: 'focus on risks',
        lensChat: { inherited: true, source: 'features.commitChatLens' },
      },
    });
  });

  it('posts to the retry endpoint with the encoded task id', async () => {
    const adapter = createMockAdapter({ task: { id: 'new-1', status: 'queued' } });
    const client = new QueueClient(adapter);

    await client.retry('task/1');

    expect(adapter.calls).toHaveLength(1);
    expect(adapter.calls[0].path).toBe('/queue/task%2F1/retry');
    expect(adapter.calls[0].options).toMatchObject({ method: 'POST' });
    expect(adapter.calls[0].options?.body).toBeUndefined();
  });

  it('sends the restart provider in the retry body only when given', async () => {
    const adapter = createMockAdapter({ task: { id: 'new-1', status: 'queued' } });
    const client = new QueueClient(adapter);

    await client.retry('task-1', { provider: 'claude' });
    await client.retry('task-1', {});

    expect(adapter.calls[0].options).toMatchObject({ method: 'POST', body: { provider: 'claude' } });
    expect(adapter.calls[1].options?.body).toBeUndefined();
  });
});
