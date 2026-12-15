import { describe, expect, it } from 'vitest';
import { WorkspacesClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('WorkspacesClient', () => {
  it('calls folder browsing and instruction routes', async () => {
    const adapter = createMockAdapter({});
    const client = new WorkspacesClient(adapter);

    await client.browseFolders('C:\\repos', { showHidden: true });
    await client.getInstructions('repo/a');
    await client.updateInstruction('repo/a', 'ask', { content: 'Ask carefully' });
    await client.deleteInstruction('repo/a', 'ask');

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/fs/browse',
      '/workspaces/repo%2Fa/instructions',
      '/workspaces/repo%2Fa/instructions/ask',
      '/workspaces/repo%2Fa/instructions/ask',
    ]);
    expect(adapter.calls[0].options?.query).toEqual({ path: 'C:\\repos', showHidden: true });
    expect(adapter.calls[2].options).toMatchObject({
      method: 'PUT',
      body: { content: 'Ask carefully' },
    });
    expect(adapter.calls[3].options).toMatchObject({ method: 'DELETE' });
  });

  it('encodes workspace IDs with special characters once', async () => {
    const adapter = createMockAdapter({});
    const client = new WorkspacesClient(adapter);

    await client.updateInstruction('repo/a space/雪%done', 'plan', { content: 'Plan' });

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/workspaces/repo%2Fa%20space%2F%E9%9B%AA%25done/instructions/plan',
    ]);
  });
});
