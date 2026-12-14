import { describe, expect, it } from 'vitest';
import { PreferencesClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('PreferencesClient', () => {
  it('calls skill usage and task settings endpoints', async () => {
    const adapter = createMockAdapter({});
    const client = new PreferencesClient(adapter);

    await client.recordSkillUsage('repo/a', 'impl');
    await client.recordCommitSkillUsage('repo/a', 'go-deep');
    await client.getSkillUsage('repo/a');
    await client.getCommitSkillUsage('repo/a');
    await client.getTaskSettings('repo/a');
    await client.updateTaskSettings('repo/a', { folderPaths: ['tasks', 'plans'] });

    expect(adapter.calls).toMatchObject([
      { path: '/workspaces/repo%2Fa/preferences/skill-usage', options: { method: 'PATCH', body: { skillName: 'impl' } } },
      { path: '/workspaces/repo%2Fa/preferences/commit-skill-usage', options: { method: 'PATCH', body: { skillName: 'go-deep' } } },
      { path: '/workspaces/repo%2Fa/preferences/skill-usage' },
      { path: '/workspaces/repo%2Fa/preferences/commit-skill-usage' },
      { path: '/workspaces/repo%2Fa/tasks/settings' },
      {
        path: '/workspaces/repo%2Fa/tasks/settings',
        options: { method: 'PATCH', body: { folderPaths: ['tasks', 'plans'] } },
      },
    ]);
  });

  it('copies array payloads for task settings updates', async () => {
    const adapter = createMockAdapter({});
    const client = new PreferencesClient(adapter);
    const folderPaths = ['tasks'];

    await client.updateTaskSettings('repo-a', { folderPaths });
    folderPaths.push('mutated');

    expect(adapter.calls).toMatchObject([
      {
        path: '/workspaces/repo-a/tasks/settings',
        options: { method: 'PATCH', body: { folderPaths: ['tasks'] } },
      },
    ]);
  });
});
