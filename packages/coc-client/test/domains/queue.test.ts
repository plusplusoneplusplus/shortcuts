import { describe, expect, it } from 'vitest';
import { QueueClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('QueueClient', () => {
  it('calls the enqueue endpoint (task reads, retry, summarize and cancel are ChatService RPCs)', async () => {
    const adapter = createMockAdapter({ task: { id: 't1', status: 'queued' } });
    const client = new QueueClient(adapter);

    await client.enqueue({ type: 'chat', payload: { prompt: 'hi' } });

    expect(adapter.calls.map(c => c.path)).toEqual(['/queue']);
    expect(adapter.calls[0].options).toMatchObject({ method: 'POST', body: { type: 'chat', payload: { prompt: 'hi' } } });
  });
});
