import { describe, expect, it } from 'vitest';
import { TasksClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('TasksClient', () => {
  it('calls the workspace file preview and open-file endpoints', async () => {
    const adapter = createMockAdapter({});
    const client = new TasksClient(adapter);

    await client.previewWorkspaceFile('repo/a', 'docs/readme.md', { lines: 0 });
    await client.previewWorkspaceHtml('repo/a', 'outputs/chart.html');
    await client.resolveWorkspaceHtml('repo/a', 'outputs/chart.html');
    await client.openFile('repo/a', { path: 'task.md' });

    expect(adapter.calls).toMatchObject([
      { path: '/workspaces/repo%2Fa/files/preview', options: { query: { path: 'docs/readme.md', lines: 0 } } },
      { path: '/workspaces/repo%2Fa/files/html', options: { query: { path: 'outputs/chart.html' } } },
      { path: '/workspaces/repo%2Fa/files/html/resolve', options: { query: { path: 'outputs/chart.html' } } },
      { path: '/workspaces/repo%2Fa/open-file', options: { method: 'POST', body: { path: 'task.md' } } },
    ]);
  });
});
