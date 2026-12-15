import { describe, expect, it } from 'vitest';
import { WorkspacesClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('WorkspacesClient', () => {
  it('calls workspace list, registration and discovery routes', async () => {
    const adapter = createMockAdapter({});
    const client = new WorkspacesClient(adapter);

    await client.list();
    await client.register({ id: 'repo/a', name: 'Repo', rootPath: 'C:\\repo' });
    await client.getActiveWorkspaces();
    await client.reportActiveWorkspace({ clientId: 'dashboard-tab', workspaceId: 'repo/a' });
    await client.discover('C:\\repos');
    await client.browseFolders('C:\\repos', { showHidden: true });

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/workspaces',
      '/workspaces',
      '/workspaces/active',
      '/workspaces/active',
      '/workspaces/discover',
      '/fs/browse',
    ]);
    expect(adapter.calls[3].options).toMatchObject({
      method: 'POST',
      body: { clientId: 'dashboard-tab', workspaceId: 'repo/a' },
    });
    expect(adapter.calls[4].options?.query).toEqual({ path: 'C:\\repos' });
    expect(adapter.calls[5].options?.query).toEqual({ path: 'C:\\repos', showHidden: true });
  });

  it('encodes workspace IDs with special characters once', async () => {
    const adapter = createMockAdapter({});
    const client = new WorkspacesClient(adapter);

    await client.delete('repo/a space/雪%done');

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/workspaces/repo%2Fa%20space%2F%E9%9B%AA%25done',
    ]);
  });
});
