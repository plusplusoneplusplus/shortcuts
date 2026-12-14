import { describe, expect, it } from 'vitest';
import { PreferencesClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('PreferencesClient', () => {
  it('calls skill usage, LLM tools and EnDev endpoints', async () => {
    const adapter = createMockAdapter({});
    const client = new PreferencesClient(adapter);

    await client.recordSkillUsage('repo/a', 'impl');
    await client.recordCommitSkillUsage('repo/a', 'go-deep');
    await client.getSkillUsage('repo/a');
    await client.getCommitSkillUsage('repo/a');
    await client.getLlmToolsConfig('repo/a');
    await client.updateLlmToolsConfig('repo/a', { disabledLlmTools: [] });

    expect(adapter.calls).toMatchObject([
      { path: '/workspaces/repo%2Fa/preferences/skill-usage', options: { method: 'PATCH', body: { skillName: 'impl' } } },
      { path: '/workspaces/repo%2Fa/preferences/commit-skill-usage', options: { method: 'PATCH', body: { skillName: 'go-deep' } } },
      { path: '/workspaces/repo%2Fa/preferences/skill-usage' },
      { path: '/workspaces/repo%2Fa/preferences/commit-skill-usage' },
      { path: '/workspaces/repo%2Fa/llm-tools-config' },
      {
        path: '/workspaces/repo%2Fa/llm-tools-config',
        options: { method: 'PUT', body: { disabledLlmTools: [] } },
      },
    ]);
  });

  it('copies array payloads for LLM tools updates', async () => {
    const adapter = createMockAdapter({});
    const client = new PreferencesClient(adapter);
    const disabledLlmTools = ['create_update_work_item'];

    await client.updateLlmToolsConfig('repo-a', { disabledLlmTools });
    disabledLlmTools.push('mutated');

    expect(adapter.calls).toMatchObject([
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
