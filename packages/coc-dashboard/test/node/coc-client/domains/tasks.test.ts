import { describe, expect, it } from 'vitest';
import { TasksClient } from '../../../../src/react/api/coc-client';
import { createMockAdapter } from './helpers';

describe('TasksClient', () => {
  it('calls the raw HTML and open-file endpoints', async () => {
    const adapter = createMockAdapter({});
    const client = new TasksClient(adapter);

    await client.previewWorkspaceHtml('repo/a', 'outputs/chart.html');
    await client.openFile('repo/a', { path: 'task.md' });

    expect(adapter.calls).toMatchObject([
      { path: '/workspaces/repo%2Fa/files/html', options: { query: { path: 'outputs/chart.html' } } },
      { path: '/workspaces/repo%2Fa/open-file', options: { method: 'POST', body: { path: 'task.md' } } },
    ]);
  });
});
