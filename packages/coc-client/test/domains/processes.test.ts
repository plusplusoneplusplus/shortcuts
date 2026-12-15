import { describe, expect, it } from 'vitest';
import { CocClient, ProcessesClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('ProcessesClient', () => {
  it('sends reviewed demo context and its input restriction to the exact owner', async () => {
    const adapter = createMockAdapter({ processId: 'demo-chat', turnIndex: 0 });
    const client = new ProcessesClient(adapter, new CocClient().options);
    const body = { content: 'Explain the reviewed demo', deliveryMode: 'enqueue' as const,
      browserDemo: { inputAllowed: false as const },
      attachments: [{ name: 'demo.md', mimeType: 'text/markdown', size: 4, dataUrl: 'data:text/markdown;base64,ZGVtbw==' }] };
    await client.sendMessage('demo/chat', body, { workspace: 'demo-owner' });
    expect(adapter.calls).toEqual([{ path: '/processes/demo%2Fchat/message', options: {
      method: 'POST', body, query: { workspace: 'demo-owner' },
    } }]);
  });

  it('sends follow-up messages to the server-authoritative message endpoint', async () => {
    const adapter = createMockAdapter({ queued: true });
    const client = new ProcessesClient(adapter, new CocClient({ fetch: (() => Promise.resolve(new Response('{}'))) as typeof fetch }).options);

    await client.sendMessage('p1', { content: 'hello', deliveryMode: 'enqueue' }, { workspace: 'repo/a' });

    expect(adapter.calls[0]).toMatchObject({
      path: '/processes/p1/message',
      options: { method: 'POST', query: { workspace: 'repo/a' }, body: { content: 'hello', deliveryMode: 'enqueue' } },
    });
  });
});
