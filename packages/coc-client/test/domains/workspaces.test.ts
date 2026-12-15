import { describe, expect, it } from 'vitest';
import { WorkspacesClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('WorkspacesClient', () => {
  it('calls folder browsing routes', async () => {
    const adapter = createMockAdapter({});
    const client = new WorkspacesClient(adapter);

    await client.browseFolders('C:\\repos', { showHidden: true });

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/fs/browse',
    ]);
    expect(adapter.calls[0].options?.query).toEqual({ path: 'C:\\repos', showHidden: true });
  });
});
