import { describe, expect, it } from 'vitest';
import { PreferencesClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('PreferencesClient', () => {
  it('calls task settings and LLM tools endpoints', async () => {
    const adapter = createMockAdapter({});
    const client = new PreferencesClient(adapter);

    await client.getTaskSettings('repo/a');
    await client.updateTaskSettings('repo/a', { folderPaths: ['tasks', 'plans'] });
    await client.getLlmToolsConfig('repo/a');
    await client.updateLlmToolsConfig('repo/a', { disabledLlmTools: [] });

    expect(adapter.calls).toMatchObject([
      { path: '/workspaces/repo%2Fa/tasks/settings' },
      {
        path: '/workspaces/repo%2Fa/tasks/settings',
        options: { method: 'PATCH', body: { folderPaths: ['tasks', 'plans'] } },
      },
      { path: '/workspaces/repo%2Fa/llm-tools-config' },
      {
        path: '/workspaces/repo%2Fa/llm-tools-config',
        options: { method: 'PUT', body: { disabledLlmTools: [] } },
      },
    ]);
  });

  it('copies array payloads for task settings and LLM tools updates', async () => {
    const adapter = createMockAdapter({});
    const client = new PreferencesClient(adapter);
    const folderPaths = ['tasks'];
    const disabledLlmTools = ['create_update_work_item'];

    await client.updateTaskSettings('repo-a', { folderPaths });
    await client.updateLlmToolsConfig('repo-a', { disabledLlmTools });
    folderPaths.push('mutated');
    disabledLlmTools.push('mutated');

    expect(adapter.calls).toMatchObject([
      {
        path: '/workspaces/repo-a/tasks/settings',
        options: { method: 'PATCH', body: { folderPaths: ['tasks'] } },
      },
      {
        path: '/workspaces/repo-a/llm-tools-config',
        options: { method: 'PUT', body: { disabledLlmTools: ['create_update_work_item'] } },
      },
    ]);
  });

  it('sends only the provided LLM tool lists on update', async () => {
    const adapter = createMockAdapter({});
    const client = new PreferencesClient(adapter);
    const approvalRequiredLlmTools = ['send_to_conversation'];

    await client.updateLlmToolsConfig('repo-a', { approvalRequiredLlmTools });
    approvalRequiredLlmTools.push('mutated');

    expect(adapter.calls).toHaveLength(1);
    expect(adapter.calls[0].options?.body).toEqual({ approvalRequiredLlmTools: ['send_to_conversation'] });
  });
});
