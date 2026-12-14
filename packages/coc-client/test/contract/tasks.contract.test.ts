import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { startContractHarness, type ContractHarness } from './server-harness';

describe('tasks contract', () => {
  let harness: ContractHarness | undefined;
  let workspaceRoot: string | undefined;

  afterEach(async () => {
    await harness?.close();
    harness = undefined;
    if (workspaceRoot) fs.rmSync(workspaceRoot, { recursive: true, force: true });
    workspaceRoot = undefined;
  });

  it('creates, reads, updates and deletes a task file', async () => {
    harness = await startContractHarness();
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-client-tasks-workspace-'));
    const workspaceId = 'tasks-ws';

    await harness.server.store.registerWorkspace({
      id: workspaceId,
      name: 'Tasks workspace',
      rootPath: workspaceRoot,
    });

    const createdFolder = await harness.client.tasks.create(workspaceId, {
      type: 'folder',
      name: 'feature',
      parent: '',
    });
    expect(createdFolder).toMatchObject({ name: 'feature', type: 'folder' });

    const createdTask = await harness.client.tasks.create(workspaceId, {
      name: 'first-task',
      folder: 'feature',
      docType: 'plan',
    });
    expect(createdTask.path.replace(/\\/g, '/')).toBe('feature/first-task.plan.md');

    await expect(harness.client.tasks.getContent(workspaceId, 'feature/first-task.plan.md'))
      .resolves.toMatchObject({ content: expect.stringContaining('status: pending') });

    await harness.client.tasks.writeContent(workspaceId, {
      path: 'feature/first-task.plan.md',
      content: '---\nstatus: pending\n---\n\n# Updated\n',
    });
    await harness.client.tasks.updateStatus(workspaceId, 'feature/first-task.plan.md', 'done');
    await expect(harness.client.tasks.getContent(workspaceId, 'feature/first-task.plan.md'))
      .resolves.toMatchObject({ content: expect.stringContaining('status: done') });

    const tree = await harness.client.tasks.getTree(workspaceId, { showArchived: true });
    expect(tree?.children.some(child => child.name === 'feature')).toBe(true);

    await expect(harness.client.tasks.delete(workspaceId, { path: 'feature/first-task.plan.md' })).resolves.toBeUndefined();
  });
});
